/**
 * Intraday Calibration, Seasonality & High-Frequency Microstructure Module:
 *  1. TimeOfDayProfile: Strictly causal 5-day ET 5-minute slot baseline for
 *     volume & volatility + intraday session-phase regime (OPEN / MIDDAY / CLOSE).
 *  2. extractMicrostructure1m: Strictly causal 1-minute OHLCV feature extractor
 *     (1m VWAP slope, volume acceleration, short-horizon exhaustion, realized vol)
 *     feeding +1m and +5m forecasts.
 *  3. AdaptiveConformalCalibrator: Online Adaptive Conformal Inference (ACI)
 *     for calibrated 80% P10-P90 intervals + Online Logit Temperature Scaling
 *     for probUp (Brier Skill optimization), with full export/import for IndexedDB.
 */

import { Z_90 } from './quantmath.js?v=20261216a';

const etFmt = typeof Intl !== 'undefined'
  ? new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  : null;

export function getEasternSlotInfo(tsMs) {
  const d = new Date(tsMs);
  let y = d.getUTCFullYear();
  let m = String(d.getUTCMonth() + 1).padStart(2, '0');
  let day = String(d.getUTCDate()).padStart(2, '0');
  let hh = d.getUTCHours();
  let mm = d.getUTCMinutes();

  if (etFmt) {
    const parts = etFmt.formatToParts(d);
    for (const p of parts) {
      if (p.type === 'year') y = p.value;
      else if (p.type === 'month') m = p.value;
      else if (p.type === 'day') day = p.value;
      else if (p.type === 'hour') hh = Number(p.value) % 24;
      else if (p.type === 'minute') mm = Number(p.value);
    }
  } else {
    hh = (hh + 19) % 24; // EST fallback
  }

  const mins = hh * 60 + mm;
  const slotMin = Math.floor(mins / 5) * 5;
  const slotKey = `${String(Math.floor(slotMin / 60)).padStart(2, '0')}:${String(slotMin % 60).padStart(2, '0')}`;
  const dayKey = `${y}-${m}-${day}`;

  let phase = 'EXTENDED';
  let momentumMult = 1.0;
  let reversionMult = 1.0;

  if (mins >= 570 && mins < 615) {
    // 09:30 - 10:15 ET: Open auction & gap digestion (high vol, breakout continuation)
    phase = 'OPEN';
    momentumMult = 1.24;
    reversionMult = 0.78;
  } else if (mins >= 615 && mins < 690) {
    // 10:15 - 11:30 ET: Morning discovery
    phase = 'MORNING';
    momentumMult = 1.06;
    reversionMult = 0.96;
  } else if (mins >= 690 && mins < 840) {
    // 11:30 - 14:00 ET: Midday chop / VWAP mean reversion
    phase = 'MIDDAY';
    momentumMult = 0.80;
    reversionMult = 1.22;
  } else if (mins >= 840 && mins < 930) {
    // 14:00 - 15:30 ET: Afternoon institutional positioning
    phase = 'AFTERNOON';
    momentumMult = 1.04;
    reversionMult = 0.98;
  } else if (mins >= 930 && mins <= 960) {
    // 15:30 - 16:00 ET: MOC / Closing imbalance
    phase = 'CLOSE';
    momentumMult = 1.20;
    reversionMult = 0.84;
  } else {
    phase = mins < 570 ? 'PRE-MKT' : 'AFTER-HRS';
    momentumMult = 0.92;
    reversionMult = 0.95;
  }

  return { dayKey, slotKey, mins, phase, momentumMult, reversionMult };
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

/**
 * Strictly causal Time-of-Day seasonality normalizer.
 * Compares the current bar's volume & absolute return ONLY against strictly prior
 * trading days at the same 5-minute ET clock slot (plus +/- 1 adjacent slot fallback).
 */
export class TimeOfDayProfile {
  constructor() {
    this.reset();
  }

  reset() {
    this.slotVols = new Map(); // slotKey -> Array<{ dayKey, val }>
    this.slotAbsRets = new Map(); // slotKey -> Array<{ dayKey, val }>
    this.latest = {
      slotKey: '10:00',
      phase: 'MORNING',
      relVolTod: 1.0,
      volRatioTod: 1.0,
      momentumMult: 1.0,
      reversionMult: 1.0,
      priorDaysCount: 0,
    };
  }

  update(bar, absLogRet = null) {
    if (!bar?.time) return this.latest;
    const info = getEasternSlotInfo(bar.time);
    const vol = Number.isFinite(bar.volume) ? bar.volume : 0;
    const absR = Number.isFinite(absLogRet) ? Math.abs(absLogRet) : null;

    // Query strictly prior days BEFORE recording current bar
    const priorVolEntries = (this.slotVols.get(info.slotKey) || []).filter(
      (e) => e.dayKey !== info.dayKey && e.val > 0
    );
    const priorRetEntries = (this.slotAbsRets.get(info.slotKey) || []).filter(
      (e) => e.dayKey !== info.dayKey && e.val > 0
    );

    let relVolTod = 1.0;
    if (vol > 0 && priorVolEntries.length >= 1) {
      const baseVol = median(priorVolEntries.map((e) => e.val));
      if (baseVol > 0) {
        relVolTod = Math.max(0.25, Math.min(4.0, vol / baseVol));
      }
    }

    let volRatioTod = 1.0;
    if (absR !== null && priorRetEntries.length >= 1) {
      const baseRet = median(priorRetEntries.map((e) => e.val));
      if (baseRet > 1e-6) {
        volRatioTod = Math.max(0.35, Math.min(3.5, absR / baseRet));
      }
    }

    // Store current bar for future days
    if (vol > 0) {
      const arr = this.slotVols.get(info.slotKey) || [];
      arr.push({ dayKey: info.dayKey, val: vol });
      if (arr.length > 10) arr.shift();
      this.slotVols.set(info.slotKey, arr);
    }
    if (absR !== null && absR > 0) {
      const arr = this.slotAbsRets.get(info.slotKey) || [];
      arr.push({ dayKey: info.dayKey, val: absR });
      if (arr.length > 10) arr.shift();
      this.slotAbsRets.set(info.slotKey, arr);
    }

    this.latest = {
      slotKey: info.slotKey,
      phase: info.phase,
      relVolTod,
      volRatioTod,
      momentumMult: info.momentumMult,
      reversionMult: info.reversionMult,
      priorDaysCount: priorVolEntries.length,
    };
    return this.latest;
  }
}

/**
 * Strictly causal 1-minute microstructure extractor.
 * Consumes ONLY 1-minute bars with bar.time <= asOfTimeMs.
 * Outputs short-horizon micro-flow, VWAP slope, volume acceleration, and exhaustion
 * specifically targeted at +1m and +5m forecast refinement.
 */
export function extractMicrostructure1m(oneMinBars, asOfTimeMs) {
  const empty = {
    ready: false,
    count: 0,
    vwap1m: null,
    vwapSlopePct: 0,
    volAccel: 1.0,
    microFlow: 0,
    exhaustion: 0,
    realizedVol1m: 0,
    signal1mLogRet: 0,
    signal5mLogRet: 0,
  };
  if (!Array.isArray(oneMinBars) || oneMinBars.length < 8) return empty;

  // Binary search for last bar with time <= asOfTimeMs (strictly causal)
  let lo = 0;
  let hi = oneMinBars.length - 1;
  let endIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (oneMinBars[mid].time <= asOfTimeMs) {
      endIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (endIdx < 7) return empty;

  const startIdx = Math.max(0, endIdx - 29); // last up to 30 1-minute bars
  const win = oneMinBars.slice(startIdx, endIdx + 1);
  const last = win[win.length - 1];
  // Require reasonably fresh 1m bars (within 20 minutes of asOfTimeMs)
  if (asOfTimeMs - last.time > 20 * 60_000) return empty;

  // 1. 1-minute rolling VWAP & 5-minute VWAP slope
  let tpvSum = 0;
  let volSum = 0;
  const vwapSeries = [];
  for (const b of win) {
    const tp = ((b.high ?? b.close) + (b.low ?? b.close) + b.close) / 3;
    const v = b.volume > 0 ? b.volume : 1;
    tpvSum += tp * v;
    volSum += v;
    vwapSeries.push(tpvSum / volSum);
  }
  const vwap1m = vwapSeries[vwapSeries.length - 1];
  const vwap5Ago = vwapSeries[Math.max(0, vwapSeries.length - 6)];
  const vwapSlopePct = vwap5Ago > 0 ? ((vwap1m / vwap5Ago) - 1) * 100 : 0;

  // 2. 1-minute volume acceleration (last 3 mins vs prior 12 mins)
  const recent3Vols = win.slice(-3).map((b) => b.volume || 0);
  const priorVols = win.slice(Math.max(0, win.length - 15), -3).map((b) => b.volume || 0).filter((v) => v > 0);
  const avgRecent3 = recent3Vols.reduce((a, b) => a + b, 0) / Math.max(1, recent3Vols.length);
  const avgPrior = priorVols.length >= 3
    ? priorVols.reduce((a, b) => a + b, 0) / priorVols.length
    : 0;
  const volAccel = avgPrior > 0 && avgRecent3 > 0
    ? Math.max(0.35, Math.min(3.5, avgRecent3 / avgPrior))
    : 1.0;

  // 3. 1-minute bar returns, realized vol & micro-flow CLV (last 5 mins)
  const rets = [];
  for (let i = 1; i < win.length; i++) {
    if (win[i].close > 0 && win[i - 1].close > 0) {
      rets.push(Math.log(win[i].close / win[i - 1].close));
    }
  }
  const meanR = rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length);
  const varR = rets.reduce((s, r) => s + (r - meanR) ** 2, 0) / Math.max(1, rets.length - 1);
  const realizedVol1m = Math.sqrt(Math.max(varR, 1e-10));

  let clvNum = 0;
  let clvDen = 0;
  const tail5 = win.slice(-5);
  for (let i = 0; i < tail5.length; i++) {
    const b = tail5[i];
    const rng = (b.high ?? b.close) - (b.low ?? b.close);
    let clv = 0;
    if (rng > 1e-6) clv = ((b.close - b.low) - (b.high - b.close)) / rng;
    else if (b.open != null && Math.abs(b.close - b.open) > 1e-6) clv = b.close > b.open ? 0.5 : -0.5;
    const recencyW = (i + 1) * (b.volume > 0 ? Math.sqrt(b.volume) : 1);
    clvNum += clv * recencyW;
    clvDen += recencyW;
  }
  const microFlow = clvDen > 0 ? Math.max(-1, Math.min(1, clvNum / clvDen)) : 0;

  // 4. Short-horizon exhaustion (3-min cumulative return z-score; reverts when > 2σ)
  const ret3m = win.length >= 4 && win[win.length - 4].close > 0
    ? Math.log(last.close / win[win.length - 4].close)
    : 0;
  const z3m = realizedVol1m > 1e-6 ? ret3m / (realizedVol1m * Math.sqrt(3)) : 0;
  const exhaustion = Math.abs(z3m) > 1.65 ? -Math.sign(z3m) * Math.min(1.0, (Math.abs(z3m) - 1.5) * 0.45) : 0;

  // Composite bounded micro-adjustment (capped at +/- 0.65 * 1m realized vol)
  const raw1m =
    realizedVol1m * (0.34 * microFlow * Math.min(1.4, Math.sqrt(volAccel)) + 0.28 * exhaustion) +
    (vwapSlopePct / 100) * 0.14;
  const cap1m = Math.max(realizedVol1m * 0.75, 0.0005);
  const signal1mLogRet = Math.max(-cap1m, Math.min(cap1m, raw1m));
  const signal5mLogRet = Math.max(-cap1m * 1.4, Math.min(cap1m * 1.4, signal1mLogRet * 1.45));

  return {
    ready: true,
    count: win.length,
    vwap1m,
    vwapSlopePct,
    volAccel,
    microFlow,
    exhaustion,
    realizedVol1m,
    signal1mLogRet,
    signal5mLogRet,
  };
}

/**
 * Online Adaptive Conformal Inference (ACI) + Logit Temperature Scaling.
 *  - Tracks empirical coverage of P10..P90 intervals (target = 80%) per horizon,
 *    updating `quantileScale` causally on every scored Ensemble call.
 *  - Tracks Brier/log-loss calibration of `probUp`, updating logit `temperature`
 *    via online gradient descent so overconfident probabilities soften automatically.
 */
export class AdaptiveConformalCalibrator {
  constructor(horizonKeys = ['1m', '5m', '15m', '30m', '60m'], { targetCoverage = 0.80, gamma = 0.04, tempLr = 0.05 } = {}) {
    this.horizonKeys = horizonKeys;
    this.targetCoverage = targetCoverage;
    this.gamma = gamma;
    this.tempLr = tempLr;
    this.reset();
  }

  reset() {
    this.state = {};
    for (const h of this.horizonKeys) {
      this.state[h] = {
        alpha: 1 - this.targetCoverage, // nominal miscoverage (0.20)
        quantileScale: 1.0,             // multiplier on sigmaK for P10/P90
        temperature: 1.0,               // logit temperature (>1 softens overconfidence)
        covered: 0,
        total: 0,
        ewmaCoverage: this.targetCoverage,
      };
    }
  }

  _ensure(h) {
    if (!this.state[h]) {
      this.state[h] = {
        alpha: 1 - this.targetCoverage,
        quantileScale: 1.0,
        temperature: 1.0,
        covered: 0,
        total: 0,
        ewmaCoverage: this.targetCoverage,
      };
    }
    return this.state[h];
  }

  /**
   * Causally observe one scored Ensemble prediction.
   */
  observe(horizonKey, { originPrice, actualPrice, p10Price, p90Price, probUp, isFlat = false }) {
    if (!(originPrice > 0) || !(actualPrice > 0)) return;
    const st = this._ensure(horizonKey);

    if (Number.isFinite(p10Price) && Number.isFinite(p90Price)) {
      const inBand = actualPrice >= Math.min(p10Price, p90Price) && actualPrice <= Math.max(p10Price, p90Price);
      const err = inBand ? 0 : 1; // miscoverage indicator
      st.total += 1;
      if (inBand) st.covered += 1;
      st.ewmaCoverage = 0.92 * st.ewmaCoverage + 0.08 * (inBand ? 1 : 0);

      // Gibbs & Candes (2021) Adaptive Conformal Inference update:
      // alpha_{t+1} = alpha_t + gamma * (targetMiscov - err_t)
      const targetMiscov = 1 - this.targetCoverage;
      st.alpha = Math.max(0.03, Math.min(0.45, st.alpha + this.gamma * (targetMiscov - err)));

      // Map updated alpha to smooth Gaussian quantile ratio vs Z_90 (1.28155)
      // Lower alpha -> wider interval (>1.0); higher alpha -> tighter interval (<1.0)
      const ratio = Math.sqrt(Math.max(0.25, Math.log(2 / st.alpha) / Math.log(2 / targetMiscov)));
      st.quantileScale = Math.max(0.65, Math.min(2.25, 0.70 * st.quantileScale + 0.30 * ratio));
    }

    // Online logit temperature calibration for probUp (skip flat ticks)
    if (!isFlat && Number.isFinite(probUp) && probUp > 0.02 && probUp < 0.98) {
      const y = actualPrice > originPrice ? 1 : 0;
      const pRaw = Math.max(0.03, Math.min(0.97, probUp));
      const logit = Math.log(pRaw / (1 - pRaw));
      const scaledLogit = logit / st.temperature;
      const pCal = 1 / (1 + Math.exp(-scaledLogit));
      // d(NLL)/d(temp) = (y - pCal) * logit / temp^2
      const grad = ((y - pCal) * logit) / (st.temperature * st.temperature);
      st.temperature = Math.max(0.55, Math.min(2.8, st.temperature - this.tempLr * grad));
    }
  }

  /**
   * Apply current learned conformal quantile scale & temperature scaling to a forecast item.
   */
  calibrateForecastItem(horizonKey, currentPrice, item) {
    if (!item || !(currentPrice > 0)) return item;
    const st = this._ensure(horizonKey);
    const logRet = Math.log(Math.max(item.price, 1e-6) / currentPrice);
    const baseSigma = Number.isFinite(item.sigmaK) && item.sigmaK > 0 ? item.sigmaK : 0.002;
    const calSigma = baseSigma * st.quantileScale;

    const pRaw = Math.max(0.02, Math.min(0.98, item.probUp ?? 0.5));
    const logit = Math.log(pRaw / (1 - pRaw));
    const calProbUp = 1 / (1 + Math.exp(-logit / st.temperature));

    return {
      ...item,
      sigmaK: calSigma,
      p10: currentPrice * Math.exp(logRet - Z_90 * calSigma),
      p50: item.price,
      p90: currentPrice * Math.exp(logRet + Z_90 * calSigma),
      probUp: Math.max(0.03, Math.min(0.97, calProbUp)),
      conformalScale: st.quantileScale,
      tempScale: st.temperature,
    };
  }

  getSummary() {
    let cov = 0;
    let tot = 0;
    let avgScale = 0;
    let avgTemp = 0;
    const keys = Object.keys(this.state);
    for (const k of keys) {
      const s = this.state[k];
      cov += s.covered;
      tot += s.total;
      avgScale += s.quantileScale;
      avgTemp += s.temperature;
    }
    const n = Math.max(1, keys.length);
    return {
      empiricalCoveragePct: tot > 0 ? (cov / tot) * 100 : this.targetCoverage * 100,
      samples: tot,
      avgQuantileScale: avgScale / n,
      avgTemperature: avgTemp / n,
      byHorizon: this.state,
    };
  }

  exportState() {
    return JSON.parse(JSON.stringify(this.state));
  }

  importState(saved) {
    if (!saved || typeof saved !== 'object') return;
    for (const h of Object.keys(saved)) {
      const s = saved[h];
      if (!s || typeof s !== 'object') continue;
      this.state[h] = {
        alpha: Number.isFinite(s.alpha) ? Math.max(0.03, Math.min(0.45, s.alpha)) : 0.2,
        quantileScale: Number.isFinite(s.quantileScale) ? Math.max(0.65, Math.min(2.25, s.quantileScale)) : 1.0,
        temperature: Number.isFinite(s.temperature) ? Math.max(0.55, Math.min(2.8, s.temperature)) : 1.0,
        covered: Number.isFinite(s.covered) ? s.covered : 0,
        total: Number.isFinite(s.total) ? s.total : 0,
        ewmaCoverage: Number.isFinite(s.ewmaCoverage) ? s.ewmaCoverage : this.targetCoverage,
      };
    }
  }
}
