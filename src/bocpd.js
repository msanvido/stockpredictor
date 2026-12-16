/**
 * Volume-Adaptive Bayesian Online Changepoint Detection (BOCPD)
 * Adams & MacKay (2007) with Normal-Inverse-Gamma (NIG) conjugate prior,
 * extended with:
 *   1. Volume-adaptive hazard rate h_t (surging volume accelerates regime shifts)
 *   2. Volume-weighted Bayesian evidence weight w_t (high-volume bars carry
 *      more posterior conviction than thin prints)
 *   3. Order-flow & event-catalyst tilted reset prior mu_{0,t} when a changepoint fires
 *   4. Causal news/earnings event pulse (hazard boost + uncertainty cone widening)
 *
 * Strictly causal — zero lookahead, zero dependencies.
 */

function logGamma(z) {
  const g = 7;
  const p = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  z -= 1;
  let x = p[0];
  for (let i = 1; i < g + 2; i++) {
    x += p[i] / (z + i);
  }
  const t = z + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
}

function studentTLogPdf(x, df, loc, scale) {
  const halfDf = 0.5 * df;
  const halfDfPlus = 0.5 * (df + 1);
  const diff = (x - loc) / scale;
  return (
    logGamma(halfDfPlus) -
    logGamma(halfDf) -
    0.5 * Math.log(df * Math.PI) -
    Math.log(scale) -
    halfDfPlus * Math.log1p((diff * diff) / df)
  );
}

export class BOCPDModel {
  constructor({
    hazardLambda = 36, // ~3 hours of 5m bars
    mu0 = 0.0,
    kappa0 = 0.5,
    alpha0 = 2.5,
    beta0 = 1e-6,
    maxRunLength = 300,
    volumeAdaptive = true,
  } = {}) {
    this.hazardLambda = hazardLambda;
    this.h = 1.0 / hazardLambda;
    this.mu0 = mu0;
    this.kappa0 = kappa0;
    this.alpha0 = alpha0;
    this.beta0 = beta0;
    this.maxRunLength = maxRunLength;
    this.volumeAdaptive = volumeAdaptive;
    this.reset();
  }

  reset() {
    this.mu = [this.mu0];
    this.kappa = [this.kappa0];
    this.alpha = [this.alpha0];
    this.beta = [this.beta0];
    this.logR = [0.0];
    this.history = [];
    this.prevExpRunLen = 0;
    this.lastEventPulse = { intensity: 0, sentiment: 0 };
  }

  /**
   * Calibrate beta0 causally from an initial slice of log returns
   * so prior variance matches the stock's typical 5-min variance.
   */
  calibratePrior(initReturns) {
    if (!initReturns || initReturns.length < 5) return;
    const n = initReturns.length;
    const mean = initReturns.reduce((a, b) => a + b, 0) / n;
    const variance =
      initReturns.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1);
    const safeVar = Math.max(variance, 1e-10);
    this.beta0 = safeVar * (this.alpha0 - 1.0);
    this.reset();
  }

  /**
   * Observe one new log return x_t along with optional causal volume, order-flow,
   * and news/earnings event context ({ relVol, orderFlow, eventIntensity, eventSentiment })
   * and return the updated posterior state.
   */
  update(x, context = {}) {
    const rawRelVol = Number.isFinite(context.relVol) && context.relVol > 0 ? context.relVol : 1.0;
    const relVol = Math.max(0.25, Math.min(4.0, rawRelVol));
    const orderFlow = Number.isFinite(context.orderFlow)
      ? Math.max(-1.0, Math.min(1.0, context.orderFlow))
      : 0.0;
    const eventIntensity = Number.isFinite(context.eventIntensity)
      ? Math.max(0.0, Math.min(1.5, context.eventIntensity))
      : 0.0;
    const eventSentiment = Number.isFinite(context.eventSentiment)
      ? Math.max(-1.0, Math.min(1.0, context.eventSentiment))
      : 0.0;
    const vixHazardScale = Number.isFinite(context.vixHazardScale)
      ? Math.max(0.8, Math.min(1.8, context.vixHazardScale))
      : 1.0;

    // 1. Volume-, VIX- & Event-adaptive hazard rate h_t
    let effH = this.h * vixHazardScale;
    if (this.volumeAdaptive) {
      const volMultiplier = 0.75 + 0.25 * Math.pow(relVol, 1.35);
      effH = Math.max(this.h * 0.5, Math.min(Math.min(0.45, this.h * 4.5), effH * volMultiplier));
    }
    if (eventIntensity > 0.01) {
      const eventHazardMult = 1.0 + 0.85 * eventIntensity;
      effH = Math.min(Math.min(0.55, this.h * 6.0), effH * eventHazardMult);
    }

    // 2. Volume-weighted Bayesian evidence weight w_t
    const evidenceWeight = this.volumeAdaptive
      ? Math.max(0.5, Math.min(2.0, Math.sqrt(relVol)))
      : 1.0;

    // 3. Order-flow & catalyst-tilted reset prior mean mu_{0,t} for fresh regimes (r_t = 0)
    const priorStd = Math.sqrt(Math.max(this.beta0 / Math.max(this.alpha0 - 1.0, 0.5), 1e-10));
    const flowTilt = this.volumeAdaptive
      ? Math.max(-0.35, Math.min(0.35, orderFlow * 0.28))
      : 0.0;
    const eventTilt = Math.max(
      -0.42,
      Math.min(0.42, eventSentiment * Math.min(1.0, eventIntensity) * 0.42)
    );
    const totalTilt = Math.max(-0.55, Math.min(0.55, flowTilt + eventTilt));
    const resetMu0 = this.mu0 + totalTilt * priorStd;

    const L = this.mu.length;
    const logPred = new Float64Array(L);
    for (let i = 0; i < L; i++) {
      const df = 2.0 * this.alpha[i];
      const scale = Math.sqrt(
        (this.beta[i] * (this.kappa[i] + 1.0)) / (this.alpha[i] * this.kappa[i])
      );
      logPred[i] = studentTLogPdf(x, df, this.mu[i], Math.max(scale, 1e-9));
    }

    const logH = Math.log(effH);
    const log1mH = Math.log(1.0 - effH);

    const logGrowth = new Float64Array(L);
    const logCpTerms = new Float64Array(L);
    let maxCp = -Infinity;

    for (let i = 0; i < L; i++) {
      logGrowth[i] = this.logR[i] + logPred[i] + log1mH;
      const cpTerm = this.logR[i] + logPred[i] + logH;
      logCpTerms[i] = cpTerm;
      if (cpTerm > maxCp) maxCp = cpTerm;
    }

    let sumCp = 0;
    for (let i = 0; i < L; i++) {
      sumCp += Math.exp(logCpTerms[i] - maxCp);
    }
    const logCp = maxCp + Math.log(sumCp);

    const newLen = Math.min(L + 1, this.maxRunLength);
    const newLogR = new Float64Array(newLen);
    newLogR[0] = logCp;
    for (let i = 1; i < newLen; i++) {
      newLogR[i] = logGrowth[i - 1];
    }

    let maxAll = -Infinity;
    for (let i = 0; i < newLen; i++) {
      if (newLogR[i] > maxAll) maxAll = newLogR[i];
    }
    let sumZ = 0;
    for (let i = 0; i < newLen; i++) {
      sumZ += Math.exp(newLogR[i] - maxAll);
    }
    const logZ = maxAll + Math.log(sumZ);

    const R = new Float64Array(newLen);
    for (let i = 0; i < newLen; i++) {
      newLogR[i] -= logZ;
      R[i] = Math.exp(newLogR[i]);
    }

    // Update sufficient statistics with volume evidence weight w_t
    const newMu = new Float64Array(newLen);
    const newKappa = new Float64Array(newLen);
    const newAlpha = new Float64Array(newLen);
    const newBeta = new Float64Array(newLen);

    newMu[0] = resetMu0;
    newKappa[0] = this.kappa0;
    newAlpha[0] = this.alpha0;
    newBeta[0] = this.beta0;

    for (let i = 1; i < newLen; i++) {
      const m = this.mu[i - 1];
      const k = this.kappa[i - 1];
      const a = this.alpha[i - 1];
      const b = this.beta[i - 1];
      const kNext = k + evidenceWeight;
      newMu[i] = (k * m + evidenceWeight * x) / kNext;
      newKappa[i] = kNext;
      newAlpha[i] = a + 0.5 * evidenceWeight;
      newBeta[i] = b + (0.5 * k * evidenceWeight * (x - m) ** 2) / kNext;
    }

    this.logR = newLogR;
    this.mu = newMu;
    this.kappa = newKappa;
    this.alpha = newAlpha;
    this.beta = newBeta;

    // Posterior predictive mean & variance for next bar
    let predMean = 0;
    let expRunLen = 0;
    for (let i = 0; i < newLen; i++) {
      predMean += R[i] * newMu[i];
      expRunLen += R[i] * i;
    }

    let predVar = 0;
    for (let i = 0; i < newLen; i++) {
      const dfNext = 2.0 * newAlpha[i];
      const scaleSq =
        (newBeta[i] * (newKappa[i] + 1.0)) / (newAlpha[i] * newKappa[i]);
      const condVar = (scaleSq * dfNext) / Math.max(dfNext - 2.0, 0.25);
      predVar += R[i] * (condVar + (newMu[i] - predMean) ** 2);
    }

    const predStd = Math.sqrt(Math.max(predVar, 1e-12));
    const runDrop = expRunLen - this.prevExpRunLen;
    this.prevExpRunLen = expRunLen;

    this.lastEventPulse = { intensity: eventIntensity, sentiment: eventSentiment };

    const state = {
      predMean,
      predStd,
      expRunLen,
      runDrop,
      cpProb: R[0],
      relVol,
      effHazard: effH,
      effLambda: 1.0 / effH,
      evidenceWeight,
      orderFlow,
      eventIntensity,
      eventSentiment,
      isRegimeShift: runDrop < -Math.max(8, this.hazardLambda * 0.25),
    };
    this.history.push(state);
    return state;
  }

  /**
   * Project multi-step price forecast for horizon specs:
   *   [{ key: '5m', steps: 1 }, { key: '15m', steps: 3 }, ..., { key: 'eod', steps: 42 }]
   * Also supports legacy numeric array [1, 3, 6, 12].
   */
  forecast(currentPrice, horizons = [1, 3, 6, 12]) {
    const last = this.history[this.history.length - 1];
    if (!last) return {};
    const out = {};
    const driftDecay = 0.97;
    const evInt = last.eventIntensity || 0;
    const evSent = last.eventSentiment || 0;
    const volMult = 1.0 + 0.30 * Math.min(1.5, evInt);

    for (const item of horizons) {
      const key = typeof item === 'object' ? item.key : item;
      const k = Math.max(0.2, typeof item === 'object' ? item.steps : item);
      // Smoothly damp drift accumulation across horizons (+1m..+60m);
      // std scales with sqrt(k) * event vol boost (1m = 0.2 of a 5m bar).
      const effDriftK = (1 - Math.pow(driftDecay, k)) / (1 - driftDecay);
      const eventDecaySum = (1 - Math.pow(0.84, k)) / (1 - 0.84);
      const eventImpulseK = evSent * Math.min(1.0, evInt) * last.predStd * 0.16 * eventDecaySum;
      const logRetK = last.predMean * effDriftK + eventImpulseK;
      const logStdK = last.predStd * Math.sqrt(k) * volMult;
      const meanPrice = currentPrice * Math.exp(logRetK);
      // Student-t heavy-tail adjusted 10th / 90th quantile factor (~1.36 vs 1.28 Gaussian)
      const q90Z = 1.36;
      const zProb = logRetK / Math.max(logStdK * 1.2, 1e-5);
      // Fast logistic approximation to calibrated P(UP) (avoids circular import)
      const probUp = Math.max(0.08, Math.min(0.92, 1 / (1 + Math.exp(-1.702 * zProb))));
      out[key] = {
        key,
        steps: k,
        minutes: Math.round(k * 5),
        label: typeof item === 'object' && item.label ? item.label : `+${Math.round(k * 5)}m`,
        price: meanPrice,
        p10: currentPrice * Math.exp(logRetK - q90Z * logStdK),
        p50: meanPrice,
        p90: currentPrice * Math.exp(logRetK + q90Z * logStdK),
        sigmaK: logStdK,
        probUp,
        upper1: currentPrice * Math.exp(logRetK + logStdK),
        lower1: currentPrice * Math.exp(logRetK - logStdK),
        upper2: currentPrice * Math.exp(logRetK + 2 * logStdK),
        lower2: currentPrice * Math.exp(logRetK - 2 * logStdK),
        direction: logRetK >= 0 ? 'UP' : 'DOWN',
        expectedPct: (Math.exp(logRetK) - 1) * 100,
      };
    }
    return out;
  }
}
