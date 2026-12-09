import { BOCPDModel } from './bocpd.js';
import {
  EMATrendModel,
  AR1MeanReversionModel,
  OrderFlowModel,
  AdaptiveEnsembleWeighter,
  evaluateDirectionalOutcome,
  buildEnsembleForecast,
} from './models.js';
import { fetchIntradayBars, generateNextTick } from './data.js';
import { StockForecastChart } from './chart.js';

const HORIZONS = [1, 3, 4, 6, 12]; // 5m, 15m, 20m, 30m, 60m
const DEFAULT_TICKERS = ['TSLA', 'META', 'NVDA', 'AAPL', 'MSFT', 'SPY'];

const MODEL_COLORS = {
  Ensemble: 'ens',
  BOCPD: 'bocpd',
  OrderFlow: 'flow',
  'EMA+Vol': 'ema',
  'AR(1)': 'ar1',
};

const PLAY_ICON = `<svg class="btn-icon" width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.5 2.75L13 8L4.5 13.25V2.75Z" /></svg>`;
const PAUSE_ICON = `<svg class="btn-icon" width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="3" width="3.2" height="10" rx="0.8" /><rect x="9.3" y="3" width="3.2" height="10" rx="0.8" /></svg>`;

class StockPredictorApp {
  constructor() {
    this.tickers = [...DEFAULT_TICKERS];
    this.activeTicker = 'TSLA';
    this.hazardLambda = 36;
    this.volumeAdaptive = true;
    this.replayIntervalMs = 1200;
    this.errorHorizonSteps = 3; // default +15m for historical error overlay & sub-chart
    this.sideFilter = 'both'; // 'both' | 'long' | 'short'
    this.allBars = [];
    this.visibleBars = [];
    this.replayQueue = [];
    this.mode = 'live'; // 'live' | 'replay'
    this.isPlaying = false;
    this.timer = null;

    this.bocpd = new BOCPDModel({ hazardLambda: this.hazardLambda, volumeAdaptive: this.volumeAdaptive });
    this.ema = new EMATrendModel(6, 20);
    this.ar1 = new AR1MeanReversionModel(60);
    this.orderFlow = new OrderFlowModel();
    this.weighter = new AdaptiveEnsembleWeighter();

    this.predictions = [];
    this.regimeShiftIndices = [];
    this.scoredMarkers = [];
    this.lastState = null;
    this.lastVolScale = 1.0;

    this.chart = new StockForecastChart(document.getElementById('forecastChart'));
    this.bindUI();
    this.renderTickerPills();
    this.loadTicker(this.activeTicker);
  }

  bindUI() {
    document.getElementById('addTickerForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = document.getElementById('tickerInput');
      const sym = input.value.trim().toUpperCase().replace(/[^A-Z0-9.\-^]/g, '');
      if (!sym) return;
      if (!this.tickers.includes(sym)) {
        this.tickers.push(sym);
        this.renderTickerPills();
      }
      input.value = '';
      this.stopTimer();
      this.loadTicker(sym);
    });

    document.getElementById('modeSelect').addEventListener('change', (e) => {
      this.mode = e.target.value;
      const speedField = document.getElementById('speedField');
      if (speedField) {
        speedField.style.display = this.mode === 'replay' ? '' : 'none';
      }
      this.stopTimer();
      this.loadTicker(this.activeTicker);
    });

    document.getElementById('hazardSelect').addEventListener('change', (e) => {
      this.hazardLambda = Number(e.target.value);
      this.rebuildAndScore();
    });

    const volAdaptiveToggle = document.getElementById('volAdaptiveToggle');
    if (volAdaptiveToggle) {
      volAdaptiveToggle.addEventListener('change', (e) => {
        this.volumeAdaptive = e.target.checked;
        this.rebuildAndScore();
      });
    }

    document.getElementById('speedSelect').addEventListener('change', (e) => {
      this.replayIntervalMs = Number(e.target.value);
      if (this.isPlaying && this.mode === 'replay') {
        this.startTimer();
      }
    });

    document.getElementById('playBtn').addEventListener('click', () => {
      this.isPlaying = !this.isPlaying;
      this.updatePlayButton();
      if (this.isPlaying) {
        this.startTimer();
      } else {
        this.stopTimer();
      }
    });

    document.getElementById('stepBtn').addEventListener('click', () => {
      this.stepForward();
    });

    document.getElementById('resetBtn').addEventListener('click', () => {
      this.stopTimer();
      this.loadTicker(this.activeTicker);
    });

    // Interactive chart legend toggles
    const legend = document.getElementById('chartLegend');
    if (legend) {
      legend.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-series]');
        if (!btn) return;
        const seriesKey = btn.dataset.series;
        const visible = this.chart.toggleSeries(seriesKey);
        btn.classList.toggle('active', visible);
        btn.setAttribute('aria-pressed', String(visible));
      });
    }

    // Trade Side filter pills (Both / Long / Short)
    const sideFilterPills = document.getElementById('sideFilterPills');
    if (sideFilterPills) {
      sideFilterPills.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-side]');
        if (!btn) return;
        const side = btn.dataset.side;
        if (!side || side === this.sideFilter) return;
        this.sideFilter = side;
        for (const el of sideFilterPills.querySelectorAll('[data-side]')) {
          const active = el.dataset.side === side;
          el.classList.toggle('active', active);
          el.setAttribute('aria-pressed', String(active));
        }
        if (this.lastState) {
          this.renderDashboard(this.lastState, this.lastVolScale, false);
        }
      });
    }

    // Historical Error Horizon pills (+5m, +15m, +20m, +30m, +60m)
    const errorHorizonPills = document.getElementById('errorHorizonPills');
    if (errorHorizonPills) {
      errorHorizonPills.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-horizon]');
        if (!btn) return;
        const steps = Number(btn.dataset.horizon);
        if (!steps || steps === this.errorHorizonSteps) return;
        this.errorHorizonSteps = steps;
        for (const el of errorHorizonPills.querySelectorAll('[data-horizon]')) {
          const active = Number(el.dataset.horizon) === steps;
          el.classList.toggle('active', active);
          el.setAttribute('aria-pressed', String(active));
        }
        if (this.lastState) {
          this.renderDashboard(this.lastState, this.lastVolScale, false);
        }
      });
    }

    // Close settings disclosure when clicking outside
    const settingsDisclosure = document.querySelector('.settings-disclosure');
    if (settingsDisclosure) {
      document.addEventListener('click', (e) => {
        if (settingsDisclosure.open && !settingsDisclosure.contains(e.target)) {
          settingsDisclosure.open = false;
        }
      });
    }

    window.addEventListener('resize', () => {
      if (this.chart.lastRenderState) {
        this.chart.render(this.chart.lastRenderState);
      }
    });
  }

  renderTickerPills() {
    const container = document.getElementById('tickerPills');
    container.innerHTML = '';
    for (const sym of this.tickers) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'tab';
      const isActive = sym === this.activeTicker;
      btn.className = `pill ${isActive ? 'active' : ''}`;
      btn.setAttribute('aria-selected', String(isActive));
      btn.textContent = sym;
      btn.addEventListener('click', () => {
        if (sym !== this.activeTicker) {
          this.stopTimer();
          this.loadTicker(sym);
        }
      });
      container.appendChild(btn);
    }
  }

  updatePlayButton() {
    const btn = document.getElementById('playBtn');
    const label = this.isPlaying
      ? 'Pause'
      : this.mode === 'replay'
      ? 'Play Replay'
      : 'Start Live Poll';
    btn.innerHTML = `${this.isPlaying ? PAUSE_ICON : PLAY_ICON}<span class="btn-label">${label}</span>`;
    btn.classList.toggle('playing', this.isPlaying);

    const statusDot = document.getElementById('statusDot');
    if (statusDot) {
      statusDot.classList.toggle('active', this.isPlaying);
    }
  }

  setStatus(text, sourceText = '') {
    document.getElementById('statusText').textContent = text;
    if (sourceText) {
      const badge = document.getElementById('sourceBadge');
      const labelEl = badge.querySelector('.source-label');
      if (labelEl) {
        labelEl.textContent = sourceText;
      } else {
        badge.textContent = sourceText;
      }
      const isLive = sourceText.toLowerCase().includes('yahoo') || sourceText.toLowerCase().includes('live');
      badge.classList.remove('neutral', 'live-feed', 'sim-feed');
      badge.classList.add(isLive ? 'live-feed' : 'sim-feed');
    }
  }

  async loadTicker(symbol) {
    this.activeTicker = symbol;
    this.renderTickerPills();
    document.getElementById('activeTickerLabel').textContent = symbol;
    this.setStatus(`Fetching 5m history for ${symbol}…`);

    const customProxy = document.getElementById('proxyInput')?.value || '';
    const data = await fetchIntradayBars(symbol, customProxy);
    // Keep up to the most recent 320 bars so BOCPD & scoring stay fast and responsive
    this.allBars = data.bars.length > 320 ? data.bars.slice(-320) : data.bars;

    if (this.mode === 'replay' && this.allBars.length > 90) {
      const split = this.allBars.length - 36;
      this.visibleBars = this.allBars.slice(0, split);
      this.replayQueue = this.allBars.slice(split);
    } else {
      this.visibleBars = [...this.allBars];
      this.replayQueue = [];
    }

    this.setStatus(
      this.mode === 'replay'
        ? `Ready · ${this.replayQueue.length} bars queued`
        : `Live · ${this.visibleBars.length} bars`,
      data.source
    );

    this.rebuildAndScore();
  }

  rebuildAndScore() {
    this.bocpd = new BOCPDModel({
      hazardLambda: this.hazardLambda,
      volumeAdaptive: this.volumeAdaptive,
    });
    this.ema = new EMATrendModel(6, 20);
    this.ar1 = new AR1MeanReversionModel(60);
    this.orderFlow = new OrderFlowModel();
    this.weighter = new AdaptiveEnsembleWeighter();
    this.predictions = [];
    this.regimeShiftIndices = [];
    this.scoredMarkers = [];

    if (this.visibleBars.length < 25) return;

    const initRets = [];
    for (let i = 1; i < Math.min(31, this.visibleBars.length); i++) {
      initRets.push(Math.log(this.visibleBars[i].close / this.visibleBars[i - 1].close));
    }
    this.bocpd.calibratePrior(initRets);
    const initVol = Math.sqrt(
      initRets.reduce((a, b) => a + b * b, 0) / Math.max(1, initRets.length)
    );

    let latestState = null;
    let latestVolScale = 1.0;

    for (let i = 0; i < this.visibleBars.length; i++) {
      const bar = this.visibleBars[i];
      const flow = this.orderFlow.update(bar);
      this.ema.update(bar.close, this.volumeAdaptive ? flow.relVol : 1.0);
      if (i > 0) {
        const logRet = Math.log(bar.close / this.visibleBars[i - 1].close);
        latestState = this.bocpd.update(logRet, {
          relVol: flow.relVol,
          orderFlow: flow.pressure,
        });
        this.ar1.update(logRet);
        latestVolScale = initVol / Math.max(latestState.predStd, 1e-6);

        if (latestState.isRegimeShift) {
          this.regimeShiftIndices.push(i);
        }

        if (i >= 40) {
          this.scorePendingPredictions(i, bar);
          this.recordPredictionsAtBar(i, bar, latestVolScale, latestState.predStd);
        }
      }
    }

    this.renderDashboard(latestState, latestVolScale, false);
  }

  recordPredictionsAtBar(barIdx, bar, volScale, predStd = 0.002) {
    const bFc = this.bocpd.forecast(bar.close, HORIZONS);
    const eFc = this.ema.forecast(bar.close, HORIZONS, volScale, this.volumeAdaptive);
    const aFc = this.ar1.forecast(bar.close, HORIZONS);
    const fFc = this.orderFlow.forecast(bar.close, HORIZONS, predStd);
    const adaptiveWeights = this.weighter.getWeights(this.volumeAdaptive);
    const ensFc = buildEnsembleForecast(
      bar.close,
      bFc,
      eFc,
      aFc,
      this.volumeAdaptive ? fFc : null,
      HORIZONS,
      adaptiveWeights
    );

    const modelMap = {
      BOCPD: bFc,
      OrderFlow: fFc,
      'EMA+Vol': eFc,
      'AR(1)': aFc,
      Ensemble: ensFc,
    };

    for (const [modelName, fc] of Object.entries(modelMap)) {
      for (const k of HORIZONS) {
        if (!fc[k]) continue;
        this.predictions.push({
          id: `${barIdx}-${modelName}-${k}`,
          originIdx: barIdx,
          originTime: bar.time,
          originPrice: bar.close,
          horizonSteps: k,
          horizonMin: k * 5,
          targetIdx: barIdx + k,
          targetTime: bar.time + k * 5 * 60 * 1000,
          resolvedIdx: null,
          model: modelName,
          predPrice: fc[k].price,
          predDir: fc[k].direction,
          actualPrice: null,
          correct: null,
          outcome: null,
          expired: false,
        });
      }
    }
  }

  scorePendingPredictions(barIdx, bar) {
    const maxLateMs = 5 * 60 * 1000; // allow at most 1 missed 5m bar; expire overnight/large gaps
    for (const p of this.predictions) {
      if (p.outcome !== null || p.expired) continue;
      if (bar.time >= p.targetTime) {
        if (bar.time - p.targetTime > maxLateMs) {
          // Crossed an overnight session break or big missing-bar gap — do not falsely score
          p.expired = true;
          continue;
        }
        p.resolvedIdx = barIdx;
        p.actualPrice = bar.close;
        const outcome = evaluateDirectionalOutcome(p.originPrice, p.predPrice, bar.close);
        p.outcome = outcome;
        p.correct = outcome.correct; // true | false | null (flat push)

        // Causally update Online Adaptive Ensemble weights from base models (skip flat pushes)
        if (p.model !== 'Ensemble' && outcome.outcomeType !== 'flat') {
          this.weighter.observe(p.model, outcome.asymLossPct);
        }

        if (p.model === 'Ensemble' && p.horizonSteps === 3) {
          this.scoredMarkers.push({
            barIdx,
            correct: p.correct,
            outcomeType: outcome.outcomeType,
          });
        }
      }
    }
  }

  async stepForward() {
    let nextBar = null;
    if (this.mode === 'replay') {
      if (this.replayQueue.length > 0) {
        nextBar = this.replayQueue.shift();
      } else {
        nextBar = generateNextTick(this.visibleBars[this.visibleBars.length - 1]);
      }
    } else {
      const customProxy = document.getElementById('proxyInput')?.value || '';
      const data = await fetchIntradayBars(this.activeTicker, customProxy);
      const lastVisible = this.visibleBars[this.visibleBars.length - 1];
      const lastVisibleTime = lastVisible?.time || 0;
      const newer = data.bars.filter((b) => b.time > lastVisibleTime);
      const latestRemote = data.bars[data.bars.length - 1];
      if (newer.length > 0) {
        nextBar = newer[0];
      } else if (latestRemote && lastVisible && latestRemote.time === lastVisibleTime && latestRemote.close !== lastVisible.close) {
        // Update in-progress 5m bar live price
        this.visibleBars[this.visibleBars.length - 1] = latestRemote;
        this.setStatus(`Live · updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`, data.source);
        this.rebuildAndScore();
        return;
      } else {
        this.setStatus(`Live · up to date (${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })})`, data.source);
        return;
      }
    }

    if (!nextBar) return;

    const prevBar = this.visibleBars[this.visibleBars.length - 1];
    this.visibleBars.push(nextBar);
    const i = this.visibleBars.length - 1;

    const flow = this.orderFlow.update(nextBar);
    this.ema.update(nextBar.close, this.volumeAdaptive ? flow.relVol : 1.0);
    const logRet = Math.log(nextBar.close / prevBar.close);
    const state = this.bocpd.update(logRet, {
      relVol: flow.relVol,
      orderFlow: flow.pressure,
    });
    this.ar1.update(logRet);

    if (state.isRegimeShift) {
      this.regimeShiftIndices.push(i);
    }

    const initVol = this.bocpd.beta0 > 0 ? Math.sqrt(this.bocpd.beta0 / (this.bocpd.alpha0 - 1)) : state.predStd;
    const volScale = initVol / Math.max(state.predStd, 1e-6);

    this.scorePendingPredictions(i, nextBar);
    this.recordPredictionsAtBar(i, nextBar, volScale, state.predStd);

    if (this.mode === 'replay') {
      this.setStatus(
        this.replayQueue.length > 0
          ? `Replaying · ${this.replayQueue.length} bars left`
          : 'Live Sim Tick Mode'
      );
    }
    this.renderDashboard(state, volScale, true);
  }

  startTimer() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.isPlaying = true;
    this.updatePlayButton();
    const intervalMs = this.mode === 'replay' ? this.replayIntervalMs : 30000;
    this.timer = setInterval(() => this.stepForward(), intervalMs);
  }

  stopTimer() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.isPlaying = false;
    this.updatePlayButton();
  }

  flashPriceCard(isUp) {
    const box = document.getElementById('priceMetricBox');
    if (!box) return;
    box.classList.remove('flash-up', 'flash-down');
    void box.offsetWidth; // trigger reflow for restart
    box.classList.add(isUp ? 'flash-up' : 'flash-down');
  }

  renderDashboard(latestState, volScale, isLiveTick = false) {
    this.lastState = latestState;
    this.lastVolScale = volScale;
    const lastBar = this.visibleBars[this.visibleBars.length - 1];
    const prevBar = this.visibleBars[this.visibleBars.length - 2] || lastBar;
    const windowStartBar = this.visibleBars[Math.max(0, this.visibleBars.length - 78)] || this.visibleBars[0];
    if (!lastBar || !latestState) return;

    const bocpdFc = this.bocpd.forecast(lastBar.close, HORIZONS);
    const emaFc = this.ema.forecast(lastBar.close, HORIZONS, volScale, this.volumeAdaptive);
    const ar1Fc = this.ar1.forecast(lastBar.close, HORIZONS);
    const orderFlowFc = this.orderFlow.forecast(lastBar.close, HORIZONS, latestState.predStd);
    const adaptiveWeights = this.weighter.getWeights(this.volumeAdaptive);
    const ensembleFc = buildEnsembleForecast(
      lastBar.close,
      bocpdFc,
      emaFc,
      ar1Fc,
      this.volumeAdaptive ? orderFlowFc : null,
      HORIZONS,
      adaptiveWeights
    );

    // 1. Price KPI
    document.getElementById('currentPrice').textContent = `$${lastBar.close.toFixed(2)}`;
    const chgPct = ((lastBar.close / prevBar.close) - 1) * 100;
    const chgEl = document.getElementById('priceChange');
    chgEl.textContent = `${chgPct >= 0 ? '▲ +' : '▼ '}${chgPct.toFixed(2)}%`;
    chgEl.className = `badge ${chgPct >= 0 ? 'up' : 'down'}`;

    const lastTimeStr = new Date(lastBar.time).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
    document.getElementById('lastBarTime').textContent = `${lastTimeStr} · 5m bar`;

    const sessionPct = ((lastBar.close / windowStartBar.close) - 1) * 100;
    const sessionDeltaEl = document.getElementById('sessionDeltaText');
    sessionDeltaEl.innerHTML = `Window (78 bars): <span class="${sessionPct >= 0 ? 'text-up' : 'text-down'}">${sessionPct >= 0 ? '+' : ''}${sessionPct.toFixed(2)}%</span> · Vol ${lastBar.volume.toLocaleString()}`;

    if (isLiveTick) {
      this.flashPriceCard(chgPct >= 0);
    }

    // 2. BOCPD Run Length KPI
    document.getElementById('runLengthVal').textContent = `${latestState.expRunLen.toFixed(1)} bars`;
    const runRatio = Math.min(100, Math.max(4, (latestState.expRunLen / Math.max(12, this.hazardLambda * 1.5)) * 100));
    document.getElementById('runLengthBar').style.width = `${runRatio.toFixed(0)}%`;

    const regimeBadge = document.getElementById('regimeStateBadge');
    if (latestState.isRegimeShift || latestState.expRunLen < 8) {
      regimeBadge.textContent = 'New Regime';
      regimeBadge.className = 'badge warn';
    } else if (latestState.expRunLen >= this.hazardLambda * 0.85) {
      regimeBadge.textContent = 'Stable';
      regimeBadge.className = 'badge up';
    } else {
      regimeBadge.textContent = 'Developing';
      regimeBadge.className = 'badge neutral';
    }

    // 3. Changepoint Probability KPI
    const cpPct = latestState.cpProb * 100;
    document.getElementById('cpProbVal').textContent = `${cpPct.toFixed(2)}%`;
    const cpScale = Math.min(100, Math.max(3, (cpPct / 15) * 100));
    document.getElementById('cpProbBar').style.width = `${cpScale.toFixed(0)}%`;
    document.getElementById('shiftCountLabel').textContent = `${this.regimeShiftIndices.length} shift${this.regimeShiftIndices.length === 1 ? '' : 's'}`;
    document.getElementById('cpMetricBox').classList.toggle('alert-cp', cpPct > 5 || latestState.isRegimeShift);

    const effLambda = latestState.effLambda ?? this.hazardLambda;
    const evWeight = latestState.evidenceWeight ?? 1.0;
    document.getElementById('adaptiveHazardNote').textContent = this.volumeAdaptive
      ? `Eff. λ ${effLambda.toFixed(1)}b · Vol weight ${evWeight.toFixed(2)}×`
      : `Fixed λ ${this.hazardLambda}b · Price-only mode`;

    // 4. Order Flow & Relative Volume KPI
    const flow = this.orderFlow.latest;
    document.getElementById('relVolVal').textContent = `${flow.relVol.toFixed(2)}× vol`;
    const cmfPct = flow.cmf * 100;
    const cmfBadge = document.getElementById('cmfBadge');
    cmfBadge.textContent = `CMF ${cmfPct >= 0 ? '+' : ''}${cmfPct.toFixed(0)}%`;
    cmfBadge.className = `badge ${cmfPct > 8 ? 'up' : cmfPct < -8 ? 'down' : 'neutral'}`;

    const ofBadge = document.getElementById('orderFlowBadge');
    if (flow.pressure >= 0.22) {
      ofBadge.textContent = 'Buy Pressure';
      ofBadge.className = 'badge up';
    } else if (flow.pressure <= -0.22) {
      ofBadge.textContent = 'Sell Pressure';
      ofBadge.className = 'badge down';
    } else {
      ofBadge.textContent = 'Balanced';
      ofBadge.className = 'badge neutral';
    }

    const barEl = document.getElementById('orderFlowBar');
    const mag = Math.min(50, Math.abs(flow.pressure) * 50);
    barEl.className = `bipolar-fill ${flow.pressure >= 0 ? 'buy' : 'sell'}`;
    barEl.style.left = flow.pressure >= 0 ? '50%' : `${(50 - mag).toFixed(1)}%`;
    barEl.style.width = `${mag.toFixed(1)}%`;

    const vwapDistPct = flow.vwapDist * 100;
    document.getElementById('vwapFootText').innerHTML = `VWAP $${flow.vwap.toFixed(2)} (<span class="${vwapDistPct >= 0 ? 'text-up' : 'text-down'}">${vwapDistPct >= 0 ? '+' : ''}${vwapDistPct.toFixed(2)}%</span>)`;

    // 4. Volatility KPI
    const annVol = latestState.predStd * Math.sqrt(252 * 78) * 100;
    document.getElementById('predVolVal').textContent = `${annVol.toFixed(1)}% ann.`;
    const volBadge = document.getElementById('volRegimeBadge');
    if (annVol >= 55) {
      volBadge.textContent = 'High Vol';
      volBadge.className = 'badge down';
    } else if (annVol >= 30) {
      volBadge.textContent = 'Elevated';
      volBadge.className = 'badge warn';
    } else {
      volBadge.textContent = 'Calm';
      volBadge.className = 'badge up';
    }

    // Forecast cards (+5, +15, +20, +30, +60m)
    const cardsEl = document.getElementById('horizonCards');
    cardsEl.innerHTML = '';
    for (const k of HORIZONS) {
      const ens = ensembleFc[k];
      const boc = bocpdFc[k];
      const ema = emaFc[k];
      const ar1 = ar1Fc[k];
      const flw = this.volumeAdaptive ? orderFlowFc[k] : null;
      if (!ens || !boc) continue;

      const isUp = ens.direction === 'UP';
      const dirClass = isUp ? 'up' : 'down';
      const arrow = isUp ? '▲' : '▼';

      // Position of ensemble target within BOCPD +/- 1 sigma range
      const span = Math.max(1e-6, boc.upper1 - boc.lower1);
      const posPct = Math.max(6, Math.min(94, ((ens.price - boc.lower1) / span) * 100));

      // Agreement across base models
      const dirs = [boc.direction, ema?.direction, ar1?.direction, flw?.direction].filter(Boolean);
      const agreeCount = dirs.filter((d) => d === ens.direction).length;
      const totalBase = dirs.length;
      const agreeLabel = agreeCount === totalBase ? `${totalBase}/${totalBase} Consensus` : `${agreeCount}/${totalBase} Agree`;

      const card = document.createElement('article');
      card.className = `horizon-card ${isUp ? 'is-up' : 'is-down'}`;
      card.innerHTML = `
        <div class="hc-top">
          <span class="hc-time">+${k * 5} MIN</span>
          <span class="badge ${dirClass}">${arrow} ${ens.expectedPct >= 0 ? '+' : ''}${ens.expectedPct.toFixed(2)}%</span>
        </div>
        <div class="hc-price">$${ens.price.toFixed(2)}</div>
        <div class="hc-range-wrap">
          <div class="hc-range-track" title="Ensemble target within BOCPD ±1σ band">
            <div class="hc-range-marker" style="inset-inline-start: ${posPct.toFixed(1)}%"></div>
          </div>
          <div class="hc-sub">
            <span>$${boc.lower1.toFixed(2)}</span>
            <span>±1σ</span>
            <span>$${boc.upper1.toFixed(2)}</span>
          </div>
        </div>
        <div class="hc-consensus">
          <span>Model consensus</span>
          <span class="${agreeCount === totalBase ? (isUp ? 'text-up' : 'text-down') : ''}">${agreeLabel}</span>
        </div>
      `;
      cardsEl.appendChild(card);
    }

    // Historical directional errors for selected horizon & side filter (Ensemble)
    const visibleHistory = 78;
    const startIdx = Math.max(0, this.visibleBars.length - visibleHistory);
    const allHorizonErrors = [];
    const filteredErrors = [];
    const horizonScoredMarkers = [];

    for (const p of this.predictions) {
      if (p.model === 'Ensemble' && p.horizonSteps === this.errorHorizonSteps && p.outcome) {
        const o = p.outcome;
        const resolvedIdx = p.resolvedIdx ?? p.targetIdx;
        const entry = {
          barIdx: resolvedIdx,
          originIdx: p.originIdx,
          originPrice: p.originPrice,
          originTime: p.originTime,
          side: o.side,
          predPrice: p.predPrice,
          actualPrice: p.actualPrice,
          diffDollar: o.diffDollar,
          diffPct: o.diffPct,
          absErrPct: o.absErrPct,
          directionalEdgePct: o.directionalEdgePct,
          asymLossPct: o.asymLossPct,
          outcomeType: o.outcomeType,
          correct: o.correct,
        };
        allHorizonErrors.push(entry);

        const matchesSide =
          this.sideFilter === 'both' ||
          (this.sideFilter === 'long' && o.side === 'LONG') ||
          (this.sideFilter === 'short' && o.side === 'SHORT');

        if (matchesSide) {
          filteredErrors.push(entry);
          horizonScoredMarkers.push({
            barIdx: resolvedIdx,
            correct: o.correct,
            outcomeType: o.outcomeType,
          });
        }
      }
    }

    // Update Asymmetric & Long/Short Error Summary strip
    this.renderErrorSummary(allHorizonErrors, filteredErrors, startIdx);

    // Accuracy Scorecard & Live Ledger
    this.renderScorecard(adaptiveWeights);
    this.renderLedger();

    // Chart
    this.chart.render({
      bars: this.visibleBars,
      bocpdForecast: bocpdFc,
      emaForecast: emaFc,
      ar1Forecast: ar1Fc,
      orderFlowForecast: orderFlowFc,
      ensembleForecast: ensembleFc,
      regimeShiftIndices: this.regimeShiftIndices,
      scoredMarkers: horizonScoredMarkers,
      historicalErrors: filteredErrors,
      errorHorizonMin: this.errorHorizonSteps * 5,
      sideFilter: this.sideFilter,
      visibleHistory,
    });
  }

  computeSideStats(entries) {
    if (!entries.length) return null;
    const avgEdge = entries.reduce((s, e) => s + e.directionalEdgePct, 0) / entries.length;
    let gains = 0;
    let losses = 0;
    for (const e of entries) {
      if (e.directionalEdgePct >= 0) gains += e.directionalEdgePct;
      else losses += -e.directionalEdgePct;
    }
    const pf = losses > 1e-6 ? gains / losses : gains > 0 ? Infinity : 0;
    return { count: entries.length, avgEdge, pf };
  }

  renderErrorSummary(allHorizonErrors, filteredErrors, startIdx) {
    const visibleAll = allHorizonErrors.filter((e) => e.barIdx >= startIdx);
    const visibleFiltered = filteredErrors.filter((e) => e.barIdx >= startIdx);

    const asymEl = document.getElementById('errAsymStat');
    const edgeEl = document.getElementById('errEdgeStat');
    const longEl = document.getElementById('errLongStat');
    const shortEl = document.getElementById('errShortStat');
    const splitEl = document.getElementById('errSplitStat');

    if (visibleFiltered.length === 0) {
      asymEl.textContent = '—';
      edgeEl.textContent = '—';
      splitEl.textContent = 'No calls for filter';
    } else {
      const n = visibleFiltered.length;
      const avgAsym = visibleFiltered.reduce((s, e) => s + e.asymLossPct, 0) / n;
      const avgMae = visibleFiltered.reduce((s, e) => s + e.absErrPct, 0) / n;
      const avgEdge = visibleFiltered.reduce((s, e) => s + e.directionalEdgePct, 0) / n;

      const nOvershoot = visibleFiltered.filter((e) => e.outcomeType === 'overshoot').length;
      const nShortfall = visibleFiltered.filter((e) => e.outcomeType === 'shortfall').length;
      const nFlat = visibleFiltered.filter((e) => e.outcomeType === 'flat').length;
      const nWrong = visibleFiltered.filter((e) => e.outcomeType === 'wrong').length;

      asymEl.innerHTML = `${avgAsym.toFixed(2)}% <span class="muted">(MAE ${avgMae.toFixed(2)}%)</span>`;
      edgeEl.innerHTML = `<span class="${avgEdge >= 0 ? 'text-up' : 'text-down'}">${avgEdge >= 0 ? '+' : ''}${avgEdge.toFixed(3)}%</span> <span class="muted">(${n} calls)</span>`;
      const flatPart = nFlat > 0 ? ` · <span class="muted">=${nFlat}</span>` : '';
      splitEl.innerHTML = `<span class="text-up">★${nOvershoot}</span> · <span class="text-info">✓${nShortfall}</span>${flatPart} · <span class="text-down">✕${nWrong}</span>`;
    }

    const fmtSide = (stat) => {
      if (!stat) return '<span class="muted">No calls</span>';
      const pfStr = !Number.isFinite(stat.pf) ? '∞' : stat.pf.toFixed(2);
      const cls = stat.avgEdge >= 0 ? 'text-up' : 'text-down';
      return `<span class="${cls}">${stat.avgEdge >= 0 ? '+' : ''}${stat.avgEdge.toFixed(2)}%</span> <span class="muted">· PF ${pfStr} (${stat.count})</span>`;
    };

    const longStats = this.computeSideStats(visibleAll.filter((e) => e.side === 'LONG'));
    const shortStats = this.computeSideStats(visibleAll.filter((e) => e.side === 'SHORT'));
    longEl.innerHTML = fmtSide(longStats);
    shortEl.innerHTML = fmtSide(shortStats);
  }

  renderScorecard(adaptiveWeights = {}) {
    const tbody = document.getElementById('scorecardBody');
    tbody.innerHTML = '';
    const models = ['Ensemble', 'BOCPD', 'OrderFlow', 'EMA+Vol', 'AR(1)'];

    const stats = models.map((m) => {
      let totalCorrect = 0;
      let totalScored = 0;
      let asymLossSum = 0;
      const byHorizon = {};
      for (const k of HORIZONS) {
        const subset = this.predictions.filter((p) => {
          // Exclude pending, expired (session-gap), and flat/zero-move pushes from directional hit rate
          if (p.model !== m || p.horizonSteps !== k || !p.outcome || p.correct === null) return false;
          if (this.sideFilter === 'long') return p.outcome.side === 'LONG';
          if (this.sideFilter === 'short') return p.outcome.side === 'SHORT';
          return true;
        });
        const corr = subset.filter((p) => p.correct === true).length;
        for (const p of subset) {
          asymLossSum += p.outcome.asymLossPct;
        }
        totalCorrect += corr;
        totalScored += subset.length;
        byHorizon[k] = { corr, total: subset.length };
      }
      return {
        model: m,
        byHorizon,
        totalCorrect,
        totalScored,
        asymLossPct: totalScored > 0 ? asymLossSum / totalScored : null,
        overallRate: totalScored > 0 ? totalCorrect / totalScored : -1,
      };
    });

    const bestRate = Math.max(...stats.map((s) => s.overallRate));
    const ensStat = stats.find((s) => s.model === 'Ensemble');

    const totalBadge = document.getElementById('totalScoredBadge');
    if (totalBadge && ensStat) {
      const sideLabel = this.sideFilter === 'both' ? '' : ` · ${this.sideFilter.toUpperCase()}`;
      totalBadge.textContent = `${ensStat.totalScored} evaluated${sideLabel}`;
    }

    const ensSummary = document.getElementById('ensembleHitSummary');
    if (ensSummary && ensStat) {
      if (ensStat.totalScored > 0) {
        const pct = (ensStat.overallRate * 100).toFixed(1);
        ensSummary.innerHTML = `Ensemble hit rate: <span class="${ensStat.overallRate >= 0.5 ? 'text-up' : 'text-down'}">${pct}%</span> (${ensStat.totalCorrect}/${ensStat.totalScored})`;
      } else {
        ensSummary.textContent = 'Ensemble hit rate: awaiting scored bars';
      }
    }

    for (const s of stats) {
      const tr = document.createElement('tr');
      const isLeader = s.overallRate > 0 && s.overallRate === bestRate;
      if (isLeader) tr.classList.add('leader-row');

      const dotCls = MODEL_COLORS[s.model] || 'price';
      let weightHtml = '<span class="badge neutral">BLEND</span>';
      if (s.model !== 'Ensemble') {
        const w = adaptiveWeights[s.model];
        weightHtml =
          typeof w === 'number'
            ? `<span class="badge weight-pill">${Math.round(w * 100)}%</span>`
            : '<span class="muted">OFF</span>';
      }

      let cells = `
        <td><span class="model-cell"><i class="dot ${dotCls}"></i>${s.model}</span></td>
        <td>${weightHtml}</td>
      `;

      for (const k of HORIZONS) {
        const { corr, total } = s.byHorizon[k];
        if (total > 0) {
          const rate = (corr / total) * 100;
          const isGood = rate >= 50;
          cells += `
            <td>
              <div class="hit-cell">
                <span class="${isGood ? 'text-up' : 'text-down'}">${rate.toFixed(1)}% <span class="muted">${corr}/${total}</span></span>
                <div class="hit-bar" aria-hidden="true">
                  <div class="hit-bar-fill ${isGood ? '' : 'low'}" style="width: ${rate.toFixed(0)}%"></div>
                </div>
              </div>
            </td>
          `;
        } else {
          cells += `<td><span class="muted">—</span></td>`;
        }
      }

      if (s.asymLossPct !== null) {
        cells += `<td>${s.asymLossPct.toFixed(2)}%</td>`;
      } else {
        cells += `<td><span class="muted">—</span></td>`;
      }

      if (s.totalScored > 0) {
        const overallPct = (s.overallRate * 100).toFixed(1);
        const cls = s.overallRate >= 0.5 ? 'up' : 'down';
        cells += `<td><span class="badge ${cls}">${overallPct}%</span></td>`;
      } else {
        cells += `<td><span class="muted">—</span></td>`;
      }

      tr.innerHTML = cells;
      tbody.appendChild(tr);
    }
  }

  renderLedger() {
    const tbody = document.getElementById('ledgerBody');
    tbody.innerHTML = '';
    const recent = this.predictions
      .filter((p) => {
        if (p.model !== 'Ensemble') return false;
        if (this.sideFilter === 'long') return p.predDir === 'UP';
        if (this.sideFilter === 'short') return p.predDir === 'DOWN';
        return true;
      })
      .slice(-25)
      .reverse();

    if (recent.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-row">No matching predictions recorded yet.</td></tr>`;
      return;
    }

    for (const p of recent) {
      const tr = document.createElement('tr');
      const timeStr = new Date(p.originTime).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      let statusBadge = p.expired
        ? '<span class="badge neutral">GAP SKIP</span>'
        : '<span class="badge pending">PENDING</span>';
      let actualStr = '<span class="muted">—</span>';
      let edgeHtml = '<span class="muted">—</span>';

      if (p.outcome) {
        const o = p.outcome;
        actualStr = `$${p.actualPrice.toFixed(2)}`;
        const edgeCls =
          o.outcomeType === 'flat' ? 'muted' : o.directionalEdgePct > 0 ? 'text-up' : 'text-down';
        edgeHtml = `<span class="${edgeCls}">${o.directionalEdgePct > 0 ? '+' : ''}${o.directionalEdgePct.toFixed(2)}%</span> <span class="muted">(L:${o.asymLossPct.toFixed(2)}%)</span>`;

        if (o.outcomeType === 'overshoot') {
          statusBadge = '<span class="badge up">★ OVERSHOOT</span>';
        } else if (o.outcomeType === 'shortfall') {
          statusBadge = '<span class="badge info">✓ RIGHT</span>';
        } else if (o.outcomeType === 'flat') {
          statusBadge = '<span class="badge neutral">— FLAT</span>';
        } else {
          statusBadge = '<span class="badge down">✕ WRONG</span>';
        }
      }

      const sideTag = p.predDir === 'UP'
        ? '<span class="text-up">LONG ▲</span>'
        : '<span class="text-down">SHORT ▼</span>';

      tr.innerHTML = `
        <td>${timeStr}</td>
        <td>+${p.horizonMin}m</td>
        <td>$${p.originPrice.toFixed(2)}</td>
        <td>$${p.predPrice.toFixed(2)} ${sideTag}</td>
        <td>${actualStr}</td>
        <td>${edgeHtml}</td>
        <td>${statusBadge}</td>
      `;
      tbody.appendChild(tr);
    }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  new StockPredictorApp();
});
