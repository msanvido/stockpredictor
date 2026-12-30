import { BOCPDModel } from './bocpd.js?v=20261216a';
import {
  EMATrendModel,
  AR1MeanReversionModel,
  OrderFlowModel,
  OUGarchModel,
  RegimeHMMModel,
  CrossAssetModel,
  HorizonAdaptiveWeighter,
  TRADE_DEADZONE_PCT,
  getSectorEtfForTicker,
  evaluateDirectionalOutcome,
  enrichModelQuantiles,
  buildEnsembleForecast,
} from './models.js?v=20261220a';
import { BotStackModel } from './botstack.js?v=20261220a';
import { PullbackBXEngine } from './pullback.js?v=20261220b';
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
  multiQuantilePinballLoss,
  brierScore,
  forecastSkillScore,
  informationRatio,
} from './quantmath.js?v=20261216a';
import { fetchIntradayBars, fetchOneMinuteBars } from './data.js?v=20261216a';
import { fetchCachedBars, seedBarCache, runStatArbScan } from './statarb.js?v=20261216a';
import { fetchTickerEvents, scoreHeadline, evaluateEventPulseAt, computePeadProfile } from './events.js?v=20261216a';
import {
  TimeOfDayProfile,
  extractMicrostructure1m,
  AdaptiveConformalCalibrator,
} from './calibration.js?v=20261216a';
import { fetchOptionsAnalytics, fetchOptionsSurface } from './options.js?v=20261229a';
import { buildOptionsSurface, CalmOptionsSurfaceView } from './options_surface.js?v=20261229a';
import { OptionsFieldGuideView } from './options_guide.js?v=20261230a';
import {
  WS_PROVIDERS,
  loadWsConfig,
  saveWsConfig,
  clearWsKeys,
  isWsConfigured,
  LiveOrderBookClient,
} from './orderbook.js?v=20261216a';
import {
  loadTickerPersistedState,
  saveTickerPersistedState,
  saveScoredCalls,
  loadScoredHistory,
  clearPersistedHistory,
} from './storage.js?v=20261216a';
import {
  LLM_PROVIDERS,
  loadLlmConfig,
  saveLlmConfig,
  clearLlmApiKey,
  isLlmConfigured,
  buildForecastPrompt,
  requestLlmForecast,
} from './llm.js?v=20261220b';
import { HELP_TOPICS, buildHorizonHelp } from './help.js?v=20261230a';
import { StockForecastChart } from './chart.js?v=20261220b';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const HORIZON_KEYS = ['1m', '5m', '15m', '30m', '60m'];
const HORIZON_LABELS = {
  '1m': '+1m',
  '5m': '+5m',
  '15m': '+15m',
  '30m': '+30m',
  '60m': '+60m',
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

function buildHorizonSpecs(barTimeMs) {
  return [
    { key: '1m', steps: 0.2, label: '+1m', cardLabel: '+1 MIN', subLabel: 'Next 1m bar', targetTime: barTimeMs + 60 * 1000 },
    { key: '5m', steps: 1, label: '+5m', cardLabel: '+5 MIN', subLabel: 'Next 5m bar', targetTime: barTimeMs + 5 * 60 * 1000 },
    { key: '15m', steps: 3, label: '+15m', cardLabel: '+15 MIN', subLabel: '3 bars', targetTime: barTimeMs + 15 * 60 * 1000 },
    { key: '30m', steps: 6, label: '+30m', cardLabel: '+30 MIN', subLabel: '6 bars', targetTime: barTimeMs + 30 * 60 * 1000 },
    { key: '60m', steps: 12, label: '+60m', cardLabel: '+60 MIN', subLabel: '12 bars', targetTime: barTimeMs + 60 * 60 * 1000 },
  ];
}

const MODEL_COLORS = {
  Ensemble: 'ens',
  BOCPD: 'bocpd',
  OrderFlow: 'flow',
  'OU-GARCH': 'ougarch',
  RegimeHMM: 'hmm',
  MarketBeta: 'mbeta',
  BotStack: 'botstack',
  'EMA+Vol': 'ema',
  'AR(1)': 'ar1',
  LLM: 'llm',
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
    this.ledgerHorizonFilter = 'all'; // 'all' | '1m' | '5m' | '15m' | '30m' | '60m'
    this.ledgerModelFilter = 'Ensemble'; // 'Ensemble' | 'BOCPD' | 'OrderFlow' | ... | 'all'
    this.sideFilter = 'both'; // 'both' | 'long' | 'short'
    this.allBars = [];
    this.visibleBars = [];
    this.oneMinBars = [];
    this.oneMinCloseByTime = new Map();
    this.latestOneMinTime = 0;
    this.replayQueue = [];
    this.mode = 'live'; // 'live' | 'replay'
    this.isPlaying = false;
    this.timer = null;
    this.nextStepAtMs = null;
    this.countdownTimer = null;

    this.bocpd = new BOCPDModel({ hazardLambda: this.hazardLambda, volumeAdaptive: this.volumeAdaptive });
    this.ema = new EMATrendModel(6, 20);
    this.ar1 = new AR1MeanReversionModel(60);
    this.orderFlow = new OrderFlowModel();
    this.ouGarch = new OUGarchModel();
    this.hmm = new RegimeHMMModel();
    this.crossAsset = new CrossAssetModel();
    this.botStack = new BotStackModel();
    this.botEquity = 10_000;
    this.pbPairing = '5m_15m';
    this.pullbackBx = new PullbackBXEngine(this.pbPairing);
    this.weighter = new HorizonAdaptiveWeighter(HORIZON_KEYS);

    this.benchSymbol = 'QQQ';
    this.benchBars = [];
    this.benchByTime = new Map();
    this.sectorSymbol = 'XLK';
    this.sectorBars = [];
    this.sectorByTime = new Map();
    this.vixBars = [];
    this.vixByTime = new Map();
    this.statArbSeq = 0;

    // Advanced Quant Edge engines (TOD, 1m Microstructure, Options GEX, Conformal ACI, IndexedDB, L1 OFI)
    this.todProfile = new TimeOfDayProfile();
    this.calibrator = new AdaptiveConformalCalibrator(HORIZON_KEYS);
    this.lastMicro1m = null;
    this.optionsData = null;
    this.optionsSurfaceRaw = null;
    this.optionsSurfaceSeq = 0;
    this.activeTab = 'forecast';
    this.persistedState = null;
    this.persistedHistory = [];
    this.wsConfig = loadWsConfig();
    this.orderBook = new LiveOrderBookClient((snap) => this.handleOrderBookUpdate(snap));
    this.liveOfiSnapshot = this.orderBook.getSnapshot();

    this.tickerEvents = [];
    this.corporateActions = [];
    this.dividendInfo = null;
    this.earningsInfo = null;
    this.peadProfile = { beats: 0, misses: 0, total: 0, avgSurprisePct: 0, peadBias: 0, label: '' };
    this.eventsUnavailable = false;
    this.eventsFilter = 'all'; // 'all' | 'news' | 'corp'
    this.manualEventsByTicker = new Map();
    this.companyName = '';
    this.earningsDate = null;
    this.daysToEarnings = null;
    this.lastEventPulse = { intensity: 0, sentiment: 0, activeCount: 0, earningsProximityBoost: 0, latestEvent: null };

    this.predictions = [];
    this.lockedLivePredictions = new Map(); // immutable live calls so published predictions never rewrite retroactively
    this.regimeShiftIndices = [];
    this.scoredMarkers = [];
    this.lastState = null;
    this.lastVolScale = 1.0;
    this.liveQuote = null;
    this.dataSource = '';
    this.loadSeq = 0;

    // On-demand LLM forecast state (config cached strictly in browser localStorage)
    this.llmConfig = loadLlmConfig();
    this.llmForecastByTicker = new Map();
    this.llmLoggedCallsByTicker = new Map();
    this.llmInFlight = false;
    this.pendingLlmRunAfterSetup = false;
    this.lastQuantForecasts = null;
    this.lastWindowWinner = null;

    this.chart = new StockForecastChart(document.getElementById('forecastChart'));
    this.optionsSurfaceView = new CalmOptionsSurfaceView(document.getElementById('calmOptionsSurfaceRoot'));
    this.optionsGuideView = new OptionsFieldGuideView(
      document.getElementById('optionsPickerPlaybook'),
      document.getElementById('optionsFieldGuideRoot')
    );
    this.activeHelpTrigger = null;
    this.bindUI();
    this.bindWorkspaceTabs();
    this.bindEdgeAndWsUI();
    this.bindHelpPopovers();
    this.renderTickerPills();
    this.updateLlmConfigUI();
    this.updateOfiCardUI();
    this.startCountdownTicker();
    this.loadTicker(this.activeTicker);
  }

  startCountdownTicker() {
    if (this.countdownTimer) clearInterval(this.countdownTimer);
    this.updateCountdownDisplay();
    this.countdownTimer = setInterval(() => this.updateCountdownDisplay(), 250);
  }

  updateCountdownDisplay() {
    const el = document.getElementById('nextEstimateCountdown');
    if (!el) return;

    const now = Date.now();
    const fmtMmSs = (ms) => {
      const totalSec = Math.max(0, Math.ceil(ms / 1000));
      const mins = Math.floor(totalSec / 60);
      const secs = totalSec % 60;
      return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    };

    el.classList.remove('is-live-poll', 'is-muted');

    if (this.mode === 'replay') {
      if (this.isPlaying && this.nextStepAtMs) {
        const remMs = Math.max(0, this.nextStepAtMs - now);
        el.textContent = `Next bar ${(remMs / 1000).toFixed(1)}s`;
        el.classList.add('is-live-poll');
      } else if (this.replayQueue.length === 0 && this.allBars.length > 0) {
        el.textContent = 'At NOW';
        el.classList.add('is-muted');
      } else {
        el.textContent = 'Replay paused';
        el.classList.add('is-muted');
      }
      return;
    }

    // Live Market mode: unified 1-minute clock aligned to :03 past each minute
    if (this.isPlaying && this.nextStepAtMs) {
      const remMs = Math.max(0, this.nextStepAtMs - now);
      el.textContent = remMs <= 400 ? 'Updating…' : `Next est ${fmtMmSs(remMs)}`;
      el.classList.add('is-live-poll');
      return;
    }

    // Idle Live mode: show countdown to the same 1-minute live estimate boundary
    const nextMinMs = this.computeNextMinutePollMs(now);
    const remMs = Math.max(0, nextMinMs - now);
    el.textContent = `Next 1m bar ${fmtMmSs(remMs)}`;
  }

  computeNextMinutePollMs(now = Date.now()) {
    // Align to :03 seconds past each minute so Yahoo Finance has published the new 1m/5m bar
    const baseMin = Math.floor(now / 60_000) * 60_000;
    const candidate = baseMin + 63_000;
    return candidate - now < 2_500 ? candidate + 60_000 : candidate;
  }

  getLiveAnchorTime(lastBar) {
    if (!lastBar) return Date.now();
    if (this.mode !== 'live') return lastBar.time;
    const quoteMin = this.liveQuote?.liveTime
      ? Math.floor(this.liveQuote.liveTime / 60_000) * 60_000
      : 0;
    return Math.max(lastBar.time, this.latestOneMinTime || 0, quoteMin);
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
      this.lockedLivePredictions.clear();
      this.recomputeWithIndicator(
        'Recomputing predictions…',
        `Updating BOCPD hazard λ = ${this.hazardLambda} bars & re-scoring`
      );
    });

    const volAdaptiveToggle = document.getElementById('volAdaptiveToggle');
    if (volAdaptiveToggle) {
      volAdaptiveToggle.addEventListener('change', (e) => {
        this.volumeAdaptive = e.target.checked;
        this.lockedLivePredictions.clear();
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

    // On-Demand LLM Forecast triggers & Setup Modal
    this.bindLlmUI();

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
        this.lockedLivePredictions.clear();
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
        this.lockedLivePredictions.clear();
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
    const syncBotOverlayUI = (visible) => {
      const legendBtn = document.querySelector('#chartLegend [data-series="botOverlay"]');
      if (legendBtn) {
        legendBtn.classList.toggle('active', visible);
        legendBtn.setAttribute('aria-pressed', String(visible));
      }
      const panelBtn = document.getElementById('toggleBotOverlayBtn');
      if (panelBtn) {
        panelBtn.setAttribute('aria-pressed', String(visible));
        panelBtn.classList.toggle('primary', visible);
        panelBtn.classList.toggle('ghost', !visible);
        panelBtn.textContent = visible ? 'Hide on Chart' : 'Show on Chart';
      }
    };

    const syncPbBandUI = (visible) => {
      const legendBtn = document.querySelector('#chartLegend [data-series="pullbackBand"]');
      if (legendBtn) {
        legendBtn.classList.toggle('active', visible);
        legendBtn.setAttribute('aria-pressed', String(visible));
      }
      const panelBtn = document.getElementById('togglePbBandBtn');
      if (panelBtn) {
        panelBtn.setAttribute('aria-pressed', String(visible));
        panelBtn.classList.toggle('primary', visible);
        panelBtn.classList.toggle('ghost', !visible);
        panelBtn.textContent = visible ? 'Hide Band on Chart' : 'Show Band on Chart';
      }
    };

    const legend = document.getElementById('chartLegend');
    if (legend) {
      legend.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-series]');
        if (!btn) return;
        const seriesKey = btn.dataset.series;
        const visible = this.chart.toggleSeries(seriesKey);
        btn.classList.toggle('active', visible);
        btn.setAttribute('aria-pressed', String(visible));
        if (seriesKey === 'botOverlay') syncBotOverlayUI(visible);
        if (seriesKey === 'pullbackBand') syncPbBandUI(visible);
      });
    }

    const toggleBotOverlayBtn = document.getElementById('toggleBotOverlayBtn');
    if (toggleBotOverlayBtn) {
      toggleBotOverlayBtn.addEventListener('click', () => {
        const visible = this.chart.toggleSeries('botOverlay');
        syncBotOverlayUI(visible);
      });
    }

    const togglePbBandBtn = document.getElementById('togglePbBandBtn');
    if (togglePbBandBtn) {
      togglePbBandBtn.addEventListener('click', () => {
        const visible = this.chart.toggleSeries('pullbackBand');
        syncPbBandUI(visible);
      });
    }

    const pbPairingSelect = document.getElementById('pbPairingSelect');
    if (pbPairingSelect) {
      pbPairingSelect.addEventListener('change', (e) => {
        const pairing = e.target.value;
        if (!pairing || pairing === this.pbPairing) return;
        this.pbPairing = pairing;
        this.pullbackBx = new PullbackBXEngine(this.pbPairing);
        for (const b of this.visibleBars) {
          this.pullbackBx.update(b);
        }
        this.renderPullbackBxPanel();
        if (this.chart.lastRenderState) {
          this.chart.render({
            ...this.chart.lastRenderState,
            pullbackHistory: this.pullbackBx.history,
          });
        }
      });
    }

    const botEquitySelect = document.getElementById('botEquitySelect');
    if (botEquitySelect) {
      botEquitySelect.addEventListener('change', (e) => {
        const val = Number(e.target.value);
        if (Number.isFinite(val) && val > 0) {
          this.botEquity = val;
          this.renderBotStackPanel();
        }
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

    // Ledger Model Filter dropdown (Ensemble / BOCPD / OrderFlow / ... / All Models)
    const ledgerModelSelect = document.getElementById('ledgerModelSelect');
    if (ledgerModelSelect) {
      ledgerModelSelect.addEventListener('change', (e) => {
        const model = e.target.value;
        if (!model || model === this.ledgerModelFilter) return;
        this.ledgerModelFilter = model;
        this.renderLedger();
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
    this.updateCountdownDisplay();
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
      const sectorSym = getSectorEtfForTicker(symbol);
      const fetchSector = sectorSym && sectorSym !== symbol && sectorSym !== benchSym;
      this.benchSymbol = benchSym;
      this.sectorSymbol = fetchSector ? sectorSym : benchSym;

      const [
        data,
        benchData,
        sectorData,
        vixData,
        oneMinBars,
        eventsData,
        optionsData,
        persistedState,
        persistedHistory,
      ] = await Promise.all([
        fetchIntradayBars(symbol, customProxy),
        fetchCachedBars(benchSym, customProxy).catch(() => null),
        fetchSector ? fetchCachedBars(sectorSym, customProxy).catch(() => null) : Promise.resolve(null),
        fetchCachedBars('^VIX', customProxy).catch(() => null),
        fetchOneMinuteBars(symbol, customProxy).catch(() => null),
        fetchTickerEvents(symbol, customProxy).catch(() => null),
        fetchOptionsAnalytics(symbol).catch(() => null),
        loadTickerPersistedState(symbol).catch(() => null),
        loadScoredHistory(symbol, 300).catch(() => []),
      ]);
      if (seq !== this.loadSeq) return; // ignore stale fetch from an earlier ticker click

      seedBarCache(symbol, data);
      this.liveQuote = data.quote || null;
      this.dataSource = data.source || '';
      this.benchBars = benchData?.bars || [];
      this.benchByTime = new Map(this.benchBars.map((b) => [b.time, b]));
      this.sectorBars = sectorData?.bars || [];
      this.sectorByTime = new Map(this.sectorBars.map((b) => [b.time, b]));
      this.vixBars = vixData?.bars || [];
      this.vixByTime = new Map(this.vixBars.map((b) => [b.time, b]));
      this.oneMinBars = oneMinBars || [];
      this.oneMinCloseByTime = new Map(this.oneMinBars.map((b) => [b.time, b.close]));
      this.latestOneMinTime = this.oneMinBars.length ? this.oneMinBars[this.oneMinBars.length - 1].time : 0;
      this.optionsData = optionsData || null;
      this.optionsSurfaceRaw = null;
      this.persistedState = persistedState || null;
      this.persistedHistory = Array.isArray(persistedHistory) ? persistedHistory : [];
      this.orderBook.connect(this.wsConfig, symbol);
      this.tickerEvents = eventsData?.events || [];
      this.corporateActions = eventsData?.corporateActions || [];
      this.dividendInfo = eventsData?.dividendInfo || null;
      this.earningsInfo = eventsData?.earnings || null;
      this.peadProfile = computePeadProfile(this.earningsInfo);
      this.eventsUnavailable = Boolean(eventsData?.liveUnavailable);
      this.companyName = eventsData?.companyName || symbol;
      this.earningsDate = eventsData?.earningsDate || null;
      this.daysToEarnings = eventsData?.daysToEarnings ?? null;

      // Keep up to the most recent 320 bars so BOCPD & scoring stay fast and responsive
      this.allBars = data.bars.length > 320 ? data.bars.slice(-320) : data.bars;

      if (this.mode === 'replay' && this.allBars.length >= 60) {
        const queueLen = Math.min(36, Math.max(12, Math.floor(this.allBars.length * 0.3)));
        const split = this.allBars.length - queueLen;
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

      // Refresh Stat-Arb scanner & Calm Options Volatility Surface for the active stock
      this.renderOptionsSurface();
      if (this.activeTab === 'options') {
        this.refreshOptionsSurface(false);
      } else {
        setTimeout(() => {
          if (seq === this.loadSeq) this.refreshOptionsSurface(false);
        }, 550);
      }
      setTimeout(() => {
        if (seq === this.loadSeq) this.refreshStatArb(false);
      }, 250);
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
    this.botStack = new BotStackModel();
    this.pullbackBx = new PullbackBXEngine(this.pbPairing);
    this.weighter = new HorizonAdaptiveWeighter(HORIZON_KEYS);
    this.todProfile = new TimeOfDayProfile();
    this.calibrator = new AdaptiveConformalCalibrator(HORIZON_KEYS);
    // Warm-start online Hedge weights & Adaptive Conformal Calibration from browser IndexedDB
    if (this.persistedState?.hedgeWeights) {
      this.weighter.importState(this.persistedState.hedgeWeights);
    }
    if (this.persistedState?.conformalState) {
      this.calibrator.importState(this.persistedState.conformalState);
    }
    this.predictions = [];
    this.lockedLivePredictions = new Map(); // immutable live calls so published predictions never rewrite retroactively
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
    let prevSectorClose = null;
    let prevVixClose = null;
    const activeEvents = this.getAllActiveEvents();
    let latestEventPulse = { intensity: 0, sentiment: 0, activeCount: 0, earningsProximityBoost: 0, latestEvent: null };

    // Index sorted 1-minute bars so we can causally walk every 1m bar inside each 5m window
    const oneMinList = this.oneMinBars || [];
    let oneMinCursor = 0;

    for (let i = 0; i < this.visibleBars.length; i++) {
      const bar = this.visibleBars[i];
      const isFinalBar = i === this.visibleBars.length - 1;

      // STRICT CAUSALITY FOR INTRA-BAR +1m PREDICTIONS:
      // Yahoo Finance timestamps a 5m bar by its OPEN time (e.g. 03:35 covers 03:35..03:39),
      // so bar.close is NOT known until 03:39:59! Therefore every +1m prediction inside
      // [bar.time .. bar.time + 4m] MUST be generated using ONLY the model state from
      // completed 5m bars 0..(i-1) — NEVER from bar[i].close!
      if (i >= 41 && latestState && oneMinList.length > 0) {
        const next5mTime = !isFinalBar ? this.visibleBars[i + 1].time : null;
        while (oneMinCursor < oneMinList.length && oneMinList[oneMinCursor].time < bar.time) {
          oneMinCursor += 1;
        }
        const upper1mTime = isFinalBar
          ? this.mode === 'live'
            ? Math.max(bar.time, this.latestOneMinTime)
            : bar.time
          : Math.min(next5mTime - 1, bar.time + 4 * 60_000);

        while (oneMinCursor < oneMinList.length && oneMinList[oneMinCursor].time <= upper1mTime) {
          const mBar = oneMinList[oneMinCursor];
          oneMinCursor += 1;
          this.scoreOneMinuteAt(i, mBar.time, mBar.close);
          this.recordPredictionsAtBar(
            i,
            { ...bar, time: mBar.time, close: mBar.close },
            latestVolScale,
            latestState.predStd,
            mBar.time,
            ['1m'],
            isFinalBar
          );
        }
      }

      const rawLogRet = i > 0 ? Math.log(bar.close / this.visibleBars[i - 1].close) : null;
      const tod = this.todProfile.update(bar, rawLogRet);
      const todRelVol = tod.priorDaysCount >= 1 ? tod.relVolTod : null;
      const liveOfiVal = isFinalBar && this.liveOfiSnapshot?.connected ? this.liveOfiSnapshot.ofi : null;
      const flow = this.orderFlow.update(bar, todRelVol, liveOfiVal);
      this.ema.update(bar.close, this.volumeAdaptive ? flow.relVol : 1.0);
      this.botStack.update(bar, this.botEquity);
      this.pullbackBx.update(bar);
      const benchBar = this.benchByTime.get(bar.time);
      const sectorBar = this.sectorByTime.get(bar.time);
      const vixBar = this.vixByTime.get(bar.time);

      if (i > 0) {
        const logRet = rawLogRet;
        latestEventPulse = evaluateEventPulseAt(bar.time, activeEvents, this.daysToEarnings, {
          bars: this.visibleBars,
          barIdx: i,
          benchByTime: this.benchByTime,
          beta: this.crossAsset.ready ? this.crossAsset.beta : 1.0,
          recentStd: latestState?.predStd || initVol || 0.002,
          peadBias: this.peadProfile?.peadBias || 0,
        });
        const vixLevelNow = vixBar?.close ?? prevVixClose;
        const vixHazardScale = vixLevelNow > 28 ? 1.32 : vixLevelNow > 22 ? 1.14 : 1.0;
        latestState = this.bocpd.update(logRet, {
          relVol: flow.relVol,
          orderFlow: flow.pressure,
          eventIntensity: latestEventPulse.intensity,
          eventSentiment: latestEventPulse.sentiment,
          vixHazardScale,
        });
        this.ar1.update(logRet);
        this.ouGarch.update(bar.close, logRet);
        this.hmm.update(logRet);

        if (benchBar && benchBar.close > 0) {
          const bRet = prevBenchClose ? Math.log(benchBar.close / prevBenchClose) : null;
          const sRet = sectorBar?.close > 0 && prevSectorClose ? Math.log(sectorBar.close / prevSectorClose) : null;
          const vRet = vixBar?.close > 0 && prevVixClose ? Math.log(vixBar.close / prevVixClose) : null;
          this.crossAsset.update(
            bar.close,
            benchBar.close,
            logRet,
            bRet,
            sectorBar?.close || null,
            sRet,
            vixBar?.close || null,
            vRet
          );
          prevBenchClose = benchBar.close;
          if (sectorBar?.close > 0) prevSectorClose = sectorBar.close;
          if (vixBar?.close > 0) prevVixClose = vixBar.close;
        }

        latestVolScale = initVol / Math.max(latestState.predStd, 1e-6);

        if (latestState.isRegimeShift) {
          this.regimeShiftIndices.push(i);
        }

        if (i >= 40) {
          const anchorTime = isFinalBar ? this.getLiveAnchorTime(bar) : bar.time;
          this.scorePendingPredictions(i, bar, bar.time);
          const horizonsToRecord = oneMinList.length > 0 ? ['5m', '15m', '30m', '60m'] : null;
          this.recordPredictionsAtBar(
            i,
            bar,
            latestVolScale,
            latestState.predStd,
            anchorTime,
            horizonsToRecord,
            isFinalBar
          );
        }
      } else {
        this.ouGarch.update(bar.close, null);
        if (benchBar && benchBar.close > 0) {
          this.crossAsset.update(
            bar.close,
            benchBar.close,
            null,
            null,
            sectorBar?.close || null,
            null,
            vixBar?.close || null,
            null
          );
          prevBenchClose = benchBar.close;
          if (sectorBar?.close > 0) prevSectorClose = sectorBar.close;
          if (vixBar?.close > 0) prevVixClose = vixBar.close;
        }
      }
    }

    // Re-attach any on-demand LLM calls previously made for this ticker so they score live as new bars arrive
    const savedLlmCalls = this.llmLoggedCallsByTicker.get(this.activeTicker) || [];
    for (const c of savedLlmCalls) {
      const cloned = { ...c, resolvedIdx: null, actualTime: null, actualPrice: null, outcome: null, correct: null, expired: false };
      this.predictions.push(cloned);
      // Causally score if a real bar >= targetTime already exists
      if (cloned.horizonKey === '1m') {
        const targetMin = Math.round(cloned.targetTime / 60_000) * 60_000;
        const exactClose = this.oneMinCloseByTime.get(targetMin);
        if (Number.isFinite(exactClose)) {
          this.finalizeScoredPrediction(cloned, this.visibleBars.length - 1, targetMin, exactClose, null);
        }
      } else {
        for (let bi = 0; bi < this.visibleBars.length; bi++) {
          const b = this.visibleBars[bi];
          if (b.time >= cloned.targetTime && b.time - cloned.targetTime <= 5 * 60_000) {
            const benchClose = this.benchByTime.get(b.time)?.close ?? null;
            this.finalizeScoredPrediction(cloned, bi, b.time, b.close, benchClose);
            break;
          }
        }
      }
    }

    this.lastEventPulse = latestEventPulse;
    this.renderDashboard(latestState, latestVolScale, false);
    this.persistLearningStateAsync();
  }

  scoreOneMinuteAt(barIdx, minuteTimeMs, minuteClose) {
    if (!Number.isFinite(minuteClose) || minuteClose <= 0) return;
    const maxLateMs = 2 * 60 * 1000;
    for (let j = this.predictions.length - 1; j >= Math.max(0, this.predictions.length - 40); j--) {
      const p = this.predictions[j];
      if (p.horizonKey !== '1m' || p.outcome !== null || p.expired) continue;
      if (minuteTimeMs >= p.targetTime) {
        if (minuteTimeMs - p.targetTime > maxLateMs) {
          p.expired = true;
          continue;
        }
        this.finalizeScoredPrediction(p, barIdx, minuteTimeMs, minuteClose, null);
      }
    }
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

  recordPredictionsAtBar(barIdx, bar, volScale, predStd = 0.002, anchorTimeMs = null, onlyHorizons = null, isFinalBar = false) {
    const originTime = anchorTimeMs ?? bar.time;
    const allSpecs = buildHorizonSpecs(originTime);
    const specs = onlyHorizons ? allSpecs.filter((s) => onlyHorizons.includes(s.key)) : allSpecs;
    if (!specs.length) return;
    const bFc = enrichModelQuantiles(bar.close, this.bocpd.forecast(bar.close, specs), predStd);
    const eFc = enrichModelQuantiles(bar.close, this.ema.forecast(bar.close, specs, volScale, this.volumeAdaptive), predStd);
    const aFc = enrichModelQuantiles(bar.close, this.ar1.forecast(bar.close, specs), predStd);
    const fFc = enrichModelQuantiles(bar.close, this.orderFlow.forecast(bar.close, specs, predStd), predStd);
    const ougFc = enrichModelQuantiles(bar.close, this.ouGarch.forecast(bar.close, specs), predStd);
    const hmmFc = enrichModelQuantiles(bar.close, this.hmm.forecast(bar.close, specs), predStd);
    const useMarketBeta = this.crossAsset.ready;
    const mbetaFc = useMarketBeta
      ? enrichModelQuantiles(bar.close, this.crossAsset.forecast(bar.close, specs, predStd), predStd)
      : null;
    const botStackFc = enrichModelQuantiles(bar.close, this.botStack.forecast(bar.close, specs, predStd), predStd);
    const weightsByHorizon = this.weighter.getAllWeights(this.volumeAdaptive, useMarketBeta, true);

    const ensInputs = {
      BOCPD: bFc,
      ...(this.volumeAdaptive ? { OrderFlow: fFc } : {}),
      'OU-GARCH': ougFc,
      RegimeHMM: hmmFc,
      ...(mbetaFc ? { MarketBeta: mbetaFc } : {}),
      BotStack: botStackFc,
      'EMA+Vol': eFc,
      'AR(1)': aFc,
    };
    const micro1m = extractMicrostructure1m(this.oneMinBars, originTime);
    const calibrationCtx = {
      tod: this.todProfile.latest,
      micro1m,
      options: isFinalBar ? this.optionsData : null,
      calibrator: this.calibrator,
      liveOfi: isFinalBar ? this.liveOfiSnapshot : null,
    };
    const ensFc = buildEnsembleForecast(bar.close, ensInputs, specs, weightsByHorizon, predStd, calibrationCtx);

    const modelMap = {
      BOCPD: bFc,
      OrderFlow: fFc,
      'OU-GARCH': ougFc,
      RegimeHMM: hmmFc,
      ...(mbetaFc ? { MarketBeta: mbetaFc } : {}),
      BotStack: botStackFc,
      'EMA+Vol': eFc,
      'AR(1)': aFc,
      Ensemble: ensFc,
    };

    const baseModels = Object.keys(ensInputs);
    const benchOriginClose = this.benchByTime.get(bar.time)?.close ?? null;
    const stockBeta = this.crossAsset.ready && Number.isFinite(this.crossAsset.beta)
      ? Math.max(0.2, Math.min(2.5, this.crossAsset.beta))
      : 1.0;

    for (const [modelName, fc] of Object.entries(modelMap)) {
      for (const h of specs) {
        const item = fc[h.key];
        if (!item) continue;
        const dirs = baseModels.map((m) => ensInputs[m]?.[h.key]?.direction).filter(Boolean);
        const totalBase = dirs.length;
        const upVotes = dirs.filter((d) => d === 'UP').length;
        const majorityDir = upVotes * 2 >= totalBase ? 'UP' : 'DOWN';
        const majorityShare = Math.max(upVotes, totalBase - upVotes) / Math.max(1, totalBase);
        const agreeCount = modelName === 'Ensemble'
          ? dirs.filter((d) => d === item.direction).length
          : null;
        // Immutable Live Lock: once a live prediction is published for a timestamp, never rewrite it
        const lockKey = `${this.activeTicker}|${modelName}|${h.key}|${originTime}`;
        const isRecentLive = this.mode === 'live' && Date.now() - originTime <= 15 * 60_000;
        let locked = isRecentLive ? this.lockedLivePredictions.get(lockKey) : null;

        let predPrice = locked ? locked.predPrice : item.price;
        let p10Price = locked ? locked.p10Price : (item.p10 ?? item.price);
        let p50Price = locked ? locked.p50Price : (item.p50 ?? item.price);
        let p90Price = locked ? locked.p90Price : (item.p90 ?? item.price);
        let probUp = locked ? locked.probUp : (item.probUp ?? 0.5);
        const isSubPenny =
          Math.abs(predPrice - bar.close) < 0.005 ||
          Math.round(predPrice * 100) === Math.round(bar.close * 100);
        let predDir = locked
          ? locked.predDir
          : isSubPenny
          ? 'HOLD'
          : predPrice > bar.close
          ? 'UP'
          : 'DOWN';

        if (isRecentLive && !locked) {
          this.lockedLivePredictions.set(lockKey, {
            predPrice,
            p10Price,
            p50Price,
            p90Price,
            probUp,
            predDir,
          });
        }

        // Contrarian call: model disagrees with clear >=57% majority consensus of base models
        const isContrarian = predDir !== 'HOLD' && majorityShare >= 0.57 && predDir !== majorityDir;

        this.predictions.push({
          id: `${barIdx}-${originTime}-${modelName}-${h.key}`,
          originIdx: barIdx,
          originTime,
          originPrice: bar.close,
          benchOriginClose,
          stockBeta,
          horizonKey: h.key,
          horizonLabel: h.label,
          horizonSteps: h.steps,
          horizonMin: Math.round(h.steps * 5),
          targetIdx: barIdx + Math.max(1, Math.round(h.steps)),
          targetTime: h.targetTime,
          resolvedIdx: null,
          actualTime: null,
          model: modelName,
          predPrice,
          p10Price,
          p50Price,
          p90Price,
          probUp,
          predDir,
          majorityDir,
          isContrarian,
          inDeadzone: Boolean(item.inDeadzone) || isSubPenny,
          agreeCount,
          totalBase,
          actualPrice: null,
          correct: null,
          outcome: null,
          pinballPct: null,
          pinballBasePct: null,
          brier: null,
          idioEdgePct: null,
          expired: false,
        });
      }
    }
  }

  finalizeScoredPrediction(p, barIdx, resolvedTime, resolvedPrice, benchActualClose) {
    p.resolvedIdx = barIdx;
    p.actualTime = resolvedTime;
    p.actualPrice = resolvedPrice;
    const outcome = evaluateDirectionalOutcome(p.originPrice, p.predPrice, resolvedPrice);
    p.outcome = outcome;
    p.correct = outcome.correct;

    // Proper Scoring Rules: P10/P50/P90 Pinball Loss & Brier Score vs. No-Skill Baseline
    const actRetPct = ((resolvedPrice / p.originPrice) - 1) * 100;
    const p10Pct = ((p.p10Price / p.originPrice) - 1) * 100;
    const p50Pct = ((p.p50Price / p.originPrice) - 1) * 100;
    const p90Pct = ((p.p90Price / p.originPrice) - 1) * 100;
    p.pinballPct = multiQuantilePinballLoss(actRetPct, p10Pct, p50Pct, p90Pct);
    p.pinballBasePct = 0.5 * Math.abs(actRetPct);
    p.brier = outcome.outcomeType === 'flat' ? null : brierScore(p.probUp, actRetPct > 0);

    // Idiosyncratic (Factor-Neutral) Directional Edge net of benchmark beta (QQQ/SPY)
    if (p.benchOriginClose && benchActualClose && p.benchOriginClose > 0 && outcome.outcomeType !== 'hold') {
      const benchScale = p.horizonKey === '1m' ? 0.2 : 1.0;
      const benchRetPct = ((benchActualClose / p.benchOriginClose) - 1) * 100 * benchScale;
      const idioRetPct = actRetPct - (p.stockBeta || 1.0) * benchRetPct;
      const dirSign = p.predDir === 'UP' ? 1 : -1;
      p.idioEdgePct = dirSign * idioRetPct;
    }

    if (p.model !== 'Ensemble' && p.model !== 'LLM' && outcome.outcomeType !== 'flat' && outcome.outcomeType !== 'hold') {
      // Calibrated Hedge loss: 70% Asymmetric Directional Loss + 30% Quantile Pinball Loss
      const calibratedLoss = 0.70 * outcome.asymLossPct + 0.30 * p.pinballPct;
      this.weighter.observe(p.horizonKey, p.model, calibratedLoss);
    }

    if (p.model === 'Ensemble') {
      // Online Adaptive Conformal Inference (ACI) + Logit Temperature calibration
      this.calibrator.observe(p.horizonKey, {
        originPrice: p.originPrice,
        actualPrice: resolvedPrice,
        p10Price: p.p10Price,
        p90Price: p.p90Price,
        probUp: p.probUp,
        isFlat: outcome.outcomeType === 'flat',
      });
    }

    if (p.model === 'Ensemble' && p.horizonKey === '15m') {
      this.scoredMarkers.push({
        barIdx,
        correct: p.correct,
        outcomeType: outcome.outcomeType,
      });
    }
  }

  scorePendingPredictions(barIdx, bar, clockTimeMs = null) {
    const maxLateMs = 5 * 60 * 1000; // allow at most 1 missed 5m bar; expire overnight/large gaps
    const evalTime = Math.max(bar.time, clockTimeMs ?? bar.time);
    const benchActualClose = this.benchByTime.get(bar.time)?.close ?? null;
    for (const p of this.predictions) {
      if (p.outcome !== null || p.expired) continue;
      if (evalTime >= p.targetTime) {
        if (bar.time - p.targetTime > maxLateMs) {
          p.expired = true;
          continue;
        }

        let resolvedPrice = bar.close;
        let resolvedTime = bar.time;

        // Exact 1-minute scoring for +1m predictions using real Yahoo 1m bars (strictly <= evalTime)
        if (p.horizonKey === '1m') {
          if (this.oneMinCloseByTime.size > 0) {
            const targetMin = Math.round(p.targetTime / 60_000) * 60_000;
            const exactClose =
              this.oneMinCloseByTime.get(targetMin) ??
              (targetMin + 60_000 <= evalTime ? this.oneMinCloseByTime.get(targetMin + 60_000) : undefined);
            if (!Number.isFinite(exactClose)) {
              if (bar.time > p.targetTime + 60_000) p.expired = true;
              continue;
            }
            resolvedPrice = exactClose;
            resolvedTime = this.oneMinCloseByTime.has(targetMin) ? targetMin : targetMin + 60_000;
          } else {
            p.expired = true;
            continue;
          }
        } else if (bar.time < p.targetTime) {
          continue;
        }

        this.finalizeScoredPrediction(p, barIdx, resolvedTime, resolvedPrice, benchActualClose);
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
      const [data, oneMinBars, benchData] = await Promise.all([
        fetchIntradayBars(this.activeTicker, customProxy),
        fetchOneMinuteBars(this.activeTicker, customProxy).catch(() => null),
        fetchCachedBars(this.benchSymbol, customProxy, true).catch(() => null),
      ]);

      // Never overwrite an active live Yahoo Finance feed with offline simulated bars on a transient error
      const isIncomingSim = (data.source || '').toLowerCase().includes('simulated');
      const wasLive = (this.dataSource || '').toLowerCase().includes('yahoo');
      if (isIncomingSim && wasLive) {
        const nowStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        this.setStatus(`Live · feed busy (${nowStr}), retrying next tick`);
        return;
      }

      seedBarCache(this.activeTicker, data);
      const prevLivePrice = this.liveQuote?.livePrice ?? this.visibleBars[this.visibleBars.length - 1]?.close;
      this.liveQuote = data.quote || this.liveQuote;
      this.dataSource = data.source || this.dataSource;
      if (oneMinBars?.length) {
        this.oneMinBars = oneMinBars;
        this.oneMinCloseByTime = new Map(oneMinBars.map((b) => [b.time, b.close]));
        this.latestOneMinTime = oneMinBars[oneMinBars.length - 1].time;
      }
      if (benchData?.bars?.length) {
        this.benchBars = benchData.bars;
        this.benchByTime = new Map(this.benchBars.map((b) => [b.time, b]));
      }

      // Sync latest 5m bars (append newly completed 5m bars + update in-progress bar)
      this.allBars = data.bars.length > 320 ? data.bars.slice(-320) : data.bars;
      this.visibleBars = [...this.allBars];

      const nowStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      this.setStatus(`Live · updated ${nowStr}`, data.source);

      // Atomically recompute all models, Scorecard, Diagnostics, Chart & Live Prediction Ledger
      this.rebuildAndScore();
      const newLivePrice = this.liveQuote?.livePrice ?? this.visibleBars[this.visibleBars.length - 1]?.close;
      if (prevLivePrice && newLivePrice && newLivePrice !== prevLivePrice) {
        this.flashPriceCard(newLivePrice >= prevLivePrice);
      }
      return;
    }

    if (!nextBar) return;

    const prevBar = this.visibleBars[this.visibleBars.length - 1];
    this.visibleBars.push(nextBar);
    const i = this.visibleBars.length - 1;

    const flow = this.orderFlow.update(nextBar);
    this.ema.update(nextBar.close, this.volumeAdaptive ? flow.relVol : 1.0);
    this.botStack.update(nextBar, this.botEquity);
    this.pullbackBx.update(nextBar);
    const logRet = Math.log(nextBar.close / prevBar.close);
    const evPulse = evaluateEventPulseAt(nextBar.time, this.getAllActiveEvents(), this.daysToEarnings, {
      bars: this.visibleBars,
      barIdx: i,
      benchByTime: this.benchByTime,
      beta: this.crossAsset.ready ? this.crossAsset.beta : 1.0,
      recentStd: this.lastState?.predStd || 0.002,
      peadBias: this.peadProfile?.peadBias || 0,
    });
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
      clearTimeout(this.timer);
      clearInterval(this.timer);
      this.timer = null;
    }
    this.isPlaying = true;
    this.updatePlayButton();

    if (this.mode === 'replay') {
      const intervalMs = this.replayIntervalMs;
      this.nextStepAtMs = Date.now() + intervalMs;
      this.updateCountdownDisplay();
      this.timer = setInterval(() => {
        this.nextStepAtMs = Date.now() + intervalMs;
        this.stepForward();
      }, intervalMs);
    } else {
      // Live Market: poll every 1 minute aligned cleanly to :03 past the minute boundary
      const scheduleNextLivePoll = () => {
        if (!this.isPlaying || this.mode !== 'live') return;
        const targetMs = this.computeNextMinutePollMs(Date.now());
        this.nextStepAtMs = targetMs;
        this.updateCountdownDisplay();
        const delayMs = Math.max(500, targetMs - Date.now());
        this.timer = setTimeout(async () => {
          if (!this.isPlaying || this.mode !== 'live') return;
          try {
            await this.stepForward();
          } finally {
            scheduleNextLivePoll();
          }
        }, delayMs);
      };
      scheduleNextLivePoll();
    }
  }

  stopTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      clearInterval(this.timer);
      this.timer = null;
    }
    this.isPlaying = false;
    this.nextStepAtMs = null;
    this.updatePlayButton();
    this.updateCountdownDisplay();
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

    const liveAnchorTime = this.getLiveAnchorTime(lastBar);
    const specs = buildHorizonSpecs(liveAnchorTime);
    const bocpdFc = enrichModelQuantiles(lastBar.close, this.bocpd.forecast(lastBar.close, specs), latestState.predStd);
    const emaFc = enrichModelQuantiles(lastBar.close, this.ema.forecast(lastBar.close, specs, volScale, this.volumeAdaptive), latestState.predStd);
    const ar1Fc = enrichModelQuantiles(lastBar.close, this.ar1.forecast(lastBar.close, specs), latestState.predStd);
    const orderFlowFc = enrichModelQuantiles(lastBar.close, this.orderFlow.forecast(lastBar.close, specs, latestState.predStd), latestState.predStd);
    const ouGarchFc = enrichModelQuantiles(lastBar.close, this.ouGarch.forecast(lastBar.close, specs), latestState.predStd);
    const hmmFc = enrichModelQuantiles(lastBar.close, this.hmm.forecast(lastBar.close, specs), latestState.predStd);
    const useMarketBeta = this.crossAsset.ready;
    const marketBetaFc = useMarketBeta
      ? enrichModelQuantiles(lastBar.close, this.crossAsset.forecast(lastBar.close, specs, latestState.predStd), latestState.predStd)
      : null;
    const botStackFc = enrichModelQuantiles(lastBar.close, this.botStack.forecast(lastBar.close, specs, latestState.predStd), latestState.predStd);
    const weightsByHorizon = this.weighter.getAllWeights(this.volumeAdaptive, useMarketBeta, true);
    const activeHorizonWeights = weightsByHorizon[this.errorHorizonKey] || weightsByHorizon['15m'];

    this.lastMicro1m = extractMicrostructure1m(this.oneMinBars, liveAnchorTime);
    const liveCalCtx = {
      tod: this.todProfile.latest,
      micro1m: this.lastMicro1m,
      options: this.optionsData,
      calibrator: this.calibrator,
      liveOfi: this.liveOfiSnapshot,
    };

    const ensembleFc = buildEnsembleForecast(
      lastBar.close,
      {
        BOCPD: bocpdFc,
        ...(this.volumeAdaptive ? { OrderFlow: orderFlowFc } : {}),
        'OU-GARCH': ouGarchFc,
        RegimeHMM: hmmFc,
        ...(marketBetaFc ? { MarketBeta: marketBetaFc } : {}),
        BotStack: botStackFc,
        'EMA+Vol': emaFc,
        'AR(1)': ar1Fc,
      },
      specs,
      weightsByHorizon,
      latestState.predStd,
      liveCalCtx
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

    // Forecast cards (+1m, +5m, +15m, +30m, +60m)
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
      const bs = botStackFc?.[h.key];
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
        bs?.direction,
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
      card.innerHTML = `
        <div class="hc-top">
          <span class="hc-time">${h.cardLabel} <button type="button" class="info-btn" data-help="horizon_${h.key}" aria-label="Explain ${h.label} forecast">i</button></span>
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
          <span>P(UP) ${Math.round((ens.probUp ?? 0.5) * 100)}% · ${agreeLabel}</span>
          <span class="muted">P10–90 $${(ens.p10 ?? boc.lower1).toFixed(2)}–$${(ens.p90 ?? boc.upper1).toFixed(2)}</span>
        </div>
        <div class="hc-risk">
          <span>95% VaR -${var95Pct.toFixed(2)}%</span>
          <span>ES -${es95Pct.toFixed(2)}%</span>
        </div>
      `;
      card.addEventListener('click', (ev) => {
        if (ev.target.closest('.info-btn')) return;
        this.selectErrorHorizon(h.key);
      });
      card.addEventListener('keydown', (ev) => {
        if (ev.target.closest('.info-btn')) return;
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          this.selectErrorHorizon(h.key);
        }
      });
      cardsEl.appendChild(card);
    }

    // Historical directional errors for selected horizon & side filter (Ensemble)
    const allHorizonErrors = [];
    const filteredErrors = [];
    const horizonScoredMarkers = [];

    for (const p of this.predictions) {
      if (p.model === 'Ensemble' && p.horizonKey === this.errorHorizonKey && p.outcome) {
        const o = p.outcome;
        const plotIdx = p.resolvedIdx ?? p.targetIdx;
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

    // Default visible window is 78 bars (~1 trading day)
    const visibleHistory = 78;
    const startIdx = Math.max(0, this.visibleBars.length - visibleHistory);

    // Update Active Prediction Call & Dynamic Past-Window Winner Brief
    const allQuantMap = {
      Ensemble: ensembleFc,
      BOCPD: bocpdFc,
      OrderFlow: orderFlowFc,
      'OU-GARCH': ouGarchFc,
      RegimeHMM: hmmFc,
      ...(marketBetaFc ? { MarketBeta: marketBetaFc } : {}),
      BotStack: botStackFc,
      'EMA+Vol': emaFc,
      'AR(1)': ar1Fc,
    };
    this.lastQuantForecasts = allQuantMap;

    const windowWinnerModel = this.renderPredictionBrief({
      lastBar,
      specs,
      startIdx,
      visibleHistory,
      allForecasts: allQuantMap,
    });
    this.lastWindowWinner = windowWinnerModel;

    // Update Asymmetric & Long/Short Error Summary strip
    this.renderErrorSummary(allHorizonErrors, filteredErrors, startIdx);

    // Update Quant Risk, Regime & Statistical Significance Diagnostics (Levels 2, 5, 8, 10)
    this.renderQuantDiagnostics(ouGarchFc, filteredErrors, startIdx);

    // Update Options GEX, TOD/1m Microstructure, 2-Factor VIX, Conformal ACI & L1 OFI Strip
    this.renderEdgeDiagnostics(latestState);

    // Update 7-Indicator Trading Bot Stack & Causal Backtest Panel
    this.renderBotStackPanel();

    // Update Pullback vs. Falling Knife (BX + Market Structure) Panel
    this.renderPullbackBxPanel();

    // Accuracy Scorecard, Live Ledger, LLM Panel & News/Catalysts Feed
    this.renderScorecard(activeHorizonWeights, windowWinnerModel);
    this.renderLedger();
    this.renderLlmPanel();
    const allEvents = this.getAllActiveEvents();
    this.renderEventsPanel(lastBar.time, allEvents);

    // Chart (overlays on-demand LLM trajectory if user ran one for this ticker)
    const activeLlm = this.llmForecastByTicker.get(this.activeTicker);
    this.chart.render({
      bars: this.visibleBars,
      bocpdForecast: bocpdFc,
      emaForecast: emaFc,
      ar1Forecast: ar1Fc,
      orderFlowForecast: orderFlowFc,
      ouGarchForecast: ouGarchFc,
      hmmForecast: hmmFc,
      marketBetaForecast: marketBetaFc,
      botStackForecast: botStackFc,
      botStackHistory: this.botStack.history,
      pullbackHistory: this.pullbackBx.history,
      ensembleForecast: ensembleFc,
      llmForecast: activeLlm?.forecastMap || null,
      regimeShiftIndices: this.regimeShiftIndices,
      chartEvents: this.mapEventsToBars(allEvents),
      scoredMarkers: horizonScoredMarkers,
      historicalErrors: filteredErrors,
      errorHorizonKey: this.errorHorizonKey,
      errorHorizonLabel: HORIZON_LABELS[this.errorHorizonKey] || this.errorHorizonKey,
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
      const modeHint = hKey === '1m' ? `1-min close at ${targetTimeStr} (${hLabel})` : `5-min close at ${targetTimeStr} (${hLabel})`;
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
      'BotStack',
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
          const idx = p.resolvedIdx ?? p.targetIdx;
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
      const wFc = allForecasts[winner.model]?.[hKey];
      const isWinnerContrarian =
        wFc && ensFc?.majorityDir && (ensFc.majorityShare ?? 0) >= 0.57 && wFc.direction !== ensFc.majorityDir;
      const contrarianPill = isWinnerContrarian
        ? ' <span class="badge contrarian-tag" title="Past-window winner disagrees with base-model majority consensus">⚡ CONTRARIAN</span>'
        : '';
      winName.innerHTML = `<i class="dot ${dotCls}"></i>★ ${winner.model}${contrarianPill}`;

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

    // 5. Proper Scoring Rules: Murphy Forecast Skill Score (Pinball P10/P50/P90 + Brier P(UP))
    const ensResolved = this.predictions.filter((p) => {
      if (p.model !== 'Ensemble' || p.horizonKey !== this.errorHorizonKey || !p.outcome) return false;
      if (this.sideFilter === 'long' && p.outcome.side !== 'LONG') return false;
      if (this.sideFilter === 'short' && p.outcome.side !== 'SHORT') return false;
      return true;
    });
    const skillBadge = document.getElementById('skillHorizonBadge');
    const skillValEl = document.getElementById('skillScoreVal');
    const skillSplitEl = document.getElementById('skillSplitBadge');
    const skillFootEl = document.getElementById('skillFootText');
    if (skillBadge) skillBadge.textContent = `${hLabel} · n=${ensResolved.length}`;
    if (ensResolved.length >= 4 && skillValEl) {
      const pbModel = ensResolved.reduce((s, p) => s + (p.pinballPct ?? 0), 0) / ensResolved.length;
      const pbBase = ensResolved.reduce((s, p) => s + (p.pinballBasePct ?? 0), 0) / ensResolved.length;
      const pinballSkill = forecastSkillScore(pbModel, pbBase);

      const brierRows = ensResolved.filter((p) => typeof p.brier === 'number');
      const brModel = brierRows.length
        ? brierRows.reduce((s, p) => s + p.brier, 0) / brierRows.length
        : 0.25;
      const brierSkill = forecastSkillScore(brModel, 0.25);
      const blendedSkill = 0.6 * pinballSkill + 0.4 * brierSkill;

      skillValEl.textContent = `${blendedSkill >= 0 ? '+' : ''}${blendedSkill.toFixed(1)}%`;
      if (skillSplitEl) {
        skillSplitEl.textContent = `Pinball ${pinballSkill >= 0 ? '+' : ''}${pinballSkill.toFixed(0)}% · Brier ${brierSkill >= 0 ? '+' : ''}${brierSkill.toFixed(0)}%`;
        skillSplitEl.className = `badge ${blendedSkill > 2 ? 'up' : blendedSkill < -5 ? 'down' : 'neutral'}`;
      }
      if (skillFootEl) {
        skillFootEl.textContent = `Pinball ${pbModel.toFixed(3)}% (base ${pbBase.toFixed(3)}%) · Brier ${brModel.toFixed(3)}`;
      }
    } else if (skillValEl) {
      skillValEl.textContent = 'Warming up';
      if (skillSplitEl) {
        skillSplitEl.textContent = 'Pinball — · Brier —';
        skillSplitEl.className = 'badge neutral';
      }
    }

    // 6. Contrarian vs. Consensus Tracker & Factor-Neutral Idiosyncratic Alpha (IR)
    const idioRows = ensResolved.filter((p) => typeof p.idioEdgePct === 'number' && p.outcome.outcomeType !== 'flat');
    const idioStats = informationRatio(idioRows.map((p) => p.idioEdgePct));
    const baseResolved = this.predictions.filter((p) => {
      if (p.model === 'Ensemble' || p.horizonKey !== this.errorHorizonKey || !p.outcome || p.correct === null) return false;
      if (this.sideFilter === 'long' && p.outcome.side !== 'LONG') return false;
      if (this.sideFilter === 'short' && p.outcome.side !== 'SHORT') return false;
      return true;
    });
    const contrarianRows = baseResolved.filter((p) => p.isContrarian);
    const consensusRows = baseResolved.filter((p) => !p.isContrarian);
    const cHit = contrarianRows.length
      ? (contrarianRows.filter((p) => p.correct === true).length / contrarianRows.length) * 100
      : null;
    const mHit = consensusRows.length
      ? (consensusRows.filter((p) => p.correct === true).length / consensusRows.length) * 100
      : null;

    const cRegimeBadge = document.getElementById('contrarianRegimeBadge');
    const idioIrEl = document.getElementById('idioIrVal');
    const idioEdgeEl = document.getElementById('idioEdgeBadge');
    const cFootEl = document.getElementById('contrarianFootText');
    if (idioIrEl) {
      idioIrEl.textContent = idioStats.n >= 4 ? `IR ${idioStats.ir >= 0 ? '+' : ''}${idioStats.ir.toFixed(2)}` : 'IR —';
    }
    if (idioEdgeEl) {
      if (idioStats.n >= 4) {
        idioEdgeEl.textContent = `Idio ${idioStats.mean >= 0 ? '+' : ''}${idioStats.mean.toFixed(3)}%`;
        idioEdgeEl.className = `badge ${idioStats.mean > 0 ? 'up' : idioStats.mean < 0 ? 'down' : 'neutral'}`;
      } else {
        idioEdgeEl.textContent = `vs ${this.benchSymbol} —`;
        idioEdgeEl.className = 'badge neutral';
      }
    }
    if (cRegimeBadge) {
      if (cHit !== null && mHit !== null && contrarianRows.length >= 5) {
        const contrarianLeads = cHit > mHit + 2;
        cRegimeBadge.textContent = contrarianLeads ? '⚡ Contrarian Wins' : 'Consensus Wins';
        cRegimeBadge.className = `badge ${contrarianLeads ? 'cat-manual' : 'info'}`;
      } else {
        cRegimeBadge.textContent = `Neutral vs ${this.benchSymbol}`;
        cRegimeBadge.className = 'badge neutral';
      }
    }
    if (cFootEl) {
      const cStr = cHit !== null ? `Contrarian ${cHit.toFixed(0)}% (${contrarianRows.length})` : 'Contrarian —';
      const mStr = mHit !== null ? `Consensus ${mHit.toFixed(0)}%` : 'Consensus —';
      cFootEl.textContent = `${cStr} vs ${mStr} · Net of ${this.benchSymbol} β`;
    }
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
    const models = ['Ensemble', 'BOCPD', 'OrderFlow', 'OU-GARCH', 'RegimeHMM', 'MarketBeta', 'BotStack', 'EMA+Vol', 'AR(1)'];

    const stats = models.map((m) => {
      let totalCorrect = 0;
      let totalScored = 0;
      let asymLossSum = 0;
      let pbSum = 0;
      let pbBaseSum = 0;
      let brSum = 0;
      let brCount = 0;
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
          pbSum += p.pinballPct ?? 0;
          pbBaseSum += p.pinballBasePct ?? 0;
          if (typeof p.brier === 'number') {
            brSum += p.brier;
            brCount += 1;
          }
          dirRets.push(p.outcome.directionalEdgePct / 100);
        }
        totalCorrect += corr;
        totalScored += subset.length;
        byHorizon[hKey] = { corr, total: subset.length };
      }
      const sr = dirRets.length >= 5 ? sharpeRatio(dirRets, 0) : 0;
      const tStat = dirRets.length >= 5 ? sharpeTStat(sr, dirRets.length) : null;
      const skillScore =
        totalScored >= 4 && pbBaseSum > 1e-6
          ? 0.6 * forecastSkillScore(pbSum / totalScored, pbBaseSum / totalScored) +
            0.4 * (brCount > 0 ? forecastSkillScore(brSum / brCount, 0.25) : 0)
          : null;
      return {
        model: m,
        byHorizon,
        totalCorrect,
        totalScored,
        asymLossPct: totalScored > 0 ? asymLossSum / totalScored : null,
        skillScore,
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

      const modelHelpMap = {
        Ensemble: 'model_ensemble',
        BOCPD: 'model_bocpd',
        OrderFlow: 'model_orderflow',
        'OU-GARCH': 'model_ougarch',
        RegimeHMM: 'model_hmm',
        MarketBeta: 'model_marketbeta',
        BotStack: 'model_botstack',
        'EMA+Vol': 'model_ema',
        'AR(1)': 'model_ar1',
      };
      const mHelpKey = modelHelpMap[s.model] || 'model_ensemble';

      let cells = `
        <td><span class="model-cell"><i class="dot ${dotCls}"></i>${s.model}${winTag}<button type="button" class="info-btn" data-help="${mHelpKey}" aria-label="Explain ${escapeHtml(s.model)} model">i</button></span></td>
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

      if (s.skillScore !== null) {
        const skCls = s.skillScore > 1 ? 'text-up' : s.skillScore < -2 ? 'text-down' : 'muted';
        cells += `<td class="${skCls}">${s.skillScore >= 0 ? '+' : ''}${s.skillScore.toFixed(1)}%</td>`;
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

  renderLedger() {
    const tbody = document.getElementById('ledgerBody');
    const subEl = document.getElementById('ledgerSubtitle');
    tbody.innerHTML = '';

    const modelFilter = this.ledgerModelFilter || 'Ensemble';
    const showModelTag = modelFilter === 'all';
    if (subEl) {
      subEl.textContent =
        modelFilter === 'all'
          ? 'Active calls + most recently scored outcomes across all models'
          : `Active calls + most recently scored ${modelFilter} outcomes`;
    }

    const matching = this.predictions.filter((p) => {
      if (modelFilter !== 'all' && p.model !== modelFilter) return false;
      if (this.ledgerHorizonFilter !== 'all' && p.horizonKey !== this.ledgerHorizonFilter) return false;
      if (this.sideFilter === 'long') return p.predDir === 'UP';
      if (this.sideFilter === 'short') return p.predDir === 'DOWN';
      return true;
    });

    // Latest open (pending) call per model/horizon at the top, followed by 30 most recently scored calls
    const latestPendingByKey = new Map();
    const scored = [];
    for (const p of matching) {
      if (p.outcome) {
        scored.push(p);
      } else if (!p.expired) {
        latestPendingByKey.set(`${p.model}::${p.horizonKey}`, p);
      }
    }

    const activePending = [];
    if (modelFilter === 'all') {
      const modelOrder = ['Ensemble', 'LLM', 'BOCPD', 'OrderFlow', 'OU-GARCH', 'RegimeHMM', 'MarketBeta', 'EMA+Vol', 'AR(1)'];
      for (const hKey of HORIZON_KEYS) {
        for (const mName of modelOrder) {
          const item = latestPendingByKey.get(`${mName}::${hKey}`);
          if (item) activePending.push(item);
        }
      }
    } else {
      for (const hKey of HORIZON_KEYS) {
        const item = latestPendingByKey.get(`${modelFilter}::${hKey}`);
        if (item) activePending.push(item);
      }
    }

    const recentScored = scored
      .sort((a, b) => (b.actualTime ?? b.targetTime) - (a.actualTime ?? a.targetTime) || b.originTime - a.originTime)
      .slice(0, modelFilter === 'all' ? 40 : 30);

    const rows = [...activePending.slice(0, 16), ...recentScored];

    if (rows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-row">No matching ${escapeHtml(modelFilter === 'all' ? '' : `${modelFilter} `)}predictions recorded yet.</td></tr>`;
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
          o.outcomeType === 'flat' || o.outcomeType === 'hold'
            ? 'muted'
            : o.directionalEdgePct > 0
            ? 'text-up'
            : 'text-down';
        edgeHtml =
          o.outcomeType === 'hold'
            ? `<span class="muted">0.00%</span>`
            : `<span class="${edgeCls}">${o.directionalEdgePct > 0 ? '+' : ''}${o.directionalEdgePct.toFixed(2)}%</span> <span class="muted">(L:${o.asymLossPct.toFixed(2)}%)</span>`;

        if (o.outcomeType === 'overshoot') {
          statusBadge = '<span class="badge up">★ OVERSHOOT</span>';
        } else if (o.outcomeType === 'shortfall') {
          statusBadge = '<span class="badge info">✓ RIGHT</span>';
        } else if (o.outcomeType === 'hold') {
          statusBadge = '<span class="badge neutral">— HOLD</span>';
        } else if (o.outcomeType === 'flat') {
          statusBadge = '<span class="badge neutral">— FLAT</span>';
        } else {
          statusBadge = '<span class="badge down">✕ WRONG</span>';
        }
      }

      const isSubPennyPred =
        p.predDir === 'HOLD' ||
        Math.abs(p.predPrice - p.originPrice) < 0.005 ||
        Math.round(p.predPrice * 100) === Math.round(p.originPrice * 100);
      const sideTag = isSubPennyPred
        ? '<span class="muted">HOLD •</span>'
        : p.predDir === 'UP'
        ? '<span class="text-up">LONG ▲</span>'
        : '<span class="text-down">SHORT ▼</span>';

      const dotCls = MODEL_COLORS[p.model] || 'price';
      const horizonCell = showModelTag
        ? `${p.horizonLabel || `+${p.horizonMin}m`}<span class="ledger-model-tag"><i class="dot ${dotCls}"></i>${escapeHtml(p.model)}</span>`
        : `${p.horizonLabel || `+${p.horizonMin}m`}`;

      tr.innerHTML = `
        <td class="time-range">${madeStr}<span class="time-arrow">→</span>${targetStr}</td>
        <td>${horizonCell}</td>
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

    if (headerEarn) {
      headerEarn.title = 'Click to open News, Earnings & Corporate Actions tab';
    }
    const tabNewsPill = document.getElementById('tabNewsPill');
    if (tabNewsPill) {
      const totalEv = (allEvents?.length || 0) + (this.corporateActions?.length || 0);
      const isUrgent =
        (typeof this.daysToEarnings === 'number' && this.daysToEarnings >= -1 && this.daysToEarnings <= 1) ||
        (this.lastEventPulse?.intensity || 0) > 0.25;
      if (totalEv > 0 || isUrgent) {
        tabNewsPill.hidden = false;
        tabNewsPill.textContent = isUrgent && this.daysToEarnings === 0 ? 'EARN' : String(totalEv);
        tabNewsPill.className = `tab-pill${isUrgent ? ' is-alert' : ''}`;
      } else {
        tabNewsPill.hidden = true;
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
          if (this.peadProfile?.total >= 2) {
            bits.push(`PEAD ${escapeHtml(this.peadProfile.label)}`);
          }
          if (isImminent) bits.push('Pre-earnings vol boost active');
          earnSub = bits.join(' · ') || 'Scheduled report';
        } else if (this.peadProfile?.total >= 2) {
          earnVal = `Last Qtr ${escapeHtml(eInfo?.lastSurprise?.surprisePct || '')}`.trim();
          earnSub = `PEAD ${escapeHtml(this.peadProfile.label)}`;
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

    // Active causal event pulse summary (with Priced-In discounting telemetry)
    const pulse = evaluateEventPulseAt(refTimeMs, allEvents, this.daysToEarnings, {
      bars: this.visibleBars,
      barIdx: this.visibleBars.length - 1,
      benchByTime: this.benchByTime,
      beta: this.crossAsset.ready ? this.crossAsset.beta : 1.0,
      recentStd: this.lastState?.predStd || 0.002,
      peadBias: this.peadProfile?.peadBias || 0,
    });
    if (pulseBadge) {
      if (pulse.intensity > 0.05) {
        const coneMult = (1 + 0.30 * Math.min(1.5, pulse.intensity)).toFixed(2);
        const dirLabel =
          pulse.sentiment > 0.12 ? 'Bullish' : pulse.sentiment < -0.12 ? 'Bearish' : 'Vol Shock';
        const cls =
          pulse.sentiment > 0.12 ? 'up' : pulse.sentiment < -0.12 ? 'down' : 'warn';
        const pricedInTag =
          pulse.pricedInRatio >= 0.15 ? ` · Priced-In ${Math.round(pulse.pricedInRatio * 100)}%` : '';
        pulseBadge.textContent = `Pulse: ${dirLabel} (${pulse.sentiment >= 0 ? '+' : ''}${pulse.sentiment.toFixed(2)})${pricedInTag} · Cone ×${coneMult}`;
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
      // 'all': show newly injected simulated events first, then pinned Earnings,
      // followed by live headlines and top corporate actions
      const manualEvs = allEvents.filter((e) => e.manual);
      const nonManualEvs = allEvents.filter((e) => !e.manual);
      const seen = new Set(allEvents.map((e) => e.id));
      const extraCorp = this.corporateActions.filter((a) => !seen.has(a.id)).slice(0, 4);
      displayItems = [
        ...manualEvs,
        ...(earningsEventRow ? [earningsEventRow] : []),
        ...nonManualEvs,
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

  // =========================================================================
  // ON-DEMAND LLM FORECAST & BROWSER-LOCAL SETUP
  // =========================================================================

  bindLlmUI() {
    const dialog = document.getElementById('llmSetupDialog');
    const form = document.getElementById('llmSetupForm');
    const providerSel = document.getElementById('llmProviderSelect');
    const modelInput = document.getElementById('llmModelInput');
    const keyInput = document.getElementById('llmApiKeyInput');
    const toggleKeyBtn = document.getElementById('llmToggleKeyBtn');
    const baseUrlInput = document.getElementById('llmBaseUrlInput');
    const tempSel = document.getElementById('llmTempSelect');

    const openSetup = (runAfterSave = false) => {
      this.pendingLlmRunAfterSetup = runAfterSave;
      this.populateLlmDialogFields();
      if (dialog && typeof dialog.showModal === 'function') {
        if (!dialog.open) dialog.showModal();
      }
    };

    const closeSetup = () => {
      this.pendingLlmRunAfterSetup = false;
      if (dialog?.open) dialog.close();
    };

    document.getElementById('llmSetupBtn')?.addEventListener('click', () => openSetup(false));
    document.getElementById('llmPanelSetupBtn')?.addEventListener('click', () => openSetup(false));
    document.getElementById('llmCloseDialogBtn')?.addEventListener('click', closeSetup);
    document.getElementById('llmCancelBtn')?.addEventListener('click', closeSetup);

    // Close dialog when clicking on native backdrop
    dialog?.addEventListener('click', (e) => {
      if (e.target === dialog) closeSetup();
    });

    providerSel?.addEventListener('change', () => {
      const spec = LLM_PROVIDERS[providerSel.value] || LLM_PROVIDERS.gemini;
      if (modelInput) modelInput.value = spec.defaultModel;
      if (baseUrlInput) baseUrlInput.placeholder = spec.defaultBaseUrl;
      this.renderLlmProviderMetadata(spec);
    });

    toggleKeyBtn?.addEventListener('click', () => {
      if (!keyInput) return;
      const isPwd = keyInput.type === 'password';
      keyInput.type = isPwd ? 'text' : 'password';
      toggleKeyBtn.textContent = isPwd ? 'Hide' : 'Show';
    });

    document.getElementById('llmClearKeyBtn')?.addEventListener('click', () => {
      this.llmConfig = clearLlmApiKey();
      if (keyInput) keyInput.value = '';
      this.updateLlmConfigUI();
    });

    form?.addEventListener('submit', (e) => {
      e.preventDefault();
      this.llmConfig = saveLlmConfig({
        provider: providerSel?.value || 'gemini',
        model: modelInput?.value || '',
        apiKey: keyInput?.value || '',
        baseUrl: baseUrlInput?.value || '',
        temperature: Number(tempSel?.value ?? 0.2),
      });
      this.updateLlmConfigUI();
      const shouldRun = this.pendingLlmRunAfterSetup && isLlmConfigured(this.llmConfig);
      closeSetup();
      if (shouldRun) {
        this.runLlmPrediction();
      }
    });

    const triggerRun = (fromTopbar = false) => {
      if (fromTopbar && this.activeTab !== 'forecast') {
        this.setActiveTab('forecast');
        document.getElementById('llmPanel')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      if (!isLlmConfigured(this.llmConfig)) {
        openSetup(true);
        return;
      }
      this.runLlmPrediction();
    };

    document.getElementById('askLlmBtn')?.addEventListener('click', () => triggerRun(true));
    document.getElementById('llmRunBtn')?.addEventListener('click', () => triggerRun(false));
  }

  populateLlmDialogFields() {
    const cfg = this.llmConfig || loadLlmConfig();
    const spec = LLM_PROVIDERS[cfg.provider] || LLM_PROVIDERS.gemini;
    const providerSel = document.getElementById('llmProviderSelect');
    const modelInput = document.getElementById('llmModelInput');
    const keyInput = document.getElementById('llmApiKeyInput');
    const toggleKeyBtn = document.getElementById('llmToggleKeyBtn');
    const baseUrlInput = document.getElementById('llmBaseUrlInput');
    const tempSel = document.getElementById('llmTempSelect');

    if (providerSel) providerSel.value = cfg.provider;
    if (modelInput) modelInput.value = cfg.model || spec.defaultModel;
    if (keyInput) {
      keyInput.value = cfg.apiKey || '';
      keyInput.type = 'password';
    }
    if (toggleKeyBtn) toggleKeyBtn.textContent = 'Show';
    if (baseUrlInput) {
      baseUrlInput.value = cfg.baseUrl || '';
      baseUrlInput.placeholder = spec.defaultBaseUrl;
    }
    if (tempSel) tempSel.value = String(cfg.temperature ?? 0.2);
    this.renderLlmProviderMetadata(spec);
  }

  renderLlmProviderMetadata(spec) {
    const keyInput = document.getElementById('llmApiKeyInput');
    const hintEl = document.getElementById('llmProviderHint');
    const listEl = document.getElementById('llmModelSuggestions');
    const presetsEl = document.getElementById('llmModelPresets');
    const modelInput = document.getElementById('llmModelInput');

    if (keyInput) keyInput.placeholder = spec.keyPlaceholder;
    if (hintEl) hintEl.textContent = spec.helpHint;

    if (listEl) {
      listEl.innerHTML = spec.suggestedModels
        .map((m) => `<option value="${escapeHtml(m)}"></option>`)
        .join('');
    }
    if (presetsEl) {
      presetsEl.innerHTML = '';
      for (const m of spec.suggestedModels) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'llm-preset-btn';
        btn.textContent = m;
        btn.addEventListener('click', () => {
          if (modelInput) modelInput.value = m;
        });
        presetsEl.appendChild(btn);
      }
    }
  }

  updateLlmConfigUI() {
    const ready = isLlmConfigured(this.llmConfig);
    const spec = LLM_PROVIDERS[this.llmConfig?.provider] || LLM_PROVIDERS.gemini;
    const dot = document.getElementById('llmSetupDot');
    const badge = document.getElementById('llmConfigBadge');
    if (dot) dot.classList.toggle('ready', ready);
    if (badge) {
      if (ready) {
        badge.textContent = `${spec.label} · ${this.llmConfig.model}`;
        badge.className = 'badge up';
      } else {
        badge.textContent = 'LLM Not Configured';
        badge.className = 'badge neutral';
      }
    }
  }

  async runLlmPrediction() {
    if (this.llmInFlight) return;
    const lastBar = this.visibleBars[this.visibleBars.length - 1];
    if (!lastBar || !this.lastState) return;

    const sym = this.activeTicker;
    const bodyEl = document.getElementById('llmResultBody');
    const askBtn = document.getElementById('askLlmBtn');
    const runBtn = document.getElementById('llmRunBtn');
    const panelEl = document.getElementById('llmPanel');
    const debateMode = Boolean(document.getElementById('llmDebateToggle')?.checked);

    this.llmInFlight = true;
    if (askBtn) askBtn.disabled = true;
    if (runBtn) runBtn.disabled = true;
    panelEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    if (bodyEl) {
      const modeLabel = debateMode ? 'Bull-vs-Bear Debate + forecast' : 'on-demand forecast';
      bodyEl.innerHTML = `
        <div class="llm-loading">
          <div class="loading-spinner" aria-hidden="true"></div>
          <span>Requesting ${modeLabel} for <strong>${escapeHtml(sym)}</strong> from <strong>${escapeHtml(this.llmConfig.model)}</strong>…</span>
        </div>
      `;
    }

    try {
      const liveAnchorTime = this.getLiveAnchorTime(lastBar);
      const specs = buildHorizonSpecs(liveAnchorTime);
      const currentPrice = this.mode === 'live' ? (this.liveQuote?.livePrice ?? lastBar.close) : lastBar.close;
      const promptContext = this.buildCurrentLlmPromptContext();

      const result = await requestLlmForecast(this.llmConfig, promptContext, specs, { debateMode });
      this.llmForecastByTicker.set(sym, result);

      // Record on-demand LLM calls into Live Prediction Ledger so they auto-score as future bars arrive
      const benchOriginClose = this.benchByTime.get(lastBar.time)?.close ?? null;
      const stockBeta = this.crossAsset.ready && Number.isFinite(this.crossAsset.beta)
        ? Math.max(0.2, Math.min(2.5, this.crossAsset.beta))
        : 1.0;
      const logged = this.llmLoggedCallsByTicker.get(sym) || [];
      for (const h of specs) {
        const item = result.forecastMap[h.key];
        if (!item) continue;
        const call = {
          id: `llm-${result.generatedAt}-${h.key}`,
          originIdx: this.visibleBars.length - 1,
          originTime: liveAnchorTime,
          originPrice: currentPrice,
          benchOriginClose,
          stockBeta,
          horizonKey: h.key,
          horizonLabel: h.label,
          horizonSteps: h.steps,
          horizonMin: Math.round(h.steps * 5),
          targetIdx: this.visibleBars.length - 1 + Math.max(1, Math.round(h.steps)),
          targetTime: h.targetTime,
          resolvedIdx: null,
          actualTime: null,
          model: 'LLM',
          predPrice: item.price,
          p10Price: item.p10,
          p50Price: item.p50,
          p90Price: item.p90,
          probUp: item.probUp,
          predDir: item.direction,
          majorityDir: this.lastQuantForecasts?.Ensemble?.[h.key]?.majorityDir || item.direction,
          isContrarian: result.contrarianVsQuant,
          inDeadzone: item.inDeadzone,
          agreeCount: null,
          totalBase: null,
          actualPrice: null,
          correct: null,
          outcome: null,
          pinballPct: null,
          pinballBasePct: null,
          brier: null,
          idioEdgePct: null,
          expired: false,
        };
        logged.push(call);
        this.predictions.push(call);
      }
      this.llmLoggedCallsByTicker.set(sym, logged.slice(-25));
      this.llmInFlight = false;

      if (this.activeTicker === sym) {
        this.renderLlmPanel();
        this.renderLedger();
        if (this.chart.lastRenderState) {
          this.chart.render({
            ...this.chart.lastRenderState,
            llmForecast: result.forecastMap,
          });
        }
      }
    } catch (err) {
      this.llmInFlight = false;
      if (this.activeTicker === sym && bodyEl) {
        const msg = err?.name === 'AbortError'
          ? 'LLM request timed out.'
          : err?.message || 'LLM request failed.';
        bodyEl.innerHTML = `
          <div class="llm-error">
            <span><strong>LLM Forecast Error:</strong> ${escapeHtml(msg)}</span>
            <button type="button" class="btn ghost llm-error-setup-btn">Check LLM Setup</button>
          </div>
        `;
        bodyEl.querySelector('.llm-error-setup-btn')?.addEventListener('click', () => {
          document.getElementById('llmSetupBtn')?.click();
        });
      }
    } finally {
      this.llmInFlight = false;
      if (askBtn) askBtn.disabled = false;
      if (runBtn) runBtn.disabled = false;
    }
  }

  computeLlmTrackRecord() {
    // Combine scored LLM calls from current session + browser IndexedDB cross-session history
    const seen = new Set();
    const scored = [];
    for (const p of this.predictions) {
      if (p.model === 'LLM' && p.outcome && p.outcome.outcomeType !== 'flat') {
        const key = `${p.horizonKey}:${p.originTime}`;
        seen.add(key);
        scored.push({
          horizonKey: p.horizonKey,
          originTime: p.originTime,
          originPrice: p.originPrice,
          predPrice: p.predPrice,
          actualPrice: p.actualPrice,
          probUp: p.probUp ?? 0.5,
          predDir: p.predDir,
          correct: p.correct,
          outcomeType: p.outcome.outcomeType,
          directionalEdgePct: p.outcome.directionalEdgePct,
        });
      }
    }
    for (const h of this.persistedHistory || []) {
      if (h.model === 'LLM' && h.outcomeType && h.outcomeType !== 'flat') {
        const key = `${h.horizonKey}:${h.originTime}`;
        if (seen.has(key)) continue;
        seen.add(key);
        scored.push(h);
      }
    }
    scored.sort((a, b) => (b.originTime || 0) - (a.originTime || 0));
    if (scored.length === 0) return null;

    const hits = scored.filter((s) => s.correct).length;
    const hitRatePct = (hits / scored.length) * 100;
    const meanEdgePct = scored.reduce((a, s) => a + (s.directionalEdgePct || 0), 0) / scored.length;
    const avgConfPct =
      (scored.reduce((a, s) => a + Math.max(s.probUp ?? 0.5, 1 - (s.probUp ?? 0.5)), 0) / scored.length) * 100;
    const calibrationBiasPct = avgConfPct - hitRatePct;

    return {
      total: scored.length,
      hits,
      hitRatePct,
      meanEdgePct,
      calibrationBiasPct,
      recent: scored.slice(0, 6),
    };
  }

  buildCurrentLlmPromptContext() {
    const lastBar = this.visibleBars[this.visibleBars.length - 1];
    if (!lastBar || !this.lastState) return null;
    const liveAnchorTime = this.getLiveAnchorTime(lastBar);
    const currentPrice = this.mode === 'live' ? (this.liveQuote?.livePrice ?? lastBar.close) : lastBar.close;
    const flow = this.orderFlow.latest;
    const ouTel = this.ouGarch.getTelemetry();
    const hmmTel = this.hmm.getTelemetry();
    const caTel = this.crossAsset.getTelemetry();
    const annVol = this.lastState.predStd * Math.sqrt(252 * 78) * 100;
    const allEvents = this.getAllActiveEvents();
    const pulse = evaluateEventPulseAt(lastBar.time, allEvents, this.daysToEarnings, {
      bars: this.visibleBars,
      barIdx: this.visibleBars.length - 1,
      benchByTime: this.benchByTime,
      beta: this.crossAsset.ready ? this.crossAsset.beta : 1.0,
      recentStd: this.lastState.predStd || 0.002,
      peadBias: this.peadProfile?.peadBias || 0,
    });

    return {
      symbol: this.activeTicker,
      companyName: this.companyName || this.activeTicker,
      currentPrice,
      timestampIso: new Date(liveAnchorTime).toISOString(),
      recentBars: this.visibleBars.slice(-18),
      telemetry: {
        runLen: this.lastState.expRunLen.toFixed(1),
        cpProbPct: (this.lastState.cpProb * 100).toFixed(2),
        annVolPct: annVol.toFixed(1),
        relVol: flow.relVol.toFixed(2),
        cmfPct: (flow.cmf * 100).toFixed(0),
        vwap: flow.vwap.toFixed(2),
        vwapDistPct: (flow.vwapDist * 100).toFixed(2),
        pressure: flow.pressure.toFixed(2),
        ouHalfLife: Number.isFinite(ouTel.halfLifeMin) ? `${Math.round(ouTel.halfLifeMin)}m` : 'Trending',
        rho1: ouTel.rho1.toFixed(2),
        hmmRegime: hmmTel.regime,
        hmmBullPct: (hmmTel.bullProb * 100).toFixed(0),
        benchSymbol: this.benchSymbol,
        sectorSymbol: this.sectorSymbol,
        beta: caTel.ready ? caTel.beta.toFixed(2) : 'n/a',
        sectorBeta: caTel.hasSector ? caTel.sectorBeta.toFixed(2) : 'n/a',
        vixLevel: caTel.vixLevel ? caTel.vixLevel.toFixed(1) : 'n/a',
        vixRegime: caTel.vixRegime || 'NORMAL',
        spreadZ: caTel.ready ? caTel.spreadZ.toFixed(2) : 'n/a',
      },
      quantForecasts: this.lastQuantForecasts || {},
      windowWinner: this.lastWindowWinner,
      earnings: this.earningsInfo,
      pead: this.peadProfile,
      dividendInfo: this.dividendInfo,
      events: allEvents.slice(0, 8),
      eventPulse: pulse,
      options: this.optionsData,
      tod: this.todProfile.latest,
      micro1m: this.lastMicro1m,
      conformal: this.calibrator.getSummary(),
      liveOfi: this.liveOfiSnapshot,
      botStack: this.botStack.latest,
      pullbackBx: this.pullbackBx.latest,
      llmTrackRecord: this.computeLlmTrackRecord(),
    };
  }

  renderLlmPanel() {
    const bodyEl = document.getElementById('llmResultBody');
    const trackBadge = document.getElementById('llmTrackBadge');
    const track = this.computeLlmTrackRecord();
    if (trackBadge) {
      if (track && track.total > 0) {
        trackBadge.hidden = false;
        trackBadge.textContent = `LLM Track: ${track.hitRatePct.toFixed(0)}% (${track.hits}/${track.total})`;
        trackBadge.className = `badge ${track.hitRatePct >= 55 ? 'up' : track.hitRatePct < 45 ? 'down' : 'neutral'}`;
      } else {
        trackBadge.hidden = true;
      }
    }
    if (!bodyEl || this.llmInFlight) return;

    const result = this.llmForecastByTicker.get(this.activeTicker);
    if (!result) {
      bodyEl.innerHTML = `
        <div class="llm-empty">
          Click <strong>✦ Predict with LLM</strong> to generate an on-demand P10/P50/P90 forecast, priced-in assessment, and written catalyst rationale for <strong>${escapeHtml(this.activeTicker)}</strong>.
        </div>
      `;
      return;
    }

    const biasCls = result.bias === 'LONG' ? 'up' : result.bias === 'SHORT' ? 'down' : 'neutral';
    const biasIcon = result.bias === 'LONG' ? '▲' : result.bias === 'SHORT' ? '▼' : '•';
    const confPct = Math.round((result.confidence || 0.5) * 100);
    const timeStr = new Date(result.generatedAt).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const tokStr = result.usage?.inputTokens
      ? ` · ${result.usage.inputTokens}→${result.usage.outputTokens ?? '?'} tok`
      : '';
    const contrarianHtml = result.contrarianVsQuant
      ? '<span class="badge contrarian-tag">⚡ CONTRARIAN VS QUANT</span>'
      : '';
    const debateBadge = result.debateMode
      ? '<span class="badge warn">Bull vs Bear Debate</span>'
      : '';

    const horizonCardsHtml = HORIZON_KEYS.map((hKey) => {
      const fc = result.forecastMap?.[hKey];
      if (!fc) return '';
      const pctStr = `${fc.expectedPct >= 0 ? '+' : ''}${fc.expectedPct.toFixed(2)}%`;
      const cls = fc.inDeadzone ? 'muted' : fc.expectedPct >= 0 ? 'text-up' : 'text-down';
      return `
        <div class="llm-h-card">
          <div class="llm-h-top">
            <span>${escapeHtml(fc.label)}</span>
            <span class="${cls}">${pctStr}</span>
          </div>
          <div class="llm-h-price">$${fc.price.toFixed(2)}</div>
          <div class="llm-h-sub">P(UP) ${Math.round(fc.probUp * 100)}% · P10–90 $${fc.p10.toFixed(2)}–$${fc.p90.toFixed(2)}</div>
        </div>
      `;
    }).join('');

    const debateHtml = result.debateNotes && (result.debateNotes.bullCase || result.debateNotes.bearCase)
      ? `
        <div class="llm-debate-box">
          <div class="llm-debate-col">
            <strong class="text-up">▲ Bull Case</strong>
            <span>${escapeHtml(result.debateNotes.bullCase || '—')}</span>
          </div>
          <div class="llm-debate-col">
            <strong class="text-down">▼ Bear Case</strong>
            <span>${escapeHtml(result.debateNotes.bearCase || '—')}</span>
          </div>
          ${result.debateNotes.keyCheck ? `<div class="llm-debate-col"><strong class="text-info">⚖ Deciding Check</strong><span>${escapeHtml(result.debateNotes.keyCheck)}</span></div>` : ''}
        </div>
      `
      : '';

    const catsHtml = (result.catalysts || [])
      .map((c) => {
        const impCls = /bull/i.test(c.impact) ? 'up' : /bear/i.test(c.impact) ? 'down' : 'warn';
        return `<span class="badge ${impCls}">${escapeHtml(c.name || '')} · ${escapeHtml(c.impact || '')} (Priced-In: ${escapeHtml(c.pricedIn || '?')})</span>`;
      })
      .join('');

    const rationaleHtml = (result.rationale || [])
      .map((r) => `<li>${escapeHtml(r)}</li>`)
      .join('');
    const risksHtml = (result.risks || [])
      .map((r) => `<li>${escapeHtml(r)}</li>`)
      .join('');

    bodyEl.innerHTML = `
      <div class="llm-summary-bar">
        <div class="llm-summary-badges">
          <span class="badge ${biasCls}">${result.bias} ${biasIcon} · ${confPct}% conf</span>
          <span class="badge info">Priced-In: ${escapeHtml(result.pricedInAssessment)}</span>
          ${contrarianHtml}
          ${debateBadge}
          <span class="badge neutral">${escapeHtml(result.model)}</span>
        </div>
        <span class="muted">As of ${timeStr} (Entry $${result.originPrice.toFixed(2)}) · ${(result.latencyMs / 1000).toFixed(1)}s${tokStr}</span>
      </div>
      ${result.summary ? `<p class="llm-thesis">${escapeHtml(result.summary)}</p>` : ''}
      ${debateHtml}
      <div class="llm-horizons-grid">${horizonCardsHtml}</div>
      ${catsHtml ? `<div class="llm-cat-list">${catsHtml}</div>` : ''}
      <div class="llm-details-grid">
        <div class="llm-detail-box">
          <h4>Catalyst &amp; Quant Rationale</h4>
          <ul class="llm-bullets">${rationaleHtml || '<li>No rationale items returned.</li>'}</ul>
        </div>
        <div class="llm-detail-box">
          <h4>Key Risks &amp; Invalidation</h4>
          <ul class="llm-bullets">${risksHtml || '<li>No risk items returned.</li>'}</ul>
        </div>
      </div>
    `;
  }

  // =========================================================================
  // QUANT EDGE STRIP (OPTIONS GEX, TOD, 1m FLOW, 2F VIX, CONFORMAL, IDB, L1 OFI)
  // =========================================================================

  bindEdgeAndWsUI() {
    // 1. Live L1 WebSocket Setup Dialog (BYOK browser-local storage)
    const wsDialog = document.getElementById('wsSetupDialog');
    const wsForm = document.getElementById('wsSetupForm');
    const wsProv = document.getElementById('wsProviderSelect');
    const wsKey = document.getElementById('wsApiKeyInput');
    const wsSec = document.getElementById('wsApiSecretInput');
    const wsKeyField = document.getElementById('wsKeyField');
    const wsSecField = document.getElementById('wsSecretField');
    const wsHint = document.getElementById('wsProviderHint');

    const syncWsFields = () => {
      const spec = WS_PROVIDERS[wsProv?.value || 'none'] || WS_PROVIDERS.none;
      if (wsKeyField) wsKeyField.hidden = !spec.needsKey;
      if (wsSecField) wsSecField.hidden = !spec.needsSecret;
      if (wsKey && spec.keyPlaceholder) wsKey.placeholder = spec.keyPlaceholder;
      if (wsSec && spec.secretPlaceholder) wsSec.placeholder = spec.secretPlaceholder;
      if (wsHint) wsHint.textContent = spec.hint;
    };

    const closeWs = () => {
      if (wsDialog?.open) wsDialog.close();
    };

    document.getElementById('wsSetupBtn')?.addEventListener('click', () => {
      if (wsProv) wsProv.value = this.wsConfig.provider || 'none';
      if (wsKey) wsKey.value = this.wsConfig.apiKey || '';
      if (wsSec) wsSec.value = this.wsConfig.apiSecret || '';
      syncWsFields();
      if (wsDialog && typeof wsDialog.showModal === 'function' && !wsDialog.open) {
        wsDialog.showModal();
      }
    });
    wsProv?.addEventListener('change', syncWsFields);
    document.getElementById('wsCloseDialogBtn')?.addEventListener('click', closeWs);
    document.getElementById('wsCancelBtn')?.addEventListener('click', closeWs);
    wsDialog?.addEventListener('click', (e) => {
      if (e.target === wsDialog) closeWs();
    });

    document.getElementById('wsClearKeyBtn')?.addEventListener('click', () => {
      this.wsConfig = clearWsKeys();
      if (wsProv) wsProv.value = 'none';
      if (wsKey) wsKey.value = '';
      if (wsSec) wsSec.value = '';
      syncWsFields();
      this.orderBook.connect(this.wsConfig, this.activeTicker);
      this.updateOfiCardUI();
      closeWs();
    });

    wsForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      this.wsConfig = saveWsConfig({
        provider: wsProv?.value || 'none',
        apiKey: wsKey?.value || '',
        apiSecret: wsSec?.value || '',
      });
      this.orderBook.connect(this.wsConfig, this.activeTicker);
      this.updateOfiCardUI();
      closeWs();
    });

    // 2. IndexedDB Reset button for current ticker
    document.getElementById('clearDbHistoryBtn')?.addEventListener('click', async () => {
      await clearPersistedHistory(this.activeTicker);
      this.persistedState = null;
      this.persistedHistory = [];
      this.rebuildAndScore();
    });

    // 3. Live LLM Prompt Preview Modal
    const pDlg = document.getElementById('llmPromptDialog');
    const closePrompt = () => {
      if (pDlg?.open) pDlg.close();
    };
    document.getElementById('llmViewPromptBtn')?.addEventListener('click', () => {
      const ctx = this.buildCurrentLlmPromptContext();
      if (!ctx) return;
      const { systemPrompt, userPrompt } = buildForecastPrompt(ctx);
      const sysEl = document.getElementById('llmPromptSystemPre');
      const usrEl = document.getElementById('llmPromptUserPre');
      const noteEl = document.getElementById('llmPromptCharsNote');
      if (sysEl) sysEl.textContent = systemPrompt;
      if (usrEl) usrEl.textContent = userPrompt;
      if (noteEl) {
        const totalChars = systemPrompt.length + userPrompt.length;
        noteEl.textContent = `~${Math.round(totalChars / 4)} est. tokens (${totalChars.toLocaleString()} chars)`;
      }
      if (pDlg && typeof pDlg.showModal === 'function' && !pDlg.open) {
        pDlg.showModal();
      }
    });
    document.getElementById('llmPromptCloseBtn')?.addEventListener('click', closePrompt);
    document.getElementById('llmPromptDoneBtn')?.addEventListener('click', closePrompt);
    pDlg?.addEventListener('click', (e) => {
      if (e.target === pDlg) closePrompt();
    });
    document.getElementById('llmCopyPromptBtn')?.addEventListener('click', async () => {
      const sys = document.getElementById('llmPromptSystemPre')?.textContent || '';
      const usr = document.getElementById('llmPromptUserPre')?.textContent || '';
      const btn = document.getElementById('llmCopyPromptBtn');
      try {
        await navigator.clipboard?.writeText(`SYSTEM:\n${sys}\n\nUSER:\n${usr}`);
        if (btn) {
          btn.textContent = 'Copied!';
          setTimeout(() => {
            btn.textContent = 'Copy Prompt';
          }, 1500);
        }
      } catch {}
    });
  }

  handleOrderBookUpdate(snap) {
    this.liveOfiSnapshot = snap;
    this.updateOfiCardUI();
  }

  updateOfiCardUI() {
    const valEl = document.getElementById('ofiVal');
    const badgeEl = document.getElementById('ofiStatusBadge');
    const footEl = document.getElementById('ofiFootText');
    if (!valEl || !badgeEl || !footEl) return;

    const s = this.liveOfiSnapshot;
    if (!s || !isWsConfigured(this.wsConfig)) {
      valEl.textContent = 'Off';
      badgeEl.textContent = 'OHLCV Proxy';
      badgeEl.className = 'badge neutral';
      footEl.textContent = 'Click L1 Setup for Finnhub / Alpaca / Polygon';
      return;
    }

    const ofiPct = Math.round((s.ofi || 0) * 100);
    valEl.textContent = s.connected ? `${ofiPct >= 0 ? '+' : ''}${ofiPct}% OFI` : s.statusText;
    badgeEl.textContent = s.statusText;
    badgeEl.className = `badge ${s.connected ? (ofiPct > 15 ? 'up' : ofiPct < -15 ? 'down' : 'info') : 'warn'}`;
    if (s.bid > 0 && s.ask > 0) {
      footEl.textContent = `Bid $${s.bid.toFixed(2)}×${s.bidSize} / Ask $${s.ask.toFixed(2)}×${s.askSize} · ${s.spreadBps?.toFixed(1) ?? '—'}bps`;
    } else if (s.lastTradePrice > 0) {
      footEl.textContent = `Last $${s.lastTradePrice.toFixed(2)} · ${s.tradeCount60s} trades / 60s`;
    } else {
      footEl.textContent = `${s.provider.toUpperCase()} connected · awaiting live ticks`;
    }
  }

  persistLearningStateAsync() {
    const sym = this.activeTicker;
    const hedgeWeights = this.weighter.exportState();
    const conformalState = this.calibrator.exportState();
    const sessionsCount = (this.persistedState?.sessionsCount || 0) + 1;
    const scoredNow = this.predictions.filter((p) => p.outcome && (p.model === 'Ensemble' || p.model === 'LLM'));

    Promise.all([
      saveTickerPersistedState(sym, { hedgeWeights, conformalState, sessionsCount }),
      saveScoredCalls(sym, scoredNow),
    ])
      .then(async () => {
        if (this.activeTicker !== sym) return;
        this.persistedHistory = await loadScoredHistory(sym, 300);
        const dbBadge = document.getElementById('dbMemoryBadge');
        if (dbBadge) {
          dbBadge.textContent = `DB · ${this.persistedHistory.length} calls`;
          dbBadge.className = `badge ${this.persistedHistory.length > 0 ? 'info' : 'neutral'}`;
        }
      })
      .catch(() => {});
  }

  renderBotStackPanel() {
    const s = this.botStack.latest;
    const verdictBadge = document.getElementById('botStackVerdictBadge');
    const gatesBadge = document.getElementById('botStackGatesBadge');
    if (!verdictBadge || !s) return;

    const equity = this.botEquity || 10_000;
    const suite = this.botStack.runAblationSuite(equity);
    const bt = suite.full;
    const openPos = bt.openPosition;

    // Top Verdict & Gates badge
    if (!s.stackReady) {
      verdictBadge.textContent = 'Warming Up';
      verdictBadge.className = 'badge neutral';
    } else if (openPos) {
      const pnlSign = openPos.retPct >= 0 ? '+' : '';
      verdictBadge.textContent = `IN ${openPos.side} (${pnlSign}${openPos.retPct.toFixed(2)}%)`;
      verdictBadge.className = `badge ${openPos.side === 'LONG' ? 'up' : 'down'}`;
    } else if (s.enterLong) {
      verdictBadge.textContent = 'ENTER LONG ▲';
      verdictBadge.className = 'badge up';
    } else if (s.enterShort) {
      verdictBadge.textContent = 'ENTER SHORT ▼';
      verdictBadge.className = 'badge down';
    } else {
      verdictBadge.textContent = `WAIT · ${s.blocker || 'Filtered'}`;
      verdictBadge.className = 'badge warn';
    }

    if (gatesBadge) {
      gatesBadge.textContent = `${s.activeGatesPassed}/5 Entry Gates`;
      gatesBadge.className = `badge ${s.activeGatesPassed === 5 ? (s.enterShort ? 'down' : 'up') : 'neutral'}`;
    }

    const setCardState = (id, state) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.classList.remove('is-pass', 'is-short', 'is-block');
      if (state) el.classList.add(state);
    };

    // 01. McGinley Dynamic (14)
    const mdBadge = document.getElementById('botMcGinleyBadge');
    const mdVal = document.getElementById('botMcGinleyVal');
    const mdFoot = document.getElementById('botMcGinleyFoot');
    if (mdVal && mdBadge && mdFoot) {
      const slopeArrow = s.md > s.prevMd ? '↑' : s.md < s.prevMd ? '↓' : '→';
      mdVal.textContent = `$${s.md.toFixed(2)} ${slopeArrow}`;
      if (s.longOK) {
        mdBadge.textContent = 'LONG ONLY';
        mdBadge.className = 'badge up';
        setCardState('botCardMcGinley', 'is-pass');
      } else if (s.shortOK) {
        mdBadge.textContent = 'SHORT ONLY';
        mdBadge.className = 'badge down';
        setCardState('botCardMcGinley', 'is-short');
      } else {
        mdBadge.textContent = 'FLAT · MIXED';
        mdBadge.className = 'badge warn';
        setCardState('botCardMcGinley', 'is-block');
      }
      const distPct = ((s.close / Math.max(s.md, 1e-6)) - 1) * 100;
      mdFoot.textContent = `Price ${distPct >= 0 ? '+' : ''}${distPct.toFixed(2)}% vs MD · EMA14 $${s.ema14.toFixed(2)}`;
    }

    // 02. ATR (14) Stop & 1% Risk Sizing
    const atrBadge = document.getElementById('botAtrBadge');
    const atrVal = document.getElementById('botAtrVal');
    const atrFoot = document.getElementById('botAtrFoot');
    if (atrVal && atrBadge && atrFoot) {
      const riskDollars = equity * 0.01;
      const stopDist = Math.max(s.stopDist, 1e-4);
      const qty = riskDollars / stopDist;
      const stopPrice = s.shortOK ? s.stopShort : s.stopLong;
      const sideTag = s.shortOK ? 'Short' : 'Long';
      atrVal.textContent = `$${s.atr.toFixed(2)} (${s.atrPct.toFixed(2)}%)`;
      atrBadge.textContent = `1.5× = $${s.stopDist.toFixed(2)}`;
      atrBadge.className = 'badge info';
      atrFoot.textContent = `${sideTag} Stop $${stopPrice.toFixed(2)} · Size ${qty >= 10 ? Math.floor(qty) : qty.toFixed(1)} shs ($${riskDollars.toFixed(0)} risk)`;
    }

    // 03. ADX (14) > 25 Trend Strength
    const adxBadge = document.getElementById('botAdxBadge');
    const adxVal = document.getElementById('botAdxVal');
    const adxBar = document.getElementById('botAdxBar');
    const adxFoot = document.getElementById('botAdxFoot');
    if (adxVal && adxBadge && adxBar && adxFoot) {
      adxVal.textContent = s.adxReady ? s.adx.toFixed(1) : `${s.adx.toFixed(1)} (warm)`;
      const pct = Math.min(100, Math.max(2, (s.adx / 60) * 100));
      adxBar.style.width = `${pct.toFixed(1)}%`;
      if (s.trendOK) {
        adxBadge.textContent = 'TREND >25';
        adxBadge.className = 'badge up';
        adxBar.className = 'bot-ind-meter-fill up';
        setCardState('botCardAdx', 'is-pass');
      } else {
        adxBadge.textContent = 'CHOP ≤25';
        adxBadge.className = 'badge warn';
        adxBar.className = 'bot-ind-meter-fill warn';
        setCardState('botCardAdx', 'is-block');
      }
      adxFoot.textContent = `+DI ${s.diPlus.toFixed(1)} · −DI ${s.diMinus.toFixed(1)} · ${s.trendOK ? 'Signals allowed' : 'Bot sits out'}`;
    }

    // 04. Supertrend (10, 3) Direction Confirmation
    const stBadge = document.getElementById('botStBadge');
    const stVal = document.getElementById('botStVal');
    const stFoot = document.getElementById('botStFoot');
    if (stVal && stBadge && stFoot) {
      stVal.textContent = Number.isFinite(s.stLine) ? `$${s.stLine.toFixed(2)}` : '—';
      const agrees = (s.longOK && s.confirmLong) || (s.shortOK && s.confirmShort);
      if (s.confirmLong) {
        stBadge.textContent = agrees ? 'BULL ✓' : 'BULL';
        stBadge.className = 'badge up';
        setCardState('botCardSupertrend', agrees ? 'is-pass' : null);
      } else if (s.confirmShort) {
        stBadge.textContent = agrees ? 'BEAR ✓' : 'BEAR';
        stBadge.className = 'badge down';
        setCardState('botCardSupertrend', agrees ? 'is-short' : null);
      } else {
        stBadge.textContent = 'WARM';
        stBadge.className = 'badge neutral';
        setCardState('botCardSupertrend', null);
      }
      stFoot.textContent = !s.stReady
        ? 'Warming up ATR(10) band'
        : agrees
        ? 'Agrees with McGinley baseline'
        : s.biasSide === 'FLAT'
        ? `Price ${s.confirmLong ? 'above' : 'below'} band · Baseline flat`
        : 'Disagrees with baseline (blocks entry)';
    }

    // 05. RSI (14) Midline 50 Momentum Confirmation
    const rsiBadge = document.getElementById('botRsiBadge');
    const rsiVal = document.getElementById('botRsiVal');
    const rsiBar = document.getElementById('botRsiBar');
    const rsiFoot = document.getElementById('botRsiFoot');
    if (rsiVal && rsiBadge && rsiBar && rsiFoot) {
      rsiVal.textContent = s.rsiReady ? s.rsi.toFixed(1) : '—';
      rsiBar.style.width = `${Math.min(100, Math.max(0, s.rsi)).toFixed(1)}%`;
      if (s.momLong) {
        rsiBadge.textContent = '>50 LONG';
        rsiBadge.className = 'badge up';
        rsiBar.className = 'bot-ind-meter-fill up';
        setCardState('botCardRsi', s.longOK ? 'is-pass' : null);
      } else if (s.momShort) {
        rsiBadge.textContent = '<50 SHORT';
        rsiBadge.className = 'badge down';
        rsiBar.className = 'bot-ind-meter-fill down';
        setCardState('botCardRsi', s.shortOK ? 'is-short' : null);
      } else {
        rsiBadge.textContent = '50 FLAT';
        rsiBadge.className = 'badge neutral';
        rsiBar.className = 'bot-ind-meter-fill';
        setCardState('botCardRsi', null);
      }
      const obNote = s.rsi >= 70 ? 'RSI ≥70 = strong trend (hold)' : s.rsi <= 30 ? 'RSI ≤30 = strong sell trend' : 'No 70/30 exits anywhere';
      rsiFoot.textContent = obNote;
    }

    // 06. Bollinger Band Width (20, 2) Volatility Filter
    const bbwBadge = document.getElementById('botBbwBadge');
    const bbwVal = document.getElementById('botBbwVal');
    const bbwFoot = document.getElementById('botBbwFoot');
    if (bbwVal && bbwBadge && bbwFoot) {
      const bbwPct = s.bbw * 100;
      const smaPct = s.bbwSma * 100;
      bbwVal.textContent = s.bbwReady ? `${bbwPct.toFixed(2)}%` : '—';
      if (s.volOK) {
        bbwBadge.textContent = 'EXPANDING';
        bbwBadge.className = 'badge up';
        setCardState('botCardBbw', 'is-pass');
      } else {
        bbwBadge.textContent = s.bbwReady ? 'SQUEEZE' : 'WARM';
        bbwBadge.className = s.bbwReady ? 'badge warn' : 'badge neutral';
        setCardState('botCardBbw', s.bbwReady ? 'is-block' : null);
      }
      bbwFoot.textContent = `20-bar SMA ${smaPct.toFixed(2)}% (${s.bbwRatio.toFixed(2)}×) · ${s.volOK ? 'Entries OK' : 'Sit out'}`;
    }

    // 07. Donchian Channel (20) Mechanical Exit
    const donBadge = document.getElementById('botDonchianBadge');
    const donVal = document.getElementById('botDonchianVal');
    const donFoot = document.getElementById('botDonchianFoot');
    if (donVal && donBadge && donFoot) {
      if (s.donchianReady && Number.isFinite(s.donchianLow) && Number.isFinite(s.donchianHigh)) {
        donVal.textContent = `$${s.donchianLow.toFixed(2)} – $${s.donchianHigh.toFixed(2)}`;
        if (s.exitLong) {
          donBadge.textContent = 'EXIT LONG';
          donBadge.className = 'badge down';
          setCardState('botCardDonchian', 'is-short');
        } else if (s.exitShort) {
          donBadge.textContent = 'EXIT SHORT';
          donBadge.className = 'badge up';
          setCardState('botCardDonchian', 'is-pass');
        } else {
          donBadge.textContent = 'HOLD TREND';
          donBadge.className = 'badge info';
          setCardState('botCardDonchian', null);
        }
        donFoot.textContent = `Long exit < $${s.donchianLow.toFixed(2)} · Short exit > $${s.donchianHigh.toFixed(2)}`;
      } else {
        donVal.textContent = '—';
        donBadge.textContent = 'WARM';
        donBadge.className = 'badge neutral';
        donFoot.textContent = 'Building 20-bar shifted [1] channel';
      }
    }

    // Causal Backtest Summary Strip
    const fmtPf = (pf) => (pf === null ? '—' : !Number.isFinite(pf) ? '∞' : pf.toFixed(2));
    const fmtPct = (v, signed = true) =>
      v === null || !Number.isFinite(v) ? '—' : `${signed && v >= 0 ? '+' : ''}${v.toFixed(2)}%`;

    document.getElementById('botBtTrades').textContent = `${bt.tradeCount} closed${openPos ? ' + 1 open' : ''}`;
    document.getElementById('botBtWinRate').innerHTML =
      bt.winRatePct !== null
        ? `<span class="${bt.winRatePct >= 45 ? 'text-up' : 'text-down'}">${bt.winRatePct.toFixed(1)}%</span> <span class="muted">(${bt.wins}W/${bt.losses}L)</span>`
        : '<span class="muted">No closed trades</span>';
    document.getElementById('botBtPf').innerHTML =
      bt.profitFactor !== null
        ? `<span class="${bt.profitFactor >= 1.2 ? 'text-up' : bt.profitFactor >= 1 ? '' : 'text-down'}">${fmtPf(bt.profitFactor)}</span>`
        : '<span class="muted">—</span>';
    document.getElementById('botBtMaxDd').textContent = `-${bt.maxDrawdownPct.toFixed(2)}%`;
    document.getElementById('botBtAvgWl').textContent =
      bt.avgWinPct !== null || bt.avgLossPct !== null
        ? `${fmtPct(bt.avgWinPct)} / ${fmtPct(bt.avgLossPct)}`
        : '—';
    document.getElementById('botBtNetRet').innerHTML = `<span class="${bt.netReturnPct >= 0 ? 'text-up' : 'text-down'}">${fmtPct(bt.netReturnPct)}</span> <span class="muted">($${bt.totalFeesDollar.toFixed(0)} fees)</span>`;

    // Ablation Comparison Table
    const tbody = document.getElementById('botAblationBody');
    if (tbody) {
      const rows = [
        { label: 'Full 7-Indicator Stack (McGinley + ADX>25 + ST + RSI 50 + BBW + ATR/Donchian)', res: suite.full, primary: true },
        { label: 'EMA(14) Baseline (replacing McGinley Dynamic 14)', res: suite.emaBaseline, primary: false },
        { label: 'Without ADX(14) > 25 Chop Filter', res: suite.noAdx, primary: false },
        { label: 'Without Supertrend(10, 3) Confirmation', res: suite.noSupertrend, primary: false },
        { label: 'Without Bollinger Band Width(20, 2) Vol Filter', res: suite.noBbw, primary: false },
      ];
      tbody.innerHTML = rows
        .map(({ label, res, primary }) => {
          const pfCls = res.profitFactor === null ? 'muted' : res.profitFactor >= 1.2 ? 'text-up' : res.profitFactor < 1 ? 'text-down' : '';
          const retCls = res.netReturnPct > 0 ? 'text-up' : res.netReturnPct < 0 ? 'text-down' : 'muted';
          const wrStr = res.winRatePct !== null ? `${res.winRatePct.toFixed(1)}%` : '—';
          return `<tr class="${primary ? 'is-primary-stack' : ''}">
            <td>${primary ? '<span class="badge up" style="margin-inline-end:6px;">STACK</span>' : ''}${escapeHtml(label)}</td>
            <td>${res.tradeCount}${res.openPosition ? ' <span class="muted">(+1)</span>' : ''}</td>
            <td>${wrStr}</td>
            <td class="${pfCls}">${fmtPf(res.profitFactor)}</td>
            <td>-${res.maxDrawdownPct.toFixed(2)}%</td>
            <td>$${res.totalFeesDollar.toFixed(2)} <span class="muted">(${res.totalFeesPct.toFixed(2)}%)</span></td>
            <td class="${retCls}">${fmtPct(res.netReturnPct)}</td>
          </tr>`;
        })
        .join('');
    }
  }

  renderPullbackBxPanel() {
    const s = this.pullbackBx.latest;
    const decBadge = document.getElementById('pbDecisionBadge');
    if (!decBadge || !s) return;

    decBadge.textContent = s.decisionLabel;
    decBadge.className = `badge ${s.badgeTone}`;

    const setCardState = (id, state) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.classList.remove('is-pass', 'is-short', 'is-block');
      if (state) el.classList.add(state);
    };

    // 01. Market Structure & Trading Band
    const bandTitle = document.getElementById('pbBandTitle');
    const bandBadge = document.getElementById('pbBandBadge');
    const bandMidVal = document.getElementById('pbBandMidVal');
    const bandFoot = document.getElementById('pbBandFoot');
    if (bandTitle) bandTitle.textContent = `${s.pairing.bandLabel} · Middle Line`;
    if (bandMidVal && bandBadge && bandFoot) {
      bandMidVal.textContent = `$${s.mid.toFixed(2)}`;
      if (s.bandGreen) {
        bandBadge.textContent = s.atMiddleLine ? 'GREEN · AT MID' : s.isExtended ? 'GREEN · EXTENDED' : 'GREEN BAND';
        bandBadge.className = 'badge up';
        setCardState('pbBandCard', 'is-pass');
      } else {
        bandBadge.textContent = s.structureBroken ? 'RED · BREAK' : 'RED BAND';
        bandBadge.className = 'badge down';
        setCardState('pbBandCard', 'is-short');
      }
      const distPct = ((s.close / Math.max(s.mid, 1e-6)) - 1) * 100;
      const locNote = s.atMiddleLine
        ? 'Testing middle line'
        : s.isExtended
        ? `Extended +${distPct.toFixed(2)}% above mid`
        : `${distPct >= 0 ? '+' : ''}${distPct.toFixed(2)}% vs mid`;
      bandFoot.textContent = `Band $${s.bandLower.toFixed(2)}–$${s.bandUpper.toFixed(2)} · ${locNote}`;
    }

    // 02. Multi-Timeframe BX (One Level Up)
    const bxTitle = document.getElementById('pbBxTitle');
    const bxBadge = document.getElementById('pbBxBadge');
    const bxVal = document.getElementById('pbBxVal');
    const bxFoot = document.getElementById('pbBxFoot');
    const bxHistEl = document.getElementById('pbBxHistogram');
    if (bxTitle) bxTitle.textContent = `${s.pairing.bxLabel} (RSI vs 14-SMA)`;
    if (bxVal && bxBadge && bxFoot) {
      const spSign = s.bxSpread >= 0 ? '+' : '';
      bxVal.textContent = s.bxReady ? `${spSign}${s.bxSpread.toFixed(1)} pts` : 'Warming up';
      if (!s.bxReady) {
        bxBadge.textContent = 'WARM';
        bxBadge.className = 'badge neutral';
        setCardState('pbBxCard', null);
      } else if (s.bxGreen) {
        bxBadge.textContent = 'GREEN · BUYERS';
        bxBadge.className = 'badge up';
        setCardState('pbBxCard', 'is-pass');
      } else {
        bxBadge.textContent = 'RED · SELLERS';
        bxBadge.className = 'badge down';
        setCardState('pbBxCard', s.atMiddleLine && s.bandGreen ? 'is-block' : 'is-short');
      }
      bxFoot.textContent = `HTF RSI ${s.htfRsi.toFixed(1)} vs 14-SMA ${s.htfRsiSma.toFixed(1)} · ${s.activeTrade ? 'In trade: ignore red BX' : 'Entry filter only'}`;
    }
    if (bxHistEl) {
      const bars = this.pullbackBx.getBxHistogram(24);
      const maxAbs = Math.max(8, ...bars.map((b) => Math.abs(b.spread || 0)));
      bxHistEl.innerHTML = bars
        .map((b) => {
          const pct = Math.max(8, Math.min(48, (Math.abs(b.spread || 0) / maxAbs) * 48));
          const cls = `pb-bx-bar ${b.bxGreen ? 'is-green' : 'is-red'}${b.live ? ' is-live' : ''}`;
          const tip = `${s.pairing.bxLabel}: RSI ${b.rsi.toFixed(1)} vs SMA ${b.rsiSma.toFixed(1)} (${b.spread >= 0 ? '+' : ''}${b.spread.toFixed(1)})`;
          return `<div class="pb-bx-bar-col" title="${escapeHtml(tip)}"><span class="${cls}" style="block-size: ${pct.toFixed(1)}%"></span></div>`;
        })
        .join('');
    }

    // 03. Decision Matrix Action, Target & Stop
    const actHead = document.getElementById('pbActionHeadline');
    const actExp = document.getElementById('pbActionExplain');
    const limEl = document.getElementById('pbLimitLevel');
    const tgtEl = document.getElementById('pbTargetLevel');
    const stpEl = document.getElementById('pbStopRule');
    const chkBadge = document.getElementById('pbChecklistBadge');
    if (actHead) actHead.textContent = s.decisionLabel;
    if (actExp) actExp.textContent = s.decisionAction;
    if (limEl) limEl.textContent = `$${s.mid.toFixed(2)}`;
    if (tgtEl) tgtEl.textContent = `$${(s.activeTrade?.targetPrice ?? s.equalHighTarget).toFixed(2)}`;
    if (stpEl) stpEl.textContent = `${s.pairing.bandLabel} closes red (< $${s.bandLower.toFixed(2)})`;
    if (chkBadge) {
      chkBadge.textContent = `${s.checklistPassed}/4 Ready`;
      chkBadge.className = `badge ${s.checklistPassed === 4 ? 'up' : s.decision === 'SKIP_KNIFE' ? 'warn' : 'neutral'}`;
    }
    setCardState(
      'pbPlanCard',
      s.decision === 'CONDITIONS_MET' ? 'is-pass' : s.decision === 'SKIP_KNIFE' ? 'is-block' : s.decision === 'NO_SETUP' ? 'is-short' : null
    );

    // 04. Pre-Entry 4-Point Checklist
    const setChk = (id, checked, text) => {
      const li = document.getElementById(id);
      if (!li) return;
      li.classList.toggle('is-checked', Boolean(checked));
      li.innerHTML = `<span class="pb-chk-box">${checked ? '☑' : '☐'}</span> ${escapeHtml(text)}`;
    };
    setChk('pbChkBand', s.checklist.bandGreen, `${s.pairing.bandLabel} is green`);
    setChk('pbChkBx', s.checklist.htfBxGreen, `${s.pairing.bxLabel} (1 level up) is green`);
    setChk('pbChkMid', s.checklist.limitAtMiddle, `Price at middle line ($${s.mid.toFixed(2)})`);
    setChk('pbChkPlan', s.checklist.targetAndStopSet, `Target $${s.equalHighTarget.toFixed(2)} & red-band stop set`);

    const guardEl = document.getElementById('pbMistakeGuard');
    if (guardEl) {
      if (s.decision === 'DONT_CHASE') {
        guardEl.textContent = 'Mistake #1 Guard: Don’t buy green away from middle line';
      } else if (s.activeTrade?.bxTurnedRedInTrade) {
        guardEl.textContent = 'Mistake #2 Guard: BX turned red mid-trade — hold the plan';
      } else if (s.decision === 'SKIP_KNIFE') {
        guardEl.textContent = 'Falling Knife Filter: Discount without buyers — skipped';
      } else {
        guardEl.textContent = `Pairing: ${s.pairing.label} (Swing ref: Daily→Weekly, Weekly→Monthly)`;
      }
    }

    // Playbook Causal Backtest Table (Qualified Pullbacks vs Skipped Falling Knives vs Mistake #2)
    const tbody = document.getElementById('pbBacktestBody');
    if (tbody) {
      const bt = this.pullbackBx.runPlaybookBacktest();
      const fmtPct = (v) => (v === null || !Number.isFinite(v) ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`);
      const rows = [
        {
          label: `Qualified Pullbacks (Green ${s.pairing.bandLabel} + Mid Test + Green ${s.pairing.bxLabel})`,
          tag: '<span class="badge up" style="margin-inline-end:6px;">PLAYBOOK</span>',
          res: bt.qualified,
          cls: 'is-primary-stack',
        },
        {
          label: `Skipped Falling Knives (Green ${s.pairing.bandLabel} + Mid Test, Red ${s.pairing.bxLabel})`,
          tag: '<span class="badge down" style="margin-inline-end:6px;">SKIPPED</span>',
          res: bt.fallingKnives,
          cls: 'is-knife-row',
        },
        {
          label: `Mistake #2: Selling the Red (Exit early when ${s.pairing.bxLabel} turns red mid-trade)`,
          tag: '<span class="badge warn" style="margin-inline-end:6px;">MISTAKE 2</span>',
          res: bt.sellOnRedBx,
          cls: '',
        },
      ];

      tbody.innerHTML = rows
        .map(({ label, tag, res, cls }) => {
          const wr = res.winRatePct !== null ? `${res.winRatePct.toFixed(1)}%` : '—';
          const totCls = res.totalRetPct > 0 ? 'text-up' : res.totalRetPct < 0 ? 'text-down' : 'muted';
          const avgCls = res.avgRetPct !== null ? (res.avgRetPct >= 0 ? 'text-up' : 'text-down') : 'muted';
          return `<tr class="${cls}">
            <td>${tag}${escapeHtml(label)}</td>
            <td>${res.tradeCount}${res.hasOpen ? ' <span class="muted">(+1)</span>' : ''}</td>
            <td>${wr}</td>
            <td>${res.targetHits}</td>
            <td>${res.bandStops}${res.earlyBxExits ? ` <span class="muted">(+${res.earlyBxExits} BX)</span>` : ''}</td>
            <td class="${avgCls}">${fmtPct(res.avgRetPct)}</td>
            <td class="${totCls}">${fmtPct(res.totalRetPct)}</td>
          </tr>`;
        })
        .join('');
    }
  }

  renderEdgeDiagnostics(latestState) {
    // 1. Options IV & Dealer GEX card
    const opt = this.optionsData;
    const optIvEl = document.getElementById('optIvVal');
    const optGexEl = document.getElementById('optGexBadge');
    const optMoveEl = document.getElementById('optExpMoveBadge');
    const optFootEl = document.getElementById('optFootText');
    if (optIvEl && optGexEl && optMoveEl && optFootEl) {
      if (opt?.available) {
        const annVol = latestState ? latestState.predStd * Math.sqrt(252 * 78) * 100 : null;
        const vrp = opt.atmIvPct != null && annVol != null ? opt.atmIvPct - annVol : opt.vrpPct;
        optIvEl.textContent = opt.atmIvPct != null ? `${opt.atmIvPct.toFixed(1)}% IV` : 'Active';
        const gexCls = opt.gexRegime === 'PINNING' ? 'up' : opt.gexRegime === 'AMPLIFYING' ? 'down' : 'neutral';
        optGexEl.textContent = `${opt.gexRegime} (${opt.netGexM >= 0 ? '+' : ''}${opt.netGexM.toFixed(1)}M)`;
        optGexEl.className = `badge ${gexCls}`;
        optMoveEl.textContent = opt.expectedMovePct != null
          ? `±${opt.expectedMovePct.toFixed(1)}% (${opt.expDateStr})`
          : opt.expDateStr;
        optMoveEl.className = 'badge info';
        const pcStr = opt.pcVolRatio != null ? `P/C ${opt.pcVolRatio.toFixed(2)}` : 'P/C —';
        const vrpStr = vrp != null ? `VRP ${vrp >= 0 ? '+' : ''}${vrp.toFixed(0)}%` : '';
        const wallsStr = opt.maxPain ? `MaxPain $${opt.maxPain}` : '';
        optFootEl.textContent = [pcStr, vrpStr, wallsStr, opt.callWall ? `CW $${opt.callWall}` : ''].filter(Boolean).join(' · ');
      } else {
        optIvEl.textContent = 'Unavailable';
        optGexEl.textContent = 'Neutral';
        optGexEl.className = 'badge neutral';
        optMoveEl.textContent = 'No Chain';
        optMoveEl.className = 'badge neutral';
        optFootEl.textContent = 'Live Yahoo options chain requires local server.py';
      }
    }

    // 2. TOD Seasonality & 1m Microstructure card
    const tod = this.todProfile.latest;
    const m1 = this.lastMicro1m;
    const todPhaseEl = document.getElementById('todPhaseBadge');
    const microValEl = document.getElementById('micro1mVal');
    const todVolEl = document.getElementById('todRelVolBadge');
    const microFootEl = document.getElementById('microFootText');
    if (todPhaseEl && microValEl && todVolEl && microFootEl) {
      todPhaseEl.textContent = `${tod.phase} · ${tod.slotKey} ET`;
      todPhaseEl.className = `badge ${tod.phase === 'OPEN' || tod.phase === 'CLOSE' ? 'warn' : tod.phase === 'MIDDAY' ? 'info' : 'neutral'}`;
      todVolEl.textContent = `TOD ${tod.relVolTod.toFixed(2)}×`;
      todVolEl.className = `badge ${tod.relVolTod >= 1.4 ? 'warn' : 'neutral'}`;
      if (m1?.ready) {
        const mfPct = Math.round(m1.microFlow * 100);
        microValEl.textContent = `1m ${mfPct >= 0 ? '+' : ''}${mfPct}%`;
        microFootEl.textContent = `1m VWAP ${m1.vwapSlopePct >= 0 ? '+' : ''}${m1.vwapSlopePct.toFixed(3)}% · Accel ${m1.volAccel.toFixed(2)}× · Exh ${Math.round(m1.exhaustion * 100)}%`;
      } else {
        microValEl.textContent = `${tod.phase}`;
        microFootEl.textContent = `Mom ×${tod.momentumMult.toFixed(2)} · Rev ×${tod.reversionMult.toFixed(2)} · 1m feed standby`;
      }
    }

    // 3. 2-Factor Beta & ^VIX Regime card
    const ca = this.crossAsset.getTelemetry();
    const vixEl = document.getElementById('vixRegimeBadge');
    const betaValEl = document.getElementById('twoFactorBetaVal');
    const secBadgeEl = document.getElementById('sectorBetaBadge');
    const factorFootEl = document.getElementById('twoFactorFootText');
    if (vixEl && betaValEl && secBadgeEl && factorFootEl) {
      if (ca.vixLevel) {
        vixEl.textContent = `VIX ${ca.vixLevel.toFixed(1)} · ${ca.vixRegime}`;
        vixEl.className = `badge ${ca.vixRegime === 'CALM' ? 'up' : ca.vixRegime === 'NORMAL' ? 'neutral' : ca.vixRegime === 'ELEVATED' ? 'warn' : 'down'}`;
      } else {
        vixEl.textContent = 'VIX —';
        vixEl.className = 'badge neutral';
      }
      betaValEl.textContent = ca.ready ? `${this.benchSymbol} β ${ca.beta.toFixed(2)}` : 'Warming up';
      secBadgeEl.textContent = ca.hasSector ? `${this.sectorSymbol} β ${ca.sectorBeta.toFixed(2)}` : `1F (${this.benchSymbol})`;
      secBadgeEl.className = `badge ${ca.hasSector ? 'info' : 'neutral'}`;
      factorFootEl.textContent = ca.ready
        ? `2F Spread Z ${ca.spreadZ >= 0 ? '+' : ''}${ca.spreadZ.toFixed(2)}σ · Lead-Lag ${ca.leadLag.toFixed(2)}`
        : 'Accumulating aligned market + sector bars…';
    }

    // 4. Adaptive Conformal Calibration (ACI) & IndexedDB Memory card
    const conf = this.calibrator.getSummary();
    const covEl = document.getElementById('conformalCovVal');
    const dbEl = document.getElementById('dbMemoryBadge');
    const confFootEl = document.getElementById('conformalFootText');
    if (covEl && dbEl && confFootEl) {
      covEl.textContent = `${conf.empiricalCoveragePct.toFixed(0)}% cov`;
      dbEl.textContent = `DB · ${this.persistedHistory.length} calls`;
      dbEl.className = `badge ${this.persistedHistory.length > 0 ? 'info' : 'neutral'}`;
      confFootEl.textContent = `P10–90 ${conf.avgQuantileScale.toFixed(2)}× · Prob Temp ${conf.avgTemperature.toFixed(2)} (${conf.samples} scored)`;
    }

    // 5. L1 Order Book card
    this.updateOfiCardUI();

    // 6. Options Tab Near-Term Summary Strip & Options Tab Pill
    this.renderOptionsTabSummary(latestState);
    if (this.activeTab === 'options' || this.optionsSurfaceView?.surface) {
      this.renderOptionsSurface();
    }
  }

  // =========================================================================
  // ACCESSIBLE WORKSPACE TABS & CALM OPTIONS VOLATILITY SURFACE
  // =========================================================================

  bindWorkspaceTabs() {
    const tablist = document.getElementById('workspaceTablist');
    if (!tablist) return;
    const tabs = [...tablist.querySelectorAll('[role="tab"][data-tab]')];
    const panels = [...document.querySelectorAll('[role="tabpanel"][data-tab-panel]')];

    for (const tab of tabs) {
      tab.addEventListener('click', () => {
        this.setActiveTab(tab.dataset.tab, { focusTab: false });
      });
    }

    // Keyboard navigation across tabs (ArrowLeft/Right, Home, End) works natively across all browsers
    tablist.addEventListener('keydown', (e) => {
      const idx = tabs.indexOf(document.activeElement);
      if (idx < 0) return;
      let nextIdx = null;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabs.length - 1;
      if (nextIdx === null) return;
      e.preventDefault();
      this.setActiveTab(tabs[nextIdx].dataset.tab, { focusTab: true });
    });

    // Browser Find-in-Page (`hidden="until-found"`): auto-reveal matched panel's tab
    for (const panel of panels) {
      panel.addEventListener('beforematch', () => {
        const key = panel.dataset.tabPanel;
        if (key && key !== this.activeTab) {
          this.setActiveTab(key, { focusTab: false });
        }
      });
    }

    // Scroll-fade fallback for browsers without CSS scroll-driven animations
    if (typeof CSS !== 'undefined' && !CSS.supports('animation-timeline', 'scroll()') && tabs.length >= 2) {
      const first = tabs[0];
      const last = tabs[tabs.length - 1];
      if (typeof IntersectionObserver !== 'undefined') {
        const obs = new IntersectionObserver(
          (entries) => {
            for (const { target, intersectionRatio } of entries) {
              tablist.classList.toggle(target === first ? 'more-start' : 'more-end', intersectionRatio < 1);
            }
          },
          { root: tablist, threshold: 1, rootMargin: '1px' }
        );
        obs.observe(first);
        obs.observe(last);
      }
    }

    // Earnings pill shortcut in top header jumps directly to News & Events tab
    document.getElementById('earningsBadge')?.addEventListener('click', () => {
      this.setActiveTab('news');
    });

    // Refresh Options Surface button
    document.getElementById('refreshOptionsSurfaceBtn')?.addEventListener('click', () => {
      this.refreshOptionsSurface(true);
    });

    // Keep Calm Options spread capsule aligned on viewport resize
    window.addEventListener('resize', () => {
      if (this.activeTab === 'options') {
        this.optionsSurfaceView?.updateVisuals();
      }
    });
  }

  setActiveTab(tabKey, { focusTab = false } = {}) {
    const tablist = document.getElementById('workspaceTablist');
    if (!tablist) return;
    const tabs = [...tablist.querySelectorAll('[role="tab"][data-tab]')];
    const panels = [...document.querySelectorAll('[role="tabpanel"][data-tab-panel]')];
    const targetTab = tabs.find((t) => t.dataset.tab === tabKey);
    if (!targetTab) return;

    this.activeTab = tabKey;

    for (const tab of tabs) {
      const isSelected = tab === targetTab;
      tab.setAttribute('aria-selected', String(isSelected));
      tab.toggleAttribute('focusgroupstart', isSelected);
      tab.tabIndex = isSelected ? 0 : -1;
    }

    for (const panel of panels) {
      const isActive = panel.dataset.tabPanel === tabKey;
      if (isActive) {
        panel.removeAttribute('hidden');
      } else {
        panel.setAttribute('hidden', 'until-found');
      }
    }

    if (focusTab) {
      targetTab.focus();
    }
    try {
      targetTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } catch {}

    if (tabKey === 'forecast' && this.chart?.lastRenderState) {
      requestAnimationFrame(() => {
        if (this.chart?.lastRenderState) {
          this.chart.render(this.chart.lastRenderState);
        }
      });
    } else if (tabKey === 'options') {
      if (!this.optionsSurfaceRaw || this.optionsSurfaceRaw.symbol !== this.activeTicker) {
        this.refreshOptionsSurface(false);
      }
      requestAnimationFrame(() => {
        this.renderOptionsSurface();
        this.optionsSurfaceView?.updateVisuals();
      });
    }
  }

  async refreshOptionsSurface(forceRefresh = false) {
    const sym = this.activeTicker;
    const seq = ++this.optionsSurfaceSeq;
    const btn = document.getElementById('refreshOptionsSurfaceBtn');
    if (forceRefresh && btn) {
      btn.disabled = true;
    }
    if (!this.optionsSurfaceView?.surface || this.optionsSurfaceView.surface.symbol !== sym) {
      this.optionsSurfaceView?.setLoading(sym);
    }

    try {
      const raw = await fetchOptionsSurface(sym);
      if (seq !== this.optionsSurfaceSeq || sym !== this.activeTicker) return;
      this.optionsSurfaceRaw = raw;
      this.renderOptionsSurface();
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  renderOptionsSurface() {
    if (!this.optionsSurfaceView) return;
    const lastBar = this.visibleBars[this.visibleBars.length - 1];
    const firstBar = this.visibleBars[0];
    const spot = this.liveQuote?.price || lastBar?.close || this.optionsData?.spot || null;
    if (!spot) return;

    const prevClose = this.liveQuote?.previousClose || firstBar?.open || spot;
    const changePct = prevClose > 0 ? ((spot - prevClose) / prevClose) * 100 : 0;
    const realizedVolPct = this.lastState?.predStd
      ? this.lastState.predStd * Math.sqrt(252 * 78) * 100
      : 34;

    const surface = buildOptionsSurface(this.optionsSurfaceRaw, {
      symbol: this.activeTicker,
      spot,
      changePct,
      realizedVolPct,
      atmIvPct: this.optionsData?.atmIvPct ?? null,
    });
    this.optionsSurfaceView.setSurface(surface);
    this.optionsGuideView?.updatePlaybook(this.optionsData, surface);
  }

  renderOptionsTabSummary(latestState) {
    const opt = this.optionsData;
    const pill = document.getElementById('tabOptionsPill');
    const expBadge = document.getElementById('optTabExpBadge');
    const ivVal = document.getElementById('optTabIvVal');
    const vrpBadge = document.getElementById('optTabVrpBadge');
    const ivFoot = document.getElementById('optTabIvFoot');
    const gexBadge = document.getElementById('optTabGexBadge');
    const gexVal = document.getElementById('optTabGexVal');
    const gexFoot = document.getElementById('optTabGexFoot');
    const mpBadge = document.getElementById('optTabMaxPainBadge');
    const wallsVal = document.getElementById('optTabWallsVal');
    const wallsFoot = document.getElementById('optTabWallsFoot');
    const skewBadge = document.getElementById('optTabSkewBadge');
    const pcVal = document.getElementById('optTabPcVal');
    const pcFoot = document.getElementById('optTabPcFoot');

    if (opt?.available) {
      const annVol = latestState ? latestState.predStd * Math.sqrt(252 * 78) * 100 : null;
      const vrp = opt.atmIvPct != null && annVol != null ? opt.atmIvPct - annVol : opt.vrpPct;

      if (pill && opt.atmIvPct != null) {
        pill.hidden = false;
        pill.textContent = `${opt.atmIvPct.toFixed(0)}% IV`;
        pill.className = `tab-pill${opt.gexRegime === 'AMPLIFYING' ? ' is-alert' : opt.gexRegime === 'PINNING' ? ' is-up' : ''}`;
      }
      if (expBadge) {
        expBadge.textContent = opt.expDateStr || 'Nearest';
        expBadge.className = 'badge info';
      }
      if (ivVal) ivVal.textContent = opt.atmIvPct != null ? `${opt.atmIvPct.toFixed(1)}% IV` : 'Active';
      if (vrpBadge) {
        vrpBadge.textContent = vrp != null ? `VRP ${vrp >= 0 ? '+' : ''}${vrp.toFixed(1)}%` : 'VRP —';
        vrpBadge.className = `badge ${vrp != null && vrp > 5 ? 'warn' : vrp != null && vrp < -3 ? 'up' : 'neutral'}`;
      }
      if (ivFoot) {
        ivFoot.textContent = opt.expectedMovePct != null
          ? `Expected move ±$${opt.expectedMoveDollar.toFixed(2)} (±${opt.expectedMovePct.toFixed(1)}%) · ${opt.dteDays}d`
          : 'Nearest-expiry ATM straddle implied volatility';
      }

      const gexCls = opt.gexRegime === 'PINNING' ? 'up' : opt.gexRegime === 'AMPLIFYING' ? 'down' : 'neutral';
      if (gexBadge) {
        gexBadge.textContent = opt.gexRegime;
        gexBadge.className = `badge ${gexCls}`;
      }
      if (gexVal) gexVal.textContent = `${opt.netGexM >= 0 ? '+' : ''}$${opt.netGexM.toFixed(1)}M / 1%`;
      if (gexFoot) {
        gexFoot.textContent = opt.gexRegime === 'PINNING'
          ? 'Dealers net long gamma — rallies & dips tend to mean-revert'
          : opt.gexRegime === 'AMPLIFYING'
            ? 'Dealers net short gamma — directional moves can accelerate'
            : 'Balanced dealer gamma positioning near spot';
      }

      if (mpBadge) mpBadge.textContent = opt.maxPain ? `MaxPain $${opt.maxPain}` : 'MaxPain —';
      if (wallsVal) {
        const cw = opt.callWall ? `CW $${opt.callWall}` : 'CW —';
        const pw = opt.putWall ? `PW $${opt.putWall}` : 'PW —';
        wallsVal.textContent = `${pw} · ${cw}`;
      }
      if (wallsFoot) wallsFoot.textContent = `ATM strike $${opt.atmStrike} · Highest call/put OI concentrations`;

      if (skewBadge) {
        skewBadge.textContent = opt.skewPct != null ? `Skew ${opt.skewPct >= 0 ? '+' : ''}${opt.skewPct.toFixed(1)}%` : 'Skew —';
        skewBadge.className = `badge ${opt.skewPct != null && opt.skewPct > 4 ? 'warn' : 'neutral'}`;
      }
      if (pcVal) pcVal.textContent = opt.pcVolRatio != null ? `P/C ${opt.pcVolRatio.toFixed(2)}` : 'P/C —';
      if (pcFoot) {
        const volLine = (opt.totalCallVol || opt.totalPutVol)
          ? `Calls ${opt.totalCallVol.toLocaleString()} · Puts ${opt.totalPutVol.toLocaleString()}`
          : 'Put/Call volume & 25Δ wing skew';
        pcFoot.textContent = volLine;
      }
    } else {
      if (pill) pill.hidden = true;
      if (expBadge) {
        expBadge.textContent = 'Model Mode';
        expBadge.className = 'badge neutral';
      }
      if (ivVal) ivVal.textContent = 'Model Surface';
      if (vrpBadge) {
        vrpBadge.textContent = 'VRP —';
        vrpBadge.className = 'badge neutral';
      }
      if (ivFoot) ivFoot.textContent = 'Run local server.py for live Nasdaq/Yahoo options chains';
      if (gexBadge) {
        gexBadge.textContent = 'Neutral';
        gexBadge.className = 'badge neutral';
      }
      if (gexVal) gexVal.textContent = '—';
      if (mpBadge) mpBadge.textContent = 'MaxPain —';
      if (wallsVal) wallsVal.textContent = '—';
      if (skewBadge) skewBadge.textContent = 'Skew —';
      if (pcVal) pcVal.textContent = '—';
    }
    this.optionsGuideView?.updatePlaybook(opt, this.optionsSurfaceView?.surface || null);
  }

  // =========================================================================
  // CONTEXTUAL (i) HELP POPOVER (NATIVE TOP-LAYER POPOVER API)
  // =========================================================================

  bindHelpPopovers() {
    // Feature-detect native Popover API; load polyfill only for older browsers
    if (typeof HTMLElement !== 'undefined' && !Object.hasOwn(HTMLElement.prototype, 'popover')) {
      import('https://unpkg.com/@oddbird/popover-polyfill@latest/dist/popover.min.js').catch(() => {});
    }

    const pop = document.getElementById('helpPopover');
    const tagEl = document.getElementById('helpPopoverTag');
    const titleEl = document.getElementById('helpPopoverTitle');
    const whatEl = document.getElementById('helpPopoverWhat');
    const howEl = document.getElementById('helpPopoverHow');
    const readEl = document.getElementById('helpPopoverRead');
    const closeBtn = document.getElementById('helpPopoverCloseBtn');
    if (!pop) return;

    const clearExpanded = () => {
      if (this.activeHelpTrigger) {
        this.activeHelpTrigger.setAttribute('aria-expanded', 'false');
        this.activeHelpTrigger = null;
      }
    };

    const positionPopover = (trigger) => {
      const rect = trigger.getBoundingClientRect();
      const pad = 12;
      const popW = Math.min(370, window.innerWidth - pad * 2);
      const popH = Math.min(pop.offsetHeight || 260, window.innerHeight * 0.72);

      let left = rect.left + rect.width / 2 - popW / 2;
      left = Math.max(pad, Math.min(window.innerWidth - popW - pad, left));

      const spaceBelow = window.innerHeight - rect.bottom - pad;
      const spaceAbove = rect.top - pad;
      let top;
      if (spaceBelow >= popH + 8 || spaceBelow >= spaceAbove) {
        top = Math.min(window.innerHeight - popH - pad, rect.bottom + 8);
      } else {
        top = Math.max(pad, rect.top - popH - 8);
      }

      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(top)}px`;
    };

    const closePop = () => {
      if (typeof pop.hidePopover === 'function') {
        try {
          if (pop.matches(':popover-open')) pop.hidePopover();
        } catch {}
      } else {
        pop.classList.remove(':popover-open');
      }
      clearExpanded();
    };

    closeBtn?.addEventListener('click', closePop);

    pop.addEventListener('toggle', (ev) => {
      if (ev.newState === 'closed') {
        clearExpanded();
      }
    });

    // Reposition cleanly on scroll/resize while open
    const syncPos = () => {
      if (this.activeHelpTrigger && pop.matches(':popover-open')) {
        positionPopover(this.activeHelpTrigger);
      }
    };
    window.addEventListener('scroll', syncPos, { passive: true });
    window.addEventListener('resize', syncPos, { passive: true });

    document.addEventListener('click', (ev) => {
      const btn = ev.target?.closest?.('.info-btn[data-help]');
      if (!btn) return;
      ev.preventDefault();
      ev.stopPropagation();

      const isOpen = typeof pop.matches === 'function' && pop.matches(':popover-open');
      if (isOpen && this.activeHelpTrigger === btn) {
        closePop();
        return;
      }

      const key = btn.getAttribute('data-help') || '';
      let info = HELP_TOPICS[key];
      if (!info && key.startsWith('horizon_')) {
        const hKey = key.slice('horizon_'.length);
        const weights = this.weighter?.getWeightsForHorizon?.(hKey, this.volumeAdaptive, this.crossAsset.ready) || {};
        const ens = this.lastQuantForecasts?.Ensemble?.[hKey] || null;
        info = buildHorizonHelp(hKey, { weights, ens });
      }
      if (!info) return;

      if (tagEl) tagEl.textContent = info.tag || 'Guide';
      if (titleEl) titleEl.textContent = info.title || 'Prediction Help';
      if (whatEl) whatEl.textContent = info.what || '';
      if (howEl) howEl.textContent = info.how || '';
      if (readEl) readEl.textContent = info.read || '';

      clearExpanded();
      this.activeHelpTrigger = btn;
      btn.setAttribute('aria-expanded', 'true');

      if (typeof pop.showPopover === 'function') {
        if (!pop.matches(':popover-open')) pop.showPopover();
      } else {
        pop.classList.add(':popover-open');
      }
      positionPopover(btn);
    });
  }
}

window.addEventListener('DOMContentLoaded', () => {
  new StockPredictorApp();
});
