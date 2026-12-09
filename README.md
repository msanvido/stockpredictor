# BOCPD Real-Time Intraday Stock Predictor

Interactive intraday forecasting dashboard running **Volume-Adaptive Bayesian Online Changepoint Detection (BOCPD)** alongside **OrderFlow (CLV + CMF + VWAP)**, **EMA+Vol**, **AR(1)**, and an **Online Adaptive Hedge Ensemble**—forecasting **+5m, +15m, +20m, +30m, and +60m** price targets with side-aware (Long & Short) asymmetric directional error scoring.

**Live Demo (GitHub Pages):** [https://msanvido.github.io/stockpredictor/](https://msanvido.github.io/stockpredictor/)

## Features

- **Volume-Adaptive BOCPD (`src/bocpd.js`):** Adams & MacKay (2007) Normal-Inverse-Gamma conjugate engine extended with volume-adaptive hazard rate $h_t$, volume-weighted Bayesian evidence updates, and order-flow tilted changepoint reset priors.
- **Order-Flow & Multi-Model Ensemble (`src/models.js`):** Causal Close Location Value (CLV), Relative Volume, 12-bar Chaikin Money Flow (CMF), and 78-bar Rolling VWAP, combined via an **Online Adaptive Hedge Weighter** driven by Asymmetric Directional Loss (lightly penalizing favorable overshoots, heavily penalizing wrong-way calls).
- **Side-Aware Historical Error Chart (`src/chart.js`):** High-DPI two-pane Canvas chart overlaying historical actual vs. past predicted values, ±1σ/±2σ BOCPD uncertainty cones, `SHIFT` regime markers, and a synchronized Directional Edge ($d \times r$) sub-chart with `Both / Long / Short` filtering.
- **Real-Time & Replay Modes (`src/app.js`, `src/data.js`, `server.py`):** Works statically on GitHub Pages (using public/custom CORS proxy + offline fallback) or locally with `server.py` for direct same-origin live Yahoo Finance 5-minute data including extended hours.

## Running Locally (Recommended for Live Yahoo Finance Data)

Start the built-in zero-dependency Python server, which serves the UI and proxies `/api/chart` directly to Yahoo Finance without third-party CORS proxies:

```bash
python3 server.py
```

Then open [http://localhost:8080](http://localhost:8080).

## Project Structure

- `index.html` — Dashboard layout & controls
- `styles.css` — Layered dark trading terminal theme
- `server.py` — Local static server + same-origin `/api/chart` Yahoo Finance proxy
- `src/bocpd.js` — Volume-adaptive NIG BOCPD engine + ±1σ / ±2σ cones
- `src/models.js` — `OrderFlowModel`, `EMATrendModel`, `AR1MeanReversionModel`, asymmetric directional scoring, and `AdaptiveEnsembleWeighter`
- `src/data.js` — Live 5-minute bar fetcher (local `/api/chart`, CORS proxy fallback, synthetic regime-switching fallback)
- `src/chart.js` — High-DPI synchronized two-pane Canvas chart with rich hover tooltips
- `src/app.js` — Live polling, Replay mode, side-aware scorecard, and prediction ledger
