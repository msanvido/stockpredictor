/**
 * Calm Options Volatility Surface & Interactive Spread Explorer.
 *
 * Inspired by calm, visual options surface design:
 *  - 2D Matrix of Expirations (rows) × Strikes (columns)
 *  - 3 Modes: Today (Implied Vol %) · Change (ΔIV in vol points) · Rich or cheap (IV vs Fair/Realized Vol)
 *  - Right-side Term Structure bars synchronized to the hovered/selected strike
 *  - Bottom Volatility Smile / Skew segmented bars synchronized to the hovered/selected expiration
 *  - Bottom Expiration Payoff diagram (green profit / rose loss) synchronized column-for-column
 *  - Click to inspect single option (Put < spot, Call >= spot, or manual Call/Put override)
 *  - Click & drag horizontally across a row to build a Vertical Spread (+ long / − short)
 */

import { bsPrice, bsGreeks, solveImpliedVol } from './options.js?v=20261229a';

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function formatExpShort(expSec, nowSec) {
  const d = new Date(expSec * 1000);
  const nowD = new Date(nowSec * 1000);
  const mon = MONTHS_SHORT[d.getUTCMonth()];
  const day = d.getUTCDate();
  const yr = d.getUTCFullYear();
  if (yr > nowD.getUTCFullYear() + 1 || (yr > nowD.getUTCFullYear() && d.getUTCMonth() === 0 && (expSec - nowSec) > 300 * 86400)) {
    return `${mon} '${String(yr).slice(-2)}`;
  }
  return `${mon} ${day}`;
}

function formatStrike(k) {
  if (!Number.isFinite(k)) return '—';
  if (Math.abs(k - Math.round(k)) < 0.01) return String(Math.round(k));
  return k.toFixed(1);
}

function legMid(leg) {
  if (!leg) return 0;
  if (leg.bid > 0 && leg.ask > 0) return 0.5 * (leg.bid + leg.ask);
  return leg.last > 0 ? leg.last : 0;
}

function niceStrikeStep(spot) {
  if (spot >= 500) return 15;
  if (spot >= 250) return 10;
  if (spot >= 100) return 5;
  if (spot >= 40) return 2.5;
  if (spot >= 15) return 1;
  return 0.5;
}

function buildTargetStrikes(spot, rawExps, targetCount = 21) {
  const half = Math.floor(targetCount / 2);
  const loBound = spot * 0.72;
  const hiBound = spot * 1.32;

  // Count how many expirations have each strike within bounds
  const freq = new Map();
  for (const exp of rawExps || []) {
    const seen = new Set();
    for (const c of exp.calls || []) {
      const k = c.strike;
      if (k >= loBound && k <= hiBound && !seen.has(k)) {
        seen.add(k);
        freq.set(k, (freq.get(k) || 0) + 1);
      }
    }
  }

  // Prefer strikes appearing in at least half of expirations so the grid aligns cleanly
  const minFreq = Math.max(1, Math.floor((rawExps?.length || 1) * 0.45));
  let candidates = [...freq.entries()]
    .filter(([, cnt]) => cnt >= minFreq)
    .map(([k]) => k)
    .sort((a, b) => a - b);

  if (candidates.length < 9) {
    candidates = [...freq.keys()].sort((a, b) => a - b);
  }

  if (candidates.length >= 9) {
    // Pick up to targetCount evenly spaced around spot
    const atmIdx = candidates.reduce(
      (best, k, idx) => (Math.abs(k - spot) < Math.abs(candidates[best] - spot) ? idx : best),
      0
    );
    if (candidates.length <= targetCount) return candidates;
    // Subsample uniformly across the range while keeping ATM centered
    const spanLeft = Math.min(atmIdx, Math.max(half, Math.floor(candidates.length * 0.48)));
    const spanRight = Math.min(candidates.length - 1 - atmIdx, Math.max(half, Math.floor(candidates.length * 0.48)));
    const slice = candidates.slice(atmIdx - spanLeft, atmIdx + spanRight + 1);
    if (slice.length <= targetCount) return slice;
    const picked = [];
    for (let i = 0; i < targetCount; i++) {
      const idx = Math.round((i * (slice.length - 1)) / (targetCount - 1));
      picked.push(slice[idx]);
    }
    return [...new Set(picked)].sort((a, b) => a - b);
  }

  // Fallback synthetic strike ladder centered on spot
  const step = niceStrikeStep(spot);
  const center = Math.round(spot / step) * step;
  const out = [];
  for (let i = -half; i <= half; i++) {
    const k = Math.round((center + i * step) * 100) / 100;
    if (k > 0) out.push(k);
  }
  return out;
}

/**
 * Smooth parametric Black-Scholes volatility smile model used to interpolate
 * illiquid wings or build a fallback Model Surface when static hosting has no live chain.
 */
function parametricIv(baseIvDec, moneynessLog, dteDays, symbolSeed = 0) {
  const tSqrt = Math.sqrt(Math.max(5, dteDays) / 365);
  // Term structure: slight backwardation or contango depending on base vol
  const termFactor = 1 + (0.09 * Math.exp(-dteDays / 35) - 0.03 * Math.min(1, dteDays / 250));
  // Classic equity put skew (left wing higher) + smile convexity
  const skewSlope = -0.34 / Math.max(0.28, Math.pow(tSqrt, 0.55));
  const smileCurv = 0.72 / Math.max(0.30, Math.pow(tSqrt, 0.45));
  const wing = skewSlope * moneynessLog + smileCurv * moneynessLog * moneynessLog;
  const micro = 0.008 * Math.sin(symbolSeed + dteDays * 0.07 + moneynessLog * 6);
  return clamp(baseIvDec * termFactor * (1 + clamp(wing, -0.25, 0.95)) + micro, 0.09, 2.2);
}

/**
 * Build a complete normalized 2D options surface from live /api/options-surface payload
 * (or synthesize a Black-Scholes calibrated Model Surface if live chain is unavailable).
 */
export function buildOptionsSurface(rawSurface, opts = {}) {
  const symbol = (opts.symbol || rawSurface?.symbol || 'STOCK').toUpperCase();
  const spot = Number.isFinite(opts.spot) && opts.spot > 0
    ? opts.spot
    : Number.isFinite(rawSurface?.spot) && rawSurface.spot > 0
      ? rawSurface.spot
      : 100;
  const changePct = Number.isFinite(opts.changePct) ? opts.changePct : 0;
  const realizedVolPct = Number.isFinite(opts.realizedVolPct) && opts.realizedVolPct > 5
    ? opts.realizedVolPct
    : 34;
  const atmIvHintPct = Number.isFinite(opts.atmIvPct) && opts.atmIvPct > 5
    ? opts.atmIvPct
    : realizedVolPct * 1.08;
  const nowSec = Math.floor(Date.now() / 1000);
  const symbolSeed = [...symbol].reduce((acc, ch) => acc + ch.charCodeAt(0), 0) * 0.13;

  const isLive = Boolean(rawSurface?.available && Array.isArray(rawSurface.expirations) && rawSurface.expirations.length >= 2);
  const rawExps = isLive ? rawSurface.expirations : [];

  const strikes = buildTargetStrikes(spot, rawExps, 21);
  const atmStrikeIdx = strikes.reduce(
    (best, k, idx) => (Math.abs(k - spot) < Math.abs(strikes[best] - spot) ? idx : best),
    0
  );

  // Build expiration list (live or calibrated synthetic calendar)
  const expSpecs = isLive
    ? rawExps.slice(0, 12).map((e) => {
        const dteDays = Math.max(1, Math.round((e.expirationDate - nowSec) / 86400));
        return {
          expirationDate: e.expirationDate,
          label: formatExpShort(e.expirationDate, nowSec),
          dteDays,
          tYears: Math.max(1 / 365, dteDays / 365),
          rawCalls: e.calls || [],
          rawPuts: e.puts || [],
        };
      })
    : [2, 9, 16, 23, 30, 51, 79, 107, 170, 261, 352, 387].map((dteDays) => {
        const expSec = nowSec + dteDays * 86400;
        return {
          expirationDate: expSec,
          label: formatExpShort(expSec, nowSec),
          dteDays,
          tYears: dteDays / 365,
          rawCalls: [],
          rawPuts: [],
        };
      });

  const baseIvDec = clamp(atmIvHintPct / 100, 0.12, 1.5);
  const prevSpot = spot / (1 + clamp(changePct, -20, 20) / 100);

  // Build 2D cell grid: rows[expIdx][strikeIdx]
  const rows = [];
  let ivMin = Infinity;
  let ivMax = -Infinity;
  let chgAbsMax = 0.5;
  let rcAbsMax = 3.0;

  for (let ei = 0; ei < expSpecs.length; ei++) {
    const exp = expSpecs[ei];
    const callMap = new Map(exp.rawCalls.map((c) => [c.strike, c]));
    const putMap = new Map(exp.rawPuts.map((p) => [p.strike, p]));

    // Estimate ATM IV for this expiration from closest live strikes so missing wings interpolate smoothly
    let expAtmIv = parametricIv(baseIvDec, 0, exp.dteDays, symbolSeed);
    if (isLive) {
      const atmCandidates = [];
      for (const k of strikes) {
        if (Math.abs(k - spot) / spot > 0.06) continue;
        const c = callMap.get(k);
        const p = putMap.get(k);
        const cMid = legMid(c);
        const pMid = legMid(p);
        const cIv = cMid > 0.02 ? solveImpliedVol(true, spot, k, exp.tYears, cMid) : null;
        const pIv = pMid > 0.02 ? solveImpliedVol(false, spot, k, exp.tYears, pMid) : null;
        if (cIv) atmCandidates.push(cIv);
        if (pIv) atmCandidates.push(pIv);
      }
      if (atmCandidates.length > 0) {
        atmCandidates.sort((a, b) => a - b);
        expAtmIv = atmCandidates[Math.floor(atmCandidates.length / 2)];
      }
    }

    // Fair vol baseline for "Rich or cheap": blends realized vol with term-structure mean reversion
    const termBlend = clamp(exp.dteDays / 180, 0, 1);
    const fairBasePct = realizedVolPct * (1 - 0.35 * termBlend) + atmIvHintPct * (0.35 * termBlend);

    const rowCells = [];
    for (let si = 0; si < strikes.length; si++) {
      const strike = strikes[si];
      const moneynessLog = Math.log(strike / spot);
      const cRaw = callMap.get(strike) || null;
      const pRaw = putMap.get(strike) || null;

      // Prefer OTM leg for cleaner implied vol (Put for K < S, Call for K >= S)
      const isOtmCall = strike >= spot;
      const primaryRaw = isOtmCall ? cRaw : pRaw;
      const secondaryRaw = isOtmCall ? pRaw : cRaw;

      let solvedIv = null;
      const primaryMid = legMid(primaryRaw);
      if (primaryMid > 0.02) {
        solvedIv = solveImpliedVol(isOtmCall, spot, strike, exp.tYears, primaryMid);
      }
      if (!solvedIv) {
        const secMid = legMid(secondaryRaw);
        if (secMid > 0.02) {
          solvedIv = solveImpliedVol(!isOtmCall, spot, strike, exp.tYears, secMid);
        }
      }

      const fallbackIv = parametricIv(expAtmIv, moneynessLog, exp.dteDays, symbolSeed);
      const ivDec = solvedIv ? clamp(solvedIv, 0.06, 2.5) : fallbackIv;
      const ivPct = ivDec * 100;

      // Compute exact Black-Scholes Greeks for both Call and Put at this (exp, strike)
      const callGreeks = bsGreeks(true, spot, strike, exp.tYears, ivDec);
      const putGreeks = bsGreeks(false, spot, strike, exp.tYears, ivDec);

      // Prefer live market midprice when liquid, otherwise BS theoretical price
      const callLiveMid = legMid(cRaw);
      const putLiveMid = legMid(pRaw);
      const callPrice = callLiveMid > 0.01 ? callLiveMid : callGreeks.price;
      const putPrice = putLiveMid > 0.01 ? putLiveMid : putGreeks.price;

      // Estimate 1-day IV change (vol points) from live option price change vs previous spot
      let ivChangePts = null;
      const liveChg = primaryRaw?.change;
      if (Number.isFinite(liveChg) && primaryRaw?.last > 0.04) {
        const prevOptPx = primaryRaw.last - liveChg;
        const prevT = Math.max(1 / 365, (exp.dteDays + 1) / 365);
        if (prevOptPx > 0.02) {
          const prevIv = solveImpliedVol(isOtmCall, prevSpot, strike, prevT, prevOptPx);
          if (prevIv) {
            ivChangePts = clamp((ivDec - prevIv) * 100, -14, 14);
          }
        }
      }
      if (ivChangePts === null) {
        // Smooth deterministic surface-consistent change estimate when feed omits prior price
        const frontWeight = Math.exp(-exp.dteDays / 55);
        const callSkewShift = (moneynessLog > 0 ? 1 : -0.65) * (changePct >= 0 ? 0.85 : -0.85);
        const wave = Math.sin(symbolSeed + ei * 0.55 + si * 0.25) * 0.45;
        ivChangePts = clamp(
          (-changePct * 0.28 + callSkewShift * 0.9 * frontWeight + wave) * (0.5 + 0.9 * frontWeight),
          -8,
          8
        );
      }

      // Rich or cheap: IV minus fair vol (including gentle natural skew adjustment so wings aren't trivially all rich)
      const naturalSkewPct = Math.abs(moneynessLog) * 12 + (moneynessLog < 0 ? Math.abs(moneynessLog) * 10 : 0);
      const fairIvPct = fairBasePct + naturalSkewPct * Math.min(1.4, Math.sqrt(30 / Math.max(5, exp.dteDays)));
      const richCheapPts = clamp(ivPct - fairIvPct, -25, 25);

      if (ivPct < ivMin) ivMin = ivPct;
      if (ivPct > ivMax) ivMax = ivPct;
      if (Math.abs(ivChangePts) > chgAbsMax) chgAbsMax = Math.abs(ivChangePts);
      if (Math.abs(richCheapPts) > rcAbsMax) rcAbsMax = Math.abs(richCheapPts);

      rowCells.push({
        expIdx: ei,
        strikeIdx: si,
        strike,
        dteDays: exp.dteDays,
        expLabel: exp.label,
        defaultType: strike < spot ? 'put' : 'call',
        ivPct,
        ivChangePts,
        richCheapPts,
        interpolated: !solvedIv,
        call: {
          price: callPrice,
          delta: callGreeks.delta,
          theta: callGreeks.theta,
          vega: callGreeks.vega,
          gamma: callGreeks.gamma,
          vol: cRaw?.vol || 0,
          oi: cRaw?.oi || 0,
        },
        put: {
          price: putPrice,
          delta: putGreeks.delta,
          theta: putGreeks.theta,
          vega: putGreeks.vega,
          gamma: putGreeks.gamma,
          vol: pRaw?.vol || 0,
          oi: pRaw?.oi || 0,
        },
      });
    }
    rows.push(rowCells);
  }

  // Smooth outliers slightly in ivChangePts for calm visual readability
  for (let ei = 0; ei < rows.length; ei++) {
    for (let si = 0; si < strikes.length; si++) {
      const c = rows[ei][si];
      const left = si > 0 ? rows[ei][si - 1].ivChangePts : c.ivChangePts;
      const right = si < strikes.length - 1 ? rows[ei][si + 1].ivChangePts : c.ivChangePts;
      c.ivChangePts = c.ivChangePts * 0.65 + (left + right) * 0.175;
    }
  }

  // Percentile-clamped ranges so 1DTE extreme OTM wing outliers don't compress the main surface contrast
  const allIvs = [];
  const allChgs = [];
  const allRcs = [];
  for (let ei = 0; ei < rows.length; ei++) {
    for (let si = 0; si < strikes.length; si++) {
      const c = rows[ei][si];
      allIvs.push(c.ivPct);
      allChgs.push(Math.abs(c.ivChangePts));
      allRcs.push(Math.abs(c.richCheapPts));
    }
  }
  const pctAt = (arr, q) => {
    if (!arr.length) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)))];
  };
  const p05Iv = pctAt(allIvs, 0.05);
  const p94Iv = pctAt(allIvs, 0.94);
  const p92Chg = pctAt(allChgs, 0.92);
  const p92Rc = pctAt(allRcs, 0.92);

  return {
    symbol,
    spot,
    changePct,
    isLive,
    sourceLabel: isLive ? (rawSurface?.source || 'Live Chain') : 'Model Surface',
    realizedVolPct,
    strikes,
    atmStrikeIdx,
    expirations: expSpecs.map((e) => ({
      expirationDate: e.expirationDate,
      label: e.label,
      dteDays: e.dteDays,
    })),
    rows,
    ranges: {
      ivMin: Number.isFinite(p05Iv) ? Math.max(8, p05Iv - 2) : 20,
      ivMax: Number.isFinite(p94Iv) && p94Iv > p05Iv + 4 ? p94Iv + 2 : (Number.isFinite(p05Iv) ? p05Iv + 25 : 65),
      chgAbsMax: clamp(p92Chg, 1.2, 7.5),
      rcAbsMax: clamp(p92Rc, 4.5, 18),
    },
  };
}

/**
 * Evaluate a single option or horizontal vertical spread selection.
 * Returns summary contract metrics, Greeks, and exact expiration payoffs across all surface strikes.
 */
export function evaluateSelection(surface, sel, sideMode = 'auto') {
  if (!surface || !surface.rows?.length || !surface.strikes?.length) return null;

  const expIdx = clamp(sel?.expIdx ?? Math.min(3, surface.rows.length - 1), 0, surface.rows.length - 1);
  const row = surface.rows[expIdx];
  const exp = surface.expirations[expIdx];
  const strikes = surface.strikes;

  const isSpread =
    Number.isInteger(sel?.longIdx) &&
    Number.isInteger(sel?.shortIdx) &&
    sel.longIdx !== sel.shortIdx;

  if (!isSpread) {
    const si = clamp(sel?.strikeIdx ?? surface.atmStrikeIdx, 0, strikes.length - 1);
    const cell = row[si];
    const optType = sideMode === 'call' ? 'call' : sideMode === 'put' ? 'put' : cell.defaultType;
    const leg = cell[optType];
    const price = leg.price;

    // Expiration P&L across every strike column
    const payoffs = strikes.map((sT) => {
      const intrinsic = optType === 'call' ? Math.max(0, sT - cell.strike) : Math.max(0, cell.strike - sT);
      return intrinsic - price;
    });

    const breakeven = optType === 'call' ? cell.strike + price : cell.strike - price;

    return {
      isSpread: false,
      expIdx,
      strikeIdx: si,
      optType,
      expLabel: exp.label,
      dteDays: exp.dteDays,
      title: `${formatStrike(cell.strike)} ${optType}`,
      costLabel: 'Price',
      price,
      delta: leg.delta,
      theta: leg.theta,
      vega: leg.vega,
      ivPct: cell.ivPct,
      ivChangePts: cell.ivChangePts,
      richCheapPts: cell.richCheapPts,
      breakeven,
      maxLoss: -price,
      maxProfit: optType === 'call' ? Infinity : Math.max(0, cell.strike - price),
      payoffs,
    };
  }

  // Vertical spread on same expiration: longIdx (+) and shortIdx (−)
  const longIdx = clamp(sel.longIdx, 0, strikes.length - 1);
  const shortIdx = clamp(sel.shortIdx, 0, strikes.length - 1);
  const longCell = row[longIdx];
  const shortCell = row[shortIdx];

  // Auto-choose spread type from drag direction:
  // Dragging right (long lower strike, short higher strike) -> Bull Call Spread (unless put mode forced)
  // Dragging left (long higher strike, short lower strike) -> Bear Put Spread (unless call mode forced)
  const optType =
    sideMode === 'call'
      ? 'call'
      : sideMode === 'put'
        ? 'put'
        : longIdx < shortIdx
          ? 'call'
          : 'put';

  const longLeg = longCell[optType];
  const shortLeg = shortCell[optType];
  const netCost = longLeg.price - shortLeg.price; // positive = debit, negative = credit
  const delta = longLeg.delta - shortLeg.delta;
  const theta = longLeg.theta - shortLeg.theta;
  const vega = longLeg.vega - shortLeg.vega;

  const payoffs = strikes.map((sT) => {
    const longIntr = optType === 'call' ? Math.max(0, sT - longCell.strike) : Math.max(0, longCell.strike - sT);
    const shortIntr = optType === 'call' ? Math.max(0, sT - shortCell.strike) : Math.max(0, shortCell.strike - sT);
    return longIntr - shortIntr - netCost;
  });

  const width = Math.abs(shortCell.strike - longCell.strike);
  const isDebit = netCost >= 0;
  const maxProfit = isDebit ? Math.max(0, width - netCost) : Math.abs(netCost);
  const maxLoss = isDebit ? -netCost : -(width - Math.abs(netCost));
  const breakeven =
    optType === 'call'
      ? Math.min(longCell.strike, shortCell.strike) + Math.abs(netCost)
      : Math.max(longCell.strike, shortCell.strike) - Math.abs(netCost);

  // Average IV across spread legs, highlighted metric at short/active end
  const ivPct = 0.5 * (longCell.ivPct + shortCell.ivPct);
  const ivChangePts = 0.5 * (longCell.ivChangePts + shortCell.ivChangePts);
  const richCheapPts = 0.5 * (longCell.richCheapPts + shortCell.richCheapPts);

  return {
    isSpread: true,
    expIdx,
    longIdx,
    shortIdx,
    strikeIdx: shortIdx,
    optType,
    expLabel: exp.label,
    dteDays: exp.dteDays,
    title: `${formatStrike(longCell.strike)} / ${formatStrike(shortCell.strike)} ${optType} spread`,
    costLabel: isDebit ? 'Cost' : 'Credit',
    price: Math.abs(netCost),
    signedCost: netCost,
    delta,
    theta,
    vega,
    ivPct,
    ivChangePts,
    richCheapPts,
    breakeven,
    maxProfit,
    maxLoss,
    payoffs,
  };
}

// =========================================================================
// COLOR PALETTES (DARK CALM THEME MATCHING ELIA KURATLI'S SURFACE)
// =========================================================================

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function rgbStr(r, g, b, alpha = 1) {
  const rr = Math.round(r);
  const gg = Math.round(g);
  const bb = Math.round(b);
  return alpha < 0.999 ? `rgba(${rr}, ${gg}, ${bb}, ${alpha.toFixed(3)})` : `rgb(${rr}, ${gg}, ${bb})`;
}

function colorForToday(ivPct, minIv, maxIv, isHighlight) {
  const t = clamp((ivPct - minIv) / Math.max(1, maxIv - minIv), 0, 1);
  // Calm deep navy -> cobalt blue -> slate -> warm golden amber on elevated IV wings
  let r, g, b;
  if (t < 0.62) {
    const u = t / 0.62;
    r = lerp(24, 52, u);
    g = lerp(42, 92, u);
    b = lerp(84, 174, u);
  } else if (t < 0.84) {
    const u = (t - 0.62) / 0.22;
    r = lerp(52, 146, u);
    g = lerp(92, 134, u);
    b = lerp(174, 126, u);
  } else {
    const u = (t - 0.84) / 0.16;
    r = lerp(146, 238, u);
    g = lerp(134, 182, u);
    b = lerp(126, 62, u);
  }
  if (isHighlight) {
    // Crisp cobalt-blue glow for cool tiles, warm gold glow for amber tiles
    if (t < 0.72) {
      r = lerp(r, 74, 0.42);
      g = lerp(g, 142, 0.42);
      b = lerp(b, 248, 0.46);
    } else {
      r = lerp(r, 255, 0.22);
      g = lerp(g, 214, 0.22);
      b = lerp(b, 102, 0.18);
    }
  }
  return rgbStr(r, g, b);
}

function colorForChange(pts, absMax, isHighlight) {
  const norm = clamp(pts / Math.max(1, absMax), -1, 1);
  let r, g, b;
  if (norm >= 0) {
    // Calm dark slate -> warm amber -> rich tangerine
    const u = Math.pow(norm, 0.78);
    r = lerp(34, 235, u);
    g = lerp(45, 138, u);
    b = lerp(66, 36, u);
  } else {
    // Calm dark slate -> deep cobalt -> crisp sky blue
    const u = Math.pow(-norm, 0.78);
    r = lerp(34, 52, u);
    g = lerp(45, 118, u);
    b = lerp(66, 224, u);
  }
  if (isHighlight) {
    r = lerp(r, 255, 0.24);
    g = lerp(g, 255, 0.24);
    b = lerp(b, 255, 0.22);
  }
  return rgbStr(r, g, b);
}

function colorForRichCheap(pts, absMax, isHighlight) {
  const norm = clamp(pts / Math.max(2, absMax), -1, 1);
  let r, g, b;
  if (norm >= 0) {
    // Rich (expensive IV): slate -> warm coral/amber
    const u = Math.pow(norm, 0.8);
    r = lerp(34, 232, u);
    g = lerp(46, 122, u);
    b = lerp(68, 66, u);
  } else {
    // Cheap (inexpensive IV): slate -> calm emerald/teal
    const u = Math.pow(-norm, 0.8);
    r = lerp(34, 24, u);
    g = lerp(46, 178, u);
    b = lerp(68, 146, u);
  }
  if (isHighlight) {
    r = lerp(r, 255, 0.24);
    g = lerp(g, 255, 0.24);
    b = lerp(b, 255, 0.22);
  }
  return rgbStr(r, g, b);
}

function cellColor(cell, mode, ranges, isHighlight) {
  if (mode === 'change') return colorForChange(cell.ivChangePts, ranges.chgAbsMax, isHighlight);
  if (mode === 'rich') return colorForRichCheap(cell.richCheapPts, ranges.rcAbsMax, isHighlight);
  return colorForToday(cell.ivPct, ranges.ivMin, ranges.ivMax, isHighlight);
}

function formatSigned(v, decimals = 2) {
  if (!Number.isFinite(v)) return '—';
  const abs = Math.abs(v).toFixed(decimals);
  if (Number(abs) === 0) return `0.${'0'.repeat(decimals)}`;
  return `${v >= 0 ? '+' : '−'}${abs}`;
}

// =========================================================================
// INTERACTIVE CALM OPTIONS SURFACE VIEW
// =========================================================================

export class CalmOptionsSurfaceView {
  constructor(rootEl) {
    this.root = rootEl;
    this.surface = null;
    this.mode = 'today'; // 'today' | 'change' | 'rich'
    this.sideMode = 'auto'; // 'auto' | 'call' | 'put'
    this.selected = null; // { expIdx, strikeIdx } or { expIdx, longIdx, shortIdx }
    this.hovered = null; // { expIdx, strikeIdx } | null
    this.dragging = null; // { expIdx, startIdx, curIdx, moved }
    this.loading = false;

    this._onWindowPointerUp = () => this.finishDrag();
    if (typeof window !== 'undefined') {
      window.addEventListener('pointerup', this._onWindowPointerUp);
    }
  }

  setLoading(symbol) {
    this.loading = true;
    if (!this.root) return;
    if (!this.surface || this.surface.symbol !== symbol) {
      this.root.innerHTML = `
        <div class="cos-loading">
          <div class="loading-spinner" aria-hidden="true"></div>
          <span>Building ${symbol} options volatility surface…</span>
        </div>`;
    }
  }

  setSurface(surface) {
    this.loading = false;
    const sameSymbol = this.surface && surface && this.surface.symbol === surface.symbol;
    this.surface = surface;
    if (!surface) {
      if (this.root) {
        this.root.innerHTML = `<div class="cos-empty">Options surface unavailable for this symbol.</div>`;
      }
      return;
    }

    if (!sameSymbol || !this.selected) {
      const defExp = Math.min(3, Math.max(0, surface.expirations.length - 1));
      this.selected = { expIdx: defExp, strikeIdx: surface.atmStrikeIdx };
      this.hovered = null;
    } else {
      // Clamp existing selection to updated bounds
      const maxE = surface.expirations.length - 1;
      const maxS = surface.strikes.length - 1;
      if (Number.isInteger(this.selected.longIdx)) {
        this.selected = {
          expIdx: clamp(this.selected.expIdx, 0, maxE),
          longIdx: clamp(this.selected.longIdx, 0, maxS),
          shortIdx: clamp(this.selected.shortIdx, 0, maxS),
        };
      } else {
        this.selected = {
          expIdx: clamp(this.selected.expIdx, 0, maxE),
          strikeIdx: clamp(this.selected.strikeIdx, 0, maxS),
        };
      }
    }
    this.renderFull();
  }

  setMode(mode) {
    if (!['today', 'change', 'rich'].includes(mode) || this.mode === mode) return;
    this.mode = mode;
    this.syncModeButtons();
    this.updateVisuals();
  }

  setSideMode(sideMode) {
    if (!['auto', 'call', 'put'].includes(sideMode) || this.sideMode === sideMode) return;
    this.sideMode = sideMode;
    this.syncSideButtons();
    this.updateVisuals();
  }

  clearSpread() {
    if (!this.surface || !this.selected) return;
    const si = Number.isInteger(this.selected.longIdx) ? this.selected.longIdx : this.selected.strikeIdx;
    this.selected = { expIdx: this.selected.expIdx, strikeIdx: si };
    this.updateVisuals();
  }

  getActiveSelection() {
    if (this.dragging) {
      if (this.dragging.curIdx !== this.dragging.startIdx) {
        return {
          expIdx: this.dragging.expIdx,
          longIdx: this.dragging.startIdx,
          shortIdx: this.dragging.curIdx,
        };
      }
      return { expIdx: this.dragging.expIdx, strikeIdx: this.dragging.startIdx };
    }
    if (this.hovered) {
      // If hovering directly inside a locked spread capsule, inspect the spread
      if (this.selected && Number.isInteger(this.selected.longIdx)) {
        const lo = Math.min(this.selected.longIdx, this.selected.shortIdx);
        const hi = Math.max(this.selected.longIdx, this.selected.shortIdx);
        if (this.hovered.expIdx === this.selected.expIdx && this.hovered.strikeIdx >= lo && this.hovered.strikeIdx <= hi) {
          return this.selected;
        }
      }
      return this.hovered;
    }
    return this.selected;
  }

  finishDrag() {
    if (!this.dragging) return;
    const d = this.dragging;
    this.dragging = null;
    if (d.curIdx !== d.startIdx) {
      this.selected = { expIdx: d.expIdx, longIdx: d.startIdx, shortIdx: d.curIdx };
    } else {
      this.selected = { expIdx: d.expIdx, strikeIdx: d.startIdx };
    }
    this.updateVisuals();
  }

  renderFull() {
    if (!this.root || !this.surface) return;
    const s = this.surface;
    const chgCls = s.changePct > 0 ? 'up' : s.changePct < 0 ? 'down' : 'neutral';
    const chgStr = `${s.changePct >= 0 ? '+' : ''}${s.changePct.toFixed(2)}%`;

    const colCount = s.strikes.length;

    // Build matrix rows
    const matrixRowsHtml = s.expirations
      .map((exp, ei) => {
        const cellsHtml = s.strikes
          .map((k, si) => {
            return `<button type="button" class="cos-cell" data-exp="${ei}" data-strike="${si}" aria-label="${exp.label} strike ${formatStrike(k)}"></button>`;
          })
          .join('');
        return `
          <div class="cos-row" data-row="${ei}">
            <div class="cos-exp-label" data-exp-label="${ei}"><span>${exp.label}</span></div>
            <div class="cos-cells-row" style="--cos-cols:${colCount}">${cellsHtml}</div>
            <div class="cos-term-slot" data-term-row="${ei}">
              <div class="cos-term-bar-wrap">
                <div class="cos-term-bar"></div>
              </div>
            </div>
          </div>`;
      })
      .join('');

    // Build smile columns
    const smileColsHtml = s.strikes
      .map((_, si) => `<div class="cos-smile-col" data-smile-col="${si}"></div>`)
      .join('');

    // Build strike axis ticks (~6 major ticks + spot marker + dynamic active pill)
    const strikeTicksHtml = s.strikes
      .map((k, si) => `<div class="cos-strike-tick" data-strike-tick="${si}">${formatStrike(k)}</div>`)
      .join('');

    // Build payoff columns
    const payoffColsHtml = s.strikes
      .map((_, si) => `<div class="cos-payoff-col" data-payoff-col="${si}"></div>`)
      .join('');

    this.root.innerHTML = `
      <div class="cos-card" data-cos-mode="${this.mode}">
        <div class="cos-header">
          <div class="cos-symbol-group">
            <span class="cos-symbol-badge" aria-hidden="true">${s.symbol.slice(0, 4)}</span>
            <span class="cos-symbol-name">${s.symbol}</span>
            <span class="cos-spot-val">${s.spot.toFixed(2)}</span>
            <span class="cos-change-val ${chgCls}">${chgStr}</span>
            <span class="badge ${s.isLive ? 'up' : 'info'} cos-source-badge" title="${s.isLive ? 'Multi-expiry options chain from live market quotes' : 'Black-Scholes calibrated surface from live realized volatility'}">${s.sourceLabel}</span>
          </div>

          <div class="cos-header-right">
            <div class="cos-side-toggle" role="group" aria-label="Contract type preference">
              <button type="button" class="cos-side-btn${this.sideMode === 'auto' ? ' active' : ''}" data-cos-side="auto" title="OTM puts below spot, OTM calls above spot">Auto</button>
              <button type="button" class="cos-side-btn${this.sideMode === 'call' ? ' active' : ''}" data-cos-side="call">Calls</button>
              <button type="button" class="cos-side-btn${this.sideMode === 'put' ? ' active' : ''}" data-cos-side="put">Puts</button>
            </div>
            <div class="cos-mode-switch" role="tablist" aria-label="Options surface view mode">
              <button type="button" role="tab" class="cos-mode-btn${this.mode === 'today' ? ' active' : ''}" data-cos-mode-btn="today" aria-selected="${this.mode === 'today'}">Today</button>
              <button type="button" role="tab" class="cos-mode-btn${this.mode === 'change' ? ' active' : ''}" data-cos-mode-btn="change" aria-selected="${this.mode === 'change'}">Change</button>
              <button type="button" role="tab" class="cos-mode-btn${this.mode === 'rich' ? ' active' : ''}" data-cos-mode-btn="rich" aria-selected="${this.mode === 'rich'}">Rich or cheap</button>
            </div>
          </div>
        </div>

        <div class="cos-hint-row">
          <span class="cos-hint-copy">Hover to inspect IV, smile &amp; term structure · Click a tile or <strong>drag horizontally across strikes</strong> to build a vertical spread</span>
          <button type="button" class="cos-clear-spread-btn" id="cosClearSpreadBtn" hidden>Clear spread ×</button>
        </div>

        <div class="cos-matrix-wrap" id="cosMatrixWrap" style="--cos-cols:${colCount}">
          ${matrixRowsHtml}
          <div class="cos-spread-capsule" id="cosSpreadCapsule" hidden>
            <span class="cos-leg-badge cos-leg-long">+</span>
            <span class="cos-leg-badge cos-leg-short">−</span>
          </div>
        </div>

        <div class="cos-lower-band" style="--cos-cols:${colCount}">
          <div class="cos-smile-row">
            <div class="cos-lower-spacer"></div>
            <div class="cos-smile-grid" id="cosSmileGrid">${smileColsHtml}</div>
            <div class="cos-big-metric">
              <div class="cos-big-val" id="cosBigVal">—</div>
              <div class="cos-big-sub" id="cosBigSub">implied</div>
            </div>
          </div>

          <div class="cos-axis-row">
            <div class="cos-lower-spacer"></div>
            <div class="cos-axis-grid" id="cosAxisGrid">${strikeTicksHtml}</div>
            <div class="cos-axis-right-spacer"></div>
          </div>

          <div class="cos-payoff-row">
            <div class="cos-lower-spacer"></div>
            <div class="cos-payoff-grid" id="cosPayoffGrid">${payoffColsHtml}</div>
            <div class="cos-payoff-label">Payoff</div>
          </div>
        </div>

        <div class="cos-footer">
          <div class="cos-footer-contract">
            <div class="cos-footer-exp" id="cosFooterExp">—</div>
            <div class="cos-footer-title-row">
              <div class="cos-footer-title" id="cosFooterTitle">—</div>
              <span class="cos-footer-extra" id="cosFooterExtra"></span>
            </div>
          </div>
          <div class="cos-footer-metrics">
            <div class="cos-fm">
              <span class="cos-fm-label" id="cosCostLabel">Price</span>
              <span class="cos-fm-val" id="cosCostVal">—</span>
            </div>
            <div class="cos-fm">
              <span class="cos-fm-label">Delta</span>
              <span class="cos-fm-val" id="cosDeltaVal">—</span>
            </div>
            <div class="cos-fm">
              <span class="cos-fm-label">Theta</span>
              <span class="cos-fm-val" id="cosThetaVal">—</span>
            </div>
            <div class="cos-fm">
              <span class="cos-fm-label">Vega</span>
              <span class="cos-fm-val" id="cosVegaVal">—</span>
            </div>
          </div>
        </div>
      </div>
    `;

    this.bindEvents();
    this.updateVisuals();
  }

  bindEvents() {
    if (!this.root) return;

    this.root.querySelectorAll('[data-cos-mode-btn]').forEach((btn) => {
      btn.addEventListener('click', () => this.setMode(btn.dataset.cosModeBtn));
    });

    this.root.querySelectorAll('[data-cos-side]').forEach((btn) => {
      btn.addEventListener('click', () => this.setSideMode(btn.dataset.cosSide));
    });

    const clearBtn = this.root.querySelector('#cosClearSpreadBtn');
    clearBtn?.addEventListener('click', () => this.clearSpread());

    const wrap = this.root.querySelector('#cosMatrixWrap');
    if (!wrap) return;

    wrap.addEventListener('pointerleave', () => {
      if (!this.dragging) {
        this.hovered = null;
        this.updateVisuals();
      }
    });

    wrap.querySelectorAll('.cos-cell').forEach((cellEl) => {
      const ei = Number(cellEl.dataset.exp);
      const si = Number(cellEl.dataset.strike);

      cellEl.addEventListener('pointerenter', () => {
        if (this.dragging) {
          if (ei === this.dragging.expIdx) {
            this.dragging.curIdx = si;
            this.dragging.moved = this.dragging.moved || si !== this.dragging.startIdx;
            this.updateVisuals();
          } else {
            // Allow dragging vertically slightly while keeping the spread locked on start row
            this.dragging.curIdx = si;
            this.dragging.moved = this.dragging.moved || si !== this.dragging.startIdx;
            this.updateVisuals();
          }
        } else {
          this.hovered = { expIdx: ei, strikeIdx: si };
          this.updateVisuals();
        }
      });

      cellEl.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        this.dragging = { expIdx: ei, startIdx: si, curIdx: si, moved: false };
        this.hovered = { expIdx: ei, strikeIdx: si };
        this.updateVisuals();
      });

      cellEl.addEventListener('focus', () => {
        this.hovered = { expIdx: ei, strikeIdx: si };
        this.updateVisuals();
      });

      cellEl.addEventListener('keydown', (e) => {
        if (!this.surface) return;
        let nextE = ei;
        let nextS = si;
        if (e.key === 'ArrowRight') nextS = Math.min(this.surface.strikes.length - 1, si + 1);
        else if (e.key === 'ArrowLeft') nextS = Math.max(0, si - 1);
        else if (e.key === 'ArrowDown') nextE = Math.min(this.surface.expirations.length - 1, ei + 1);
        else if (e.key === 'ArrowUp') nextE = Math.max(0, ei - 1);
        else if (e.key === 'Escape') {
          this.clearSpread();
          return;
        } else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this.selected = { expIdx: ei, strikeIdx: si };
          this.updateVisuals();
          return;
        } else {
          return;
        }
        e.preventDefault();
        const target = wrap.querySelector(`.cos-cell[data-exp="${nextE}"][data-strike="${nextS}"]`);
        target?.focus();
      });
    });
  }

  syncModeButtons() {
    if (!this.root) return;
    const card = this.root.querySelector('.cos-card');
    if (card) card.dataset.cosMode = this.mode;
    this.root.querySelectorAll('[data-cos-mode-btn]').forEach((btn) => {
      const active = btn.dataset.cosModeBtn === this.mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
  }

  syncSideButtons() {
    if (!this.root) return;
    this.root.querySelectorAll('[data-cos-side]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.cosSide === this.sideMode);
    });
  }

  updateVisuals() {
    if (!this.root || !this.surface) return;
    const s = this.surface;
    const activeSel = this.getActiveSelection();
    const evalRes = evaluateSelection(s, activeSel, this.sideMode);
    if (!evalRes) return;

    const focusExp = evalRes.expIdx;
    const focusStrike = evalRes.strikeIdx;

    // Determine whether a spread is currently active (either dragging or saved)
    const spreadSel =
      this.dragging && this.dragging.curIdx !== this.dragging.startIdx
        ? { expIdx: this.dragging.expIdx, longIdx: this.dragging.startIdx, shortIdx: this.dragging.curIdx }
        : this.selected && Number.isInteger(this.selected.longIdx) && this.selected.longIdx !== this.selected.shortIdx
          ? this.selected
          : null;

    const clearBtn = this.root.querySelector('#cosClearSpreadBtn');
    if (clearBtn) clearBtn.hidden = !spreadSel;

    // 1. Update matrix cells, crosshair highlights, and pin markers
    const cells = this.root.querySelectorAll('.cos-cell');
    cells.forEach((el) => {
      const ei = Number(el.dataset.exp);
      const si = Number(el.dataset.strike);
      const cell = s.rows[ei][si];

      const inCrossRow = ei === focusExp;
      const inCrossCol = !evalRes.isSpread && si === focusStrike;
      const inSpreadSpan =
        spreadSel &&
        ei === spreadSel.expIdx &&
        si >= Math.min(spreadSel.longIdx, spreadSel.shortIdx) &&
        si <= Math.max(spreadSel.longIdx, spreadSel.shortIdx);

      const isActiveCell = inCrossRow && (evalRes.isSpread ? inSpreadSpan : si === focusStrike);
      const isHighlight = inCrossRow || inCrossCol || inSpreadSpan;

      el.style.backgroundColor = cellColor(cell, this.mode, s.ranges, isHighlight);
      el.classList.toggle('is-crosshair', inCrossRow || inCrossCol);
      el.classList.toggle('is-active', isActiveCell && !evalRes.isSpread);
      el.classList.toggle('is-spread-leg-long', Boolean(spreadSel && ei === spreadSel.expIdx && si === spreadSel.longIdx));
      el.classList.toggle('is-spread-leg-short', Boolean(spreadSel && ei === spreadSel.expIdx && si === spreadSel.shortIdx));

      // Show subtle + / − text on pinned spread legs when hovering elsewhere
      const showLoosePins = Boolean(spreadSel && !evalRes.isSpread);
      if (showLoosePins && ei === spreadSel.expIdx && si === spreadSel.longIdx) {
        el.textContent = '+';
      } else if (showLoosePins && ei === spreadSel.expIdx && si === spreadSel.shortIdx) {
        el.textContent = '−';
      } else {
        el.textContent = '';
      }
    });

    // 2. Position the sleek white-bordered spread capsule when inspecting or dragging a spread
    const capsule = this.root.querySelector('#cosSpreadCapsule');
    if (capsule) {
      if (spreadSel && evalRes.isSpread) {
        const loIdx = Math.min(spreadSel.longIdx, spreadSel.shortIdx);
        const hiIdx = Math.max(spreadSel.longIdx, spreadSel.shortIdx);
        const firstEl = this.root.querySelector(`.cos-cell[data-exp="${spreadSel.expIdx}"][data-strike="${loIdx}"]`);
        const lastEl = this.root.querySelector(`.cos-cell[data-exp="${spreadSel.expIdx}"][data-strike="${hiIdx}"]`);
        const wrap = this.root.querySelector('#cosMatrixWrap');
        if (firstEl && lastEl && wrap) {
          const wRect = wrap.getBoundingClientRect();
          const aRect = firstEl.getBoundingClientRect();
          const bRect = lastEl.getBoundingClientRect();
          if (wRect.width > 0 && aRect.width > 0) {
            capsule.hidden = false;
            capsule.style.left = `${aRect.left - wRect.left - 3}px`;
            capsule.style.top = `${aRect.top - wRect.top - 3}px`;
            capsule.style.width = `${bRect.right - aRect.left + 6}px`;
            capsule.style.height = `${aRect.height + 6}px`;
            const isLeftLong = spreadSel.longIdx < spreadSel.shortIdx;
            const leftBadge = capsule.querySelector('.cos-leg-long');
            const rightBadge = capsule.querySelector('.cos-leg-short');
            if (leftBadge && rightBadge) {
              leftBadge.textContent = isLeftLong ? '+' : '−';
              rightBadge.textContent = isLeftLong ? '−' : '+';
            }
          } else {
            capsule.hidden = true;
          }
        }
      } else {
        capsule.hidden = true;
      }
    }

    // 3. Expiration labels (highlight active row in crisp blue pill)
    this.root.querySelectorAll('[data-exp-label]').forEach((el) => {
      const ei = Number(el.dataset.expLabel);
      el.classList.toggle('is-active', ei === focusExp);
    });

    // 4. Right-side Term Structure bars for focusStrike
    this.root.querySelectorAll('[data-term-row]').forEach((slotEl) => {
      const ei = Number(slotEl.dataset.termRow);
      const cell = s.rows[ei][focusStrike];
      const bar = slotEl.querySelector('.cos-term-bar');
      const wrap = slotEl.querySelector('.cos-term-bar-wrap');
      if (!bar || !wrap) return;
      const active = ei === focusExp;
      slotEl.classList.toggle('is-active', active);

      const bg = cellColor(cell, this.mode, s.ranges, active);
      if (this.mode === 'today') {
        wrap.classList.remove('is-bipolar');
        // Scale term-structure bars relative to the active strike's column range + global range
        const colIvs = s.rows.map((r) => r[focusStrike].ivPct);
        const colMin = Math.min(...colIvs);
        const colMax = Math.max(...colIvs);
        const loRef = Math.min(s.ranges.ivMin, colMin * 0.82);
        const hiRef = Math.max(s.ranges.ivMax, colMax);
        const pct = clamp(
          32 + ((cell.ivPct - loRef) / Math.max(4, hiRef - loRef)) * 66,
          28,
          98
        );
        bar.style.left = '0%';
        bar.style.width = `${pct.toFixed(1)}%`;
        bar.style.backgroundColor = bg;
        bar.style.borderRightColor = active ? '#60a5fa' : 'rgba(96, 165, 250, 0.52)';
        bar.style.borderLeftColor = 'transparent';
      } else {
        wrap.classList.add('is-bipolar');
        const val = this.mode === 'change' ? cell.ivChangePts : cell.richCheapPts;
        const maxAbs = this.mode === 'change' ? s.ranges.chgAbsMax : s.ranges.rcAbsMax;
        const mag = clamp((Math.abs(val) / Math.max(1, maxAbs)) * 46, 3, 48);
        if (val >= 0) {
          bar.style.left = '50%';
          bar.style.width = `${mag.toFixed(1)}%`;
          bar.style.borderRightColor = active ? '#fbbf24' : 'rgba(251, 191, 36, 0.65)';
          bar.style.borderLeftColor = 'transparent';
        } else {
          bar.style.left = `${(50 - mag).toFixed(1)}%`;
          bar.style.width = `${mag.toFixed(1)}%`;
          bar.style.borderLeftColor = active ? '#60a5fa' : 'rgba(96, 165, 250, 0.65)';
          bar.style.borderRightColor = 'transparent';
        }
        bar.style.backgroundColor = bg;
      }
    });

    // 5. Smile / Skew Segmented Stacked Bars (for focusExp across all strikes)
    const expRow = s.rows[focusExp];
    const rowMinIv = Math.min(...expRow.map((c) => c.ivPct));
    const rowMaxIv = Math.max(...expRow.map((c) => c.ivPct));
    const smileSpan = Math.max(6, rowMaxIv - rowMinIv);

    this.root.querySelectorAll('[data-smile-col]').forEach((colEl) => {
      const si = Number(colEl.dataset.smileCol);
      const cell = expRow[si];
      const isSpreadHighlight =
        evalRes.isSpread &&
        si >= Math.min(evalRes.longIdx, evalRes.shortIdx) &&
        si <= Math.max(evalRes.longIdx, evalRes.shortIdx);
      const isAct = evalRes.isSpread ? isSpreadHighlight : si === focusStrike;
      const colColor = cellColor(cell, this.mode, s.ranges, isAct);

      let segCount;
      if (this.mode === 'today') {
        const norm = clamp((cell.ivPct - rowMinIv + smileSpan * 0.25) / (smileSpan * 1.25), 0.16, 1);
        segCount = Math.max(2, Math.min(7, Math.round(norm * 7)));
      } else {
        const val = this.mode === 'change' ? cell.ivChangePts : cell.richCheapPts;
        const maxAbs = this.mode === 'change' ? s.ranges.chgAbsMax : s.ranges.rcAbsMax;
        const norm = clamp(Math.abs(val) / Math.max(1, maxAbs), 0.08, 1);
        segCount = Math.max(1, Math.min(6, Math.round(norm * 6)));
      }

      const segs = [];
      for (let i = 0; i < segCount; i++) {
        const isTop = i === segCount - 1;
        const opacity = isTop ? (isAct ? 1 : 0.88) : (isAct ? 0.58 : 0.30);
        segs.push(
          `<span class="cos-smile-seg${isTop ? ' is-cap' : ''}" style="background:${colColor};opacity:${opacity}"></span>`
        );
      }
      colEl.classList.toggle('is-active', isAct);
      colEl.classList.toggle('is-muted', evalRes.isSpread && !isSpreadHighlight);
      colEl.innerHTML = segs.join('');
    });

    // 6. Big Calm Right-Side Readout
    const bigValEl = this.root.querySelector('#cosBigVal');
    const bigSubEl = this.root.querySelector('#cosBigSub');
    if (bigValEl && bigSubEl) {
      if (this.mode === 'today') {
        bigValEl.textContent = `${evalRes.ivPct.toFixed(1)}%`;
        bigValEl.className = 'cos-big-val';
        bigSubEl.textContent = 'implied';
      } else if (this.mode === 'change') {
        bigValEl.textContent = `${evalRes.ivChangePts >= 0 ? '+' : '−'}${Math.abs(evalRes.ivChangePts).toFixed(1)}`;
        bigValEl.className = `cos-big-val ${evalRes.ivChangePts > 0.05 ? 'is-warm' : evalRes.ivChangePts < -0.05 ? 'is-cool' : ''}`;
        bigSubEl.textContent = 'points';
      } else {
        const rc = evalRes.richCheapPts;
        bigValEl.textContent = `${rc >= 0 ? '+' : '−'}${Math.abs(rc).toFixed(1)}%`;
        bigValEl.className = `cos-big-val ${rc > 1.5 ? 'is-warm' : rc < -1.5 ? 'is-cheap' : ''}`;
        bigSubEl.textContent = rc > 1.5 ? 'rich vs RV' : rc < -1.5 ? 'cheap vs RV' : 'near fair';
      }
    }

    // 7. Strike Axis Labels (major ticks + spot price + active blue pill)
    const tickStride = Math.max(2, Math.round(s.strikes.length / 6));
    this.root.querySelectorAll('[data-strike-tick]').forEach((el) => {
      const si = Number(el.dataset.strikeTick);
      const isAct = si === focusStrike;
      const isSpot = si === s.atmStrikeIdx;
      const isLongLeg = evalRes.isSpread && si === evalRes.longIdx;
      const isMajor = si % tickStride === 1 || si === s.strikes.length - 2;

      el.classList.toggle('is-active', isAct);
      el.classList.toggle('is-spot', isSpot && !isAct);
      el.classList.toggle('is-long-leg', isLongLeg && !isAct);

      if (isAct) {
        el.textContent = formatStrike(s.strikes[si]);
        el.classList.add('is-visible');
      } else if (isSpot && Math.abs(si - focusStrike) >= 2) {
        el.textContent = s.spot.toFixed(2);
        el.classList.add('is-visible');
      } else if (isLongLeg && Math.abs(si - focusStrike) >= 2) {
        el.textContent = formatStrike(s.strikes[si]);
        el.classList.add('is-visible');
      } else if (isMajor && Math.abs(si - focusStrike) >= 2 && Math.abs(si - s.atmStrikeIdx) >= 2) {
        el.textContent = formatStrike(s.strikes[si]);
        el.classList.add('is-visible');
      } else {
        el.textContent = '';
        el.classList.remove('is-visible');
      }
    });

    // 8. Payoff Diagram (stacked green profit segments above, rose loss segments below)
    const maxPayAbs = Math.max(
      0.5,
      ...evalRes.payoffs.map((p) => Math.abs(p))
    );
    this.root.querySelectorAll('[data-payoff-col]').forEach((colEl) => {
      const si = Number(colEl.dataset.payoffCol);
      const pnl = evalRes.payoffs[si];
      const isProfit = pnl >= 0;
      const mag = clamp(Math.abs(pnl) / maxPayAbs, 0.08, 1);
      const count = Math.max(1, Math.min(6, Math.round(mag * 6)));

      const segs = [];
      for (let i = 0; i < count; i++) {
        const isEdge = i === count - 1;
        const opacity = isEdge ? 0.95 : 0.42;
        segs.push(
          `<span class="cos-payoff-seg ${isProfit ? 'is-profit' : 'is-loss'}${isEdge ? ' is-edge' : ''}" style="opacity:${opacity}"></span>`
        );
      }
      colEl.classList.toggle('is-profit-col', isProfit);
      colEl.classList.toggle('is-loss-col', !isProfit);
      colEl.innerHTML = segs.join('');
    });

    // 9. Bottom Contract / Strategy Footer Bar
    const expEl = this.root.querySelector('#cosFooterExp');
    const titleEl = this.root.querySelector('#cosFooterTitle');
    const extraEl = this.root.querySelector('#cosFooterExtra');
    const costLabelEl = this.root.querySelector('#cosCostLabel');
    const costValEl = this.root.querySelector('#cosCostVal');
    const deltaEl = this.root.querySelector('#cosDeltaVal');
    const thetaEl = this.root.querySelector('#cosThetaVal');
    const vegaEl = this.root.querySelector('#cosVegaVal');

    if (expEl) expEl.textContent = `${evalRes.expLabel}, ${evalRes.dteDays} ${evalRes.dteDays === 1 ? 'day' : 'days'}`;
    if (titleEl) titleEl.textContent = evalRes.title;
    if (extraEl) {
      if (evalRes.isSpread) {
        extraEl.textContent = `BE $${evalRes.breakeven.toFixed(2)} · Max +$${evalRes.maxProfit.toFixed(2)}`;
      } else {
        extraEl.textContent = `BE $${evalRes.breakeven.toFixed(2)}`;
      }
    }
    if (costLabelEl) costLabelEl.textContent = evalRes.costLabel;
    if (costValEl) costValEl.textContent = `$${evalRes.price.toFixed(2)}`;
    if (deltaEl) deltaEl.textContent = formatSigned(evalRes.delta, 2);
    if (thetaEl) thetaEl.textContent = formatSigned(evalRes.theta, 2);
    if (vegaEl) vegaEl.textContent = formatSigned(evalRes.vega, 2);
  }
}
