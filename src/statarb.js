/**
 * Live Statistical Arbitrage, Cointegrated Pairs & Cross-Sectional Dispersion Scanner.
 * Uses Level 5 quant-trading-math (OLS hedge ratio, log-price spread, OU half-life)
 * paired with BOCPD spread-break detection as a cointegration stop-loss filter.
 */

import { fetchIntradayBars } from './data.js?v=20261215b';
import { BOCPDModel } from './bocpd.js?v=20261215b';
import { fitOrnsteinUhlenbeck } from './quantmath.js?v=20261215b';

const CACHE_TTL_MS = 180_000;
const barCache = new Map(); // symbol -> { ts, data }

export async function fetchCachedBars(symbol, customProxy = '', forceRefresh = false) {
  const sym = symbol.trim().toUpperCase();
  const cached = barCache.get(sym);
  if (!forceRefresh && cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.data;
  }
  const data = await fetchIntradayBars(sym, customProxy);
  barCache.set(sym, { ts: Date.now(), data });
  return data;
}

export function seedBarCache(symbol, data) {
  if (!symbol || !data?.bars?.length) return;
  barCache.set(symbol.trim().toUpperCase(), { ts: Date.now(), data });
}

export const PEER_MAP = {
  TSLA: [
    { b: 'RIVN', sector: 'EV Peer' },
    { b: 'GM', sector: 'Auto Peer' },
    { b: 'F', sector: 'Auto Peer' },
    { b: 'XLY', sector: 'Consumer ETF' },
    { b: 'QQQ', sector: 'Nasdaq 100' },
    { b: 'SPY', sector: 'S&P 500' },
  ],
  META: [
    { b: 'GOOGL', sector: 'Digital Ads' },
    { b: 'SNAP', sector: 'Social Peer' },
    { b: 'AMZN', sector: 'Big Tech' },
    { b: 'XLC', sector: 'Comm ETF' },
    { b: 'QQQ', sector: 'Nasdaq 100' },
    { b: 'SPY', sector: 'S&P 500' },
  ],
  NVDA: [
    { b: 'AMD', sector: 'Semis Peer' },
    { b: 'AVGO', sector: 'AI Semis' },
    { b: 'TSM', sector: 'Foundry' },
    { b: 'SMH', sector: 'Semis ETF' },
    { b: 'QQQ', sector: 'Nasdaq 100' },
    { b: 'SPY', sector: 'S&P 500' },
  ],
  AAPL: [
    { b: 'MSFT', sector: 'Mega Tech' },
    { b: 'GOOGL', sector: 'Big Tech' },
    { b: 'AMZN', sector: 'Big Tech' },
    { b: 'XLK', sector: 'Tech ETF' },
    { b: 'QQQ', sector: 'Nasdaq 100' },
    { b: 'SPY', sector: 'S&P 500' },
  ],
  MSFT: [
    { b: 'ORCL', sector: 'Enterprise Cloud' },
    { b: 'AMZN', sector: 'Cloud Peer' },
    { b: 'GOOGL', sector: 'Cloud / AI' },
    { b: 'AAPL', sector: 'Mega Tech' },
    { b: 'IGV', sector: 'Software ETF' },
    { b: 'QQQ', sector: 'Nasdaq 100' },
  ],
  ORCL: [
    { b: 'MSFT', sector: 'Enterprise Cloud' },
    { b: 'CRM', sector: 'Enterprise SaaS' },
    { b: 'SAP', sector: 'ERP Peer' },
    { b: 'IBM', sector: 'Enterprise IT' },
    { b: 'IGV', sector: 'Software ETF' },
    { b: 'QQQ', sector: 'Nasdaq 100' },
  ],
  AMZN: [
    { b: 'MSFT', sector: 'Cloud Peer' },
    { b: 'GOOGL', sector: 'Cloud / Ads' },
    { b: 'WMT', sector: 'Retail Peer' },
    { b: 'XLY', sector: 'Consumer ETF' },
    { b: 'QQQ', sector: 'Nasdaq 100' },
    { b: 'SPY', sector: 'S&P 500' },
  ],
  GOOGL: [
    { b: 'META', sector: 'Digital Ads' },
    { b: 'MSFT', sector: 'Cloud / AI' },
    { b: 'AMZN', sector: 'Big Tech' },
    { b: 'XLC', sector: 'Comm ETF' },
    { b: 'QQQ', sector: 'Nasdaq 100' },
    { b: 'SPY', sector: 'S&P 500' },
  ],
  AMD: [
    { b: 'NVDA', sector: 'Semis Peer' },
    { b: 'AVGO', sector: 'AI Semis' },
    { b: 'INTC', sector: 'CPUs Peer' },
    { b: 'SMH', sector: 'Semis ETF' },
    { b: 'QQQ', sector: 'Nasdaq 100' },
    { b: 'SPY', sector: 'S&P 500' },
  ],
  SPY: [
    { b: 'QQQ', sector: 'Nasdaq 100' },
    { b: 'IWM', sector: 'Small Cap' },
    { b: 'DIA', sector: 'Dow 30' },
    { b: 'XLK', sector: 'Tech ETF' },
    { b: 'XLF', sector: 'Financials ETF' },
  ],
  QQQ: [
    { b: 'SPY', sector: 'S&P 500' },
    { b: 'SMH', sector: 'Semis ETF' },
    { b: 'XLK', sector: 'Tech ETF' },
    { b: 'IWM', sector: 'Small Cap' },
    { b: 'DIA', sector: 'Dow 30' },
  ],
};

export function getPairsForTicker(activeTicker, userTickers = []) {
  const sym = (activeTicker || '').trim().toUpperCase();
  if (!sym) return [];

  const peers = [];
  const seen = new Set([sym]);
  const addPeer = (b, sector) => {
    const cleanB = (b || '').trim().toUpperCase();
    if (!cleanB || seen.has(cleanB)) return;
    seen.add(cleanB);
    peers.push({ a: sym, b: cleanB, sector });
  };

  if (PEER_MAP[sym]) {
    for (const p of PEER_MAP[sym]) addPeer(p.b, p.sector);
  } else {
    // Dynamic peer list for any custom symbol: market benchmarks + user's other tracked tickers
    addPeer('QQQ', 'Nasdaq 100');
    addPeer('SPY', 'S&P 500');
    addPeer('IWM', 'Small Cap');
    for (const t of userTickers) {
      if (peers.length >= 6) break;
      addPeer(t, 'Watchlist Peer');
    }
  }
  return peers;
}

export function analyzePair(symA, symB, barsA, barsB, sector = 'Pair') {
  if (!barsA?.length || !barsB?.length) return null;

  const mapB = new Map();
  for (const b of barsB) mapB.set(b.time, b);

  const aligned = [];
  for (const a of barsA) {
    const b = mapB.get(a.time);
    if (b && a.close > 0 && b.close > 0) {
      aligned.push({ time: a.time, a: a.close, b: b.close });
    }
  }

  // Use up to latest 240 aligned 5m bars (~2-3 sessions)
  const slice = aligned.length > 240 ? aligned.slice(-240) : aligned;
  const n = slice.length;
  if (n < 40) return null;

  const la = slice.map((p) => Math.log(p.a));
  const lb = slice.map((p) => Math.log(p.b));

  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += la[i];
    mb += lb[i];
  }
  ma /= n;
  mb /= n;

  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = la[i] - ma;
    const db = lb[i] - mb;
    cov += da * db;
    va += da * da;
    vb += db * db;
  }
  if (va <= 1e-12 || vb <= 1e-12) return null;

  const beta = cov / vb;
  const corr = cov / Math.sqrt(va * vb);
  const spread = la.map((v, i) => v - beta * lb[i]);

  // Rolling 120-bar z-score of the spread
  const zWin = Math.min(120, n);
  const recentSpread = spread.slice(-zWin);
  const sm = recentSpread.reduce((x, y) => x + y, 0) / zWin;
  const ssd = Math.sqrt(recentSpread.reduce((x, v) => x + (v - sm) ** 2, 0) / zWin);
  const zScore = ssd > 1e-9 ? (spread[n - 1] - sm) / ssd : 0;

  // Level 5: OU Half-Life of the spread
  const ou = fitOrnsteinUhlenbeck(recentSpread);
  const halfLifeMin = Number.isFinite(ou.halfLife) ? ou.halfLife * 5 : Infinity;

  // Lag-1 Lead-Lag correlation: Corr(r_B[t-1], r_A[t])
  const ra = [];
  const rb = [];
  for (let i = 1; i < n; i++) {
    ra.push(la[i] - la[i - 1]);
    rb.push(lb[i] - lb[i - 1]);
  }
  let llNum = 0;
  let d1 = 0;
  let d2 = 0;
  for (let i = 1; i < ra.length; i++) {
    llNum += rb[i - 1] * ra[i];
    d1 += rb[i - 1] ** 2;
    d2 += ra[i] ** 2;
  }
  const leadLag = d1 > 1e-12 && d2 > 1e-12 ? llNum / Math.sqrt(d1 * d2) : 0;

  // BOCPD Cointegration-Break check on spread changes (last 90 spread diffs)
  const dSpread = [];
  for (let i = Math.max(1, n - 90); i < n; i++) {
    dSpread.push(spread[i] - spread[i - 1]);
  }
  const bocpd = new BOCPDModel({ hazardLambda: 36, volumeAdaptive: false });
  bocpd.calibratePrior(dSpread.slice(0, Math.min(25, dSpread.length)));
  let lastState = null;
  let recentShift = false;
  for (let i = 0; i < dSpread.length; i++) {
    lastState = bocpd.update(dSpread[i]);
    if (lastState.isRegimeShift && i >= dSpread.length - 6) {
      recentShift = true;
    }
  }
  const cpProb = lastState?.cpProb ?? 0;
  const breakRisk = recentShift || cpProb > 0.085;

  // Classify signal
  const absZ = Math.abs(zScore);
  const goodCoint = corr >= 0.5 && Number.isFinite(halfLifeMin) && halfLifeMin <= 240;
  let signalType = 'neutral'; // 'long_spread' | 'short_spread' | 'watch' | 'break' | 'neutral'
  let signalText = 'NEUTRAL';
  let tradeNote = 'Spread near fair value';
  let priority = 0;

  if (breakRisk && absZ >= 1.2) {
    signalType = 'break';
    signalText = '⚠ SPREAD BREAK';
    tradeNote = `BOCPD break risk (P=${(cpProb * 100).toFixed(1)}%) — avoid fading`;
    priority = 2;
  } else if (goodCoint && absZ >= 1.75) {
    if (zScore < 0) {
      signalType = 'long_spread';
      signalText = `LONG ${symA} / SHORT ${symB}`;
      tradeNote = `Buy $1 ${symA}, short $${Math.abs(beta).toFixed(2)} ${symB} · Target z→0`;
    } else {
      signalType = 'short_spread';
      signalText = `SHORT ${symA} / LONG ${symB}`;
      tradeNote = `Short $1 ${symA}, buy $${Math.abs(beta).toFixed(2)} ${symB} · Target z→0`;
    }
    priority = 4;
  } else if (absZ >= 1.15 && corr >= 0.45) {
    signalType = 'watch';
    signalText = zScore < 0 ? `WATCH LONG ${symA}` : `WATCH SHORT ${symA}`;
    tradeNote = `Approaching ${zScore < 0 ? '-2σ' : '+2σ'} threshold (β=${beta.toFixed(2)})`;
    priority = 3;
  } else if (Math.abs(leadLag) >= 0.1) {
    signalType = 'leadlag';
    signalText = `LEAD ${symB}→${symA}`;
    tradeNote = `5m lag corr ${(leadLag >= 0 ? '+' : '') + leadLag.toFixed(2)}`;
    priority = 1;
  }

  return {
    symA,
    symB,
    sector,
    priceA: slice[n - 1].a,
    priceB: slice[n - 1].b,
    n,
    corr,
    beta,
    zScore,
    halfLifeMin,
    leadLag,
    cpProb,
    breakRisk,
    signalType,
    signalText,
    tradeNote,
    priority,
  };
}

export function computeBasketDispersion(symbolBarMap, focusSymbol = '') {
  const entries = [];
  for (const [sym, bars] of Object.entries(symbolBarMap)) {
    if (!bars || bars.length < 15) continue;
    const last = bars[bars.length - 1];
    const prev60 = bars[Math.max(0, bars.length - 13)]; // ~60m ago
    const ret60Pct = ((last.close / prev60.close) - 1) * 100;

    // 78-bar VWAP stretch
    const win = bars.slice(-78);
    let tpv = 0;
    let volSum = 0;
    for (const b of win) {
      const v = b.volume > 0 ? b.volume : 1;
      tpv += ((b.high + b.low + b.close) / 3) * v;
      volSum += v;
    }
    const vwap = volSum > 0 ? tpv / volSum : last.close;
    const vwapStretchPct = ((last.close - vwap) / vwap) * 100;

    entries.push({ sym, price: last.close, ret60Pct, vwapStretchPct });
  }

  if (entries.length < 2) return null;
  entries.sort((a, b) => a.ret60Pct - b.ret60Pct);
  const laggard = entries[0];
  const leader = entries[entries.length - 1];
  const spreadPct = leader.ret60Pct - laggard.ret60Pct;

  const focusSym = (focusSymbol || '').trim().toUpperCase();
  const focusEntry = entries.find((e) => e.sym === focusSym) || null;
  const peersOnly = entries.filter((e) => e.sym !== focusSym);
  const peerAvgRet60Pct = peersOnly.length
    ? peersOnly.reduce((s, e) => s + e.ret60Pct, 0) / peersOnly.length
    : 0;
  // Rank 1 = strongest (leader), Rank N = weakest (laggard)
  const focusRank = focusEntry
    ? entries.length - entries.findIndex((e) => e.sym === focusSym)
    : null;

  return {
    focusSym,
    focusEntry,
    focusRank,
    peerAvgRet60Pct,
    relToPeersPct: focusEntry ? focusEntry.ret60Pct - peerAvgRet60Pct : 0,
    laggard,
    leader,
    spreadPct,
    count: entries.length,
  };
}

export async function runStatArbScan(activeTicker, userTickers = [], customProxy = '', forceRefresh = false) {
  const focusSym = (typeof activeTicker === 'string' ? activeTicker : '').trim().toUpperCase();
  const proxyStr = typeof customProxy === 'string' ? customProxy : '';
  const pairDefs = getPairsForTicker(focusSym, Array.isArray(userTickers) ? userTickers : []);
  const uniqueSymbols = [...new Set(pairDefs.flatMap((p) => [p.a, p.b]))];
  const fetched = await Promise.all(
    uniqueSymbols.map(async (sym) => {
      try {
        const data = await fetchCachedBars(sym, proxyStr, forceRefresh);
        return [sym, data.bars];
      } catch {
        return [sym, null];
      }
    })
  );

  const symbolBarMap = Object.fromEntries(fetched.filter(([, bars]) => bars && bars.length >= 30));

  const pairs = [];
  for (const def of pairDefs) {
    const res = analyzePair(def.a, def.b, symbolBarMap[def.a], symbolBarMap[def.b], def.sector);
    if (res) pairs.push(res);
  }

  // Sort by actionable priority first, then |zScore| descending
  pairs.sort((x, y) => y.priority - x.priority || Math.abs(y.zScore) - Math.abs(x.zScore));

  // Peer basket dispersion centered on the active stock
  const dispersion = computeBasketDispersion(symbolBarMap, focusSym);

  return {
    activeTicker: focusSym,
    pairs,
    dispersion,
    scannedAt: Date.now(),
    symbolCount: Object.keys(symbolBarMap).length,
  };
}
