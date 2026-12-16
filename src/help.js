/**
 * Contextual Help & Computation Explanations for every prediction, model,
 * horizon card, and quantitative diagnostic across the dashboard.
 */

export const HELP_TOPICS = {
  // === TOP KPI METRICS ===
  bocpd_runlen: {
    title: 'BOCPD Run Length',
    tag: 'Regime Persistence',
    what: 'Estimates how many consecutive 5-minute bars the stock has stayed in its current statistical return/volatility regime.',
    how: 'Adams & MacKay (2007) Bayesian Online Changepoint Detection maintains a posterior distribution P(r_t | x_{1:t}) over run length r_t using a conjugate Normal-Inverse-Gamma (NIG) prior and Student-t predictive likelihood. The displayed value is E[r_t] = Σ r · P(r_t).',
    read: 'A sudden drop toward 1–5 bars signals a fresh regime break (trend reversal or volatility shock); high values mean the current drift/vol regime is stable.',
  },
  bocpd_cp: {
    title: 'Changepoint Probability P(R = 0)',
    tag: 'Breakout / Reversal Alert',
    what: 'Real-time probability that the latest 5-minute bar started a brand-new price/volatility regime.',
    how: 'Computed from the changepoint mass P(r_t = 0) with a volume-, VIX-, and news-adaptive hazard rate h_t = (1/λ) × volMult × vixMult × eventMult. High volume surges, elevated ^VIX, and breaking headlines raise h_t so the model pivots faster.',
    read: 'Above ~5% (or a vertical amber Shift line on the chart) means historical drift is likely stale and uncertainty cones widen automatically.',
  },
  order_flow: {
    title: 'Order Flow & Relative Volume',
    tag: 'Intraday Microstructure',
    what: 'Measures buying vs. selling pressure and whether volume is abnormal for this exact time of day.',
    how: 'Computes Close Location Value CLV = ((C−L)−(H−C))/(H−L), 12-bar Chaikin Money Flow (CMF), rolling 78-bar VWAP, and Time-of-Day normalized relative volume (blending 65% prior-day same-clock-slot median with 35% rolling mean). Blends live L1 OFI when connected.',
    read: 'Positive CMF + Buy Pressure with RelVol > 1.3× confirms institutional accumulation; low RelVol rallies stretched far above VWAP tend to revert.',
  },
  pred_vol: {
    title: 'Predicted Volatility (Annualized)',
    tag: 'Posterior Predictive σ',
    what: 'Forward-looking annualized volatility expected over the next bar, used to size uncertainty cones and risk bounds.',
    how: 'Computed from the BOCPD Student-t posterior mixture variance across all active run lengths, scaled to annualized units via σ_ann = σ_5m × √(252 × 78).',
    read: 'Higher volatility widens the ±1σ/±2σ cones and P10–P90 forecast bands so directional probabilities stay calibrated.',
  },

  // === ACTIVE BRIEF ===
  active_call: {
    title: 'Active Prediction Call',
    tag: 'Primary Ensemble Target',
    what: 'States the exact future timestamp and price the Adaptive Ensemble is predicting for the currently selected horizon.',
    how: 'Weighted combination of all 7 causal base models using per-horizon online Hedge weights, tilted by ET session phase and Dealer GEX, refined by 1m microstructure (for +1m/+5m), and calibrated via Adaptive Conformal Inference.',
    read: 'Calls inside the ±0.05% (5 bps) spread/slippage deadzone are tagged HOLD so tiny noise moves are not forced into LONG/SHORT trades.',
  },
  window_winner: {
    title: 'Past-Window Winner',
    tag: 'Rolling Model Leader',
    what: 'Shows which predictor achieved the lowest Asymmetric Directional Loss over the most recent 78-bar (~1 trading day) window for the selected horizon.',
    how: 'Evaluates every model strictly out-of-sample on scored predictions in the last 78 bars using Asymmetric Loss: wrong direction is penalized 2×, exact/shortfall is 1×, and directional overshoot (stock moved even further in the predicted direction) is discounted 0.35×.',
    read: 'The 3-block timeline underneath shows how the winning model changes across intraday regimes (e.g., OU-GARCH winning midday vs. BOCPD/OrderFlow winning breakouts).',
  },

  // === QUANT MODELS (SCORECARD & CHART) ===
  model_ensemble: {
    title: 'Adaptive Ensemble (Hedge)',
    tag: 'Meta-Predictor',
    what: 'The primary combined forecast that dynamically shifts weight toward whichever models are currently most accurate for each specific horizon.',
    how: 'Per-horizon Multiplicative Weights (Hedge) updates w_m ∝ prior_m × exp(−η · EWMA_Loss_m) using 70% Asymmetric Directional Loss + 30% Quantile Pinball Loss, tilted by ET session phase & Options GEX, refined by 1m flow (+1m/+5m), and calibrated via Adaptive Conformal Inference.',
    read: 'Uses the Law of Total Variance (within-model variance + cross-model disagreement) so uncertainty widens automatically when base models disagree.',
  },
  model_bocpd: {
    title: 'BOCPD (Bayesian Changepoint)',
    tag: 'Regime-Switching Model',
    what: 'Predicts multi-horizon return drift and ±1σ/±2σ cones by weighting only bars belonging to the current statistical regime.',
    how: 'Maintains a Normal-Inverse-Gamma posterior for every possible run length r_t. High-volume bars carry stronger Bayesian evidence weight (√RelVol), and fresh regimes (r_t = 0) tilt their reset prior toward active order flow and priced-in-adjusted news sentiment.',
    read: 'Excels right after breakouts, earnings reactions, or volatility shifts when standard fixed-window moving averages lag badly.',
  },
  model_orderflow: {
    title: 'OrderFlow (CMF + VWAP)',
    tag: 'Microstructure Model',
    what: 'Forecasts short-term order-flow continuation paired with medium-term mean reversion toward intraday VWAP.',
    how: 'Projects signed composite flow pressure (CLV + CMF + live L1 OFI) with exponential decay (0.78^k) across +1m..+15m, while pulling stretched low-volume deviations back toward the rolling 78-bar VWAP.',
    read: 'Strongest on +1m to +15m horizons when volume surges confirm directional buying or selling pressure.',
  },
  model_ougarch: {
    title: 'OU-GARCH (Mean Reversion + Vol)',
    tag: 'Stochastic Process',
    what: 'Models price as an Ornstein-Uhlenbeck mean-reverting process around its rolling equilibrium with GARCH(1,1) clustered volatility.',
    how: 'Fits AR(1) on log-prices to estimate mean-reversion speed θ and Half-Life = ln(2)/θ, then forecasts E[P_{t+k}] pulling toward the rolling mean while GARCH(1,1) σ²_t = ω + αr²_{t-1} + βσ²_{t-1} projects volatility.',
    read: 'Strongest during midday chop, positive dealer GEX pinning, or overextended intraday spikes.',
  },
  model_hmm: {
    title: 'RegimeHMM (2-State Gaussian HMM)',
    tag: 'Hidden Markov Model',
    what: 'Classifies the market into latent Bull/Calm vs. Bear/Volatile states and forecasts regime-conditional expected returns.',
    how: 'Runs a strictly causal forward filter P(s_t | r_{1:t}) over a 2-state Gaussian HMM with transition matrix A, projecting multi-step state probabilities π_{t+k} = π_t · A^k and weighting each state’s drift and variance.',
    read: 'Smoothly dampens bullish calls when the latent Bear/High-Vol state probability rises.',
  },
  model_marketbeta: {
    title: 'MarketBeta (2-Factor + ^VIX)',
    tag: 'Cross-Asset Residual Model',
    what: 'Predicts stock-specific catch-up and residual spread reversion relative to both the broad market (QQQ/SPY) and its Sector ETF (e.g., SMH, IGV, XLY).',
    how: 'Estimates rolling 2-factor orthogonalized OLS betas (β_mkt, β_sec), lag-1 lead-lag correlations, and an OU mean-reversion half-life on the 2-factor neutralized log spread s_t = ln(P) − β_m·ln(Mkt) − β_s·ln(Sec), damped under ^VIX stress.',
    read: 'Captures situations where a stock lags an ETF move or overshoots its sector and snaps back.',
  },
  model_ema: {
    title: 'EMA+Vol (Trend Momentum)',
    tag: 'Momentum Model',
    what: 'Projects short-term directional trend continuation confirmed by relative trading volume.',
    how: 'Blends fast (6-bar) and slow (20-bar) EMA slope & spread, scaled by a smoothed volume-confirmation factor (√RelVol) and damped geometrically (0.88^k) across longer horizons.',
    read: 'Performs best in clean trending sessions (open breakouts or steady institutional trend days) and weakens in sideways chop.',
  },
  model_ar1: {
    title: 'AR(1) (Bid-Ask Bounce)',
    tag: 'Autoregressive Model',
    what: 'Captures short-horizon return autocorrelation (microstructure bid-ask bounce or brief serial momentum).',
    how: 'Fits a rolling 60-bar AR(1) regression r_t = μ + φ·r_{t-1} + ε_t and iterates the analytical multi-step expectation across horizons.',
    read: 'Negative φ captures 5-minute snapback after sharp single-bar moves; positive φ captures brief continuation.',
  },

  // === LLM PANEL ===
  llm_forecast: {
    title: 'On-Demand LLM Catalyst Forecaster',
    tag: 'Catalyst + Quant Synthesis',
    what: 'Generates P10/P50/P90 price targets, P(UP), priced-in catalyst judgment, and written rationale on demand using your configured LLM.',
    how: 'Sends a strictly causal point-in-time snapshot (18 bars, BOCPD/OrderFlow/OU-GARCH/HMM/2F-Beta/VIX, live Options IV/GEX, TOD/1m flow, Conformal coverage, earnings/PEAD, headlines, and your LLM’s own scored track record). Optional Bull-vs-Bear mode runs a 2-step adversarial debate first.',
    read: 'Never runs automatically (zero surprise API spend). Every run is logged into the Live Prediction Ledger under "LLM (On-Demand)" so its real accuracy is audited.',
  },

  // === QUANT RISK & EDGE DIAGNOSTICS ===
  ou_garch: {
    title: 'GARCH(1,1) & OU Half-Life',
    tag: 'Volatility & Mean Reversion',
    what: 'Measures how fast volatility clusters and how quickly price deviations revert halfway back to fair value.',
    how: 'GARCH(1,1) updates conditional variance σ²_t = ω + αr²_{t-1} + βσ²_{t-1}; Ornstein-Uhlenbeck fits Δln(P) on ln(P_{t-1}) to compute Half-Life = −ln(2)/ln(1+β) and lag-1 return autocorrelation ρ₁.',
    read: 'Short half-lives (< 60m) favor mean-reversion; infinite/long half-lives indicate a trending regime.',
  },
  hmm_regime: {
    title: 'Gaussian HMM Regime',
    tag: 'Latent Market State',
    what: 'Infers the probability that the stock is currently in a Bull/Low-Vol vs. Bear/High-Vol hidden regime.',
    how: 'Causal Baum-Welch / forward-algorithm recursion P(s_t | r_{1:t}) updated bar-by-bar with zero future lookahead, plus expected regime duration 1/(1 − A_{ii}).',
    read: 'Bar leans green when P(Bull) > 60% and red when P(Bear) dominates.',
  },
  dsr_sig: {
    title: 'Edge Significance & Deflated Sharpe (DSR)',
    tag: 'Overfitting Guard',
    what: 'Tests whether the Ensemble’s historical directional edge is statistically real or could be random chance across multiple tested models/horizons.',
    how: 'Computes the annualized Sharpe t-statistic and Bailey & López de Prado’s Deflated Sharpe Ratio (DSR) adjusting for skewness, kurtosis, sample size, and N = 30 multiple-testing trials.',
    read: 'DSR ≥ 90% with t-stat > 2 indicates genuine statistical significance rather than short-window luck.',
  },
  kelly_size: {
    title: 'Half-Kelly (High-Conviction Sizing)',
    tag: 'Position Sizing & Tail Risk',
    what: 'Suggests a conservative maximum capital fraction for high-conviction calls (where ≥5/7 models agree and edge clears the 5 bps deadzone).',
    how: 'Computes f* = 0.5 × (p·b − (1−p)) / b from empirical win rate p and payoff ratio b = AvgWin/AvgLoss, capped at 25%, alongside parametric 95% VaR, Expected Shortfall (ES), and realized Max Drawdown.',
    read: 'Shows 0.0% whenever empirical edge is negative or too noisy — protecting capital instead of over-betting.',
  },
  murphy_skill: {
    title: 'Forecast Skill Score (Murphy)',
    tag: 'Proper Scoring Rules',
    what: 'Grades both the P10/P50/P90 price distribution accuracy and P(UP) probability calibration against a naive zero-move / 50-50 baseline.',
    how: 'Combines 60% Multi-Quantile Pinball Skill (1 − Pinball / BaselinePinball) and 40% Brier Skill (1 − Brier / 0.25), inspired by Catalyst Forecast Training.',
    read: 'Above 0% means the model genuinely beats a naive random-walk baseline; negative means bands or probabilities need tightening/widening.',
  },
  contrarian_idio: {
    title: 'Contrarian & Idiosyncratic Alpha (IR)',
    tag: 'Beta-Neutral Skill',
    what: 'Tracks how often the Ensemble takes a contrarian call against the base-model majority and measures pure stock-specific alpha net of market beta.',
    how: 'Subtracts β × benchmark return from each realized return (r_idio = r_stock − β·r_bench) and computes the Information Ratio IR = mean(d·r_idio) / std(d·r_idio).',
    read: 'Positive Idio IR confirms the predictor is finding stock-specific edge rather than just riding QQQ/SPY momentum.',
  },

  // === LIVE EDGE STRIP ===
  options_gex: {
    title: 'Options IV, Expected Move & Dealer GEX',
    tag: 'Forward Options Market',
    what: 'Extracts forward-looking volatility, directional skew, and dealer hedging pressure from the live near-term options chain.',
    how: 'Fetches live near-expiry calls & puts via /api/options (Nasdaq + Yahoo fallback), solves Black-Scholes IV & Gamma per strike, computes 0.85× ATM Straddle Expected Move, Put/Call ratios, Max Pain, Call/Put Walls, and Net Dealer GEX = Σ(CallGamma·OI − PutGamma·OI)·100·S²·0.01.',
    read: 'Positive GEX (PINNING) suppresses breakouts and boosts OU-GARCH mean reversion; Negative GEX (AMPLIFYING) accelerates breakouts and boosts BOCPD/OrderFlow.',
  },
  tod_micro1m: {
    title: 'Time-of-Day Seasonality & 1m Microstructure',
    tag: 'Clock-Aware + 1-Min Flow',
    what: 'Normalizes volume against the same ET clock slot on prior days and feeds high-frequency 1-minute order flow into +1m and +5m forecasts.',
    how: 'Compares current 5m volume to strictly prior trading days at the same ET 5m slot (OPEN / MORNING / MIDDAY / AFTERNOON / CLOSE) and extracts causal 1-minute VWAP slope, 3m-vs-12m volume acceleration, weighted 1m CLV micro-flow, and 3m z-score exhaustion.',
    read: 'Prevents false open-bell volume spikes and catches fast 1-minute micro-reversals invisible on 5-minute bars.',
  },
  two_factor_vix: {
    title: '2-Factor Sector Beta & ^VIX Regime',
    tag: 'Macro + Sector Neutralization',
    what: 'Separates broad market moves (QQQ/SPY), sector rotation (e.g., SMH/IGV/XLY/XLC), and global volatility stress (^VIX) from stock-specific price action.',
    how: 'Runs rolling 2-variable OLS regression for orthogonalized Market β and Sector β, tracks the 2-factor residual Spread Z-score, and classifies ^VIX into CALM (<15), NORMAL (15–22), ELEVATED (22–30), or STRESS (>30).',
    read: 'Elevated/Stress ^VIX raises BOCPD changepoint alertness and damps aggressive mean-reversion bets.',
  },
  conformal_aci: {
    title: 'Adaptive Conformal Calibration (ACI) & IndexedDB',
    tag: 'Self-Calibrating Bands',
    what: 'Automatically adjusts P10–P90 band widths so empirical 80% coverage actually hits ~80%, softens overconfident P(UP) calls, and persists learning across browser sessions.',
    how: 'Runs Gibbs & Candès (2021) Adaptive Conformal Inference (α_{t+1} = α_t + γ(0.20 − miss_t)) plus online logit temperature SGD on every scored Ensemble call, saving weights & history locally in browser IndexedDB.',
    read: 'Scale > 1.00× means bands widened for fat tails; Temp > 1.00 means raw probabilities were overconfident and softened. Click Reset DB to start fresh.',
  },
  l1_ofi: {
    title: 'Live Level-1 Order Book (OFI)',
    tag: 'Optional BYOK Real-Time Feed',
    what: 'Replaces OHLCV bar-based buying/selling proxies with true real-time bid/ask size imbalance, spread (bps), and signed trade-flow delta.',
    how: 'Connects directly from your browser via WebSocket (Finnhub, Alpaca IEX, or Polygon.io) using keys cached only in browser localStorage. Computes Quote OFI = (BidSz−AskSz)/(BidSz+AskSz) + 60s Lee-Ready signed Trade OFI and blends into +1m/+5m forecasts.',
    read: 'Leave Disabled to run completely key-free on Yahoo Finance, or add a free Finnhub/Alpaca key under L1 Setup.',
  },

  // === TABLES & PANELS ===
  live_ledger: {
    title: 'Live Prediction Ledger',
    tag: 'Strictly Causal Audit Log',
    what: 'Logs every timestamped prediction (Entry → Predicted vs. Actual) and scores it causally once the exact target minute arrives.',
    how: '+1m calls are generated strictly before the encompassing 5m bar closes and scored against exact Yahoo 1-minute closes; +5m..+60m calls score on matching 5m closes. Live predictions are locked upon publication so past calls never rewrite retroactively.',
    read: 'Use the model & horizon filters to audit Ensemble, any individual quant model, or your on-demand LLM calls side-by-side.',
  },
  events_pead: {
    title: 'News, Earnings, PEAD & Priced-In Pulse',
    tag: 'Causal Event Engine',
    what: 'Converts live headlines, analyst actions, dividends, splits, and 4-quarter earnings surprise history (PEAD) into a causal hazard & drift pulse.',
    how: 'Scores each event strictly after its publication time with exponential decay, then applies Priced-In Attenuation: if the stock already moved sharply in the news direction since publication, residual sentiment is discounted automatically.',
    read: 'Use the Catalyst Simulator bar to test how a hypothetical earnings beat, upgrade, or regulatory headline shifts live forecasts and cones.',
  },
  stat_arb: {
    title: 'Stat-Arb & Pairs Dislocation Scanner',
    tag: 'Active-Stock Relative Value',
    what: 'Scans the active stock against its closest sector peers and benchmark ETFs for statistically stretched mean-reverting spreads.',
    how: 'Computes OLS hedge ratio β, log-price spread Z-score, Ornstein-Uhlenbeck half-life, lag-1 lead-lag correlation, and runs a dedicated BOCPD spread-break check to guard against broken cointegration.',
    read: 'Strongest setups show |Z| ≥ 1.8σ, finite OU half-life (< 4h), and an "Intact" BOCPD Spread status (no structural break).',
  },
};

export function buildHorizonHelp(hKey, ctx = {}) {
  const labels = { '1m': '+1 Minute', '5m': '+5 Minutes', '15m': '+15 Minutes', '30m': '+30 Minutes', '60m': '+60 Minutes' };
  const label = labels[hKey] || `+${hKey}`;
  const isShort = hKey === '1m' || hKey === '5m';
  const weights = ctx.weights || {};
  const topModels = Object.entries(weights)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([m, w]) => `${m} (${Math.round(w * 100)}%)`)
    .join(', ');

  const extraShort = isShort
    ? ' Includes causal 1-minute microstructure refinement (1m VWAP slope, volume acceleration, 3m exhaustion) and live L1 OFI when connected.'
    : ' Blends longer-horizon OU mean reversion, 2-factor sector spread reversion, and BOCPD regime drift.';

  const ens = ctx.ens;
  const liveLine = ens
    ? ` Live ${label}: P50 $${ens.price.toFixed(2)} (${ens.expectedPct >= 0 ? '+' : ''}${ens.expectedPct.toFixed(2)}%), P10–P90 $${ens.p10.toFixed(2)}–$${ens.p90.toFixed(2)}, P(UP) ${Math.round((ens.probUp ?? 0.5) * 100)}%.`
    : '';

  return {
    title: `${label} Ensemble Forecast`,
    tag: isShort ? 'Ultra-Short Horizon' : 'Intraday Horizon',
    what: `Predicts the ${hKey === '1m' ? '1-minute' : '5-minute'} closing price ${label} ahead, along with its calibrated 80% range (P10–P90), P(UP), BOCPD ±1σ band, and GARCH 95% VaR/ES.${liveLine}`,
    how: `Combines all 7 base models using dedicated ${label} online Hedge weights${topModels ? ` (top active weights: ${topModels})` : ''}, tilted by ET session phase & Options Dealer GEX, scaled by Options IV & Adaptive Conformal Calibration.${extraShort}`,
    read: 'Click anywhere on the card body to lock the main chart’s historical error overlay and diagnostics onto this horizon.',
  };
}
