/**
 * Live Options Chain Implied Volatility, Skew, Expected Move & Dealer Gamma (GEX) Engine.
 * Fetches near-term options chain via /api/options (local server.py Yahoo crumb session)
 * with graceful fallback when running on static hosting or for symbols without options.
 *
 * Computes:
 *  - ATM Implied Volatility (IV %) & Volatility Risk Premium (VRP = IV - Realized Vol)
 *  - Straddle-Implied Expected Move ($ & % to nearest expiry)
 *  - Put/Call Volume & Open Interest Ratios
 *  - 25-delta-approx Skew (OTM Put IV - OTM Call IV)
 *  - Estimated Net Dealer Gamma Exposure (Net GEX in $M per 1% spot move)
 *  - Call Wall, Put Wall & Max Pain magnet strike
 */

const OPTIONS_CLIENT_CACHE = new Map(); // symbol -> { ts, data }
const OPTIONS_SURFACE_CLIENT_CACHE = new Map(); // symbol -> { ts, raw }
const CACHE_TTL_MS = 120_000;

function normalPdf(x) {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

function normalCdf(x) {
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1.0 / (1.0 + p * ax);
  const y = 1.0 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
  return 0.5 * (1.0 + sign * y);
}

export function bsPrice(isCall, spot, strike, tYears, iv, r = 0.045) {
  if (!(spot > 0) || !(strike > 0)) return 0;
  if (!(tYears > 0) || !(iv > 0.005)) {
    return isCall ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
  }
  const sqrtT = Math.sqrt(tYears);
  const d1 = (Math.log(spot / strike) + (r + 0.5 * iv * iv) * tYears) / (iv * sqrtT);
  const d2 = d1 - iv * sqrtT;
  const discK = strike * Math.exp(-r * tYears);
  return isCall ? spot * normalCdf(d1) - discK * normalCdf(d2) : discK * normalCdf(-d2) - spot * normalCdf(-d1);
}

/**
 * Full Black-Scholes analytical Greeks for a European option.
 * - delta: dV/dS
 * - gamma: d^2V/dS^2
 * - theta: daily time decay ($/calendar day)
 * - vega: price sensitivity per +1% (+0.01) IV move
 */
export function bsGreeks(isCall, spot, strike, tYears, iv, r = 0.045) {
  if (!(spot > 0) || !(strike > 0) || !(tYears > 0) || !(iv > 0.01)) {
    const intrinsicDelta = isCall ? (spot >= strike ? 1 : 0) : (spot <= strike ? -1 : 0);
    return {
      price: isCall ? Math.max(0, spot - strike) : Math.max(0, strike - spot),
      delta: intrinsicDelta,
      gamma: 0,
      theta: 0,
      vega: 0,
    };
  }
  const sqrtT = Math.sqrt(tYears);
  const d1 = (Math.log(spot / strike) + (r + 0.5 * iv * iv) * tYears) / (iv * sqrtT);
  const d2 = d1 - iv * sqrtT;
  const pdfD1 = normalPdf(d1);
  const discK = strike * Math.exp(-r * tYears);

  const price = isCall
    ? spot * normalCdf(d1) - discK * normalCdf(d2)
    : discK * normalCdf(-d2) - spot * normalCdf(-d1);
  const delta = isCall ? normalCdf(d1) : normalCdf(d1) - 1;
  const gamma = pdfD1 / (spot * iv * sqrtT);
  const vega = (spot * pdfD1 * sqrtT) / 100; // per +1% IV
  const thetaAnnual = isCall
    ? -(spot * pdfD1 * iv) / (2 * sqrtT) - r * discK * normalCdf(d2)
    : -(spot * pdfD1 * iv) / (2 * sqrtT) + r * discK * normalCdf(-d2);
  const theta = thetaAnnual / 365;

  return { price, delta, gamma, theta, vega };
}

/**
 * Fast bisection Black-Scholes Implied Volatility solver when feed omits precomputed IV.
 */
export function solveImpliedVol(isCall, spot, strike, tYears, marketPrice, r = 0.045) {
  if (!(spot > 0) || !(strike > 0) || !(tYears > 0) || !(marketPrice > 0.01)) return null;
  const intrinsic = isCall ? Math.max(0, spot - strike * Math.exp(-r * tYears)) : Math.max(0, strike * Math.exp(-r * tYears) - spot);
  if (marketPrice <= intrinsic + 0.005) return null;
  let lo = 0.03;
  let hi = 4.0;
  for (let i = 0; i < 24; i++) {
    const mid = 0.5 * (lo + hi);
    const px = bsPrice(isCall, spot, strike, tYears, mid, r);
    if (px < marketPrice) lo = mid;
    else hi = mid;
  }
  const iv = 0.5 * (lo + hi);
  return iv > 0.04 && iv < 3.9 ? iv : null;
}

/**
 * Black-Scholes Gamma for a European option (identical for calls & puts).
 */
export function bsGamma(spot, strike, tYears, iv, r = 0.045) {
  if (!(spot > 0) || !(strike > 0) || !(tYears > 0) || !(iv > 0.01)) return 0;
  const sqrtT = Math.sqrt(tYears);
  const d1 = (Math.log(spot / strike) + (r + 0.5 * iv * iv) * tYears) / (iv * sqrtT);
  return normalPdf(d1) / (spot * iv * sqrtT);
}

function legMid(c) {
  if (!c) return 0;
  if (c.bid > 0 && c.ask > 0) return 0.5 * (c.bid + c.ask);
  return c.last > 0 ? c.last : 0;
}

/**
 * Pure analytics function so it is also directly unit-testable.
 */
export function analyzeOptionsChain(raw, fallbackSpot = null, realizedAnnVolPct = null) {
  const spot = Number.isFinite(raw?.spot) && raw.spot > 0 ? raw.spot : fallbackSpot;
  const calls = Array.isArray(raw?.calls) ? raw.calls : [];
  const puts = Array.isArray(raw?.puts) ? raw.puts : [];

  if (!raw?.available || !(spot > 0) || (calls.length === 0 && puts.length === 0)) {
    return {
      available: false,
      symbol: raw?.symbol || '',
      gexRegime: 'NEUTRAL',
      volScale: 1.0,
      reversionBoost: 1.0,
      skewBias: 0,
    };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = raw.expirationDate || nowSec + 5 * 86400;
  // Minimum 0.5 trading day so 0DTE gamma doesn't blow up to infinity
  const dteDays = Math.max(0.5, (expSec - nowSec) / 86400);
  const tYears = Math.max(1 / 365, dteDays / 365);

  const callByStrike = new Map();
  const putByStrike = new Map();
  let totalCallVol = 0;
  let totalPutVol = 0;
  let totalCallOi = 0;
  let totalPutOi = 0;

  let callWall = null;
  let putWall = null;
  let bestCallOi = -1;
  let bestPutOi = -1;

  for (const c of calls) {
    callByStrike.set(c.strike, c);
    totalCallVol += c.vol || 0;
    totalCallOi += c.oi || 0;
    if (c.strike >= spot * 0.995 && (c.oi || 0) > bestCallOi) {
      bestCallOi = c.oi || 0;
      callWall = c.strike;
    }
  }
  for (const p of puts) {
    putByStrike.set(p.strike, p);
    totalPutVol += p.vol || 0;
    totalPutOi += p.oi || 0;
    if (p.strike <= spot * 1.005 && (p.oi || 0) > bestPutOi) {
      bestPutOi = p.oi || 0;
      putWall = p.strike;
    }
  }

  // Unique strikes sorted ascending
  const strikes = [...new Set([...callByStrike.keys(), ...putByStrike.keys()])].sort((a, b) => a - b);

  // Closest ATM strike
  let atmStrike = strikes[0];
  let minDiff = Infinity;
  for (const k of strikes) {
    const d = Math.abs(k - spot);
    if (d < minDiff) {
      minDiff = d;
      atmStrike = k;
    }
  }

  const atmCall = callByStrike.get(atmStrike);
  const atmPut = putByStrike.get(atmStrike);

  const getLegIv = (leg, isCall) => {
    if (!leg) return null;
    if (Number.isFinite(leg.iv) && leg.iv > 0.03 && leg.iv < 4.5) return leg.iv;
    const mid = legMid(leg);
    return mid > 0.02 ? solveImpliedVol(isCall, spot, leg.strike, tYears, mid) : null;
  };

  // ATM IV (average of valid ATM call & put IVs, solving BS IV from midpoints if omitted)
  const ivVals = [getLegIv(atmCall, true), getLegIv(atmPut, false)].filter((v) => Number.isFinite(v) && v > 0.03 && v < 4.5);
  const atmIvDec = ivVals.length > 0
    ? ivVals.reduce((a, b) => a + b, 0) / ivVals.length
    : null;
  const atmIvPct = atmIvDec ? atmIvDec * 100 : null;

  // Straddle-implied expected move
  const straddlePrice = legMid(atmCall) + legMid(atmPut);
  const expectedMoveDollar = straddlePrice > 0
    ? straddlePrice * 0.85 // standard 0.85x straddle rule-of-thumb for 1σ move
    : atmIvDec
      ? spot * atmIvDec * Math.sqrt(tYears)
      : null;
  const expectedMovePct = expectedMoveDollar && spot > 0 ? (expectedMoveDollar / spot) * 100 : null;

  // 25-delta-approx Skew: OTM Put IV (~95% spot) minus OTM Call IV (~105% spot)
  const otmPutStrike = strikes.reduce((best, k) => (Math.abs(k - spot * 0.95) < Math.abs(best - spot * 0.95) ? k : best), strikes[0]);
  const otmCallStrike = strikes.reduce((best, k) => (Math.abs(k - spot * 1.05) < Math.abs(best - spot * 1.05) ? k : best), strikes[strikes.length - 1]);
  const otmPutIv = getLegIv(putByStrike.get(otmPutStrike), false);
  const otmCallIv = getLegIv(callByStrike.get(otmCallStrike), true);
  const skewPct =
    Number.isFinite(otmPutIv) && Number.isFinite(otmCallIv) && otmPutIv > 0.02 && otmCallIv > 0.02
      ? (otmPutIv - otmCallIv) * 100
      : null;

  // Estimated Net Dealer Gamma Exposure (GEX in $M per 1% spot move)
  // Standard convention: dealers net long calls (+GEX), net short puts (-GEX)
  // GEX_k = Gamma * OI * 100 * Spot^2 * 0.01
  let netGexDollars = 0;
  let grossGexDollars = 0;
  for (const k of strikes) {
    const c = callByStrike.get(k);
    const p = putByStrike.get(k);
    const cIv = c?.iv > 0.03 && c.iv < 4.5 ? c.iv : atmIvDec || 0.35;
    const pIv = p?.iv > 0.03 && p.iv < 4.5 ? p.iv : atmIvDec || 0.35;
    if (c && c.oi > 0) {
      const g = bsGamma(spot, k, tYears, cIv) * c.oi * 100 * spot * spot * 0.01;
      netGexDollars += g;
      grossGexDollars += g;
    }
    if (p && p.oi > 0) {
      const g = bsGamma(spot, k, tYears, pIv) * p.oi * 100 * spot * spot * 0.01;
      netGexDollars -= g;
      grossGexDollars += g;
    }
  }
  const netGexM = netGexDollars / 1e6;
  const gexImbalance = grossGexDollars > 0 ? netGexDollars / grossGexDollars : 0;

  let gexRegime = 'NEUTRAL';
  if (gexImbalance > 0.14) gexRegime = 'PINNING';
  else if (gexImbalance < -0.14) gexRegime = 'AMPLIFYING';

  // Max Pain strike (strike minimizing total intrinsic payout across all call + put OI)
  let maxPain = atmStrike;
  let minPayout = Infinity;
  for (const cand of strikes) {
    let payout = 0;
    for (const c of calls) {
      if (cand > c.strike) payout += (cand - c.strike) * (c.oi || 0);
    }
    for (const p of puts) {
      if (cand < p.strike) payout += (p.strike - cand) * (p.oi || 0);
    }
    if (payout < minPayout) {
      minPayout = payout;
      maxPain = cand;
    }
  }

  const pcVolRatio = totalCallVol > 0 ? totalPutVol / totalCallVol : null;
  const pcOiRatio = totalCallOi > 0 ? totalPutOi / totalCallOi : null;

  // Volatility Risk Premium (ATM IV - Realized Ann Vol)
  const vrpPct =
    atmIvPct !== null && Number.isFinite(realizedAnnVolPct)
      ? atmIvPct - realizedAnnVolPct
      : null;

  // Bounded model integration signals:
  // 1. volScale blends forward IV gently with realized vol [0.80, 1.35]
  let volScale = 1.0;
  if (atmIvPct !== null && Number.isFinite(realizedAnnVolPct) && realizedAnnVolPct > 5) {
    const ivRatio = atmIvPct / realizedAnnVolPct;
    volScale = Math.max(0.80, Math.min(1.35, 0.72 + 0.28 * Math.min(2.2, ivRatio)));
  }

  // 2. Positive GEX pins price near max-pain/strikes -> boost mean reversion; Negative GEX -> boost momentum
  const reversionBoost = gexRegime === 'PINNING' ? 1.18 : gexRegime === 'AMPLIFYING' ? 0.82 : 1.0;

  // 3. Mild contrarian/hedging skew bias in [-1, 1]
  let skewBias = 0;
  if (pcVolRatio !== null) {
    // Call-heavy flow (P/C < 0.7) -> positive bias; Put-heavy flow (P/C > 1.2) -> negative bias
    skewBias = Math.max(-1, Math.min(1, (0.90 - pcVolRatio) * 0.85));
  }

  const expDateStr = new Date(expSec * 1000).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });

  return {
    available: true,
    symbol: raw.symbol,
    spot,
    expirationDate: expSec,
    expDateStr,
    dteDays: Math.round(dteDays * 10) / 10,
    atmStrike,
    atmIvPct,
    vrpPct,
    expectedMoveDollar,
    expectedMovePct,
    pcVolRatio,
    pcOiRatio,
    skewPct,
    netGexM,
    gexImbalance,
    gexRegime,
    callWall,
    putWall,
    maxPain,
    volScale,
    reversionBoost,
    skewBias,
    totalCallVol,
    totalPutVol,
  };
}

export async function fetchOptionsAnalytics(symbol, fallbackSpot = null, realizedAnnVolPct = null) {
  const sym = symbol.trim().toUpperCase();
  const cached = OPTIONS_CLIENT_CACHE.get(sym);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return analyzeOptionsChain(cached.raw, fallbackSpot, realizedAnnVolPct);
  }

  const isLocalHost =
    typeof window !== 'undefined' &&
    ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);

  if (!isLocalHost) {
    return { available: false, symbol: sym, gexRegime: 'NEUTRAL', volScale: 1.0, reversionBoost: 1.0, skewBias: 0 };
  }

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 7000);
    try {
      const resp = await fetch(`/api/options?symbol=${encodeURIComponent(sym)}`, {
        cache: 'no-store',
        signal: ctrl.signal,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const raw = await resp.json();
      OPTIONS_CLIENT_CACHE.set(sym, { ts: Date.now(), raw });
      return analyzeOptionsChain(raw, fallbackSpot, realizedAnnVolPct);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { available: false, symbol: sym, gexRegime: 'NEUTRAL', volScale: 1.0, reversionBoost: 1.0, skewBias: 0 };
  }
}

export async function fetchOptionsSurface(symbol) {
  const sym = symbol.trim().toUpperCase();
  const cached = OPTIONS_SURFACE_CLIENT_CACHE.get(sym);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.raw;
  }

  const isLocalHost =
    typeof window !== 'undefined' &&
    ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);

  if (!isLocalHost) {
    return { available: false, symbol: sym, expirations: [] };
  }

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 9000);
    try {
      const resp = await fetch(`/api/options-surface?symbol=${encodeURIComponent(sym)}`, {
        cache: 'no-store',
        signal: ctrl.signal,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const raw = await resp.json();
      OPTIONS_SURFACE_CLIENT_CACHE.set(sym, { ts: Date.now(), raw });
      return raw;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { available: false, symbol: sym, expirations: [] };
  }
}
