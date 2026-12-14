/**
 * Pure JavaScript ports of core quantitative trading formulas adapted from
 * https://github.com/51bodila/quant-trading-math (Levels 2, 5, 8, and 10).
 * Zero external dependencies — strictly causal & browser-ready.
 */

const EULER_GAMMA = 0.5772156649015329;
const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);

// ---------------------------------------------------------------- Normal dist
export function normPdf(x) {
  return INV_SQRT_2PI * Math.exp(-0.5 * x * x);
}

/**
 * Standard normal CDF (Abramowitz & Stegun 7.1.26, error < 7.5e-8).
 */
export function normCdf(x) {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1.0 / (1.0 + 0.3275911 * z);
  const y =
    1.0 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t) *
      Math.exp(-z * z);
  return 0.5 * (1.0 + sign * y);
}

/**
 * Inverse standard normal CDF (Peter Acklam's rational approximation, error < 1.15e-9).
 */
export function normPpf(p) {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  if (p === 0.5) return 0;

  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.383577518672690e2, -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783,
  ];
  const d = [
    7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416,
  ];

  const pLow = 0.02425;
  const pHigh = 1 - pLow;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(
    (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  );
}

// ---------------------------------------------------------------- Level 2: Statistics
export function sharpeRatio(returns, rf = 0) {
  if (!returns || returns.length < 2) return 0;
  const n = returns.length;
  const mean = returns.reduce((a, b) => a + b, 0) / n;
  let ss = 0;
  for (let i = 0; i < n; i++) {
    ss += (returns[i] - mean) ** 2;
  }
  const sd = Math.sqrt(ss / (n - 1));
  if (sd <= 1e-12) return 0;
  return (mean - rf) / sd;
}

export function sharpeTStat(sr, periods) {
  if (!Number.isFinite(sr) || periods <= 0) return 0;
  return sr * Math.sqrt(periods);
}

export function sharpePValue(sr, periods, twoSided = true) {
  const t = sharpeTStat(sr, periods);
  const sf = 1 - normCdf(Math.abs(t));
  return twoSided ? Math.min(1, 2 * sf) : 1 - normCdf(t);
}

export function sampleMoments(returns) {
  const n = returns.length;
  if (n < 4) return { mean: 0, sd: 0, skew: 0, kurtosis: 3 };
  const mean = returns.reduce((a, b) => a + b, 0) / n;
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (let i = 0; i < n; i++) {
    const d = returns[i] - mean;
    const d2 = d * d;
    m2 += d2;
    m3 += d2 * d;
    m4 += d2 * d2;
  }
  m2 /= n;
  m3 /= n;
  m4 /= n;
  const sd = Math.sqrt(m2);
  if (sd <= 1e-12) return { mean, sd: 0, skew: 0, kurtosis: 3 };
  const skew = m3 / (sd * sd * sd);
  const kurtosis = Math.max(1.5, m4 / (m2 * m2));
  return { mean, sd, skew, kurtosis };
}

// ---------------------------------------------------------------- Level 5: Time Series
export function autocorrelation(x, lag = 1) {
  if (!x || x.length <= lag + 1) return 0;
  const n = x.length;
  const mean = x.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const d = x[i] - mean;
    den += d * d;
    if (i >= lag) {
      num += d * (x[i - lag] - mean);
    }
  }
  return den > 1e-15 ? num / den : 0;
}

/**
 * Ornstein-Uhlenbeck mean reversion OLS: ds_t = lambda * s_{t-1} + c + e_t.
 * Negative lambda indicates mean reversion with equilibrium mu = -c / lambda
 * and half-life = -ln(2) / lambda.
 */
export function fitOrnsteinUhlenbeck(series) {
  if (!series || series.length < 8) {
    return { lambda: 0, intercept: 0, equilibrium: series?.[series.length - 1] ?? 0, halfLife: Infinity, r2: 0 };
  }
  const n = series.length - 1;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += series[i];
    sumY += series[i + 1] - series[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;

  let covXY = 0;
  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i++) {
    const dx = series[i] - meanX;
    const dy = series[i + 1] - series[i] - meanY;
    covXY += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }

  if (varX <= 1e-15) {
    return { lambda: 0, intercept: 0, equilibrium: meanX, halfLife: Infinity, r2: 0 };
  }

  const lambda = covXY / varX;
  const intercept = meanY - lambda * meanX;
  const r2 = varY > 1e-15 ? (covXY * covXY) / (varX * varY) : 0;
  const halfLife = lambda < -1e-6 ? -Math.log(2) / lambda : Infinity;
  const equilibrium = lambda < -1e-6 ? -intercept / lambda : meanX;

  return { lambda, intercept, equilibrium, halfLife, r2 };
}

export function garchNextVariance(omega, alpha, beta, epsPrev, varPrev) {
  return omega + alpha * epsPrev * epsPrev + beta * varPrev;
}

export function garchLongRunVariance(omega, alpha, beta) {
  return omega / Math.max(1e-6, 1 - alpha - beta);
}

/**
 * Multi-step GARCH(1,1) variance forecast for steps 1..horizon:
 * E[sigma_{t+h}^2] = V + (alpha + beta)^(h-1) * (varNow - V)
 */
export function garchForecast(omega, alpha, beta, varNow, horizon) {
  const V = garchLongRunVariance(omega, alpha, beta);
  const persist = alpha + beta;
  const out = new Float64Array(horizon);
  let p = 1.0;
  for (let h = 0; h < horizon; h++) {
    out[h] = Math.max(1e-12, V + p * (varNow - V));
    p *= persist;
  }
  return out;
}

// ---------------------------------------------------------------- Level 8: Portfolio & Risk
export function kellyBetFraction(p, b = 1.0) {
  if (b <= 0) return 0;
  return (b * p - (1 - p)) / b;
}

export function kellyContinuous(mu, rf, sigma) {
  if (sigma <= 1e-12) return 0;
  return (mu - rf) / (sigma * sigma);
}

export function parametricVar(sigma, value = 1.0, confidence = 0.95) {
  if (sigma <= 0 || value <= 0) return 0;
  return normPpf(confidence) * sigma * value;
}

export function parametricEs(sigma, value = 1.0, confidence = 0.95) {
  if (sigma <= 0 || value <= 0) return 0;
  const z = normPpf(confidence);
  return ((sigma * normPdf(z)) / (1 - confidence)) * value;
}

export function maxDrawdownFromReturns(returns) {
  if (!returns || returns.length === 0) return 0;
  let equity = 1.0;
  let peak = 1.0;
  let mdd = 0.0;
  for (let i = 0; i < returns.length; i++) {
    equity *= Math.max(0.01, 1 + returns[i]);
    if (equity > peak) peak = equity;
    const dd = (peak - equity) / peak;
    if (dd > mdd) mdd = dd;
  }
  return mdd;
}

// ---------------------------------------------------------------- Level 10: Research & HMM
export function expectedMaxSharpe(nTrials, srStd) {
  if (nTrials <= 1 || srStd <= 0) return 0;
  const a = normPpf(1 - 1 / nTrials);
  const b = normPpf(1 - 1 / (nTrials * Math.E));
  return srStd * ((1 - EULER_GAMMA) * a + EULER_GAMMA * b);
}

export function probabilisticSharpeRatio(sr, srBenchmark, nObs, skew = 0, kurtosis = 3) {
  if (nObs < 2) return 0.5;
  const variance = 1 - skew * sr + ((kurtosis - 1) / 4) * sr * sr;
  if (variance <= 1e-9) return sr >= srBenchmark ? 1 : 0;
  const z = ((sr - srBenchmark) * Math.sqrt(nObs - 1)) / Math.sqrt(variance);
  return normCdf(z);
}

export function deflatedSharpeRatio(sr, nTrials, srStd, nObs, skew = 0, kurtosis = 3) {
  const sr0 = expectedMaxSharpe(nTrials, srStd);
  return probabilisticSharpeRatio(sr, sr0, nObs, skew, kurtosis);
}

/**
 * Fit a 2-state Gaussian HMM via Baum-Welch (EM) on past returns only.
 * State 0 = lower-mean (Bear / Stress), State 1 = higher-mean (Bull / Calm).
 */
export function fitGaussianHmm2State(returns, maxIter = 25) {
  const n = returns.length;
  if (n < 20) {
    return {
      P: [
        [0.88, 0.12],
        [0.12, 0.88],
      ],
      means: [-0.0005, 0.0005],
      stds: [0.003, 0.002],
      pi0: [0.5, 0.5],
    };
  }

  const sorted = [...returns].sort((a, b) => a - b);
  const meanAll = returns.reduce((a, b) => a + b, 0) / n;
  const varAll = returns.reduce((s, r) => s + (r - meanAll) ** 2, 0) / n;
  const sdAll = Math.max(Math.sqrt(varAll), 1e-5);

  let mu = [sorted[Math.floor(n * 0.25)], sorted[Math.floor(n * 0.75)]];
  if (Math.abs(mu[1] - mu[0]) < 1e-6) {
    mu = [meanAll - 0.5 * sdAll, meanAll + 0.5 * sdAll];
  }
  let sd = [sdAll * 1.15, sdAll * 0.85];
  let P = [
    [0.88, 0.12],
    [0.12, 0.88],
  ];
  let pi0 = [0.5, 0.5];

  const lik0 = new Float64Array(n);
  const lik1 = new Float64Array(n);
  const a0 = new Float64Array(n);
  const a1 = new Float64Array(n);
  const c = new Float64Array(n);
  const b0 = new Float64Array(n);
  const b1 = new Float64Array(n);

  const gauss = (x, m, s) => {
    const z = (x - m) / s;
    return Math.max(1e-300, (INV_SQRT_2PI / s) * Math.exp(-0.5 * z * z));
  };

  let prevLl = -Infinity;
  for (let iter = 0; iter < maxIter; iter++) {
    for (let t = 0; t < n; t++) {
      lik0[t] = gauss(returns[t], mu[0], sd[0]);
      lik1[t] = gauss(returns[t], mu[1], sd[1]);
    }

    // Forward pass (scaled)
    let f0 = pi0[0] * lik0[0];
    let f1 = pi0[1] * lik1[0];
    c[0] = Math.max(1e-300, f0 + f1);
    a0[0] = f0 / c[0];
    a1[0] = f1 / c[0];
    let ll = Math.log(c[0]);

    for (let t = 1; t < n; t++) {
      f0 = (a0[t - 1] * P[0][0] + a1[t - 1] * P[1][0]) * lik0[t];
      f1 = (a0[t - 1] * P[0][1] + a1[t - 1] * P[1][1]) * lik1[t];
      c[t] = Math.max(1e-300, f0 + f1);
      a0[t] = f0 / c[t];
      a1[t] = f1 / c[t];
      ll += Math.log(c[t]);
    }

    // Backward pass (scaled)
    b0[n - 1] = 1;
    b1[n - 1] = 1;
    for (let t = n - 2; t >= 0; t--) {
      const invC = 1 / c[t + 1];
      b0[t] = (P[0][0] * lik0[t + 1] * b0[t + 1] + P[0][1] * lik1[t + 1] * b1[t + 1]) * invC;
      b1[t] = (P[1][0] * lik0[t + 1] * b0[t + 1] + P[1][1] * lik1[t + 1] * b1[t + 1]) * invC;
    }

    // M-step
    let w0 = 0;
    let w1 = 0;
    let m0Num = 0;
    let m1Num = 0;
    let xi00 = 0;
    let xi01 = 0;
    let xi10 = 0;
    let xi11 = 0;

    for (let t = 0; t < n; t++) {
      const g0 = a0[t] * b0[t];
      const g1 = a1[t] * b1[t];
      const gSum = Math.max(1e-300, g0 + g1);
      const p0 = g0 / gSum;
      const p1 = g1 / gSum;
      if (t === 0) pi0 = [p0, p1];
      w0 += p0;
      w1 += p1;
      m0Num += p0 * returns[t];
      m1Num += p1 * returns[t];

      if (t < n - 1) {
        const t00 = a0[t] * P[0][0] * lik0[t + 1] * b0[t + 1];
        const t01 = a0[t] * P[0][1] * lik1[t + 1] * b1[t + 1];
        const t10 = a1[t] * P[1][0] * lik0[t + 1] * b0[t + 1];
        const t11 = a1[t] * P[1][1] * lik1[t + 1] * b1[t + 1];
        const xSum = Math.max(1e-300, t00 + t01 + t10 + t11);
        xi00 += t00 / xSum;
        xi01 += t01 / xSum;
        xi10 += t10 / xSum;
        xi11 += t11 / xSum;
      }
    }

    const nextMu0 = w0 > 1e-6 ? m0Num / w0 : mu[0];
    const nextMu1 = w1 > 1e-6 ? m1Num / w1 : mu[1];

    let v0Num = 0;
    let v1Num = 0;
    for (let t = 0; t < n; t++) {
      const g0 = a0[t] * b0[t];
      const g1 = a1[t] * b1[t];
      const gSum = Math.max(1e-300, g0 + g1);
      const p0 = g0 / gSum;
      const p1 = g1 / gSum;
      v0Num += p0 * (returns[t] - nextMu0) ** 2;
      v1Num += p1 * (returns[t] - nextMu1) ** 2;
    }

    mu = [nextMu0, nextMu1];
    sd = [
      Math.max(sdAll * 0.25, Math.sqrt(v0Num / Math.max(w0, 1e-6))),
      Math.max(sdAll * 0.25, Math.sqrt(v1Num / Math.max(w1, 1e-6))),
    ];

    const r0 = Math.max(1e-6, xi00 + xi01);
    const r1 = Math.max(1e-6, xi10 + xi11);
    // Slight Dirichlet smoothing prevents absorbing states on short intraday windows
    P = [
      [(xi00 + 0.5) / (r0 + 0.7), (xi01 + 0.2) / (r0 + 0.7)],
      [(xi10 + 0.2) / (r1 + 0.7), (xi11 + 0.5) / (r1 + 0.7)],
    ];

    if (Math.abs(ll - prevLl) < 1e-6) break;
    prevLl = ll;
  }

  // Sort states so state 0 = Bear (lower mean), state 1 = Bull (higher mean)
  if (mu[0] > mu[1]) {
    mu = [mu[1], mu[0]];
    sd = [sd[1], sd[0]];
    pi0 = [pi0[1], pi0[0]];
    P = [
      [P[1][1], P[1][0]],
      [P[0][1], P[0][0]],
    ];
  }

  return { P, means: mu, stds: sd, pi0 };
}

/**
 * Strictly causal single-step forward filter update: P(s_t | r_1..r_t).
 */
export function hmmFilterStep(ret, priorProbs, P, means, stds) {
  const pred0 = priorProbs[0] * P[0][0] + priorProbs[1] * P[1][0];
  const pred1 = priorProbs[0] * P[0][1] + priorProbs[1] * P[1][1];
  const g0 = (INV_SQRT_2PI / stds[0]) * Math.exp(-0.5 * ((ret - means[0]) / stds[0]) ** 2);
  const g1 = (INV_SQRT_2PI / stds[1]) * Math.exp(-0.5 * ((ret - means[1]) / stds[1]) ** 2);
  const u0 = pred0 * Math.max(1e-300, g0);
  const u1 = pred1 * Math.max(1e-300, g1);
  const s = u0 + u1;
  return s > 0 ? [u0 / s, u1 / s] : [0.5, 0.5];
}

// ------------------------------------------------ Proper Scoring & Calibration
// Inspired by Fundamental Research Labs "Catalyst Forecast Training" (2026):
// Pinball loss (quantile calibration), Brier score (probabilistic direction),
// Murphy Forecast Skill Score, and Factor-Neutral Information Ratio.

export const Z_90 = 1.2815515655446004; // normPpf(0.90)

/**
 * Quantile (pinball) loss for quantile level tau in (0, 1).
 * L_tau(y, qHat) = max(tau * (y - qHat), (tau - 1) * (y - qHat))
 */
export function pinballLoss(y, qHat, tau = 0.5) {
  const diff = y - qHat;
  return diff >= 0 ? tau * diff : (tau - 1) * diff;
}

/**
 * Average Pinball Loss across P10, P50, P90 scalar quantile forecasts.
 * Naive random-walk baseline has p10 = p50 = p90 = 0 (pct return),
 * whose average pinball loss is ((0.1 + 0.5 + 0.9)/3)*y if y>=0 or ((0.9+0.5+0.1)/3)*|y| = 0.5*|y|.
 */
export function multiQuantilePinballLoss(actualPct, p10Pct, p50Pct, p90Pct) {
  const l10 = pinballLoss(actualPct, p10Pct, 0.1);
  const l50 = pinballLoss(actualPct, p50Pct, 0.5);
  const l90 = pinballLoss(actualPct, p90Pct, 0.9);
  return (l10 + l50 + l90) / 3;
}

/**
 * Brier score for binary event (actualUp in {0, 1}) and probability probUp in [0, 1].
 * Naive 50/50 baseline has Brier score = 0.25.
 */
export function brierScore(probUp, actualUp) {
  const p = Math.max(0.01, Math.min(0.99, probUp));
  const y = actualUp ? 1 : 0;
  return (p - y) * (p - y);
}

/**
 * Murphy Forecast Skill Score: 100% * (1 - modelError / baselineError).
 * 0% = no-skill baseline, 100% = perfect oracle, negative = worse than baseline.
 */
export function forecastSkillScore(modelErr, baselineErr) {
  if (!Number.isFinite(modelErr) || !Number.isFinite(baselineErr) || baselineErr <= 1e-9) {
    return 0;
  }
  const raw = 100 * (1 - modelErr / baselineErr);
  return Math.max(-100, Math.min(100, raw));
}

/**
 * Calibrated directional probability P(UP) from predictive log-return mean & std,
 * gently temperature-shrunk toward 0.5 to prevent overconfident Brier penalties.
 */
export function calibratedProbUp(logRetK, logStdK, temperature = 1.25) {
  const safeStd = Math.max(logStdK || 0, 1e-5) * temperature;
  const p = normCdf(logRetK / safeStd);
  return Math.max(0.08, Math.min(0.92, p));
}

/**
 * Information Ratio (IR) of idiosyncratic (factor-neutral) excess directional returns.
 * Returns per-session annualized-style IR scaled by sqrt(n / 12) or raw mean/std.
 */
export function informationRatio(idioReturns) {
  if (!idioReturns || idioReturns.length < 3) return { ir: 0, mean: 0, std: 0, n: idioReturns?.length || 0 };
  const n = idioReturns.length;
  const mean = idioReturns.reduce((a, b) => a + b, 0) / n;
  const variance = idioReturns.reduce((a, r) => a + (r - mean) ** 2, 0) / Math.max(1, n - 1);
  const std = Math.sqrt(Math.max(variance, 0));
  const ir = std > 1e-9 ? (mean / std) * Math.sqrt(Math.min(n, 78)) : 0;
  return { ir, mean, std, n };
}
