/**
 * Companion intraday forecasting models with Volume, Order-Flow, and Quant Math
 * (adapted from 51bodila/quant-trading-math Levels 5, 8, and 10):
 * 1. OrderFlowModel: CLV + Relative Volume + CMF + Rolling Intraday VWAP
 * 2. OUGarchModel (Level 5): Ornstein-Uhlenbeck Half-Life + GARCH(1,1) Vol
 * 3. RegimeHMMModel (Level 10): 2-State Causal Gaussian Hidden Markov Model
 * 4. EMATrendModel: EMA momentum confirmed by relative volume + BOCPD vol scaling
 * 5. AR1MeanReversionModel: captures 5-min bid-ask bounce & reversion
 * 6. AdaptiveEnsembleWeighter + buildEnsembleForecast: online Hedge blend
 */

import {
  autocorrelation,
  fitOrnsteinUhlenbeck,
  garchNextVariance,
  garchLongRunVariance,
  garchForecast,
  fitGaussianHmm2State,
  hmmFilterStep,
  Z_90,
  calibratedProbUp,
} from './quantmath.js?v=20261216a';

export const TRADE_DEADZONE_PCT = 0.05; // 5 bps (0.05%) round-trip spread/slippage deadzone

const SECTOR_ETF_MAP = {
  TSLA: 'XLY',
  AMZN: 'XLY',
  HD: 'XLY',
  MCD: 'XLY',
  NKE: 'XLY',
  META: 'XLC',
  GOOGL: 'XLC',
  GOOG: 'XLC',
  NFLX: 'XLC',
  DIS: 'XLC',
  SNAP: 'XLC',
  NVDA: 'SMH',
  AMD: 'SMH',
  AVGO: 'SMH',
  TSM: 'SMH',
  INTC: 'SMH',
  MU: 'SMH',
  QCOM: 'SMH',
  MSFT: 'IGV',
  ORCL: 'IGV',
  CRM: 'IGV',
  PLTR: 'IGV',
  ADBE: 'IGV',
  NOW: 'IGV',
  PANW: 'IGV',
  AAPL: 'XLK',
  IBM: 'XLK',
  CSCO: 'XLK',
  JPM: 'XLF',
  BAC: 'XLF',
  GS: 'XLF',
  MS: 'XLF',
  V: 'XLF',
  MA: 'XLF',
  COIN: 'XLF',
  UNH: 'XLV',
  LLY: 'XLV',
  JNJ: 'XLV',
  PFE: 'XLV',
  XOM: 'XLE',
  CVX: 'XLE',
};

export function getSectorEtfForTicker(ticker) {
  const sym = (ticker || '').trim().toUpperCase();
  if (sym === 'QQQ' || sym === 'SPY' || sym === 'IWM') return 'XLK';
  return SECTOR_ETF_MAP[sym] || 'XLK';
}

export class OrderFlowModel {
  constructor({ cmfWindow = 12, vwapWindow = 78, volBaselineWindow = 24 } = {}) {
    this.cmfWindow = cmfWindow;
    this.vwapWindow = vwapWindow;
    this.volBaselineWindow = volBaselineWindow;
    this.reset();
  }

  reset() {
    this.volHistory = [];
    this.cmfQueue = []; // { mfv, vol }
    this.vwapQueue = []; // { tpv, vol }
    this.latest = {
      clv: 0,
      relVol: 1.0,
      cmf: 0,
      vwap: 0,
      vwapDist: 0,
      pressure: 0, // [-1, 1] composite order-flow score
    };
  }

  /**
   * Strictly causal update using the bar's OHLCV data, optional Time-of-Day
   * relative volume baseline (todRelVol), and optional live Level-1 OFI [-1, 1].
   */
  update(bar, todRelVol = null, liveOfi = null) {
    const { open, high, low, close, volume = 0 } = bar;
    const range = high - low;
    // Close Location Value in [-1, +1]; falls back to close-open sign if flat bar
    let clv = 0;
    if (range > 1e-6) {
      clv = ((close - low) - (high - close)) / range;
    } else if (Math.abs(close - open) > 1e-6) {
      clv = close > open ? 0.5 : -0.5;
    }
    clv = Math.max(-1, Math.min(1, clv));

    // Causal relative volume compared to recent non-zero bars
    const nonZeroPrior = this.volHistory.filter((v) => v > 0);
    let rawRelVol = 1.0;
    if (volume > 0 && nonZeroPrior.length >= 3) {
      const avgVol = nonZeroPrior.reduce((a, b) => a + b, 0) / nonZeroPrior.length;
      if (avgVol > 0) {
        rawRelVol = Math.max(0.25, Math.min(4.0, volume / avgVol));
      }
    }
    // Blend with Time-of-Day seasonality baseline when available to avoid 9:35 AM false spikes
    const relVol =
      Number.isFinite(todRelVol) && todRelVol > 0
        ? Math.max(0.25, Math.min(4.0, 0.65 * todRelVol + 0.35 * rawRelVol))
        : rawRelVol;
    this.volHistory.push(volume);
    if (this.volHistory.length > this.volBaselineWindow) {
      this.volHistory.shift();
    }

    // Chaikin Money Flow (volume-weighted buying/selling pressure over cmfWindow)
    const effVol = volume > 0 ? volume : 1;
    this.cmfQueue.push({ mfv: clv * effVol, vol: effVol });
    if (this.cmfQueue.length > this.cmfWindow) {
      this.cmfQueue.shift();
    }
    const sumMfv = this.cmfQueue.reduce((s, item) => s + item.mfv, 0);
    const sumVolCmf = this.cmfQueue.reduce((s, item) => s + item.vol, 0);
    const cmf = sumVolCmf > 0 ? Math.max(-1, Math.min(1, sumMfv / sumVolCmf)) : 0;

    // Rolling VWAP over vwapWindow bars
    const typicalPrice = (high + low + close) / 3;
    this.vwapQueue.push({ tpv: typicalPrice * effVol, vol: effVol });
    if (this.vwapQueue.length > this.vwapWindow) {
      this.vwapQueue.shift();
    }
    const sumTpv = this.vwapQueue.reduce((s, item) => s + item.tpv, 0);
    const sumVolVwap = this.vwapQueue.reduce((s, item) => s + item.vol, 0);
    const vwap = sumVolVwap > 0 ? sumTpv / sumVolVwap : close;
    const vwapDist = vwap > 0 ? (close - vwap) / vwap : 0;

    // Composite signed order-flow pressure in [-1, 1] (blend real Level-1 OFI when connected)
    const barImpulse = clv * Math.min(1.6, Math.sqrt(relVol));
    const ohlcvPressure = Math.max(-1, Math.min(1, 0.58 * cmf + 0.42 * barImpulse));
    const pressure = Number.isFinite(liveOfi)
      ? Math.max(-1, Math.min(1, 0.60 * ohlcvPressure + 0.40 * Math.max(-1, Math.min(1, liveOfi))))
      : ohlcvPressure;

    this.latest = {
      clv,
      relVol,
      rawRelVol,
      cmf,
      vwap,
      vwapDist,
      pressure,
    };
    return this.latest;
  }

  /**
   * Forecast multi-step price using:
   *  - Short-term order-flow continuation (buying/selling pressure decays quickly)
   *  - Medium-term VWAP gravity (stretched moves revert slightly toward VWAP)
   */
  forecast(currentPrice, horizons = [1, 3, 6, 12], predStd = 0.002) {
    const out = {};
    const { pressure, vwapDist, relVol } = this.latest;
    const safeStd = Math.max(predStd, 1e-5);
    const flowDecay = 0.78;

    for (const item of horizons) {
      const key = typeof item === 'object' ? item.key : item;
      const k = Math.max(0.2, typeof item === 'object' ? item.steps : item);

      // Short-term order-flow continuation (strongest at +1m..+15m, fades by +60m)
      const flowCum = (1 - Math.pow(flowDecay, k)) / (1 - flowDecay);
      const flowDrift = pressure * safeStd * 0.16 * flowCum;

      // Gentle VWAP reversion pull when price stretches far from VWAP without volume support
      const volExhaustion = relVol < 1.0 ? 1.15 : 0.75;
      const reversionFrac = Math.min(0.45, 0.045 * k) * volExhaustion;
      const vwapPull = -vwapDist * reversionFrac;

      // Bound total projection to keep forecasts well-behaved
      const maxMove = safeStd * Math.sqrt(k) * 1.4;
      const logRetK = Math.max(-maxMove, Math.min(maxMove, flowDrift + vwapPull));

      out[key] = {
        key,
        steps: k,
        minutes: Math.round(k * 5),
        label: typeof item === 'object' && item.label ? item.label : `+${Math.round(k * 5)}m`,
        price: currentPrice * Math.exp(logRetK),
        direction: logRetK >= 0 ? 'UP' : 'DOWN',
        expectedPct: (Math.exp(logRetK) - 1) * 100,
      };
    }
    return out;
  }
}

export class EMATrendModel {
  constructor(fastPeriod = 6, slowPeriod = 20) {
    this.fastK = 2 / (fastPeriod + 1);
    this.slowK = 2 / (slowPeriod + 1);
    this.fastEma = null;
    this.slowEma = null;
    this.prevSlope = 0;
    this.volConfirm = 1.0;
  }

  reset() {
    this.fastEma = null;
    this.slowEma = null;
    this.prevSlope = 0;
    this.volConfirm = 1.0;
  }

  update(price, relVol = 1.0) {
    if (this.fastEma === null) {
      this.fastEma = price;
      this.slowEma = price;
      return;
    }
    const prevFast = this.fastEma;
    this.fastEma = price * this.fastK + this.fastEma * (1 - this.fastK);
    this.slowEma = price * this.slowK + this.slowEma * (1 - this.slowK);
    const spread = (this.fastEma - this.slowEma) / Math.max(this.slowEma, 1e-6);
    const slope = (this.fastEma - prevFast) / Math.max(prevFast, 1e-6);
    this.prevSlope = 0.6 * slope + 0.4 * (spread * 0.15);
    // Smooth volume confirmation factor in [0.72, 1.32]
    const clampedVol = Math.max(0.25, Math.min(4.0, relVol || 1.0));
    const targetConfirm = 0.72 + 0.28 * Math.min(2.1, Math.sqrt(clampedVol));
    this.volConfirm = 0.65 * this.volConfirm + 0.35 * targetConfirm;
  }

  forecast(currentPrice, horizons = [1, 3, 6, 12], volScale = 1.0, useVolumeConfirm = true) {
    const out = {};
    const decay = 0.88;
    const vBoost = useVolumeConfirm ? this.volConfirm : 1.0;
    for (const item of horizons) {
      const key = typeof item === 'object' ? item.key : item;
      const k = Math.max(0.2, typeof item === 'object' ? item.steps : item);
      const cumFactor = (1 - Math.pow(decay, k)) / (1 - decay);
      const logRetK = this.prevSlope * cumFactor * Math.min(1.25, Math.max(0.4, volScale)) * vBoost;
      out[key] = {
        key,
        steps: k,
        minutes: Math.round(k * 5),
        label: typeof item === 'object' && item.label ? item.label : `+${Math.round(k * 5)}m`,
        price: currentPrice * Math.exp(logRetK),
        direction: logRetK >= 0 ? 'UP' : 'DOWN',
        expectedPct: (Math.exp(logRetK) - 1) * 100,
      };
    }
    return out;
  }
}

export class AR1MeanReversionModel {
  constructor(windowSize = 60) {
    this.windowSize = windowSize;
    this.returns = [];
    this.phi = -0.05;
    this.mu = 0;
  }

  reset() {
    this.returns = [];
    this.phi = -0.05;
    this.mu = 0;
  }

  update(logRet) {
    this.returns.push(logRet);
    if (this.returns.length > this.windowSize) {
      this.returns.shift();
    }
    if (this.returns.length >= 15) {
      const n = this.returns.length;
      const mean = this.returns.reduce((a, b) => a + b, 0) / n;
      let num = 0;
      let den = 0;
      for (let i = 1; i < n; i++) {
        num += (this.returns[i] - mean) * (this.returns[i - 1] - mean);
        den += (this.returns[i - 1] - mean) ** 2;
      }
      const rawPhi = den > 1e-12 ? num / den : 0;
      this.phi = Math.max(-0.45, Math.min(0.45, rawPhi));
      this.mu = mean;
    }
  }

  forecast(currentPrice, horizons = [1, 3, 6, 12]) {
    const out = {};
    const lastRet = this.returns.length ? this.returns[this.returns.length - 1] : 0;
    for (const item of horizons) {
      const key = typeof item === 'object' ? item.key : item;
      const k = Math.max(0.2, typeof item === 'object' ? item.steps : item);
      let cumRet = 0;
      if (k < 1) {
        const r1 = this.mu + this.phi * (lastRet - this.mu);
        cumRet = r1 * k;
      } else {
        let rPrev = lastRet;
        const nSteps = Math.round(k);
        for (let s = 1; s <= nSteps; s++) {
          const rNext = this.mu + this.phi * (rPrev - this.mu);
          cumRet += rNext;
          rPrev = rNext;
        }
      }
      out[key] = {
        key,
        steps: k,
        minutes: Math.round(k * 5),
        label: typeof item === 'object' && item.label ? item.label : `+${Math.round(k * 5)}m`,
        price: currentPrice * Math.exp(cumRet),
        direction: cumRet >= 0 ? 'UP' : 'DOWN',
        expectedPct: (Math.exp(cumRet) - 1) * 100,
      };
    }
    return out;
  }
}

export function evaluateDirectionalOutcome(originPrice, predPrice, actualPrice) {
  const safeOrigin = Math.max(originPrice, 1e-6);
  const predRet = (predPrice - safeOrigin) / safeOrigin;
  const actualRet = (actualPrice - safeOrigin) / safeOrigin;
  const isPredFlat =
    Math.abs(predPrice - originPrice) < 0.005 ||
    Math.round(predPrice * 100) === Math.round(originPrice * 100); // displays as same cent as Entry
  const dir = isPredFlat ? 0 : predPrice > originPrice ? 1 : -1;
  const directionalEdge = dir * actualRet;
  const absErr = Math.abs(actualRet - predRet);

  // If price did not move at all (within float32 sub-penny noise), mark as FLAT/PUSH
  const isFlat = Math.abs(actualPrice - originPrice) < 1e-4;

  let outcomeType = 'wrong';
  let lossMult = 2.5;
  let correct = false;

  if (isPredFlat) {
    outcomeType = 'hold';
    lossMult = 1.0;
    correct = null; // neutral no-trade call when Predicted == Entry (sub-penny)
  } else if (isFlat) {
    outcomeType = 'flat';
    lossMult = 1.0;
    correct = null; // neutral push — neither win nor loss
  } else if (directionalEdge > 0 && directionalEdge >= Math.abs(predRet)) {
    outcomeType = 'overshoot';
    lossMult = 0.2;
    correct = true;
  } else if (directionalEdge > 0) {
    outcomeType = 'shortfall';
    lossMult = 1.0;
    correct = true;
  } else {
    outcomeType = 'wrong';
    lossMult = 2.5;
    correct = false;
  }

  return {
    dir,
    side: isPredFlat ? 'HOLD' : dir > 0 ? 'LONG' : 'SHORT',
    predRet,
    actualRet,
    diffDollar: actualPrice - predPrice,
    diffPct: ((actualPrice - predPrice) / Math.max(predPrice, 1e-6)) * 100,
    directionalEdgePct: directionalEdge * 100,
    absErrPct: absErr * 100,
    asymLossPct: absErr * lossMult * 100,
    outcomeType, // 'overshoot' | 'shortfall' | 'flat' | 'hold' | 'wrong'
    correct, // true | false | null (flat/hold push)
  };
}

/**
 * Strictly causal Online Hedge / Exponential-Weights Ensemble Updater.
 * Dynamically re-weights base models using rolling Asymmetric Directional Loss
 * (heavily penalizing wrong-way calls, lightly penalizing favorable overshoots).
 */
export class OUGarchModel {
  constructor({ windowSize = 60, alpha = 0.09, beta = 0.86 } = {}) {
    this.windowSize = windowSize;
    this.alpha = alpha;
    this.beta = beta;
    this.reset();
  }

  reset() {
    this.logPrices = [];
    this.returns = [];
    this.omega = 1e-6 * (1 - this.alpha - this.beta);
    this.condVar = 1e-6;
    this.prevRet = 0;
    this.ou = { lambda: 0, intercept: 0, equilibrium: 0, halfLife: Infinity, r2: 0 };
    this.rho1 = 0;
  }

  calibrateVariance(initReturns) {
    if (!initReturns || initReturns.length < 5) return;
    const n = initReturns.length;
    const mean = initReturns.reduce((a, b) => a + b, 0) / n;
    const v = initReturns.reduce((s, r) => s + (r - mean) ** 2, 0) / Math.max(1, n - 1);
    const safeVar = Math.max(v, 1e-9);
    this.omega = safeVar * (1 - this.alpha - this.beta);
    this.condVar = safeVar;
  }

  update(price, logRet = null) {
    if (price > 0) {
      this.logPrices.push(Math.log(price));
      if (this.logPrices.length > this.windowSize) {
        this.logPrices.shift();
      }
    }
    if (logRet !== null && Number.isFinite(logRet)) {
      this.condVar = Math.max(
        1e-10,
        garchNextVariance(this.omega, this.alpha, this.beta, this.prevRet, this.condVar)
      );
      this.prevRet = logRet;
      this.returns.push(logRet);
      if (this.returns.length > this.windowSize) {
        this.returns.shift();
      }
    }
    if (this.logPrices.length >= 16) {
      this.ou = fitOrnsteinUhlenbeck(this.logPrices);
    }
    if (this.returns.length >= 12) {
      this.rho1 = autocorrelation(this.returns, 1);
    }
    return this.getTelemetry();
  }

  getTelemetry() {
    const garchStd = Math.sqrt(Math.max(this.condVar, 1e-12));
    const longRunStd = Math.sqrt(Math.max(garchLongRunVariance(this.omega, this.alpha, this.beta), 1e-12));
    return {
      garchStd,
      longRunStd,
      annGarchVol: garchStd * Math.sqrt(252 * 78) * 100,
      annLongRunVol: longRunStd * Math.sqrt(252 * 78) * 100,
      halfLifeBars: this.ou.halfLife,
      halfLifeMin: Number.isFinite(this.ou.halfLife) ? this.ou.halfLife * 5 : Infinity,
      lambda: this.ou.lambda,
      equilibriumPrice: this.ou.equilibrium > 0 ? Math.exp(this.ou.equilibrium) : 0,
      rho1: this.rho1,
      isMeanReverting: Number.isFinite(this.ou.halfLife) && this.ou.halfLife >= 1.5 && this.ou.halfLife <= 90,
    };
  }

  forecast(currentPrice, horizons = [1, 3, 6, 12]) {
    const out = {};
    const maxK = Math.max(
      1,
      ...horizons.map((h) => Math.ceil(typeof h === 'object' ? h.steps : h))
    );
    const varPath = garchForecast(this.omega, this.alpha, this.beta, this.condVar, maxK);
    const cumVar = new Float64Array(maxK + 1);
    for (let h = 1; h <= maxK; h++) {
      cumVar[h] = cumVar[h - 1] + varPath[h - 1];
    }

    const logP = Math.log(Math.max(currentPrice, 1e-6));
    const isReverting =
      this.ou.lambda < -0.004 &&
      Number.isFinite(this.ou.halfLife) &&
      this.ou.halfLife >= 1.5 &&
      this.ou.halfLife <= 90;

    // Confidence damper for OU mean-reversion projection
    const ouConfidence = Math.min(0.85, 0.35 + this.ou.r2 * 2.5);
    const recentMean =
      this.returns.length >= 6
        ? this.returns.slice(-12).reduce((a, b) => a + b, 0) / Math.min(12, this.returns.length)
        : 0;

    for (const item of horizons) {
      const key = typeof item === 'object' ? item.key : item;
      const k = Math.max(0.2, typeof item === 'object' ? item.steps : item);
      const kVar = k < 1 ? varPath[0] * k : cumVar[Math.min(maxK, Math.round(k))];
      const sigmaK = Math.sqrt(Math.max(kVar, 1e-12));

      let logRetK = 0;
      if (isReverting) {
        const targetLogP =
          this.ou.equilibrium + (logP - this.ou.equilibrium) * Math.exp(this.ou.lambda * k);
        logRetK = (targetLogP - logP) * ouConfidence;
      } else {
        // Non-reverting regime: gentle damped drift scaled by autocorrelation regime
        const damp = (1 - Math.pow(0.92, k)) / (1 - 0.92);
        const momScale = this.rho1 > 0 ? 1 + Math.min(0.5, this.rho1) : 0.6;
        logRetK = recentMean * damp * 0.45 * momScale;
      }

      const maxMove = sigmaK * 1.25;
      logRetK = Math.max(-maxMove, Math.min(maxMove, logRetK));

      out[key] = {
        key,
        steps: k,
        minutes: Math.round(k * 5),
        label: typeof item === 'object' && item.label ? item.label : `+${Math.round(k * 5)}m`,
        price: currentPrice * Math.exp(logRetK),
        sigmaK,
        direction: logRetK >= 0 ? 'UP' : 'DOWN',
        expectedPct: (Math.exp(logRetK) - 1) * 100,
      };
    }
    return out;
  }
}

export class RegimeHMMModel {
  constructor({ fitWindow = 120, refitEvery = 30 } = {}) {
    this.fitWindow = fitWindow;
    this.refitEvery = refitEvery;
    this.reset();
  }

  reset() {
    this.returns = [];
    this.params = {
      P: [
        [0.88, 0.12],
        [0.12, 0.88],
      ],
      means: [-0.0004, 0.0004],
      stds: [0.003, 0.002],
      pi0: [0.5, 0.5],
    };
    this.probs = [0.5, 0.5]; // [P(Bear), P(Bull)]
    this.barsSinceFit = 0;
    this.fitted = false;
  }

  update(logRet) {
    if (!Number.isFinite(logRet)) return this.getTelemetry();

    // Refit strictly on PRIOR returns before filtering current return (zero lookahead)
    if (this.returns.length >= 30 && (!this.fitted || this.barsSinceFit >= this.refitEvery)) {
      const trainSlice = this.returns.slice(-this.fitWindow);
      this.params = fitGaussianHmm2State(trainSlice, 22);
      // Run causal forward filter over recent past slice to align posterior state
      let p = [...this.params.pi0];
      const warmSlice = trainSlice.slice(-40);
      for (let i = 0; i < warmSlice.length; i++) {
        p = hmmFilterStep(warmSlice[i], p, this.params.P, this.params.means, this.params.stds);
      }
      this.probs = p;
      this.barsSinceFit = 0;
      this.fitted = true;
    }

    // Causal forward filter step on new observation
    this.probs = hmmFilterStep(
      logRet,
      this.probs,
      this.params.P,
      this.params.means,
      this.params.stds
    );
    this.returns.push(logRet);
    if (this.returns.length > this.fitWindow + 40) {
      this.returns.shift();
    }
    this.barsSinceFit += 1;
    return this.getTelemetry();
  }

  getTelemetry() {
    const [bearProb, bullProb] = this.probs;
    const { P, means, stds } = this.params;
    const isBull = bullProb >= bearProb;
    const stayProb = isBull ? P[1][1] : P[0][0];
    const expectedDurationBars = stayProb < 0.995 ? 1 / (1 - stayProb) : 200;
    return {
      bearProb,
      bullProb,
      regime: isBull ? 'Bull' : 'Bear',
      expectedDurationBars,
      means,
      stds,
      P,
    };
  }

  forecast(currentPrice, horizons = [1, 3, 6, 12]) {
    const out = {};
    const { P, means, stds } = this.params;
    const maxK = Math.max(
      1,
      ...horizons.map((h) => Math.ceil(typeof h === 'object' ? h.steps : h))
    );

    // Propagate Markov state distribution forward h = 1..maxK
    const cumRet = new Float64Array(maxK + 1);
    let p0 = this.probs[0];
    let p1 = this.probs[1];
    const blendStd = Math.max(1e-5, p0 * stds[0] + p1 * stds[1]);
    // Shrink regime means gently to avoid over-extrapolation on noisy intraday samples
    const shrink = 0.65;

    for (let h = 1; h <= maxK; h++) {
      const next0 = p0 * P[0][0] + p1 * P[1][0];
      const next1 = p0 * P[0][1] + p1 * P[1][1];
      p0 = next0;
      p1 = next1;
      const stepMean = (p0 * means[0] + p1 * means[1]) * shrink;
      cumRet[h] = cumRet[h - 1] + stepMean;
    }

    for (const item of horizons) {
      const key = typeof item === 'object' ? item.key : item;
      const k = Math.max(0.2, typeof item === 'object' ? item.steps : item);
      const rawRet = k < 1 ? cumRet[1] * k : cumRet[Math.min(maxK, Math.round(k))];
      const maxMove = blendStd * Math.sqrt(k) * 1.15;
      const logRetK = Math.max(-maxMove, Math.min(maxMove, rawRet));

      out[key] = {
        key,
        steps: k,
        minutes: Math.round(k * 5),
        label: typeof item === 'object' && item.label ? item.label : `+${Math.round(k * 5)}m`,
        price: currentPrice * Math.exp(logRetK),
        direction: logRetK >= 0 ? 'UP' : 'DOWN',
        expectedPct: (Math.exp(logRetK) - 1) * 100,
      };
    }
    return out;
  }
}

/**
 * Cross-Asset Lead-Lag & Beta Residual Model (Level 5 + Level 8):
 * Uses a liquid market benchmark (QQQ for stocks, SPY for QQQ) to extract:
 *  - Rolling CAPM beta (Cov(r_i, r_m) / Var(r_m))
 *  - Lag-1 lead-lag correlation Corr(r_m[t-1], r_i[t]) for +5m/+15m catch-up
 *  - Beta-adjusted log-price spread s_t = ln(P_i) - beta * ln(P_m) with OU mean-reversion
 * Strictly causal — only aligns benchmark bars with timestamp <= current bar.
 */
export class CrossAssetModel {
  constructor({ windowSize = 90 } = {}) {
    this.windowSize = windowSize;
    this.reset();
  }

  reset() {
    this.stockRets = [];
    this.benchRets = [];
    this.sectorRets = [];
    this.stockLogs = [];
    this.benchLogs = [];
    this.sectorLogs = [];
    this.beta = 1.0;        // Market beta (QQQ/SPY)
    this.sectorBeta = 0.0;  // Residual Sector ETF beta (SMH/IGV/XLY/XLC/XLK)
    this.hasSector = false;
    this.leadLag = 0;
    this.sectorLeadLag = 0;
    this.spreadZ = 0;
    this.halfLifeBars = Infinity;
    this.lastBenchRet = 0;
    this.lastSectorRet = 0;
    this.vixLevel = null;
    this.vixChangePct = 0;
    this.vixRegime = 'NORMAL';
    this.ready = false;
  }

  /**
   * 2-Factor Market + Sector ETF + VIX Regime causal update.
   * sectorClose/sectorRet and vixClose/vixRet are optional (backward-compatible with 1-factor calls).
   */
  update(
    stockClose,
    benchClose,
    stockRet = null,
    benchRet = null,
    sectorClose = null,
    sectorRet = null,
    vixClose = null,
    vixRet = null
  ) {
    if (Number.isFinite(vixClose) && vixClose > 0) {
      this.vixLevel = vixClose;
      this.vixChangePct = Number.isFinite(vixRet) ? vixRet * 100 : 0;
      this.vixRegime =
        vixClose < 15 ? 'CALM' : vixClose < 22 ? 'NORMAL' : vixClose < 30 ? 'ELEVATED' : 'STRESS';
    }

    if (!(stockClose > 0) || !(benchClose > 0)) return this.getTelemetry();
    this.stockLogs.push(Math.log(stockClose));
    this.benchLogs.push(Math.log(benchClose));
    if (sectorClose > 0) {
      this.sectorLogs.push(Math.log(sectorClose));
    } else if (this.sectorLogs.length > 0) {
      this.sectorLogs.push(this.sectorLogs[this.sectorLogs.length - 1]);
    }
    if (this.stockLogs.length > this.windowSize) {
      this.stockLogs.shift();
      this.benchLogs.shift();
      if (this.sectorLogs.length > this.windowSize) this.sectorLogs.shift();
    }

    if (stockRet !== null && benchRet !== null && Number.isFinite(stockRet) && Number.isFinite(benchRet)) {
      this.stockRets.push(stockRet);
      this.benchRets.push(benchRet);
      this.lastBenchRet = benchRet;
      if (sectorRet !== null && Number.isFinite(sectorRet)) {
        this.sectorRets.push(sectorRet);
        this.lastSectorRet = sectorRet;
      } else {
        this.sectorRets.push(0);
      }
      if (this.stockRets.length > this.windowSize) {
        this.stockRets.shift();
        this.benchRets.shift();
        this.sectorRets.shift();
      }
    }

    const n = this.stockRets.length;
    if (n >= 20) {
      // Rolling OLS Market Beta on returns
      let ms = 0;
      let mb = 0;
      let msec = 0;
      for (let i = 0; i < n; i++) {
        ms += this.stockRets[i];
        mb += this.benchRets[i];
        msec += this.sectorRets[i] || 0;
      }
      ms /= n;
      mb /= n;
      msec /= n;

      let covM = 0;
      let vb = 0;
      let vsec = 0;
      let covMbSec = 0;
      let covSsec = 0;
      for (let i = 0; i < n; i++) {
        const ds = this.stockRets[i] - ms;
        const db = this.benchRets[i] - mb;
        const dsec = (this.sectorRets[i] || 0) - msec;
        covM += ds * db;
        vb += db * db;
        vsec += dsec * dsec;
        covMbSec += db * dsec;
        covSsec += ds * dsec;
      }

      // 2-Factor orthogonalized OLS when Sector ETF variance is active & distinct from benchmark
      const det = vb * vsec - covMbSec * covMbSec;
      if (vsec > 1e-10 && det > 1e-18 && this.sectorLogs.length === this.stockLogs.length) {
        const rawBetaM = (vsec * covM - covMbSec * covSsec) / det;
        const rawBetaS = (vb * covSsec - covMbSec * covM) / det;
        this.beta = Math.max(-2.0, Math.min(3.5, rawBetaM));
        this.sectorBeta = Math.max(-2.0, Math.min(3.0, rawBetaS));
        this.hasSector = true;
      } else {
        const rawBeta = vb > 1e-12 ? covM / vb : 1.0;
        this.beta = Math.max(-2.5, Math.min(4.5, rawBeta));
        this.sectorBeta = 0;
        this.hasSector = false;
      }

      // Lag-1 lead-lag correlation: Corr(benchRet[t-1], stockRet[t]) & Sector lead-lag
      let llNum = 0;
      let d1 = 0;
      let d2 = 0;
      let sLlNum = 0;
      let sd1 = 0;
      for (let i = 1; i < n; i++) {
        const bPrev = this.benchRets[i - 1] - mb;
        const secPrev = (this.sectorRets[i - 1] || 0) - msec;
        const sCur = this.stockRets[i] - ms;
        llNum += bPrev * sCur;
        d1 += bPrev * bPrev;
        d2 += sCur * sCur;
        sLlNum += secPrev * sCur;
        sd1 += secPrev * secPrev;
      }
      this.leadLag = d1 > 1e-12 && d2 > 1e-12 ? Math.max(-0.4, Math.min(0.4, llNum / Math.sqrt(d1 * d2))) : 0;
      this.sectorLeadLag =
        this.hasSector && sd1 > 1e-12 && d2 > 1e-12
          ? Math.max(-0.4, Math.min(0.4, sLlNum / Math.sqrt(sd1 * d2)))
          : 0;

      // 2-Factor neutralized log-price spread & z-score
      const mLen = this.stockLogs.length;
      const spread = new Array(mLen);
      let sSum = 0;
      for (let i = 0; i < mLen; i++) {
        const secTerm = this.hasSector && i < this.sectorLogs.length ? this.sectorBeta * this.sectorLogs[i] : 0;
        spread[i] = this.stockLogs[i] - this.beta * this.benchLogs[i] - secTerm;
        sSum += spread[i];
      }
      const sMean = sSum / mLen;
      let sVar = 0;
      for (let i = 0; i < mLen; i++) sVar += (spread[i] - sMean) ** 2;
      const sStd = Math.sqrt(sVar / mLen);
      this.spreadZ = sStd > 1e-8 ? (spread[mLen - 1] - sMean) / sStd : 0;

      const ou = fitOrnsteinUhlenbeck(spread);
      this.halfLifeBars = ou.halfLife;
      this.ready = true;
    }

    return this.getTelemetry();
  }

  getTelemetry() {
    return {
      ready: this.ready,
      beta: this.beta,
      sectorBeta: this.sectorBeta,
      hasSector: this.hasSector,
      leadLag: this.leadLag,
      sectorLeadLag: this.sectorLeadLag,
      spreadZ: this.spreadZ,
      halfLifeBars: this.halfLifeBars,
      vixLevel: this.vixLevel,
      vixChangePct: this.vixChangePct,
      vixRegime: this.vixRegime,
    };
  }

  forecast(currentPrice, horizons = [1, 3, 6, 12], predStd = 0.002) {
    const out = {};
    const safeStd = Math.max(predStd, 1e-5);
    const hasReversion =
      this.ready && Number.isFinite(this.halfLifeBars) && this.halfLifeBars >= 2 && this.halfLifeBars <= 90;
    const lambda = hasReversion ? -Math.log(2) / this.halfLifeBars : 0;
    // During VIX stress (>25), weaken mean-reversion conviction slightly
    const vixRevDamp = this.vixLevel && this.vixLevel > 25 ? 0.78 : 1.0;

    for (const item of horizons) {
      const key = typeof item === 'object' ? item.key : item;
      const k = Math.max(0.2, typeof item === 'object' ? item.steps : item);

      if (!this.ready) {
        out[key] = {
          key,
          steps: k,
          minutes: Math.round(k * 5),
          label: typeof item === 'object' && item.label ? item.label : `+${Math.round(k * 5)}m`,
          price: currentPrice,
          direction: 'UP',
          expectedPct: 0,
        };
        continue;
      }

      // 1. Short-horizon Market + Sector lead-lag impulse
      const decayK = Math.pow(0.7, Math.max(0, k - 1)) * Math.min(1, k);
      const leadWeight = Math.abs(this.leadLag) > 0.03 ? this.leadLag * decayK : 0;
      const leadSignal = leadWeight * this.lastBenchRet * Math.max(0.5, Math.min(2.5, Math.abs(this.beta)));
      const secLeadW = this.hasSector && Math.abs(this.sectorLeadLag) > 0.03 ? this.sectorLeadLag * decayK : 0;
      const secLeadSignal = secLeadW * this.lastSectorRet * Math.max(0.3, Math.min(2.0, Math.abs(this.sectorBeta)));

      // 2. 2-Factor residual spread reversion toward Market + Sector equilibrium
      let residualRevert = 0;
      if (hasReversion && Math.abs(this.spreadZ) > 0.35) {
        const revertFrac = 1 - Math.exp(lambda * k);
        residualRevert = -Math.max(-2.5, Math.min(2.5, this.spreadZ)) * safeStd * 0.45 * revertFrac * vixRevDamp;
      }

      const maxMove = safeStd * Math.sqrt(k) * 1.15;
      const logRetK = Math.max(-maxMove, Math.min(maxMove, leadSignal + secLeadSignal + residualRevert));

      out[key] = {
        key,
        steps: k,
        minutes: Math.round(k * 5),
        label: typeof item === 'object' && item.label ? item.label : `+${Math.round(k * 5)}m`,
        price: currentPrice * Math.exp(logRetK),
        direction: logRetK >= 0 ? 'UP' : 'DOWN',
        expectedPct: (Math.exp(logRetK) - 1) * 100,
      };
    }
    return out;
  }
}

export class AdaptiveEnsembleWeighter {
  constructor({ eta = 2.2, ewmaAlpha = 0.08, minWeight = 0.05 } = {}) {
    this.eta = eta;
    this.ewmaAlpha = ewmaAlpha;
    this.minWeight = minWeight;
    this.reset();
  }

  reset() {
    this.ewmaLoss = {};
    this.counts = {};
  }

  observe(modelName, asymLossPct) {
    if (!Number.isFinite(asymLossPct)) return;
    if (!(modelName in this.ewmaLoss)) {
      this.ewmaLoss[modelName] = asymLossPct;
      this.counts[modelName] = 1;
    } else {
      this.ewmaLoss[modelName] =
        (1 - this.ewmaAlpha) * this.ewmaLoss[modelName] + this.ewmaAlpha * asymLossPct;
      this.counts[modelName] += 1;
    }
  }

  getWeights(useOrderFlow = true, useMarketBeta = false, useBotStack = true) {
    const priors = useOrderFlow
      ? {
          BOCPD: 0.18,
          OrderFlow: 0.18,
          'OU-GARCH': 0.15,
          RegimeHMM: 0.12,
          'EMA+Vol': 0.11,
          'AR(1)': 0.07,
          ...(useBotStack ? { BotStack: 0.10 } : {}),
          ...(useMarketBeta ? { MarketBeta: 0.09 } : {}),
        }
      : {
          BOCPD: 0.23,
          'OU-GARCH': 0.18,
          RegimeHMM: 0.14,
          'EMA+Vol': 0.16,
          'AR(1)': 0.10,
          ...(useBotStack ? { BotStack: 0.10 } : {}),
          ...(useMarketBeta ? { MarketBeta: 0.09 } : {}),
        };

    // Normalize base priors
    const models = Object.keys(priors);
    const pSum = models.reduce((s, m) => s + priors[m], 0);
    for (const m of models) priors[m] /= pSum;

    const ready = models.every((m) => (this.counts[m] || 0) >= 3);
    if (!ready) return { ...priors };

    const losses = models.map((m) => this.ewmaLoss[m]);
    const minLoss = Math.min(...losses);
    const raw = {};
    let sum = 0;

    for (const m of models) {
      const delta = Math.max(0, this.ewmaLoss[m] - minLoss);
      const score = priors[m] * Math.exp(-this.eta * delta);
      raw[m] = score;
      sum += score;
    }

    const weights = {};
    let normSum = 0;
    for (const m of models) {
      const w = sum > 0 ? raw[m] / sum : priors[m];
      weights[m] = Math.max(this.minWeight, w);
      normSum += weights[m];
    }
    for (const m of models) {
      weights[m] /= normSum;
    }
    return weights;
  }
}

/**
 * Per-Horizon Adaptive Weighter: maintains a dedicated online Hedge weighter
 * for each horizon ('5m', '15m', '30m', '60m', 'eod') so short-horizon noise
 * never corrupts long-horizon weights and vice versa.
 */
export class HorizonAdaptiveWeighter {
  constructor(horizonKeys = ['1m', '5m', '15m', '30m', '60m'], opts = {}) {
    this.horizonKeys = horizonKeys;
    this.opts = opts;
    this.reset();
  }

  reset() {
    this.byHorizon = {};
    for (const k of this.horizonKeys) {
      this.byHorizon[k] = new AdaptiveEnsembleWeighter(this.opts);
    }
  }

  observe(horizonKey, modelName, asymLossPct) {
    if (!this.byHorizon[horizonKey]) {
      this.byHorizon[horizonKey] = new AdaptiveEnsembleWeighter(this.opts);
    }
    this.byHorizon[horizonKey].observe(modelName, asymLossPct);
  }

  getWeightsForHorizon(horizonKey, useOrderFlow = true, useMarketBeta = false, useBotStack = true) {
    const w = this.byHorizon[horizonKey] || this.byHorizon[this.horizonKeys[0]];
    return w.getWeights(useOrderFlow, useMarketBeta, useBotStack);
  }

  getAllWeights(useOrderFlow = true, useMarketBeta = false, useBotStack = true) {
    const out = {};
    for (const k of this.horizonKeys) {
      out[k] = this.getWeightsForHorizon(k, useOrderFlow, useMarketBeta, useBotStack);
    }
    return out;
  }

  exportState() {
    const out = {};
    for (const k of Object.keys(this.byHorizon)) {
      out[k] = {
        ewmaLoss: { ...this.byHorizon[k].ewmaLoss },
        counts: { ...this.byHorizon[k].counts },
      };
    }
    return out;
  }

  importState(saved) {
    if (!saved || typeof saved !== 'object') return;
    for (const k of Object.keys(saved)) {
      const s = saved[k];
      if (!s || !s.ewmaLoss) continue;
      if (!this.byHorizon[k]) this.byHorizon[k] = new AdaptiveEnsembleWeighter(this.opts);
      // Warm-start prior from previous sessions with gentle count damping so current session still adapts rapidly
      for (const m of Object.keys(s.ewmaLoss)) {
        if (Number.isFinite(s.ewmaLoss[m])) {
          this.byHorizon[k].ewmaLoss[m] = s.ewmaLoss[m];
          this.byHorizon[k].counts[m] = Math.min(12, Number(s.counts?.[m]) || 3);
        }
      }
    }
  }
}

export function enrichModelQuantiles(currentPrice, fc, basePredStd = 0.002) {
  if (!fc || !currentPrice) return fc;
  const safeBase = Math.max(basePredStd || 0.002, 1e-4);
  for (const item of Object.values(fc)) {
    if (!item || !Number.isFinite(item.price)) continue;
    const k = Math.max(0.2, item.steps || 1);
    const logRetK = Math.log(Math.max(item.price, 1e-6) / currentPrice);
    const sigmaK = Number.isFinite(item.sigmaK) && item.sigmaK > 0
      ? item.sigmaK
      : safeBase * Math.sqrt(k);
    if (!Number.isFinite(item.p10)) item.p10 = currentPrice * Math.exp(logRetK - Z_90 * sigmaK);
    if (!Number.isFinite(item.p50)) item.p50 = item.price;
    if (!Number.isFinite(item.p90)) item.p90 = currentPrice * Math.exp(logRetK + Z_90 * sigmaK);
    if (!Number.isFinite(item.sigmaK)) item.sigmaK = sigmaK;
    if (!Number.isFinite(item.probUp)) item.probUp = calibratedProbUp(logRetK, sigmaK);
  }
  return fc;
}

export function buildEnsembleForecast(
  currentPrice,
  modelForecasts,
  horizons = [1, 3, 6, 12],
  weightsByHorizon = null,
  fallbackPredStd = 0.002,
  calibrationCtx = null
) {
  const out = {};
  const availableModels = Object.keys(modelForecasts).filter((m) => modelForecasts[m]);
  if (availableModels.length === 0) return out;

  const tod = calibrationCtx?.tod || null;
  const micro1m = calibrationCtx?.micro1m || null;
  const options = calibrationCtx?.options || null;
  const calibrator = calibrationCtx?.calibrator || null;
  const liveOfi = calibrationCtx?.liveOfi || null;

  const MOMENTUM_MODELS = new Set(['BOCPD', 'OrderFlow', 'EMA+Vol', 'RegimeHMM', 'BotStack']);
  const REVERSION_MODELS = new Set(['OU-GARCH', 'AR(1)', 'MarketBeta']);

  for (const item of horizons) {
    const key = typeof item === 'object' ? item.key : item;
    const k = Math.max(0.2, typeof item === 'object' ? item.steps : item);
    // Support either per-horizon weight map { '5m': {...}, ... } or flat weight map
    const wMap = weightsByHorizon?.[key] && typeof weightsByHorizon[key] === 'object'
      ? weightsByHorizon[key]
      : weightsByHorizon;

    let weightedPrice = 0;
    let weightSum = 0;
    const members = [];
    for (const m of availableModels) {
      const fc = modelForecasts[m]?.[key];
      if (!fc || !Number.isFinite(fc.price)) continue;
      let w = wMap?.[m] ?? 1 / availableModels.length;

      // Time-of-Day Session Phase & Options GEX Regime dynamic tilting:
      // OPEN/CLOSE & Negative GEX favor momentum; MIDDAY & Positive GEX favor mean-reversion
      if (tod) {
        if (MOMENTUM_MODELS.has(m)) w *= tod.momentumMult || 1.0;
        else if (REVERSION_MODELS.has(m)) w *= tod.reversionMult || 1.0;
      }
      if (options?.available) {
        if (REVERSION_MODELS.has(m)) w *= options.reversionBoost || 1.0;
        else if (MOMENTUM_MODELS.has(m)) w *= 2 - (options.reversionBoost || 1.0);
      }

      const logRet = Math.log(Math.max(fc.price, 1e-6) / currentPrice);
      const sig = Number.isFinite(fc.sigmaK) && fc.sigmaK > 0
        ? fc.sigmaK
        : Math.max(fallbackPredStd, 1e-4) * Math.sqrt(k);
      members.push({ model: m, w, price: fc.price, logRet, sig, dir: fc.direction });
      weightedPrice += w * fc.price;
      weightSum += w;
    }
    if (weightSum <= 0) continue;

    let price = weightedPrice / weightSum;
    let ensLogRet = Math.log(Math.max(price, 1e-6) / currentPrice);

    // 1-Minute Microstructure refinement for +1m and +5m horizons
    if (micro1m?.ready && (key === '1m' || key === '5m')) {
      const microDelta = key === '1m' ? micro1m.signal1mLogRet : micro1m.signal5mLogRet * 0.45;
      ensLogRet += microDelta;
      price = currentPrice * Math.exp(ensLogRet);
    }

    // Live Level-1 Order Flow Imbalance (OFI) refinement for +1m and +5m when connected
    if (liveOfi?.connected && Number.isFinite(liveOfi.ofi) && (key === '1m' || key === '5m')) {
      const ofiScale = key === '1m' ? 0.25 : 0.14;
      ensLogRet += liveOfi.ofi * Math.max(fallbackPredStd, 1e-4) * Math.sqrt(k) * ofiScale;
      price = currentPrice * Math.exp(ensLogRet);
    }

    // Law of total variance: blend within-model variance + cross-model disagreement variance
    let withinVar = 0;
    let betweenVar = 0;
    let upCount = 0;
    for (const mem of members) {
      const nw = mem.w / weightSum;
      withinVar += nw * mem.sig * mem.sig;
      betweenVar += nw * (mem.logRet - ensLogRet) ** 2;
      if (mem.dir === 'UP') upCount += 1;
    }
    let ensSigmaK = Math.sqrt(Math.max(withinVar + betweenVar, 1e-10));

    // Options IV forward volatility scaling
    if (options?.available && Number.isFinite(options.volScale)) {
      ensSigmaK *= options.volScale;
    }

    let p10 = currentPrice * Math.exp(ensLogRet - Z_90 * ensSigmaK);
    let p90 = currentPrice * Math.exp(ensLogRet + Z_90 * ensSigmaK);
    let probUp = calibratedProbUp(ensLogRet, ensSigmaK);
    const majorityDir = upCount * 2 >= members.length ? 'UP' : 'DOWN';
    const majorityShare = Math.max(upCount, members.length - upCount) / Math.max(1, members.length);

    let itemOut = {
      key,
      steps: k,
      minutes: Math.round(k * 5),
      label: typeof item === 'object' && item.label ? item.label : `+${Math.round(k * 5)}m`,
      price,
      p10,
      p50: price,
      p90,
      sigmaK: ensSigmaK,
      probUp,
      majorityDir,
      majorityShare,
      direction: price >= currentPrice ? 'UP' : 'DOWN',
      signal: Math.abs(((price / currentPrice) - 1) * 100) < TRADE_DEADZONE_PCT ? 'HOLD' : price >= currentPrice ? 'UP' : 'DOWN',
      inDeadzone: Math.abs(((price / currentPrice) - 1) * 100) < TRADE_DEADZONE_PCT,
      expectedPct: ((price / currentPrice) - 1) * 100,
    };

    // Online Adaptive Conformal Inference (ACI) + Logit Temperature Calibration
    if (calibrator) {
      itemOut = calibrator.calibrateForecastItem(key, currentPrice, itemOut);
    }

    out[key] = itemOut;
  }
  return out;
}
