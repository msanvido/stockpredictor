/**
 * Companion intraday forecasting models with Volume & Order-Flow features:
 * 1. OrderFlowTracker & OrderFlowModel:
 *    - Close Location Value (CLV): intrabar buying vs. selling pressure proxy
 *    - Relative Volume (relVol): causal ratio to rolling non-zero average volume
 *    - Chaikin Money Flow (CMF): 12-bar volume-weighted order-flow accumulation
 *    - Rolling Intraday VWAP (78-bar): volume-weighted fair value & stretch
 * 2. EMATrendModel: EMA momentum confirmed by relative volume + BOCPD vol scaling
 * 3. AR1MeanReversionModel: captures 5-min bid-ask bounce & reversion
 * 4. buildEnsembleForecast: blends BOCPD, EMA+Vol, OrderFlow, and AR(1)
 */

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
   * Strictly causal update using the bar's OHLCV data.
   * Relative volume is computed against PRIOR bars before pushing current volume.
   */
  update(bar) {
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
    let relVol = 1.0;
    if (volume > 0 && nonZeroPrior.length >= 3) {
      const avgVol = nonZeroPrior.reduce((a, b) => a + b, 0) / nonZeroPrior.length;
      if (avgVol > 0) {
        relVol = Math.max(0.25, Math.min(4.0, volume / avgVol));
      }
    }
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

    // Composite signed order-flow pressure in [-1, 1]
    const barImpulse = clv * Math.min(1.6, Math.sqrt(relVol));
    const pressure = Math.max(-1, Math.min(1, 0.58 * cmf + 0.42 * barImpulse));

    this.latest = {
      clv,
      relVol,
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
      const k = Math.max(1, typeof item === 'object' ? item.steps : item);

      // Short-term order-flow continuation (strongest at +5m/+15m, fades by +60m/EOD)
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
        minutes: k * 5,
        label: typeof item === 'object' && item.label ? item.label : `+${k * 5}m`,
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
      const k = Math.max(1, typeof item === 'object' ? item.steps : item);
      const cumFactor = (1 - Math.pow(decay, k)) / (1 - decay);
      const logRetK = this.prevSlope * cumFactor * Math.min(1.25, Math.max(0.4, volScale)) * vBoost;
      out[key] = {
        key,
        steps: k,
        minutes: k * 5,
        label: typeof item === 'object' && item.label ? item.label : `+${k * 5}m`,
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
      const k = Math.max(1, typeof item === 'object' ? item.steps : item);
      let cumRet = 0;
      let rPrev = lastRet;
      for (let s = 1; s <= k; s++) {
        const rNext = this.mu + this.phi * (rPrev - this.mu);
        cumRet += rNext;
        rPrev = rNext;
      }
      out[key] = {
        key,
        steps: k,
        minutes: k * 5,
        label: typeof item === 'object' && item.label ? item.label : `+${k * 5}m`,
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
  const dir = predPrice >= originPrice ? 1 : -1;
  const directionalEdge = dir * actualRet;
  const absErr = Math.abs(actualRet - predRet);

  // If price did not move at all (within float32 sub-penny noise), mark as FLAT/PUSH
  const isFlat = Math.abs(actualPrice - originPrice) < 1e-4;

  let outcomeType = 'wrong';
  let lossMult = 2.5;
  let correct = false;

  if (isFlat) {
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
    side: dir > 0 ? 'LONG' : 'SHORT',
    predRet,
    actualRet,
    diffDollar: actualPrice - predPrice,
    diffPct: ((actualPrice - predPrice) / Math.max(predPrice, 1e-6)) * 100,
    directionalEdgePct: directionalEdge * 100,
    absErrPct: absErr * 100,
    asymLossPct: absErr * lossMult * 100,
    outcomeType, // 'overshoot' | 'shortfall' | 'flat' | 'wrong'
    correct, // true | false | null (flat push)
  };
}

/**
 * Strictly causal Online Hedge / Exponential-Weights Ensemble Updater.
 * Dynamically re-weights base models using rolling Asymmetric Directional Loss
 * (heavily penalizing wrong-way calls, lightly penalizing favorable overshoots).
 */
export class AdaptiveEnsembleWeighter {
  constructor({ eta = 2.2, ewmaAlpha = 0.08, minWeight = 0.08 } = {}) {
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

  getWeights(useOrderFlow = true) {
    const priors = useOrderFlow
      ? { BOCPD: 0.30, OrderFlow: 0.30, 'EMA+Vol': 0.25, 'AR(1)': 0.15 }
      : { BOCPD: 0.45, 'EMA+Vol': 0.35, 'AR(1)': 0.20 };

    const models = Object.keys(priors);
    const ready = models.every((m) => (this.counts[m] || 0) >= 3);
    if (!ready) return { ...priors };

    // Shift losses by minimum for numerical stability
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

    // Apply minWeight floor and re-normalize so ensemble stays diversified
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

export function buildEnsembleForecast(
  currentPrice,
  bocpdFc,
  emaFc,
  ar1Fc,
  orderFlowFc = null,
  horizons = [1, 3, 6, 12],
  weights = null
) {
  const out = {};
  const w =
    weights ||
    (orderFlowFc
      ? { BOCPD: 0.30, OrderFlow: 0.30, 'EMA+Vol': 0.25, 'AR(1)': 0.15 }
      : { BOCPD: 0.45, 'EMA+Vol': 0.35, 'AR(1)': 0.20 });

  for (const item of horizons) {
    const key = typeof item === 'object' ? item.key : item;
    const k = Math.max(1, typeof item === 'object' ? item.steps : item);
    const b = bocpdFc[key];
    const e = emaFc[key];
    const a = ar1Fc[key];
    const f = orderFlowFc?.[key];
    if (!b || !e || !a) continue;

    const price = f
      ? (w.BOCPD ?? 0.3) * b.price +
        (w.OrderFlow ?? 0.3) * f.price +
        (w['EMA+Vol'] ?? 0.25) * e.price +
        (w['AR(1)'] ?? 0.15) * a.price
      : (w.BOCPD ?? 0.45) * b.price +
        (w['EMA+Vol'] ?? 0.35) * e.price +
        (w['AR(1)'] ?? 0.2) * a.price;

    const expectedPct = ((price / currentPrice) - 1) * 100;
    out[key] = {
      key,
      steps: k,
      minutes: k * 5,
      label: typeof item === 'object' && item.label ? item.label : `+${k * 5}m`,
      price,
      direction: price >= currentPrice ? 'UP' : 'DOWN',
      expectedPct,
    };
  }
  return out;
}
