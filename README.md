# BOCPD Real-Time Intraday Stock Predictor

Interactive intraday forecasting dashboard running **Volume-Adaptive Bayesian Online Changepoint Detection (BOCPD)** alongside **OrderFlow (CLV + CMF + VWAP)**, **EMA+Vol**, **AR(1)**, and an **Online Adaptive Hedge Ensemble**—forecasting **+5m, +15m, +30m, +60m, and EOD** price targets with side-aware (Long & Short) asymmetric directional error scoring.

**Live Demo (GitHub Pages):** [https://msanvido.github.io/stockpredictor/](https://msanvido.github.io/stockpredictor/)

## Features

- **Volume-Adaptive & Event-Aware BOCPD (`src/bocpd.js`, `src/events.js`):** Adams & MacKay (2007) Normal-Inverse-Gamma conjugate engine extended with volume-adaptive hazard rate $h_t$, volume-weighted Bayesian evidence updates, order-flow & news-sentiment tilted changepoint reset priors, and causal time-decayed news/earnings pulses that boost hazard and widen ±1σ/±2σ cones.
- **News, Earnings & Catalyst Simulator (`src/events.js`, `server.py`):** Fetches live timestamped company headlines (Yahoo Finance search) and upcoming earnings dates (Nasdaq) via `/api/events`, plots vertical event markers & headline hover tooltips on the chart, displays an earnings countdown badge, and includes a **`+ Inject Event`** simulator to stress-test hypothetical catalysts (e.g., earnings beat, downgrade, legal probe).
- **Multi-Model Ensemble & Quant Math (`src/models.js`, `src/quantmath.js`, `src/botstack.js`):** Blends **BOCPD**, **OrderFlow (CLV + CMF + VWAP)**, **OU-GARCH (Level 5 Ornstein-Uhlenbeck Half-Life + GARCH(1,1))**, **RegimeHMM (Level 10 2-State Causal Gaussian HMM)**, **MarketBeta (`QQQ`/`SPY` Lead-Lag & Beta Residual)**, **BotStack (7-Indicator Trend Bot)**, **EMA+Vol**, and **AR(1)** via **Per-Horizon Online Adaptive Hedge Weighters** driven by Asymmetric Directional Loss, with a 5 bps spread deadzone (`HOLD`) filter.
- **7-Indicator Trading Bot Stack & Causal Ablation (`src/botstack.js`):** Implements **McGinley Dynamic (14)** baseline, **ATR (14)** fixed 1.5× stop & 1% equity risk sizing, **ADX (14) > 25** chop filter, **Supertrend (10, 3)** directional confirmation, **RSI (14) midline 50** momentum confirmation (zero 70/30 overbought exits), **Bollinger Band Width (20, 2)** expansion filter, and **Donchian Channel (20)** shifted `[1]` mechanical exit—complete with toggleable price-chart overlays and a 5-variant causal intraday backtest & ablation table.
- **Pullback vs. Falling Knife · BX + Market Structure (`src/pullback.js`):** Pairs a Green/Red **Smart Money Trading Band** (middle-line discount entry + Equal-High target + Red-band close stop) with **Multi-Timeframe BX** (`RSI(14) > 14-SMA` strictly one timeframe up: `5m→15m` or `15m→60m`), enforcing the 5-state Entry Decision Matrix (*Conditions Met*, *Don't Chase*, *Skip Falling Knife*, *No Setup*, *Hold the Plan*—BX as entry filter only, never an exit), 4-point Pre-Entry Checklist, toggleable chart band overlay, and a causal Qualified Pullbacks vs. Skipped Falling Knives comparison table.
- **Stat-Arb & Pairs Dislocation Scanner (`src/statarb.js`):** Scans cointegrated equity pairs (`NVDA/AMD`, `AAPL/MSFT`, `AMZN/MSFT`, `META/GOOGL`, `QQQ/SPY`, and ETF residuals) for rolling OLS hedge ratios ($\beta$), spread Z-scores, OU half-lives, lag-1 lead-lag, BOCPD spread-break protection, and 60-minute cross-sectional basket dispersion.
- **Risk Sizing & Statistical Significance:** Incorporates tested formulas adapted from [`51bodila/quant-trading-math`](https://github.com/51bodila/quant-trading-math)—**Half-Kelly sizing**, **95% Parametric VaR & Expected Shortfall (ES/CVaR)**, **Max Drawdown**, **Sharpe t-stat / p-value**, and **Deflated Sharpe Ratio (DSR)** across `N=30` model×horizon trials.
- **Side-Aware Historical Error Chart (`src/chart.js`):** High-DPI two-pane Canvas chart overlaying historical actual vs. past predicted values, ±1σ/±2σ BOCPD uncertainty cones, `SHIFT` regime markers, and a synchronized Directional Edge ($d \times r$) sub-chart with `Both / Long / Short` filtering.
- **Real-Time & Replay Modes (`src/app.js`, `src/data.js`, `server.py`):** Works statically on GitHub Pages (with parallel proxy racing + offline fallback) or locally with `server.py` for direct same-origin live Yahoo Finance 5-minute data including extended hours.

## Running Locally (Recommended for Live Yahoo Finance Data)

Start the built-in zero-dependency Python server, which serves the UI and proxies `/api/chart` directly to Yahoo Finance without third-party CORS proxies:

```bash
python3 server.py
```

Then open [http://localhost:8080](http://localhost:8080).

## Project Structure

- `index.html` — Dashboard layout & controls
- `styles.css` — Layered dark trading terminal theme
- `server.py` — Local static server + same-origin `/api/chart` & `/api/events` proxies
- `src/bocpd.js` — Volume- & event-adaptive NIG BOCPD engine + ±1σ / ±2σ cones
- `src/events.js` — Live company news & earnings fetcher, headline classifier/scorer, and causal event pulse engine
- `src/models.js` — `OrderFlowModel`, `EMATrendModel`, `AR1MeanReversionModel`, asymmetric directional scoring, and `AdaptiveEnsembleWeighter`
- `src/botstack.js` — 7-Indicator Trading Bot Stack (`McGinley Dynamic`, `ATR`, `ADX`, `Supertrend`, `RSI 50`, `Bollinger Band Width`, `Donchian Channel`), causal backtest/ablation suite, and `BotStackModel`
- `src/pullback.js` — Pullback vs. Falling Knife engine (Green/Red Trading Band, one-timeframe-up BX `RSI vs 14-SMA`, 5-state Decision Matrix, and causal falling-knife filter backtest)
- `src/data.js` — Live 5-minute bar fetcher (local `/api/chart`, CORS proxy fallback, synthetic regime-switching fallback)
- `src/chart.js` — High-DPI synchronized two-pane Canvas chart with rich hover tooltips
- `src/app.js` — Live polling, Replay mode, side-aware scorecard, and prediction ledger
