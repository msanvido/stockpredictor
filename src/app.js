import { BOCPDModel } from './bocpd.js?v=20261214d';
import {
  EMATrendModel,
  AR1MeanReversionModel,
  OrderFlowModel,
  OUGarchModel,
  RegimeHMMModel,
  CrossAssetModel,
  HorizonAdaptiveWeighter,
  TRADE_DEADZONE_PCT,
  evaluateDirectionalOutcome,
  buildEnsembleForecast,
} from './models.js?v=20261214d';
import {
  sharpeRatio,
  sharpeTStat,
  sharpePValue,
  sampleMoments,
  deflatedSharpeRatio,
  kellyBetFraction,
  parametricVar,
  parametricEs,
  maxDrawdownFromReturns,
} from './quantmath.js?v=20261214d';
import { fetchIntradayBars } from './data.js?v=20261214d';
import { fetchCachedBars, seedBarCache, runStatArbScan } from './statarb.js?v=20261214d';
import { fetchTickerEvents, scoreHeadline, evaluateEventPulseAt } from './events.js?v=20261214d';
import { StockForecastChart } from './chart.js?v=20261214d';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const HORIZON_KEYS = ['5m', '15m', '30m', '60m', 'eod'];
const HORIZON_LABELS = {
  '5m': '+5m',
  '15m': '+15m',
  '30m': '+30m',
  '60m': '+60m',
  eod: 'EOD',
};
const DEFAULT_TICKERS = ['TSLA', 'META', 'NVDA', 'AAPL', 'MSFT', 'SPY'];
const TICKERS_STORAGE_KEY = 'bocpd_tickers_v1';

function loadSavedTickers() {
  try {
    const raw = window.localStorage?.getItem(TICKERS_STORAGE_KEY);
    if (!raw) return [...DEFAULT_TICKERS];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      const cleaned = [...new Set(parsed.map((s) => String(s).trim().toUpperCase()).filter(Boolean))];
      if (cleaned.length > 0) return cleaned;
    }
  } catch {}
  return [...DEFAULT_TICKERS];
}

function saveTickers(list) {
  try {
    window.localStorage?.setItem(TICKERS_STORAGE_KEY, JSON.stringify(list));
  } catch {}
}

const ET_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
  hour12: false,
});

function getEtParts(ms) {
  const parts = Object.fromEntries(
    ET_FORMATTER.formatToParts(new Date(ms)).map((p) => [p.type, p.value])
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekday: parts.weekday,
  };
}

function getEodInfo(barTimeMs) {
  const et = getEtParts(barTimeMs);
  const minsOfDay = et.hour * 60 + et.minute;
  // Final regular-session 5m bar timestamp is 15:55 ET (closes at 16:00 ET)
  const closeBarMins = 15 * 60 + 55;

  if (minsOfDay < closeBarMins) {
    const remainingMins = closeBarMins - minsOfDay;
    const steps = Math.min(78, Math.max(1, Math.round(remainingMins / 5)));
    const targetTime = barTimeMs + remainingMins * 60 * 1000;
    const toBellMins = remainingMins + 5;
    const hrs = Math.floor(toBellMins / 60);
    const remM = toBellMins % 60;
    const subLabel = hrs > 0 ? `${hrs}h ${remM}m left` : `${remM}m left`;
    return {
      key: 'eod',
      steps,
      label: 'EOD',
      cardLabel: 'EOD · 4PM ET',
      subLabel,
      targetTime,
      isNextDay: false,
    };
  }

  // After regular close: target next weekday 15:55 ET closing bar (~1 full session = 78 bars)
  let probe = barTimeMs + 16 * 60 * 60 * 1000;
  for (let d = 0; d < 5; d++) {
    const pEt = getEtParts(probe);
    if (pEt.weekday !== 'Sat' && pEt.weekday !== 'Sun') {
      const pMins = pEt.hour * 60 + pEt.minute;
      const targetTime = probe + (closeBarMins - pMins) * 60 * 1000;
      return {
        key: 'eod',
        steps: 78,
        label: 'EOD',
        cardLabel: 'NEXT EOD',
        subLabel: 'Next 4PM ET',
        targetTime,
        isNextDay: true,
      };
    }
    probe += 24 * 60 * 60 * 1000;
  }

  return {
    key: 'eod',
    steps: 78,
    label: 'EOD',
    cardLabel: 'EOD',
    subLabel: '4PM ET',
    targetTime: barTimeMs + 78 * 5 * 60 * 1000,
    isNextDay: true,
  };
}

function buildHorizonSpecs(barTimeMs) {
  const eod = getEodInfo(barTimeMs);
  return [
    { key: '5m', steps: 1, label: '+5m', cardLabel: '+5 MIN', subLabel: 'Next 5m bar', targetTime: barTimeMs + 5 * 60 * 1000 },
    { key: '15m', steps: 3, label: '+15m', cardLabel: '+15 MIN', subLabel: '3 bars', targetTime: barTimeMs + 15 * 60 * 1000 },
    { key: '30m', steps: 6, label: '+30m', cardLabel: '+30 MIN', subLabel: '6 bars', targetTime: barTimeMs + 30 * 60 * 1000 },
    { key: '60m', steps: 12, label: '+60m', cardLabel: '+60 MIN', subLabel: '12 bars', targetTime: barTimeMs + 60 * 60 * 1000 },
    eod,
  ];
}

const MODEL_COLORS = {
  Ensemble: 'ens',
  BOCPD: 'bocpd',
  OrderFlow: 'flow',
  'OU-GARCH': 'ougarch',
  RegimeHMM: 'hmm',
  MarketBeta: 'mbeta',
  'EMA+Vol': 'ema',
  'AR(1)': 'ar1',
};

const PLAY_ICON = `<svg class="btn-icon" width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.5 2.75L13 8L4.5 13.25V2.75Z" /></svg>`;
const PAUSE_ICON = `<svg class="btn-icon" width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="3" width="3.2" height="10" rx="0.8" /><rect x="9.3" y="3" width="3.2" height="10" rx="0.8" /></svg>`;

class StockPredictorApp {
  constructor() {
    this.tickers = loadSavedTickers();
    this.activeTicker = this.tickers[0] || 'TSLA';
    this.hazardLambda = 36;
    this.volumeAdaptive = true;
    this.replayIntervalMs = 1200;
    this.errorHorizonKey = '15m'; // default +15m for historical error overlay & sub-chart
    this.ledgerHorizonFilter = 'all'; // 'all' | '5m' | '15m' | '30m' | '60m' | 'eod'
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
    this.ouGarch = new OUGarchModel();
    this.hmm = new RegimeHMMModel();
    this.crossAsset = new CrossAssetModel();
    this.weighter = new HorizonAdaptiveWeighter(HORIZON_KEYS);

    this.benchSymbol = 'QQQ';
    this.benchBars = [];
    this.benchByTime = new Map();
    this.statArbSeq = 0;

    this.tickerEvents = [];
    this.corporateActions = [];
    this.dividendInfo = null;
    this.earningsInfo = null;
    this.eventsUnavailable = false;
    this.eventsFilter = 'all'; // 'all' | 'news' | 'corp'
    this.manualEventsByTicker = new Map();
    this.companyName = '';
    this.earningsDate = null;
    this.daysToEarnings = null;
    this.lastEventPulse = { intensity: 0, sentiment: 0, activeCount: 0, earningsProximityBoost: 0, latestEvent: null };

    this.predictions = [];
    this.regimeShiftIndices = [];
    this.scoredMarkers = [];
    this.lastState = null;
    this.lastVolScale = 1.0;
    this.liveQuote = null;
    this.dataSource = '';
    this.loadSeq = 0;

    this.chart = new StockForecastChart(document.getElementById('forecastChart'));
    this.bindUI();
    this.renderTickerPills();
    this.loadTicker(this.activeTicker);
  }

  bindUI() {
    const tickerSelect = document.getElementById('tickerSelect');
    if (tickerSelect) {
      tickerSelect.addEventListener('change', (e) => {
        const sym = e.target.value;
        if (sym && sym !== this.activeTicker) {
          this.stopTimer();
          this.loadTicker(sym);
        }
      });
    }

    const removeTickerBtn = document.getElementById('removeTickerBtn');
    if (removeTickerBtn) {
      removeTickerBtn.addEventListener('click', () => {
        this.removeTicker(this.activeTicker);
      });
    }

    document.getElementById('addTickerForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = document.getElementById('tickerInput');
      const sym = input.value.trim().toUpperCase().replace(/[^A-Z0-9.\-^]/g, '');
      if (!sym) return;
      if (!this.tickers.includes(sym)) {
        this.tickers.push(sym);
        saveTickers(this.tickers);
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
      this.recomputeWithIndicator(
        'Recomputing predictions…',
        `Updating BOCPD hazard λ = ${this.hazardLambda} bars & re-scoring`
      );
    });

    const volAdaptiveToggle = document.getElementById('volAdaptiveToggle');
    if (volAdaptiveToggle) {
      volAdaptiveToggle.addEventListener('change', (e) => {
        this.volumeAdaptive = e.target.checked;
        this.recomputeWithIndicator(
          'Recomputing predictions…',
          this.volumeAdaptive
            ? 'Enabling Volume-Adaptive BOCPD & OrderFlow signals'
            : 'Switching to price-only BOCPD baseline'
        );
      });
    }

    document.getElementById('speedSelect').addEventListener('change', (e) => {
      this.replayIntervalMs = Number(e.target.value);
      if (this.isPlaying && this.mode === 'replay') {
        this.startTimer();
      }
    });

    document.getElementById('playBtn').addEventListener('click', () => {
      if (!this.isPlaying && this.mode === 'replay' && this.replayQueue.length === 0 && this.allBars.length > 90) {
        // Restart replay from -3h if user hits Play after finishing
        const split = this.allBars.length - 36;
        this.visibleBars = this.allBars.slice(0, split);
        this.replayQueue = this.allBars.slice(split);
        this.rebuildAndScore();
      }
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

    const scanArbBtn = document.getElementById('scanArbBtn');
    if (scanArbBtn) {
      scanArbBtn.addEventListener('click', () => {
        this.refreshStatArb(true);
      });
    }

    // Catalyst Simulator form & clear button
    const addEventForm = document.getElementById('addEventForm');
    if (addEventForm) {
      addEventForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const lastBar = this.visibleBars[this.visibleBars.length - 1];
        if (!lastBar) return;
        const titleInput = document.getElementById('eventTitleInput');
        const catSelect = document.getElementById('eventCategorySelect');
        const sentSelect = document.getElementById('eventSentimentSelect');
        const category = catSelect?.value || 'EARNINGS';
        const sentiment = Number(sentSelect?.value ?? 0.85);
        const rawTitle = (titleInput?.value || '').trim();
        const dirWord = sentiment > 0.1 ? 'bullish' : sentiment < -0.1 ? 'bearish' : 'high-vol';
        const title = rawTitle || `${this.activeTicker} simulated ${category.toLowerCase()} shock (${dirWord})`;

        const scored = scoreHeadline(
          {
            title,
            category,
            sentiment,
            impact: 0.95,
            time: lastBar.time,
            manual: true,
          },
          this.activeTicker,
          this.companyName
        );
        const existing = this.manualEventsByTicker.get(this.activeTicker) || [];
        existing.unshift(scored);
        this.manualEventsByTicker.set(this.activeTicker, existing);
        if (titleInput) titleInput.value = '';

        this.recomputeWithIndicator(
          'Recomputing with catalyst…',
          `Injected ${category} event (${sentiment >= 0 ? '+' : ''}${sentiment.toFixed(2)}) into BOCPD & forecasts`
        );
      });
    }

    const clearSimEventsBtn = document.getElementById('clearSimEventsBtn');
    if (clearSimEventsBtn) {
      clearSimEventsBtn.addEventListener('click', () => {
        this.manualEventsByTicker.delete(this.activeTicker);
        this.recomputeWithIndicator(
          'Recomputing predictions…',
          'Cleared simulated catalysts & restored live event baseline'
        );
      });
    }

    const eventsFilterPills = document.getElementById('eventsFilterPills');
    if (eventsFilterPills) {
      eventsFilterPills.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-event-filter]');
        if (!btn) return;
        const filter = btn.dataset.eventFilter;
        if (!filter || filter === this.eventsFilter) return;
        this.eventsFilter = filter;
        for (const el of eventsFilterPills.querySelectorAll('[data-event-filter]')) {
          const active = el.dataset.eventFilter === filter;
          el.classList.toggle('active', active);
          el.setAttribute('aria-pressed', String(active));
        }
        const lastBar = this.visibleBars[this.visibleBars.length - 1];
        if (lastBar) {
          this.renderEventsPanel(lastBar.time, this.getAllActiveEvents());
        }
      });
    }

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

    // Historical Error Horizon pills (+5m, +15m, +30m, +60m, EOD)
    const errorHorizonPills = document.getElementById('errorHorizonPills');
    if (errorHorizonPills) {
      errorHorizonPills.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-horizon]');
        if (!btn) return;
        this.selectErrorHorizon(btn.dataset.horizon);
      });
    }

    // Ledger Horizon Filter pills (All / +5m / +15m / +30m / +60m / EOD)
    const ledgerHorizonPills = document.getElementById('ledgerHorizonPills');
    if (ledgerHorizonPills) {
      ledgerHorizonPills.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-ledger-horizon]');
        if (!btn) return;
        const key = btn.dataset.ledgerHorizon;
        if (!key || key === this.ledgerHorizonFilter) return;
        this.ledgerHorizonFilter = key;
        for (const el of ledgerHorizonPills.querySelectorAll('[data-ledger-horizon]')) {
          const active = el.dataset.ledgerHorizon === key;
          el.classList.toggle('active', active);
          el.setAttribute('aria-pressed', String(active));
        }
        this.renderLedger();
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

  selectErrorHorizon(key) {
    if (!key || key === this.errorHorizonKey) return;
    this.errorHorizonKey = key;
    const errorHorizonPills = document.getElementById('errorHorizonPills');
    if (errorHorizonPills) {
      for (const el of errorHorizonPills.querySelectorAll('[data-horizon]')) {
        const active = el.dataset.horizon === key;
        el.classList.toggle('active', active);
        el.setAttribute('aria-pressed', String(active));
      }
    }
    if (this.lastState) {
      this.renderDashboard(this.lastState, this.lastVolScale, false);
    }
  }

  renderTickerPills() {
    const select = document.getElementById('tickerSelect');
    const remBtn = document.getElementById('removeTickerBtn');
    if (!select) return;
    select.innerHTML = '';
    for (const sym of this.tickers) {
      const opt = document.createElement('option');
      opt.value = sym;
      opt.textContent = sym;
      opt.selected = sym === this.activeTicker;
      select.appendChild(opt);
    }
    select.value = this.activeTicker;

    if (remBtn) {
      const canRemove = this.tickers.length > 1;
      remBtn.disabled = !canRemove;
      remBtn.title = canRemove ? `Remove ${this.activeTicker} from list` : 'Keep at least 1 stock';
      remBtn.setAttribute('aria-label', `Remove ${this.activeTicker}`);
    }
  }

  removeTicker(sym) {
    if (this.tickers.length <= 1) return;
    const idx = this.tickers.indexOf(sym);
    if (idx === -1) return;
    this.tickers.splice(idx, 1);
    saveTickers(this.tickers);
    this.manualEventsByTicker.delete(sym);

    if (sym === this.activeTicker) {
      const nextSym = this.tickers[Math.min(idx, this.tickers.length - 1)] || this.tickers[0];
      this.stopTimer();
      this.loadTicker(nextSym);
    } else {
      this.renderTickerPills();
    }
  }

  updatePlayButton() {
    const btn = document.getElementById('playBtn');
    const isFinishedReplay = this.mode === 'replay' && !this.isPlaying && this.replayQueue.length === 0 && this.allBars.length > 90;
    const label = this.isPlaying
      ? 'Pause'
      : this.mode === 'replay'
      ? isFinishedReplay
        ? 'Replay Again'
        : 'Play Replay'
      : 'Start Live Poll';
    btn.innerHTML = `${this.isPlaying ? PAUSE_ICON : PLAY_ICON}<span class="btn-label">${label}</span>`;
    btn.classList.toggle('playing', this.isPlaying);

    const stepBtn = document.getElementById('stepBtn');
    if (stepBtn) {
      const span = stepBtn.querySelector('span');
      if (span) {
        span.textContent = this.mode === 'replay' ? '+1 Bar (5m)' : 'Refresh Now';
      }
      stepBtn.disabled = this.mode === 'replay' && this.replayQueue.length === 0;
    }

    const statusDot = document.getElementById('statusDot');
    if (statusDot) {
      statusDot.classList.toggle('active', this.isPlaying);
    }
  }

  setLoadingState(active, title = 'Loading market data…', detail = '') {
    const shell = document.querySelector('.app-shell');
    const topBar = document.getElementById('topProgressBar');
    const overlay = document.getElementById('chartLoadingOverlay');
    const titleEl = document.getElementById('loadingTitle');
    const detailEl = document.getElementById('loadingDetail');
    const statusDot = document.getElementById('statusDot');

    if (shell) shell.classList.toggle('is-loading', active);
    if (topBar) topBar.classList.toggle('active', active);
    if (overlay) overlay.hidden = !active;
    if (active) {
      if (titleEl) titleEl.textContent = title;
      if (detailEl) detailEl.textContent = detail;
    }
    if (statusDot) {
      statusDot.classList.toggle('loading', active);
      statusDot.classList.toggle('active', !active && this.isPlaying);
    }
  }

  nextPaintFrame() {
    return new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    });
  }

  async recomputeWithIndicator(title, detail) {
    if (this.visibleBars.length < 25) return;
    const seq = ++this.loadSeq;
    this.setLoadingState(true, title, detail);
    this.setStatus('Recomputing models…');
    await this.nextPaintFrame();
    if (seq !== this.loadSeq) return;
    this.rebuildAndScore();
    this.setLoadingState(false);
    this.setStatus(
      this.mode === 'replay'
        ? `Ready · ${this.replayQueue.length} bars queued`
        : `Live · ${this.visibleBars.length} bars`
    );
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
    const seq = ++this.loadSeq;
    this.activeTicker = symbol;
    this.renderTickerPills();
    document.getElementById('activeTickerLabel').textContent = symbol;
    this.setStatus(`Fetching 5m history for ${symbol}…`);
    this.setLoadingState(
      true,
      `Loading ${symbol} market data…`,
      'Fetching 5-minute intraday bars'
    );

    try {
      const customProxy = document.getElementById('proxyInput')?.value || '';
      const benchSym = symbol === 'QQQ' ? 'SPY' : 'QQQ';
      this.benchSymbol = benchSym;

      const [data, benchData, eventsData] = await Promise.all([
        fetchIntradayBars(symbol, customProxy),
        fetchCachedBars(benchSym, customProxy).catch(() => null),
        fetchTickerEvents(symbol, customProxy).catch(() => null),
      ]);
      if (seq !== this.loadSeq) return; // ignore stale fetch from an earlier ticker click

      seedBarCache(symbol, data);
      this.liveQuote = data.quote || null;
      this.dataSource = data.source || '';
      this.benchBars = benchData?.bars || [];
      this.benchByTime = new Map(this.benchBars.map((b) => [b.time, b]));
      this.tickerEvents = eventsData?.events || [];
      this.corporateActions = eventsData?.corporateActions || [];
      this.dividendInfo = eventsData?.dividendInfo || null;
      this.earningsInfo = eventsData?.earnings || null;
      this.eventsUnavailable = Boolean(eventsData?.liveUnavailable);
      this.companyName = eventsData?.companyName || symbol;
      this.earningsDate = eventsData?.earningsDate || null;
      this.daysToEarnings = eventsData?.daysToEarnings ?? null;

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

      // Phase 2: visibly indicate prediction recomputation before running BOCPD + Ensemble
      this.setStatus(`Recomputing ${symbol} predictions…`, data.source);
      this.setLoadingState(
        true,
        `Recomputing ${symbol} predictions…`,
        `Running BOCPD, OrderFlow, OU-GARCH, HMM & ${benchSym} Beta (${this.visibleBars.length} bars)`
      );
      await this.nextPaintFrame();
      if (seq !== this.loadSeq) return;

      this.rebuildAndScore();
      this.updatePlayButton();

      this.setStatus(
        this.mode === 'replay'
          ? `Ready · ${this.replayQueue.length} bars queued`
          : `Live · ${this.visibleBars.length} bars`,
        data.source
      );

      // Refresh Stat-Arb scanner strictly for the active stock (uses 60s peer bar cache)
      this.refreshStatArb(false);
    } finally {
      if (seq === this.loadSeq) {
        this.setLoadingState(false);
      }
    }
  }

  rebuildAndScore() {
    this.bocpd = new BOCPDModel({
      hazardLambda: this.hazardLambda,
      volumeAdaptive: this.volumeAdaptive,
    });
    this.ema = new EMATrendModel(6, 20);
    this.ar1 = new AR1MeanReversionModel(60);
    this.orderFlow = new OrderFlowModel();
    this.ouGarch = new OUGarchModel();
    this.hmm = new RegimeHMMModel();
    this.crossAsset = new CrossAssetModel();
    this.weighter = new HorizonAdaptiveWeighter(HORIZON_KEYS);
    this.predictions = [];
    this.regimeShiftIndices = [];
    this.scoredMarkers = [];

    if (this.visibleBars.length < 25) return;

    const initRets = [];
    for (let i = 1; i < Math.min(31, this.visibleBars.length); i++) {
      initRets.push(Math.log(this.visibleBars[i].close / this.visibleBars[i - 1].close));
    }
    this.bocpd.calibratePrior(initRets);
    this.ouGarch.calibrateVariance(initRets);
    const initVol = Math.sqrt(
      initRets.reduce((a, b) => a + b * b, 0) / Math.max(1, initRets.length)
    );

    let latestState = null;
    let latestVolScale = 1.0;
    let prevBenchClose = null;
    const activeEvents = this.getAllActiveEvents();
    let latestEventPulse = { intensity: 0, sentiment: 0, activeCount: 0, earningsProximityBoost: 0, latestEvent: null };

    for (let i = 0; i < this.visibleBars.length; i++) {
      const bar = this.visibleBars[i];
      const flow = this.orderFlow.update(bar);
      this.ema.update(bar.close, this.volumeAdaptive ? flow.relVol : 1.0);
      const benchBar = this.benchByTime.get(bar.time);

      if (i > 0) {
        const logRet = Math.log(bar.close / this.visibleBars[i - 1].close);
        latestEventPulse = evaluateEventPulseAt(bar.time, activeEvents, this.daysToEarnings);
        latestState = this.bocpd.update(logRet, {
          relVol: flow.relVol,
          orderFlow: flow.pressure,
          eventIntensity: latestEventPulse.intensity,
          eventSentiment: latestEventPulse.sentiment,
        });
        this.ar1.update(logRet);
        this.ouGarch.update(bar.close, logRet);
        this.hmm.update(logRet);

        if (benchBar && benchBar.close > 0) {
          const bRet = prevBenchClose ? Math.log(benchBar.close / prevBenchClose) : null;
          this.crossAsset.update(bar.close, benchBar.close, logRet, bRet);
          prevBenchClose = benchBar.close;
        }

        latestVolScale = initVol / Math.max(latestState.predStd, 1e-6);

        if (latestState.isRegimeShift) {
          this.regimeShiftIndices.push(i);
        }

        if (i >= 40) {
          this.scorePendingPredictions(i, bar);
          this.recordPredictionsAtBar(i, bar, latestVolScale, latestState.predStd);
        }
      } else {
        this.ouGarch.update(bar.close, null);
        if (benchBar && benchBar.close > 0) {
          this.crossAsset.update(bar.close, benchBar.close, null, null);
          prevBenchClose = benchBar.close;
        }
      }
    }

    this.lastEventPulse = latestEventPulse;
    this.renderDashboard(latestState, latestVolScale, false);
  }

  getAllActiveEvents() {
    const manual = this.manualEventsByTicker.get(this.activeTicker) || [];
    return [...manual, ...this.tickerEvents].sort((a, b) => b.time - a.time);
  }

  mapEventsToBars(events) {
    if (!this.visibleBars.length || !events.length) return [];
    const firstTime = this.visibleBars[0].time - 5 * 60 * 1000;
    const lastTime = this.visibleBars[this.visibleBars.length - 1].time + 5 * 60 * 1000;
    const mapped = [];
    for (const ev of events) {
      if (ev.time < firstTime || ev.time > lastTime) continue;
      let idx = this.visibleBars.length - 1;
      for (let i = 0; i < this.visibleBars.length; i++) {
        if (this.visibleBars[i].time >= ev.time) {
          idx = i;
          break;
        }
      }
      mapped.push({ ...ev, barIdx: idx });
    }
    return mapped;
  }

  recordPredictionsAtBar(barIdx, bar, volScale, predStd = 0.002) {
    const specs = buildHorizonSpecs(bar.time);
    const bFc = this.bocpd.forecast(bar.close, specs);
    const eFc = this.ema.forecast(bar.close, specs, volScale, this.volumeAdaptive);
    const aFc = this.ar1.forecast(bar.close, specs);
    const fFc = this.orderFlow.forecast(bar.close, specs, predStd);
    const ougFc = this.ouGarch.forecast(bar.close, specs);
    const hmmFc = this.hmm.forecast(bar.close, specs);
    const useMarketBeta = this.crossAsset.ready;
    const mbetaFc = useMarketBeta ? this.crossAsset.forecast(bar.close, specs, predStd) : null;
    const weightsByHorizon = this.weighter.getAllWeights(this.volumeAdaptive, useMarketBeta);

    const ensInputs = {
      BOCPD: bFc,
      ...(this.volumeAdaptive ? { OrderFlow: fFc } : {}),
      'OU-GARCH': ougFc,
      RegimeHMM: hmmFc,
      ...(mbetaFc ? { MarketBeta: mbetaFc } : {}),
      'EMA+Vol': eFc,
      'AR(1)': aFc,
    };
    const ensFc = buildEnsembleForecast(bar.close, ensInputs, specs, weightsByHorizon);

    const modelMap = {
      BOCPD: bFc,
      OrderFlow: fFc,
      'OU-GARCH': ougFc,
      RegimeHMM: hmmFc,
      ...(mbetaFc ? { MarketBeta: mbetaFc } : {}),
      'EMA+Vol': eFc,
      'AR(1)': aFc,
      Ensemble: ensFc,
    };

    const baseModels = Object.keys(ensInputs);

    for (const [modelName, fc] of Object.entries(modelMap)) {
      for (const h of specs) {
        const item = fc[h.key];
        if (!item) continue;
        let agreeCount = null;
        let totalBase = null;
        if (modelName === 'Ensemble') {
          const dirs = baseModels.map((m) => ensInputs[m]?.[h.key]?.direction).filter(Boolean);
          totalBase = dirs.length;
          agreeCount = dirs.filter((d) => d === item.direction).length;
        }
        this.predictions.push({
          id: `${barIdx}-${modelName}-${h.key}`,
          originIdx: barIdx,
          originTime: bar.time,
          originPrice: bar.close,
          horizonKey: h.key,
          horizonLabel: h.label,
          horizonSteps: h.steps,
          horizonMin: h.steps * 5,
          targetIdx: barIdx + h.steps,
          targetTime: h.targetTime,
          resolvedIdx: null,
          actualTime: null,
          model: modelName,
          predPrice: item.price,
          predDir: item.direction,
          inDeadzone: Boolean(item.inDeadzone),
          agreeCount,
          totalBase,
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
          p.expired = true;
          continue;
        }
        p.resolvedIdx = barIdx;
        p.actualTime = bar.time;
        p.actualPrice = bar.close;
        const outcome = evaluateDirectionalOutcome(p.originPrice, p.predPrice, bar.close);
        p.outcome = outcome;
        p.correct = outcome.correct;

        if (p.model !== 'Ensemble' && outcome.outcomeType !== 'flat') {
          this.weighter.observe(p.horizonKey, p.model, outcome.asymLossPct);
        }

        if (p.model === 'Ensemble' && p.horizonKey === '15m') {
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
        // Reached the latest real bar (NOW) — stop replay instead of fabricating future bars
        this.stopTimer();
        this.setStatus('Replay complete · Caught up to NOW');
        return;
      }
    } else {
      const customProxy = document.getElementById('proxyInput')?.value || '';
      const data = await fetchIntradayBars(this.activeTicker, customProxy);
      this.liveQuote = data.quote || this.liveQuote;
      this.dataSource = data.source || this.dataSource;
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
        if (this.lastState) this.renderDashboard(this.lastState, this.lastVolScale, false);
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
    const evPulse = evaluateEventPulseAt(nextBar.time, this.getAllActiveEvents(), this.daysToEarnings);
    this.lastEventPulse = evPulse;
    const state = this.bocpd.update(logRet, {
      relVol: flow.relVol,
      orderFlow: flow.pressure,
      eventIntensity: evPulse.intensity,
      eventSentiment: evPulse.sentiment,
    });
    this.ar1.update(logRet);
    this.ouGarch.update(nextBar.close, logRet);
    this.hmm.update(logRet);
    const benchNow = this.benchByTime.get(nextBar.time);
    const benchPrev = this.benchByTime.get(prevBar.time);
    if (benchNow && benchNow.close > 0) {
      const bRet = benchPrev && benchPrev.close > 0 ? Math.log(benchNow.close / benchPrev.close) : null;
      this.crossAsset.update(nextBar.close, benchNow.close, logRet, bRet);
    }

    if (state.isRegimeShift) {
      this.regimeShiftIndices.push(i);
    }

    const initVol = this.bocpd.beta0 > 0 ? Math.sqrt(this.bocpd.beta0 / (this.bocpd.alpha0 - 1)) : state.predStd;
    const volScale = initVol / Math.max(state.predStd, 1e-6);

    this.scorePendingPredictions(i, nextBar);
    this.recordPredictionsAtBar(i, nextBar, volScale, state.predStd);

    if (this.mode === 'replay') {
      if (this.replayQueue.length > 0) {
        this.setStatus(`Replaying · ${this.replayQueue.length} bars left`);
      } else {
        this.stopTimer();
        this.setStatus('Replay complete · Caught up to NOW');
      }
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

    const specs = buildHorizonSpecs(lastBar.time);
    const eodSpec = specs.find((h) => h.key === 'eod');
    const bocpdFc = this.bocpd.forecast(lastBar.close, specs);
    const emaFc = this.ema.forecast(lastBar.close, specs, volScale, this.volumeAdaptive);
    const ar1Fc = this.ar1.forecast(lastBar.close, specs);
    const orderFlowFc = this.orderFlow.forecast(lastBar.close, specs, latestState.predStd);
    const ouGarchFc = this.ouGarch.forecast(lastBar.close, specs);
    const hmmFc = this.hmm.forecast(lastBar.close, specs);
    const useMarketBeta = this.crossAsset.ready;
    const marketBetaFc = useMarketBeta ? this.crossAsset.forecast(lastBar.close, specs, latestState.predStd) : null;
    const weightsByHorizon = this.weighter.getAllWeights(this.volumeAdaptive, useMarketBeta);
    const activeHorizonWeights = weightsByHorizon[this.errorHorizonKey] || weightsByHorizon['15m'];

    const ensembleFc = buildEnsembleForecast(
      lastBar.close,
      {
        BOCPD: bocpdFc,
        ...(this.volumeAdaptive ? { OrderFlow: orderFlowFc } : {}),
        'OU-GARCH': ouGarchFc,
        RegimeHMM: hmmFc,
        ...(marketBetaFc ? { MarketBeta: marketBetaFc } : {}),
        'EMA+Vol': emaFc,
        'AR(1)': ar1Fc,
      },
      specs,
      weightsByHorizon
    );

    // 1. Price KPI (with real-time price & full date/time)
    const isLiveFeed = this.dataSource.toLowerCase().includes('yahoo') || this.dataSource.toLowerCase().includes('live');
    const rtPrice = this.liveQuote?.livePrice ?? lastBar.close;
    const rtTimeMs = this.liveQuote?.liveTime ?? lastBar.time;
    const displayPrice = this.mode === 'live' ? rtPrice : lastBar.close;
    const displayTimeMs = this.mode === 'live' ? rtTimeMs : lastBar.time;

    document.getElementById('currentPrice').textContent = `$${displayPrice.toFixed(2)}`;
    const chgPct = ((displayPrice / prevBar.close) - 1) * 100;
    const chgEl = document.getElementById('priceChange');
    chgEl.textContent = `${chgPct >= 0 ? '▲ +' : '▼ '}${chgPct.toFixed(2)}%`;
    chgEl.className = `badge ${chgPct >= 0 ? 'up' : 'down'}`;

    const dateTimeStr = new Date(displayTimeMs).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: this.mode === 'live' ? '2-digit' : undefined,
    });
    document.getElementById('lastBarTime').textContent = dateTimeStr;

    const liveQuoteRow = document.getElementById('liveQuoteRow');
    if (liveQuoteRow) {
      const prevClose = this.liveQuote?.previousClose;
      const dayPct = prevClose ? ((rtPrice / prevClose) - 1) * 100 : null;
      const dayPart =
        dayPct !== null
          ? ` (<span class="${dayPct >= 0 ? 'text-up' : 'text-down'}">Day ${dayPct >= 0 ? '+' : ''}${dayPct.toFixed(2)}%</span>)`
          : '';
      const tagHtml = isLiveFeed ? '<span class="live-tag">LIVE</span>' : '<span class="muted">SIM</span> ';
      if (this.mode === 'live') {
        liveQuoteRow.innerHTML = `${tagHtml}Real-time $${rtPrice.toFixed(2)}${dayPart}`;
      } else {
        const rtDateShort = new Date(rtTimeMs).toLocaleString([], {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        });
        liveQuoteRow.innerHTML = `${tagHtml}Live now $${rtPrice.toFixed(2)}${dayPart} · ${rtDateShort}`;
      }
    }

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
    const evIntNow = latestState.eventIntensity ?? 0;
    const evHazardSuffix = evIntNow > 0.05 ? ` · Event ×${(1 + 0.85 * evIntNow).toFixed(2)}` : '';
    document.getElementById('adaptiveHazardNote').textContent = this.volumeAdaptive
      ? `Eff. λ ${effLambda.toFixed(1)}b · Vol ${evWeight.toFixed(2)}×${evHazardSuffix}`
      : `Fixed λ ${this.hazardLambda}b · Price-only${evHazardSuffix}`;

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

    // Forecast cards (+5m, +15m, +30m, +60m, EOD)
    const cardsEl = document.getElementById('horizonCards');
    cardsEl.innerHTML = '';
    for (const h of specs) {
      const ens = ensembleFc[h.key];
      const boc = bocpdFc[h.key];
      const ema = emaFc[h.key];
      const ar1 = ar1Fc[h.key];
      const flw = this.volumeAdaptive ? orderFlowFc[h.key] : null;
      const oug = ouGarchFc[h.key];
      const hmm = hmmFc[h.key];
      const mb = marketBetaFc?.[h.key];
      if (!ens || !boc) continue;

      const isUp = ens.direction === 'UP';
      const dirClass = ens.inDeadzone ? 'neutral' : isUp ? 'up' : 'down';
      const arrow = ens.inDeadzone ? '•' : isUp ? '▲' : '▼';

      // Position of ensemble target within BOCPD +/- 1 sigma range
      const span = Math.max(1e-6, boc.upper1 - boc.lower1);
      const posPct = Math.max(6, Math.min(94, ((ens.price - boc.lower1) / span) * 100));

      // Agreement across all active base models
      const dirs = [
        boc.direction,
        flw?.direction,
        oug?.direction,
        hmm?.direction,
        mb?.direction,
        ema?.direction,
        ar1?.direction,
      ].filter(Boolean);
      const agreeCount = dirs.filter((d) => d === ens.direction).length;
      const totalBase = dirs.length;
      const agreeLabel = ens.inDeadzone
        ? `HOLD (<${TRADE_DEADZONE_PCT}% spread)`
        : agreeCount === totalBase
        ? `${totalBase}/${totalBase} Consensus`
        : `${agreeCount}/${totalBase} Agree`;

      // GARCH 95% VaR & Expected Shortfall (CVaR) for this horizon (Level 5 + Level 8)
      const sigmaK = oug?.sigmaK ?? latestState.predStd * Math.sqrt(h.steps);
      const var95Pct = parametricVar(sigmaK, 1.0, 0.95) * 100;
      const es95Pct = parametricEs(sigmaK, 1.0, 0.95) * 100;

      const card = document.createElement('article');
      const isSelected = h.key === this.errorHorizonKey;
      card.className = `horizon-card ${isUp ? 'is-up' : 'is-down'}${isSelected ? ' is-selected' : ''}`;
      card.tabIndex = 0;
      card.setAttribute('role', 'button');
      card.setAttribute('aria-pressed', String(isSelected));
      card.title = `Click to inspect ${h.label} historical errors on chart`;
      const titleSuffix = h.key === 'eod' ? ` <span class="muted">(${h.subLabel})</span>` : '';
      card.innerHTML = `
        <div class="hc-top">
          <span class="hc-time">${h.cardLabel}${titleSuffix}</span>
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
        <div class="hc-risk">
          <span>95% VaR -${var95Pct.toFixed(2)}%</span>
          <span>ES -${es95Pct.toFixed(2)}%</span>
        </div>
      `;
      card.addEventListener('click', () => this.selectErrorHorizon(h.key));
      card.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          this.selectErrorHorizon(h.key);
        }
      });
      cardsEl.appendChild(card);
    }

    // Historical directional errors for selected horizon & side filter (Ensemble)
    const isEodHorizon = this.errorHorizonKey === 'eod';
    const allHorizonErrors = [];
    const filteredErrors = [];
    const horizonScoredMarkers = [];

    for (const p of this.predictions) {
      if (p.model === 'Ensemble' && p.horizonKey === this.errorHorizonKey && p.outcome) {
        const o = p.outcome;
        // For EOD, many origin bars share the same 4pm close, so plot each call at its origin bar
        const plotIdx = isEodHorizon ? p.originIdx : (p.resolvedIdx ?? p.targetIdx);
        const entry = {
          barIdx: plotIdx,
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
          agreeCount: p.agreeCount,
          totalBase: p.totalBase,
          inDeadzone: Boolean(p.inDeadzone),
        };
        allHorizonErrors.push(entry);

        const matchesSide =
          this.sideFilter === 'both' ||
          (this.sideFilter === 'long' && o.side === 'LONG') ||
          (this.sideFilter === 'short' && o.side === 'SHORT');

        if (matchesSide) {
          filteredErrors.push(entry);
          horizonScoredMarkers.push({
            barIdx: plotIdx,
            correct: o.correct,
            outcomeType: o.outcomeType,
          });
        }
      }
    }

    // Default visible window is 78 bars (~1 trading day). When inspecting EOD mid-session
    // before today's 4PM ET close, widen the chart window to include the prior session's scored EOD bars.
    let visibleHistory = 78;
    let startIdx = Math.max(0, this.visibleBars.length - visibleHistory);
    if (isEodHorizon && allHorizonErrors.length > 0) {
      const hasInWindow = allHorizonErrors.some((e) => e.barIdx >= startIdx);
      if (!hasInWindow) {
        const latestEodBarIdx = allHorizonErrors[allHorizonErrors.length - 1].barIdx;
        const needed = Math.min(this.visibleBars.length, Math.max(160, this.visibleBars.length - latestEodBarIdx + 40));
        visibleHistory = needed;
        startIdx = Math.max(0, this.visibleBars.length - visibleHistory);
      }
    }

    // Update Active Prediction Call & Dynamic Past-Window Winner Brief
    const windowWinnerModel = this.renderPredictionBrief({
      lastBar,
      specs,
      startIdx,
      visibleHistory,
      allForecasts: {
        Ensemble: ensembleFc,
        BOCPD: bocpdFc,
        OrderFlow: orderFlowFc,
        'OU-GARCH': ouGarchFc,
        RegimeHMM: hmmFc,
        ...(marketBetaFc ? { MarketBeta: marketBetaFc } : {}),
        'EMA+Vol': emaFc,
        'AR(1)': ar1Fc,
      },
    });

    // Update Asymmetric & Long/Short Error Summary strip
    this.renderErrorSummary(allHorizonErrors, filteredErrors, startIdx);

    // Update Quant Risk, Regime & Statistical Significance Diagnostics (Levels 2, 5, 8, 10)
    this.renderQuantDiagnostics(ouGarchFc, filteredErrors, startIdx);

    // Accuracy Scorecard, Live Ledger & News/Catalysts Feed
    this.renderScorecard(activeHorizonWeights, windowWinnerModel);
    this.renderLedger();
    const allEvents = this.getAllActiveEvents();
    this.renderEventsPanel(lastBar.time, allEvents);

    // Chart
    this.chart.render({
      bars: this.visibleBars,
      bocpdForecast: bocpdFc,
      emaForecast: emaFc,
      ar1Forecast: ar1Fc,
      orderFlowForecast: orderFlowFc,
      ouGarchForecast: ouGarchFc,
      hmmForecast: hmmFc,
      marketBetaForecast: marketBetaFc,
      ensembleForecast: ensembleFc,
      regimeShiftIndices: this.regimeShiftIndices,
      chartEvents: this.mapEventsToBars(allEvents),
      scoredMarkers: horizonScoredMarkers,
      historicalErrors: filteredErrors,
      errorHorizonKey: this.errorHorizonKey,
      errorHorizonLabel: HORIZON_LABELS[this.errorHorizonKey] || this.errorHorizonKey,
      eodMeta: eodSpec,
      sideFilter: this.sideFilter,
      visibleHistory,
    });
  }

  renderPredictionBrief({ lastBar, specs, startIdx, visibleHistory, allForecasts }) {
    const hKey = this.errorHorizonKey;
    const hSpec = specs.find((s) => s.key === hKey) || specs[1];
    const hLabel = hSpec?.label || HORIZON_LABELS[hKey] || hKey;
    const ensFc = allForecasts.Ensemble?.[hKey];
    const bocFc = allForecasts.BOCPD?.[hKey];

    // 1. Left Card: What is being predicted right now
    const targetBadge = document.getElementById('activeCallTargetBadge');
    const callHeadline = document.getElementById('activeCallHeadline');
    const callDirBadge = document.getElementById('activeCallDirBadge');
    const callExplain = document.getElementById('activeCallExplain');

    if (hSpec && ensFc) {
      const targetTimeStr = new Date(hSpec.targetTime).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      const isUp = ensFc.direction === 'UP';
      const sideLabel = ensFc.inDeadzone
        ? 'HOLD · <5bps'
        : isUp
        ? 'LONG ▲'
        : 'SHORT ▼';
      const pctStr = `${ensFc.expectedPct >= 0 ? '+' : ''}${ensFc.expectedPct.toFixed(2)}%`;

      targetBadge.textContent = `${this.activeTicker} ${hLabel} · Target ${targetTimeStr}`;
      callHeadline.textContent = `$${ensFc.price.toFixed(2)} (${pctStr})`;
      callDirBadge.textContent = sideLabel;
      callDirBadge.className = `badge ${ensFc.inDeadzone ? 'neutral' : isUp ? 'up' : 'down'}`;

      const conePart = bocFc
        ? ` · BOCPD ±1σ band: $${bocFc.lower1.toFixed(2)}–$${bocFc.upper1.toFixed(2)}`
        : '';
      const modeHint = hKey === 'eod' ? `4:00 PM ET closing price (${hSpec.subLabel})` : `5-min close at ${targetTimeStr} (${hLabel})`;
      const dzHint = ensFc.inDeadzone
        ? ' · <strong>Inside 5 bps spread deadzone (no trade)</strong>'
        : '';
      callExplain.innerHTML =
        `Predicting <strong>${this.activeTicker}</strong> ${modeHint} vs. current <strong>$${lastBar.close.toFixed(2)}</strong> via per-horizon Adaptive Ensemble${conePart}${dzHint}.`;
    }

    // 2. Right Card: Dynamic Past-Window Winner + 3-block Winner History Timeline
    const candidateModels = [
      'Ensemble',
      'BOCPD',
      ...(this.volumeAdaptive ? ['OrderFlow'] : []),
      'OU-GARCH',
      'RegimeHMM',
      ...(allForecasts.MarketBeta ? ['MarketBeta'] : []),
      'EMA+Vol',
      'AR(1)',
    ];

    const evaluateWindow = (minBarIdx, maxBarIdx) => {
      const ranked = [];
      for (const m of candidateModels) {
        const rows = this.predictions.filter((p) => {
          if (p.model !== m || p.horizonKey !== hKey || !p.outcome || p.correct === null) return false;
          if (this.sideFilter === 'long' && p.outcome.side !== 'LONG') return false;
          if (this.sideFilter === 'short' && p.outcome.side !== 'SHORT') return false;
          const idx = hKey === 'eod' ? p.originIdx : (p.resolvedIdx ?? p.targetIdx);
          return idx >= minBarIdx && idx <= maxBarIdx;
        });
        if (rows.length < 3) continue;
        const n = rows.length;
        const avgAsym = rows.reduce((s, p) => s + p.outcome.asymLossPct, 0) / n;
        const avgEdge = rows.reduce((s, p) => s + p.outcome.directionalEdgePct, 0) / n;
        const hitRate = (rows.filter((p) => p.correct === true).length / n) * 100;
        ranked.push({ model: m, n, avgAsym, avgEdge, hitRate });
      }
      // Rank by lowest Asymmetric Directional Loss (tie-break by highest Directional Edge)
      ranked.sort((a, b) => a.avgAsym - b.avgAsym || b.avgEdge - a.avgEdge);
      return ranked[0] || null;
    };

    const endIdx = this.visibleBars.length - 1;
    const winBadge = document.getElementById('winnerWindowBadge');
    const winName = document.getElementById('windowWinnerName');
    const winCallBadge = document.getElementById('windowWinnerCallBadge');
    const winStats = document.getElementById('windowWinnerStats');
    const timelineEl = document.getElementById('winnerTimeline');

    winBadge.textContent = `${hLabel} · Last ${visibleHistory} bars`;
    const winner = evaluateWindow(startIdx, endIdx);

    if (winner) {
      const dotCls = MODEL_COLORS[winner.model] || 'price';
      winName.innerHTML = `<i class="dot ${dotCls}"></i>★ ${winner.model}`;

      const wFc = allForecasts[winner.model]?.[hKey];
      if (wFc) {
        const wUp = wFc.direction === 'UP';
        winCallBadge.textContent = `Calls ${wUp ? 'LONG ▲' : 'SHORT ▼'} $${wFc.price.toFixed(2)}`;
        winCallBadge.className = `badge ${wUp ? 'up' : 'down'}`;
      } else {
        winCallBadge.textContent = '—';
        winCallBadge.className = 'badge neutral';
      }

      const edgeCls = winner.avgEdge >= 0 ? 'text-up' : 'text-down';
      const hitCls = winner.hitRate >= 50 ? 'text-up' : 'text-down';
      winStats.innerHTML =
        `Hit <strong class="${hitCls}">${winner.hitRate.toFixed(1)}%</strong> · Avg Edge <strong class="${edgeCls}">${winner.avgEdge >= 0 ? '+' : ''}${winner.avgEdge.toFixed(2)}%</strong> · Asym Loss <strong>${winner.avgAsym.toFixed(2)}%</strong> <span class="muted">(${winner.n} calls)</span>`;
    } else {
      winName.textContent = 'Awaiting window data';
      winCallBadge.textContent = '—';
      winCallBadge.className = 'badge neutral';
      winStats.textContent = 'Not enough resolved calls in the visible window for this filter.';
    }

    // Compute 3 chronological sub-window winners across scored history to show regime shifts
    const scoredStart = Math.max(40, endIdx - 210);
    const totalSpan = Math.max(1, endIdx - scoredStart);
    const stepSpan = Math.floor(totalSpan / 3);
    const slices = [
      { label: 'Earlier', from: scoredStart, to: scoredStart + stepSpan },
      { label: 'Mid', from: scoredStart + stepSpan + 1, to: scoredStart + stepSpan * 2 },
      { label: 'Recent', from: scoredStart + stepSpan * 2 + 1, to: endIdx, current: true },
    ];

    const chips = [];
    for (const sl of slices) {
      const w = evaluateWindow(sl.from, sl.to);
      if (w) {
        const dCls = MODEL_COLORS[w.model] || 'price';
        chips.push(
          `<span class="wt-chip${sl.current ? ' current' : ''}" title="${sl.label} winner: ${w.model} (Hit ${w.hitRate.toFixed(0)}%, Asym ${w.avgAsym.toFixed(2)}%)"><span class="muted">${sl.label}:</span> <i class="dot ${dCls}"></i>${w.model}</span>`
        );
      }
    }
    timelineEl.innerHTML = chips.length
      ? `<span>Leader shifts:</span> ${chips.join('<span class="wt-arrow">→</span>')}`
      : '<span>Leader shifts: accumulating history…</span>';

    return winner?.model || null;
  }

  renderQuantDiagnostics(ouGarchFc, filteredErrors, startIdx) {
    // 1. Level 5: GARCH(1,1) Vol & Ornstein-Uhlenbeck Half-Life
    const ouTel = this.ouGarch.getTelemetry();
    document.getElementById('garchVolVal').textContent = `${ouTel.annGarchVol.toFixed(1)}% ann.`;
    const ouBadge = document.getElementById('ouRegimeBadge');
    const hlBadge = document.getElementById('ouHalfLifeBadge');

    if (ouTel.isMeanReverting) {
      ouBadge.textContent = 'Mean-Rev';
      ouBadge.className = 'badge info';
      const hlStr = ouTel.halfLifeMin >= 60
        ? `${(ouTel.halfLifeMin / 60).toFixed(1)}h`
        : `${Math.round(ouTel.halfLifeMin)}m`;
      hlBadge.textContent = `HL ${hlStr}`;
      hlBadge.className = 'badge info';
    } else {
      ouBadge.textContent = ouTel.rho1 > 0.05 ? 'Trending' : 'Random Walk';
      ouBadge.className = ouTel.rho1 > 0.05 ? 'badge up' : 'badge neutral';
      hlBadge.textContent = 'HL ∞';
      hlBadge.className = 'badge neutral';
    }
    const eqStr = ouTel.isMeanReverting && ouTel.equilibriumPrice > 0
      ? ` · Eq $${ouTel.equilibriumPrice.toFixed(2)}`
      : '';
    document.getElementById('ouFootText').textContent =
      `Long-run ${ouTel.annLongRunVol.toFixed(1)}% · Lag-1 ρ ${ouTel.rho1 >= 0 ? '+' : ''}${ouTel.rho1.toFixed(2)}${eqStr}`;

    // 2. Level 10: 2-State Causal Gaussian HMM
    const hmmTel = this.hmm.getTelemetry();
    const bullPct = hmmTel.bullProb * 100;
    const bearPct = hmmTel.bearProb * 100;
    const isBull = hmmTel.regime === 'Bull';
    document.getElementById('hmmProbVal').textContent = isBull
      ? `Bull ${bullPct.toFixed(0)}%`
      : `Bear ${bearPct.toFixed(0)}%`;
    const hmmBadge = document.getElementById('hmmRegimeBadge');
    hmmBadge.textContent = isBull ? 'Bull State' : 'Bear State';
    hmmBadge.className = `badge ${isBull ? 'up' : 'down'}`;
    document.getElementById('hmmDurationBadge').textContent = `~${hmmTel.expectedDurationBars.toFixed(0)}b dur.`;
    document.getElementById('hmmBullBar').style.width = `${bullPct.toFixed(1)}%`;
    document.getElementById('hmmFootText').textContent =
      `P(Bull) ${bullPct.toFixed(1)}% · P(Bear) ${bearPct.toFixed(1)}% · Causal filter`;

    // 3. Levels 2 & 10: Sharpe t-stat, p-value & Deflated Sharpe Ratio (DSR across N=30 trials)
    const dirRets = filteredErrors.map((e) => e.directionalEdgePct / 100);
    const nObs = dirRets.length;
    const tValEl = document.getElementById('sharpeTStatVal');
    const dsrEl = document.getElementById('dsrBadge');
    const sigBadge = document.getElementById('sigVerdictBadge');
    const sigFoot = document.getElementById('sigFootText');

    if (nObs >= 10) {
      const sr = sharpeRatio(dirRets, 0);
      const tStat = sharpeTStat(sr, nObs);
      const pVal = sharpePValue(sr, nObs, true);
      const { skew, kurtosis } = sampleMoments(dirRets);
      // Estimate cross-model Sharpe dispersion (6 models x 5 horizons = 30 trials)
      const srStd = Math.max(0.04, 1 / Math.sqrt(Math.max(10, nObs)));
      const dsr = deflatedSharpeRatio(sr, 30, srStd, nObs, skew, kurtosis);

      tValEl.textContent = `t = ${tStat >= 0 ? '+' : ''}${tStat.toFixed(2)}`;
      dsrEl.textContent = `DSR ${(dsr * 100).toFixed(0)}%`;

      if (tStat >= 2.0 && dsr >= 0.75) {
        sigBadge.textContent = 'Significant';
        sigBadge.className = 'badge up';
        dsrEl.className = 'badge up';
      } else if (tStat >= 1.0 && dsr >= 0.45) {
        sigBadge.textContent = 'Marginal';
        sigBadge.className = 'badge warn';
        dsrEl.className = 'badge warn';
      } else {
        sigBadge.textContent = 'Noise Risk';
        sigBadge.className = 'badge down';
        dsrEl.className = 'badge neutral';
      }
      sigFoot.textContent = `p = ${pVal < 0.001 ? '<0.001' : pVal.toFixed(3)} · SR ${sr.toFixed(2)} (n=${nObs}, 30 trials)`;
    } else {
      tValEl.textContent = '—';
      dsrEl.textContent = 'DSR —';
      dsrEl.className = 'badge neutral';
      sigBadge.textContent = 'Low N';
      sigBadge.className = 'badge neutral';
      sigFoot.textContent = 'Need ≥10 scored calls for t-stat & DSR';
    }

    // 4. Level 8: High-Conviction Empirical Half-Kelly (excludes 5bps deadzone noise), GARCH 95% VaR/ES & MaxDD
    const hLabel = HORIZON_LABELS[this.errorHorizonKey] || this.errorHorizonKey;
    const totalModels = (this.volumeAdaptive ? 6 : 5) + (this.crossAsset.ready ? 1 : 0);
    const minAgree = Math.max(4, totalModels - 2);
    const highConv = filteredErrors.filter(
      (e) =>
        typeof e.agreeCount === 'number' &&
        e.agreeCount >= minAgree &&
        !e.inDeadzone &&
        e.outcomeType !== 'flat'
    );
    const nonFlatAll = filteredErrors.filter((e) => e.outcomeType !== 'flat');
    const useHighConv = highConv.length >= 6;
    const kellySample = useHighConv ? highConv : nonFlatAll;

    const wins = kellySample.filter((e) => e.directionalEdgePct > 0);
    const losses = kellySample.filter((e) => e.directionalEdgePct < 0);
    let halfKellyPct = 0;
    let pWin = null;
    let payoffRatio = null;

    if (wins.length + losses.length >= 6) {
      pWin = wins.length / (wins.length + losses.length);
      const avgWin = wins.length ? wins.reduce((s, e) => s + e.directionalEdgePct, 0) / wins.length : 0;
      const avgLoss = losses.length ? losses.reduce((s, e) => s + Math.abs(e.directionalEdgePct), 0) / losses.length : 0;
      payoffRatio = avgLoss > 1e-6 ? avgWin / avgLoss : wins.length > 0 ? 2.0 : 0;
      const rawKelly = kellyBetFraction(pWin, Math.max(0.1, payoffRatio));
      halfKellyPct = Math.max(0, Math.min(25, 0.5 * rawKelly * 100));
    }

    const sigmaK = ouGarchFc?.[this.errorHorizonKey]?.sigmaK ?? this.ouGarch.getTelemetry().garchStd;
    const var95 = parametricVar(sigmaK, 1.0, 0.95) * 100;
    const es95 = parametricEs(sigmaK, 1.0, 0.95) * 100;
    const visibleRets = filteredErrors
      .filter((e) => e.barIdx >= startIdx)
      .map((e) => e.directionalEdgePct / 100);
    const mddPct = maxDrawdownFromReturns(visibleRets) * 100;

    const kellyScopeTag = useHighConv ? `≥${minAgree}/${totalModels} (n=${kellySample.length})` : `All (n=${kellySample.length})`;
    document.getElementById('kellyHorizonBadge').textContent = `${hLabel} · ${kellyScopeTag}`;

    const kellyEl = document.getElementById('kellySizeVal');
    kellyEl.textContent = halfKellyPct > 0.05 ? `${halfKellyPct.toFixed(1)}% size` : '0.0% (No Edge)';

    const oddsBadge = document.getElementById('kellyOddsBadge');
    if (pWin !== null && payoffRatio !== null) {
      oddsBadge.textContent = `p=${Math.round(pWin * 100)}% · b=${payoffRatio.toFixed(2)}`;
      oddsBadge.className = `badge ${halfKellyPct > 0.05 ? 'up' : 'neutral'}`;
    } else {
      oddsBadge.textContent = 'p — · b —';
      oddsBadge.className = 'badge neutral';
    }
    document.getElementById('riskFootText').textContent =
      `95% VaR -${var95.toFixed(2)}% · ES -${es95.toFixed(2)}% · MaxDD -${mddPct.toFixed(2)}%`;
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

  renderScorecard(adaptiveWeights = {}, windowWinnerModel = null) {
    const tbody = document.getElementById('scorecardBody');
    tbody.innerHTML = '';
    const weightHdr = document.getElementById('weightColHeader');
    if (weightHdr) {
      weightHdr.textContent = `Weight (${HORIZON_LABELS[this.errorHorizonKey] || this.errorHorizonKey})`;
    }
    const models = ['Ensemble', 'BOCPD', 'OrderFlow', 'OU-GARCH', 'RegimeHMM', 'MarketBeta', 'EMA+Vol', 'AR(1)'];

    const stats = models.map((m) => {
      let totalCorrect = 0;
      let totalScored = 0;
      let asymLossSum = 0;
      const dirRets = [];
      const byHorizon = {};
      for (const hKey of HORIZON_KEYS) {
        const subset = this.predictions.filter((p) => {
          // Exclude pending, expired (session-gap), and flat/zero-move pushes from directional hit rate
          if (p.model !== m || p.horizonKey !== hKey || !p.outcome || p.correct === null) return false;
          if (this.sideFilter === 'long') return p.outcome.side === 'LONG';
          if (this.sideFilter === 'short') return p.outcome.side === 'SHORT';
          return true;
        });
        const corr = subset.filter((p) => p.correct === true).length;
        for (const p of subset) {
          asymLossSum += p.outcome.asymLossPct;
          dirRets.push(p.outcome.directionalEdgePct / 100);
        }
        totalCorrect += corr;
        totalScored += subset.length;
        byHorizon[hKey] = { corr, total: subset.length };
      }
      const sr = dirRets.length >= 5 ? sharpeRatio(dirRets, 0) : 0;
      const tStat = dirRets.length >= 5 ? sharpeTStat(sr, dirRets.length) : null;
      return {
        model: m,
        byHorizon,
        totalCorrect,
        totalScored,
        asymLossPct: totalScored > 0 ? asymLossSum / totalScored : null,
        tStat,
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

      const winTag = s.model === windowWinnerModel
        ? '<span class="badge winner-tag" title="Best model in the current past window">★ WIN</span>'
        : '';

      let cells = `
        <td><span class="model-cell"><i class="dot ${dotCls}"></i>${s.model}${winTag}</span></td>
        <td>${weightHtml}</td>
      `;

      for (const hKey of HORIZON_KEYS) {
        const { corr, total } = s.byHorizon[hKey];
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

      if (s.tStat !== null) {
        const tCls = s.tStat >= 2.0 ? 'text-up' : s.tStat <= -2.0 ? 'text-down' : 'muted';
        cells += `<td class="${tCls}">${s.tStat >= 0 ? '+' : ''}${s.tStat.toFixed(2)}</td>`;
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

  renderEventsPanel(refTimeMs, allEvents = []) {
    const headerEarn = document.getElementById('earningsBadge');
    const panelEarn = document.getElementById('panelEarningsBadge');
    const pulseBadge = document.getElementById('eventPulseBadge');
    const corpStrip = document.getElementById('corpActionsStrip');
    const clearBtn = document.getElementById('clearSimEventsBtn');
    const countNote = document.getElementById('eventsCountNote');
    const listEl = document.getElementById('eventsFeedList');

    // Earnings countdown badges (supports Today · After Hours / Pre-Market + EPS forecast)
    const eInfo = this.earningsInfo;
    if (this.earningsDate) {
      const d = this.daysToEarnings;
      const timingTag = eInfo?.timing ? ` · ${eInfo.timing}` : '';
      let earnText;
      if (d === 0) {
        earnText = `Earnings: TODAY${timingTag}${eInfo?.epsForecast ? ` · Est ${eInfo.epsForecast}` : ''}`;
      } else if (d === 1) {
        earnText = `Earnings: Tomorrow${timingTag} (${this.earningsDate})`;
      } else if (d === -1) {
        earnText = `Earnings: Yesterday${timingTag} (${this.earningsDate})`;
      } else {
        const daysTag = typeof d === 'number' && d > 1 && d <= 90 ? ` (${d}d)` : '';
        earnText = `Earnings: ${this.earningsDate}${daysTag}`;
      }
      const earnCls = typeof d === 'number' && d >= -1 && d <= 3 ? 'badge warn' : 'badge info';
      if (headerEarn) {
        headerEarn.textContent = earnText;
        headerEarn.className = `${earnCls} earnings-pill`;
        headerEarn.hidden = false;
      }
      if (panelEarn) {
        panelEarn.textContent = earnText;
        panelEarn.className = earnCls;
      }
    } else {
      if (headerEarn) headerEarn.hidden = true;
      if (panelEarn) {
        panelEarn.textContent = 'Earnings: Unscheduled';
        panelEarn.className = 'badge neutral';
      }
    }

    // Corporate Actions Summary Strip (Earnings · Dividends · Splits/Actions)
    if (corpStrip) {
      if (this.eventsUnavailable && !this.earningsDate && !this.dividendInfo && !this.corporateActions.length) {
        if (panelEarn) {
          panelEarn.textContent = 'Live Proxy Needed';
          panelEarn.className = 'badge warn';
        }
        corpStrip.innerHTML = `
          <div class="corp-card is-imminent" style="grid-column: 1 / -1;">
            <span class="corp-label">Live Events Unavailable on Static Host <span class="badge warn">CORS BLOCKED</span></span>
            <span class="corp-val">Public CORS proxies blocked Yahoo/Nasdaq requests from this browser</span>
            <span class="corp-sub">Run <code>python3 server.py</code> locally and open <strong>http://localhost:8080</strong> for full live Yahoo Finance + Nasdaq earnings, dividends, splits &amp; analyst feeds (or enter a custom CORS proxy under Proxy settings).</span>
          </div>
        `;
      } else {
        const d = this.daysToEarnings;
        const isImminent = typeof d === 'number' && d >= -1 && d <= 2;
        let earnVal = 'Unscheduled';
        let earnSub = 'No upcoming date reported yet';
        if (this.earningsDate) {
          const timingStr = eInfo?.timing ? ` · ${escapeHtml(eInfo.timing)}` : '';
          const estFlag = eInfo?.isEstimate ? ' (Est)' : '';
          const dayStr = d === 0 ? 'TODAY' : d === 1 ? 'Tomorrow' : typeof d === 'number' && d > 1 ? `in ${d}d` : '';
          earnVal = `${escapeHtml(this.earningsDate)}${estFlag}${timingStr}`;
          const bits = [];
          if (dayStr) bits.push(dayStr);
          if (eInfo?.epsForecast) bits.push(`EPS Est ${escapeHtml(eInfo.epsForecast)}`);
          if (eInfo?.revenueForecast) bits.push(`Rev ${escapeHtml(eInfo.revenueForecast)}`);
          if (eInfo?.lastSurprise?.surprisePct) {
            bits.push(`Last Qtr ${escapeHtml(eInfo.lastSurprise.surprisePct)}`);
          } else if (eInfo?.lastYearEps) {
            bits.push(`Prior Yr ${escapeHtml(eInfo.lastYearEps)}`);
          }
          if (isImminent) bits.push('Pre-earnings vol boost active');
          earnSub = bits.join(' · ') || 'Scheduled report';
        }

        const div = this.dividendInfo;
        let divVal = 'No Cash Dividend';
        let divSub = 'No distributions in last 5 years';
        if (div && (div.annualized || div.exDividendDate || div.lastAmount)) {
          const annPart = div.annualized ? `${escapeHtml(div.annualized)}/yr` : '';
          const yldPart = div.yieldPct ? `${escapeHtml(div.yieldPct)} yield` : '';
          divVal = [annPart, yldPart].filter(Boolean).join(' · ') || `$${Number(div.lastAmount || 0).toFixed(2)}/sh`;
          const dbits = [];
          if (div.exDividendDate) dbits.push(`Ex-Div ${escapeHtml(div.exDividendDate)}`);
          if (div.lastAmount) dbits.push(`$${Number(div.lastAmount).toFixed(2)}/sh`);
          if (div.frequency) dbits.push(escapeHtml(div.frequency));
          if (div.paymentDate) dbits.push(`Pay ${escapeHtml(div.paymentDate)}`);
          divSub = dbits.join(' · ');
        }

        const splits = this.corporateActions.filter((a) => a.category === 'SPLIT');
        const capGains = this.corporateActions.filter((a) => a.category === 'CAPGAIN');
        const analystActs = this.corporateActions.filter((a) => a.category === 'ANALYST');
        const divCount = this.corporateActions.filter((a) => a.category === 'DIVIDEND').length;
        let actVal = 'No Recent Splits';
        let actSub = divCount > 0 ? `${divCount} dividend ex-dates recorded (5y)` : 'No splits or capital gains (5y)';
        if (splits.length > 0) {
          const latestSp = splits[0];
          const spDate = new Date(latestSp.time).toLocaleDateString([], {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
          });
          actVal = `${latestSp.upcoming ? 'Upcoming ' : ''}${escapeHtml(latestSp.ratio || '')} Split`;
          actSub = `${latestSp.upcoming ? 'Exec' : 'Effective'} ${spDate}${analystActs.length ? ` · ${analystActs.length} recent analyst calls` : divCount > 0 ? ` · ${divCount} dividends (5y)` : ''}`;
        } else if (analystActs.length > 0) {
          const latestA = analystActs[0];
          actVal = escapeHtml(latestA.title);
          actSub = `${analystActs.length} Wall St rating update${analystActs.length === 1 ? '' : 's'} (90d)${divCount > 0 ? ` · ${divCount} dividends (5y)` : ''}`;
        } else if (capGains.length > 0) {
          const cg = capGains[0];
          actVal = `Cap Gain $${Number(cg.amount || 0).toFixed(2)}`;
          actSub = `${capGains.length} distribution(s) in 5y`;
        }

        corpStrip.innerHTML = `
          <div class="corp-card${isImminent ? ' is-imminent' : ''}">
            <span class="corp-label">Next Earnings ${isImminent ? '<span class="badge warn">LIVE CATALYST</span>' : ''}</span>
            <span class="corp-val">${earnVal}</span>
            <span class="corp-sub">${earnSub}</span>
          </div>
          <div class="corp-card">
            <span class="corp-label">Dividends</span>
            <span class="corp-val">${divVal}</span>
            <span class="corp-sub">${divSub}</span>
          </div>
          <div class="corp-card">
            <span class="corp-label">Splits &amp; Corp Actions</span>
            <span class="corp-val">${actVal}</span>
            <span class="corp-sub">${actSub}</span>
          </div>
        `;
      }
    }

    // Active causal event pulse summary
    const pulse = evaluateEventPulseAt(refTimeMs, allEvents, this.daysToEarnings);
    if (pulseBadge) {
      if (pulse.intensity > 0.05) {
        const coneMult = (1 + 0.30 * Math.min(1.5, pulse.intensity)).toFixed(2);
        const dirLabel =
          pulse.sentiment > 0.12 ? 'Bullish' : pulse.sentiment < -0.12 ? 'Bearish' : 'Vol Shock';
        const cls =
          pulse.sentiment > 0.12 ? 'up' : pulse.sentiment < -0.12 ? 'down' : 'warn';
        pulseBadge.textContent = `Pulse: ${dirLabel} (${pulse.sentiment >= 0 ? '+' : ''}${pulse.sentiment.toFixed(2)}) · Cone ×${coneMult}`;
        pulseBadge.className = `badge ${cls}`;
      } else {
        pulseBadge.textContent = 'Quiet News · Cone ×1.00';
        pulseBadge.className = 'badge neutral';
      }
    }

    // Toggle Clear Sim button
    const manualList = this.manualEventsByTicker.get(this.activeTicker) || [];
    if (clearBtn) {
      clearBtn.hidden = manualList.length === 0;
    }

    // Build filtered feed list
    if (!listEl) return;
    const earningsEventRow = this.earningsDate
      ? {
          id: 'scheduled-earnings',
          time: this.earningsInfo?.isoDate
            ? Date.parse(`${this.earningsInfo.isoDate}T16:00:00Z`)
            : Date.parse(this.earningsDate) || refTimeMs,
          displayDate: this.earningsDate,
          title: `${this.activeTicker} Earnings Release${this.earningsInfo?.timing ? ` (${this.earningsInfo.timing})` : ''}${this.earningsInfo?.epsForecast ? ` · EPS Est ${this.earningsInfo.epsForecast}` : ''}${this.earningsInfo?.revenueForecast ? ` · Rev ${this.earningsInfo.revenueForecast}` : ''}`,
          publisher: this.earningsInfo?.source || 'Earnings Schedule',
          category: 'EARNINGS',
          impact: 0.95,
          sentiment: 0,
          isCorpAction: true,
          upcoming: (this.daysToEarnings ?? 1) >= 0,
        }
      : null;

    let displayItems = [];
    if (this.eventsFilter === 'corp') {
      displayItems = [...this.corporateActions];
      if (earningsEventRow) displayItems.unshift(earningsEventRow);
    } else if (this.eventsFilter === 'news') {
      displayItems = allEvents.filter((ev) => !ev.isCorpAction);
    } else {
      // 'all': pin scheduled Earnings at the very top so it is never buried under headlines,
      // followed by simulated/live headlines and top corporate actions
      const seen = new Set(allEvents.map((e) => e.id));
      const extraCorp = this.corporateActions.filter((a) => !seen.has(a.id)).slice(0, 4);
      displayItems = [
        ...(earningsEventRow ? [earningsEventRow] : []),
        ...allEvents,
        ...extraCorp,
      ];
    }

    if (countNote) {
      countNote.textContent = `${displayItems.length} item${displayItems.length === 1 ? '' : 's'}`;
    }

    if (!displayItems.length) {
      listEl.innerHTML = `<div class="events-empty">No ${this.eventsFilter === 'corp' ? 'dividends or splits' : 'recent headlines'} found for ${escapeHtml(this.activeTicker)}. Use <strong>+ Inject Event</strong> above to test a catalyst.</div>`;
      return;
    }

    const maxAgeMs = 6 * 60 * 60 * 1000;
    listEl.innerHTML = '';
    for (const ev of displayItems.slice(0, 16)) {
      const ageMs = refTimeMs - ev.time;
      const isCausalActive = ageMs >= 0 && ageMs <= maxAgeMs;
      const row = document.createElement('div');
      row.className = `event-row${ev.manual ? ' is-manual' : isCausalActive ? ' is-active' : ''}`;

      const timeStr = ev.displayDate
        ? ev.displayDate
        : ev.isCorpAction
        ? new Date(ev.time).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })
        : new Date(ev.time).toLocaleString([], {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          });

      const safeTitle = escapeHtml(ev.title);
      const safePub = escapeHtml(ev.publisher);
      const safeLink =
        typeof ev.link === 'string' && /^https?:\/\//i.test(ev.link) ? ev.link : '';
      const titleHtml = safeLink
        ? `<a class="event-title-link" href="${escapeHtml(safeLink)}" target="_blank" rel="noopener noreferrer">${safeTitle}</a>`
        : `<span class="event-title-link">${safeTitle}</span>`;

      const catCls = ev.manual
        ? 'cat-manual'
        : ev.category === 'EARNINGS'
        ? 'cat-earnings'
        : ev.category === 'DIVIDEND'
        ? 'cat-dividend'
        : ev.category === 'SPLIT'
        ? 'cat-split'
        : 'cat-chip';
      const sentCls = ev.sentiment > 0.12 ? 'up' : ev.sentiment < -0.12 ? 'down' : 'neutral';
      const sentTxt =
        ev.isCorpAction && ev.category !== 'ANALYST'
          ? ev.upcoming
            ? 'Upcoming'
            : 'Historical'
          : ev.sentiment > 0.12
          ? `+${ev.sentiment.toFixed(2)} Bull`
          : ev.sentiment < -0.12
          ? `${ev.sentiment.toFixed(2)} Bear`
          : 'Neutral';

      const statusChip = ev.manual
        ? '<span class="badge cat-manual">SIMULATED</span>'
        : ev.upcoming
        ? '<span class="badge warn">UPCOMING</span>'
        : isCausalActive
        ? '<span class="badge info">ACTIVE</span>'
        : '';

      row.innerHTML = `
        <div class="event-main">
          ${titleHtml}
          <div class="event-meta">
            <span>${timeStr}</span>
            <span>·</span>
            <span>${safePub}</span>
            ${ev.isCorpAction ? '' : `<span>·</span><span>Impact ${Math.round(ev.impact * 100)}%</span>`}
          </div>
        </div>
        <div class="event-chips">
          ${statusChip}
          <span class="badge ${catCls}">${escapeHtml(ev.category)}</span>
          <span class="badge ${sentCls}">${sentTxt}</span>
        </div>
      `;
      listEl.appendChild(row);
    }
  }

  renderLedger() {
    const tbody = document.getElementById('ledgerBody');
    tbody.innerHTML = '';

    const matching = this.predictions.filter((p) => {
      if (p.model !== 'Ensemble') return false;
      if (this.ledgerHorizonFilter !== 'all' && p.horizonKey !== this.ledgerHorizonFilter) return false;
      if (this.sideFilter === 'long') return p.predDir === 'UP';
      if (this.sideFilter === 'short') return p.predDir === 'DOWN';
      return true;
    });

    // Latest open (pending) call per horizon at the top, followed by 30 most recently scored calls
    const latestPendingByHorizon = new Map();
    const scored = [];
    for (const p of matching) {
      if (p.outcome) {
        scored.push(p);
      } else if (!p.expired) {
        latestPendingByHorizon.set(p.horizonKey, p);
      }
    }

    const activePending = HORIZON_KEYS
      .map((k) => latestPendingByHorizon.get(k))
      .filter(Boolean);

    const recentScored = scored
      .sort((a, b) => (b.actualTime ?? b.targetTime) - (a.actualTime ?? a.targetTime) || b.originTime - a.originTime)
      .slice(0, 30);

    const rows = [...activePending, ...recentScored];

    if (rows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-row">No matching predictions recorded yet.</td></tr>`;
      return;
    }

    const fmtHm = (ms) =>
      new Date(ms).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });

    for (const p of rows) {
      const tr = document.createElement('tr');
      const madeStr = fmtHm(p.originTime);
      const targetStr = fmtHm(p.actualTime ?? p.targetTime);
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
        <td class="time-range">${madeStr}<span class="time-arrow">→</span>${targetStr}</td>
        <td>${p.horizonLabel || `+${p.horizonMin}m`}</td>
        <td>$${p.originPrice.toFixed(2)}</td>
        <td>$${p.predPrice.toFixed(2)} ${sideTag}</td>
        <td>${actualStr}</td>
        <td>${edgeHtml}</td>
        <td>${statusBadge}</td>
      `;
      tbody.appendChild(tr);
    }
  }

  renderEventsPanel(refTimeMs, allEvents = []) {
    const headerEarn = document.getElementById('earningsBadge');
    const panelEarn = document.getElementById('panelEarningsBadge');
    const pulseBadge = document.getElementById('eventPulseBadge');
    const corpStrip = document.getElementById('corpActionsStrip');
    const clearBtn = document.getElementById('clearSimEventsBtn');
    const countNote = document.getElementById('eventsCountNote');
    const listEl = document.getElementById('eventsFeedList');

    // Earnings countdown badges (supports Today · After Hours / Pre-Market + EPS forecast)
    const eInfo = this.earningsInfo;
    if (this.earningsDate) {
      const d = this.daysToEarnings;
      const timingTag = eInfo?.timing ? ` · ${eInfo.timing}` : '';
      let earnText;
      if (d === 0) {
        earnText = `Earnings: TODAY${timingTag}${eInfo?.epsForecast ? ` · Est ${eInfo.epsForecast}` : ''}`;
      } else if (d === 1) {
        earnText = `Earnings: Tomorrow${timingTag} (${this.earningsDate})`;
      } else if (d === -1) {
        earnText = `Earnings: Yesterday${timingTag} (${this.earningsDate})`;
      } else {
        const daysTag = typeof d === 'number' && d > 1 && d <= 90 ? ` (${d}d)` : '';
        earnText = `Earnings: ${this.earningsDate}${daysTag}`;
      }
      const earnCls = typeof d === 'number' && d >= -1 && d <= 3 ? 'badge warn' : 'badge info';
      if (headerEarn) {
        headerEarn.textContent = earnText;
        headerEarn.className = `${earnCls} earnings-pill`;
        headerEarn.hidden = false;
      }
      if (panelEarn) {
        panelEarn.textContent = earnText;
        panelEarn.className = earnCls;
      }
    } else {
      if (headerEarn) headerEarn.hidden = true;
      if (panelEarn) {
        panelEarn.textContent = 'Earnings: Unscheduled';
        panelEarn.className = 'badge neutral';
      }
    }

    // Corporate Actions Summary Strip (Earnings · Dividends · Splits/Actions)
    if (corpStrip) {
      if (this.eventsUnavailable && !this.earningsDate && !this.dividendInfo && !this.corporateActions.length) {
        if (panelEarn) {
          panelEarn.textContent = 'Live Proxy Needed';
          panelEarn.className = 'badge warn';
        }
        corpStrip.innerHTML = `
          <div class="corp-card is-imminent" style="grid-column: 1 / -1;">
            <span class="corp-label">Live Events Unavailable on Static Host <span class="badge warn">CORS BLOCKED</span></span>
            <span class="corp-val">Public CORS proxies blocked Yahoo/Nasdaq requests from this browser</span>
            <span class="corp-sub">Run <code>python3 server.py</code> locally and open <strong>http://localhost:8080</strong> for full live Yahoo Finance + Nasdaq earnings, dividends, splits &amp; analyst feeds (or enter a custom CORS proxy under Proxy settings).</span>
          </div>
        `;
      } else {
        const d = this.daysToEarnings;
        const isImminent = typeof d === 'number' && d >= -1 && d <= 2;
        let earnVal = 'Unscheduled';
        let earnSub = 'No upcoming date reported yet';
        if (this.earningsDate) {
          const timingStr = eInfo?.timing ? ` · ${escapeHtml(eInfo.timing)}` : '';
          const estFlag = eInfo?.isEstimate ? ' (Est)' : '';
          const dayStr = d === 0 ? 'TODAY' : d === 1 ? 'Tomorrow' : typeof d === 'number' && d > 1 ? `in ${d}d` : '';
          earnVal = `${escapeHtml(this.earningsDate)}${estFlag}${timingStr}`;
          const bits = [];
          if (dayStr) bits.push(dayStr);
          if (eInfo?.epsForecast) bits.push(`EPS Est ${escapeHtml(eInfo.epsForecast)}`);
          if (eInfo?.revenueForecast) bits.push(`Rev ${escapeHtml(eInfo.revenueForecast)}`);
          if (eInfo?.lastSurprise?.surprisePct) {
            bits.push(`Last Qtr ${escapeHtml(eInfo.lastSurprise.surprisePct)}`);
          } else if (eInfo?.lastYearEps) {
            bits.push(`Prior Yr ${escapeHtml(eInfo.lastYearEps)}`);
          }
          if (isImminent) bits.push('Pre-earnings vol boost active');
          earnSub = bits.join(' · ') || 'Scheduled report';
        }

        const div = this.dividendInfo;
        let divVal = 'No Cash Dividend';
        let divSub = 'No distributions in last 5 years';
        if (div && (div.annualized || div.exDividendDate || div.lastAmount)) {
          const annPart = div.annualized ? `${escapeHtml(div.annualized)}/yr` : '';
          const yldPart = div.yieldPct ? `${escapeHtml(div.yieldPct)} yield` : '';
          divVal = [annPart, yldPart].filter(Boolean).join(' · ') || `$${Number(div.lastAmount || 0).toFixed(2)}/sh`;
          const dbits = [];
          if (div.exDividendDate) dbits.push(`Ex-Div ${escapeHtml(div.exDividendDate)}`);
          if (div.lastAmount) dbits.push(`$${Number(div.lastAmount).toFixed(2)}/sh`);
          if (div.frequency) dbits.push(escapeHtml(div.frequency));
          if (div.paymentDate) dbits.push(`Pay ${escapeHtml(div.paymentDate)}`);
          divSub = dbits.join(' · ');
        }

        const splits = this.corporateActions.filter((a) => a.category === 'SPLIT');
        const capGains = this.corporateActions.filter((a) => a.category === 'CAPGAIN');
        const analystActs = this.corporateActions.filter((a) => a.category === 'ANALYST');
        const divCount = this.corporateActions.filter((a) => a.category === 'DIVIDEND').length;
        let actVal = 'No Recent Splits';
        let actSub = divCount > 0 ? `${divCount} dividend ex-dates recorded (5y)` : 'No splits or capital gains (5y)';
        if (splits.length > 0) {
          const latestSp = splits[0];
          const spDate = new Date(latestSp.time).toLocaleDateString([], {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
          });
          actVal = `${latestSp.upcoming ? 'Upcoming ' : ''}${escapeHtml(latestSp.ratio || '')} Split`;
          actSub = `${latestSp.upcoming ? 'Exec' : 'Effective'} ${spDate}${analystActs.length ? ` · ${analystActs.length} recent analyst calls` : divCount > 0 ? ` · ${divCount} dividends (5y)` : ''}`;
        } else if (analystActs.length > 0) {
          const latestA = analystActs[0];
          actVal = escapeHtml(latestA.title);
          actSub = `${analystActs.length} Wall St rating update${analystActs.length === 1 ? '' : 's'} (90d)${divCount > 0 ? ` · ${divCount} dividends (5y)` : ''}`;
        } else if (capGains.length > 0) {
          const cg = capGains[0];
          actVal = `Cap Gain $${Number(cg.amount || 0).toFixed(2)}`;
          actSub = `${capGains.length} distribution(s) in 5y`;
        }

        corpStrip.innerHTML = `
          <div class="corp-card${isImminent ? ' is-imminent' : ''}">
            <span class="corp-label">Next Earnings ${isImminent ? '<span class="badge warn">LIVE CATALYST</span>' : ''}</span>
            <span class="corp-val">${earnVal}</span>
            <span class="corp-sub">${earnSub}</span>
          </div>
          <div class="corp-card">
            <span class="corp-label">Dividends</span>
            <span class="corp-val">${divVal}</span>
            <span class="corp-sub">${divSub}</span>
          </div>
          <div class="corp-card">
            <span class="corp-label">Splits &amp; Corp Actions</span>
            <span class="corp-val">${actVal}</span>
            <span class="corp-sub">${actSub}</span>
          </div>
        `;
      }
    }

    // Active causal event pulse summary
    const pulse = evaluateEventPulseAt(refTimeMs, allEvents, this.daysToEarnings);
    if (pulseBadge) {
      if (pulse.intensity > 0.05) {
        const coneMult = (1 + 0.30 * Math.min(1.5, pulse.intensity)).toFixed(2);
        const dirLabel =
          pulse.sentiment > 0.12 ? 'Bullish' : pulse.sentiment < -0.12 ? 'Bearish' : 'Vol Shock';
        const cls =
          pulse.sentiment > 0.12 ? 'up' : pulse.sentiment < -0.12 ? 'down' : 'warn';
        pulseBadge.textContent = `Pulse: ${dirLabel} (${pulse.sentiment >= 0 ? '+' : ''}${pulse.sentiment.toFixed(2)}) · Cone ×${coneMult}`;
        pulseBadge.className = `badge ${cls}`;
      } else {
        pulseBadge.textContent = 'Quiet News · Cone ×1.00';
        pulseBadge.className = 'badge neutral';
      }
    }

    // Toggle Clear Sim button
    const manualList = this.manualEventsByTicker.get(this.activeTicker) || [];
    if (clearBtn) {
      clearBtn.hidden = manualList.length === 0;
    }

    // Build filtered feed list
    if (!listEl) return;
    const earningsEventRow = this.earningsDate
      ? {
          id: 'scheduled-earnings',
          time: this.earningsInfo?.isoDate
            ? Date.parse(`${this.earningsInfo.isoDate}T16:00:00Z`)
            : Date.parse(this.earningsDate) || refTimeMs,
          displayDate: this.earningsDate,
          title: `${this.activeTicker} Earnings Release${this.earningsInfo?.timing ? ` (${this.earningsInfo.timing})` : ''}${this.earningsInfo?.epsForecast ? ` · EPS Est ${this.earningsInfo.epsForecast}` : ''}${this.earningsInfo?.revenueForecast ? ` · Rev ${this.earningsInfo.revenueForecast}` : ''}`,
          publisher: this.earningsInfo?.source || 'Earnings Schedule',
          category: 'EARNINGS',
          impact: 0.95,
          sentiment: 0,
          isCorpAction: true,
          upcoming: (this.daysToEarnings ?? 1) >= 0,
        }
      : null;

    let displayItems = [];
    if (this.eventsFilter === 'corp') {
      displayItems = [...this.corporateActions];
      if (earningsEventRow) displayItems.unshift(earningsEventRow);
    } else if (this.eventsFilter === 'news') {
      displayItems = allEvents.filter((ev) => !ev.isCorpAction);
    } else {
      // 'all': pin scheduled Earnings at the very top so it is never buried under headlines,
      // followed by simulated/live headlines and top corporate actions
      const seen = new Set(allEvents.map((e) => e.id));
      const extraCorp = this.corporateActions.filter((a) => !seen.has(a.id)).slice(0, 4);
      displayItems = [
        ...(earningsEventRow ? [earningsEventRow] : []),
        ...allEvents,
        ...extraCorp,
      ];
    }

    if (countNote) {
      countNote.textContent = `${displayItems.length} item${displayItems.length === 1 ? '' : 's'}`;
    }

    if (!displayItems.length) {
      listEl.innerHTML = `<div class="events-empty">No ${this.eventsFilter === 'corp' ? 'dividends or splits' : 'recent headlines'} found for ${escapeHtml(this.activeTicker)}. Use <strong>+ Inject Event</strong> above to test a catalyst.</div>`;
      return;
    }

    const maxAgeMs = 6 * 60 * 60 * 1000;
    listEl.innerHTML = '';
    for (const ev of displayItems.slice(0, 16)) {
      const ageMs = refTimeMs - ev.time;
      const isCausalActive = ageMs >= 0 && ageMs <= maxAgeMs;
      const row = document.createElement('div');
      row.className = `event-row${ev.manual ? ' is-manual' : isCausalActive ? ' is-active' : ''}`;

      const timeStr = ev.displayDate
        ? ev.displayDate
        : ev.isCorpAction
        ? new Date(ev.time).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })
        : new Date(ev.time).toLocaleString([], {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          });

      const safeTitle = escapeHtml(ev.title);
      const safePub = escapeHtml(ev.publisher);
      const safeLink =
        typeof ev.link === 'string' && /^https?:\/\//i.test(ev.link) ? ev.link : '';
      const titleHtml = safeLink
        ? `<a class="event-title-link" href="${escapeHtml(safeLink)}" target="_blank" rel="noopener noreferrer">${safeTitle}</a>`
        : `<span class="event-title-link">${safeTitle}</span>`;

      const catCls = ev.manual
        ? 'cat-manual'
        : ev.category === 'EARNINGS'
        ? 'cat-earnings'
        : ev.category === 'DIVIDEND'
        ? 'cat-dividend'
        : ev.category === 'SPLIT'
        ? 'cat-split'
        : 'cat-chip';
      const sentCls = ev.sentiment > 0.12 ? 'up' : ev.sentiment < -0.12 ? 'down' : 'neutral';
      const sentTxt =
        ev.isCorpAction && ev.category !== 'ANALYST'
          ? ev.upcoming
            ? 'Upcoming'
            : 'Historical'
          : ev.sentiment > 0.12
          ? `+${ev.sentiment.toFixed(2)} Bull`
          : ev.sentiment < -0.12
          ? `${ev.sentiment.toFixed(2)} Bear`
          : 'Neutral';

      const statusChip = ev.manual
        ? '<span class="badge cat-manual">SIMULATED</span>'
        : ev.upcoming
        ? '<span class="badge warn">UPCOMING</span>'
        : isCausalActive
        ? '<span class="badge info">ACTIVE</span>'
        : '';

      row.innerHTML = `
        <div class="event-main">
          ${titleHtml}
          <div class="event-meta">
            <span>${timeStr}</span>
            <span>·</span>
            <span>${safePub}</span>
            ${ev.isCorpAction ? '' : `<span>·</span><span>Impact ${Math.round(ev.impact * 100)}%</span>`}
          </div>
        </div>
        <div class="event-chips">
          ${statusChip}
          <span class="badge ${catCls}">${escapeHtml(ev.category)}</span>
          <span class="badge ${sentCls}">${sentTxt}</span>
        </div>
      `;
      listEl.appendChild(row);
    }
  }

  async refreshStatArb(forceRefresh = false) {
    const scanSeq = ++this.statArbSeq;
    const focusSym = this.activeTicker;
    const headingEl = document.getElementById('statArbHeading');
    const subEl = document.getElementById('statArbSubtitle');
    const statusBadge = document.getElementById('statArbStatusBadge');
    const scanBtn = document.getElementById('scanArbBtn');
    const tbody = document.getElementById('statArbBody');
    const dispEl = document.getElementById('dispersionBar');
    if (!tbody) return;

    if (headingEl) {
      headingEl.textContent = `Stat-Arb & Pairs Dislocation Scanner — ${focusSym}`;
    }
    if (subEl) {
      subEl.textContent = `Sector peers & ETF residuals anchored on ${focusSym} · OU half-life, lag-1 lead-lag & BOCPD spread-break protection · Click any row to load peer leg`;
    }
    if (statusBadge) {
      statusBadge.textContent = `Scanning ${focusSym} peers…`;
      statusBadge.className = 'badge info';
    }
    // Never leave stale rows from a previous ticker visible under the new ticker heading
    if (tbody.dataset.ticker !== focusSym) {
      tbody.dataset.ticker = focusSym;
      tbody.innerHTML = `<tr><td colspan="7" class="empty-row">Scanning ${escapeHtml(focusSym)} peer pairs…</td></tr>`;
      if (dispEl) {
        dispEl.innerHTML = `<span class="muted">Scanning ${escapeHtml(focusSym)} 60m peer basket dispersion…</span>`;
      }
    }
    if (scanBtn) scanBtn.disabled = true;

    try {
      const customProxy = document.getElementById('proxyInput')?.value || '';
      const result = await runStatArbScan(focusSym, this.tickers, customProxy, forceRefresh);
      if (scanSeq !== this.statArbSeq) return; // ignore stale scan from earlier ticker
      const { pairs, dispersion, scannedAt } = result;

      // Render Peer Basket Dispersion anchored on the active stock
      if (dispEl && dispersion) {
        const { focusEntry, focusRank, peerAvgRet60Pct, relToPeersPct, laggard, leader, count } = dispersion;
        const focusRet = focusEntry ? focusEntry.ret60Pct : 0;
        const relCls = relToPeersPct >= 0.15 ? 'text-up' : relToPeersPct <= -0.15 ? 'text-down' : '';
        dispEl.innerHTML = `
          <span class="disp-item"><strong>${escapeHtml(focusSym)} vs. ${count - 1} Peers (60m):</strong> <strong class="${focusRet >= 0 ? 'text-up' : 'text-down'}">${focusRet >= 0 ? '+' : ''}${focusRet.toFixed(2)}%</strong> <span class="badge info">Rank #${focusRank}/${count}</span></span>
          <span class="disp-item"><span class="muted">vs Peer Avg (${peerAvgRet60Pct >= 0 ? '+' : ''}${peerAvgRet60Pct.toFixed(2)}%):</span> <strong class="${relCls}">${relToPeersPct >= 0 ? '+' : ''}${relToPeersPct.toFixed(2)}%</strong></span>
          <span class="disp-item"><span class="muted">Laggard:</span> <strong class="text-up">${laggard.sym} ${laggard.ret60Pct >= 0 ? '+' : ''}${laggard.ret60Pct.toFixed(2)}%</strong> · <span class="muted">Leader:</span> <strong class="text-down">${leader.sym} ${leader.ret60Pct >= 0 ? '+' : ''}${leader.ret60Pct.toFixed(2)}%</strong></span>
        `;
      }

      tbody.innerHTML = '';
      if (!pairs.length) {
        tbody.innerHTML = `<tr><td colspan="7" class="empty-row">Unable to align ${escapeHtml(focusSym)} peer bars for stat-arb scan.</td></tr>`;
      } else {
        for (const pair of pairs) {
          const tr = document.createElement('tr');
          tr.title = `Click to switch main chart to peer ${pair.symB}`;
          tr.addEventListener('click', () => {
            if (!this.tickers.includes(pair.symB)) {
              this.tickers.push(pair.symB);
              saveTickers(this.tickers);
              this.renderTickerPills();
            }
            if (pair.symB !== this.activeTicker) {
              this.stopTimer();
              this.loadTicker(pair.symB);
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }
          });

          const zClamped = Math.max(-3, Math.min(3, pair.zScore));
          const zMag = (Math.abs(zClamped) / 3) * 50;
          const zLeft = zClamped >= 0 ? 50 : 50 - zMag;
          const zColor =
            Math.abs(pair.zScore) >= 1.75
              ? pair.zScore < 0
                ? 'var(--up-bright)'
                : 'var(--down-bright)'
              : Math.abs(pair.zScore) >= 1.15
              ? 'var(--amber)'
              : 'var(--blue-bright)';

          const hlStr = Number.isFinite(pair.halfLifeMin)
            ? pair.halfLifeMin >= 120
              ? `${(pair.halfLifeMin / 60).toFixed(1)}h`
              : `${Math.round(pair.halfLifeMin)}m`
            : '∞';
          const hlCls = Number.isFinite(pair.halfLifeMin) && pair.halfLifeMin <= 120 ? 'text-up' : 'muted';

          const llStr = `${pair.leadLag >= 0 ? '+' : ''}${pair.leadLag.toFixed(2)}`;
          const llCls = Math.abs(pair.leadLag) >= 0.1 ? 'text-info' : 'muted';

          const regimeHtml = pair.breakRisk
            ? `<span class="badge down">⚠ Break (${(pair.cpProb * 100).toFixed(0)}%)</span>`
            : `<span class="badge up">Intact</span>`;

          let sigCls = 'neutral';
          if (pair.signalType === 'long_spread') sigCls = 'up';
          else if (pair.signalType === 'short_spread') sigCls = 'down';
          else if (pair.signalType === 'watch') sigCls = 'warn';
          else if (pair.signalType === 'break') sigCls = 'down';
          else if (pair.signalType === 'leadlag') sigCls = 'info';

          tr.innerHTML = `
            <td>
              <div class="pair-cell">
                <span class="pair-title">${pair.symA} / ${pair.symB}</span>
                <span class="muted">${pair.sector} · $${pair.priceA.toFixed(2)} / $${pair.priceB.toFixed(2)}</span>
              </div>
            </td>
            <td>${pair.corr.toFixed(2)} <span class="muted">· β=${pair.beta.toFixed(2)}</span></td>
            <td>
              <div class="z-cell">
                <span style="color: ${zColor}; font-weight: 700;">${pair.zScore >= 0 ? '+' : ''}${pair.zScore.toFixed(2)}σ</span>
                <div class="z-meter" aria-hidden="true">
                  <div class="z-meter-mid"></div>
                  <div class="z-meter-fill" style="left: ${zLeft.toFixed(1)}%; width: ${zMag.toFixed(1)}%; background: ${zColor};"></div>
                </div>
              </div>
            </td>
            <td class="${hlCls}">${hlStr}</td>
            <td class="${llCls}">${llStr}</td>
            <td>${regimeHtml}</td>
            <td>
              <div class="setup-cell">
                <span class="badge ${sigCls}">${pair.signalText}</span>
                <span class="setup-note">${pair.tradeNote}</span>
              </div>
            </td>
          `;
          tbody.appendChild(tr);
        }
      }

      const activeCount = pairs.filter((p) => p.signalType === 'long_spread' || p.signalType === 'short_spread').length;
      const watchCount = pairs.filter((p) => p.signalType === 'watch').length;
      const timeStr = new Date(scannedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      if (statusBadge) {
        statusBadge.textContent = `${focusSym} · ${pairs.length} pairs · ${activeCount} active · ${watchCount} watch (${timeStr})`;
        statusBadge.className = `badge ${activeCount > 0 ? 'up' : watchCount > 0 ? 'warn' : 'neutral'}`;
      }
    } catch {
      if (scanSeq === this.statArbSeq) {
        if (statusBadge) {
          statusBadge.textContent = 'Scan failed';
          statusBadge.className = 'badge down';
        }
        tbody.innerHTML = `<tr><td colspan="7" class="empty-row">Stat-Arb scan for ${escapeHtml(focusSym)} failed. Click <strong>Rescan Pairs</strong> to retry.</td></tr>`;
      }
    } finally {
      if (scanSeq === this.statArbSeq && scanBtn) scanBtn.disabled = false;
    }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  new StockPredictorApp();
});
