#!/usr/bin/env node
/**
 * Comprehensive Unit + End-to-End Headless Chrome Test Suite
 * for BOCPD Real-Time Intraday Stock Predictor.
 *
 * Usage:
 *   node tests/run_suite.mjs [url]
 *   (default url: http://localhost:8080/)
 */

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { BOCPDModel } from '../src/bocpd.js';
import {
  OrderFlowModel,
  EMATrendModel,
  AR1MeanReversionModel,
  OUGarchModel,
  RegimeHMMModel,
  CrossAssetModel,
  evaluateDirectionalOutcome,
  enrichModelQuantiles,
  buildEnsembleForecast,
} from '../src/models.js';
import {
  multiQuantilePinballLoss,
  brierScore,
  forecastSkillScore,
  informationRatio,
} from '../src/quantmath.js';
import { scoreHeadline, evaluateEventPulseAt, computePeadProfile } from '../src/events.js';
import {
  buildForecastPrompt,
  extractJsonObject,
  normalizeLlmForecast,
} from '../src/llm.js';

const URL = process.argv[2] || 'http://localhost:8080/';
let passed = 0;
let failed = 0;

function assert(cond, label, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${label}${detail ? ` (${detail})` : ''}`);
  } else {
    failed += 1;
    console.error(`  ✕ FAIL: ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

async function runUnitTests() {
  console.log('\n=== PART A: UNIT, CAUSALITY & MATH TESTS ===');

  // 1. DOM ID integrity check
  const html = fs.readFileSync('index.html', 'utf8');
  const appSrc = fs.readFileSync('src/app.js', 'utf8');
  const ids = [...new Set([...appSrc.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]))];
  const missingIds = ids.filter((id) => !html.includes(`id="${id}"`));
  assert(missingIds.length === 0, 'All getElementById() references exist in index.html', `${ids.length} checked`);

  // 2. Proper scoring rules (Pinball, Brier, Murphy Skill, IR, Asymmetric Loss)
  const pbPerf = multiQuantilePinballLoss(0.4, 0.4, 0.4, 0.4);
  const pbBase = 0.5 * Math.abs(0.4);
  assert(pbPerf === 0 && forecastSkillScore(pbPerf, pbBase) === 100, 'Pinball perfect oracle skill = 100%');
  assert(forecastSkillScore(0.25, 0.25) === 0, 'Brier 50/50 baseline skill = 0%');
  assert(brierScore(0.8, true) < brierScore(0.5, true), 'Brier rewards calibrated high-prob correct call');
  const irPos = informationRatio([0.1, 0.2, 0.15, 0.05, 0.18]);
  assert(irPos.ir > 0 && irPos.n === 5, 'Information Ratio positive on positive excess returns', `IR=${irPos.ir.toFixed(2)}`);

  const outOver = evaluateDirectionalOutcome(100, 100.5, 101.0);
  const outWrong = evaluateDirectionalOutcome(100, 100.5, 99.5);
  const outFlat = evaluateDirectionalOutcome(100, 100.5, 100.0);
  const outHold = evaluateDirectionalOutcome(363.11, 363.107, 363.14);
  assert(
    outOver.outcomeType === 'overshoot' &&
      outWrong.outcomeType === 'wrong' &&
      outFlat.outcomeType === 'flat' &&
      outFlat.correct === null &&
      outHold.outcomeType === 'hold' &&
      outHold.side === 'HOLD' &&
      outHold.correct === null &&
      outOver.asymLossPct < outWrong.asymLossPct,
    'Asymmetric directional outcome classification (overshoot / wrong / flat / sub-penny HOLD)'
  );

  // 3. Causal Event Pulse + Priced-In Attenuation + PEAD
  const t0 = Date.now() - 25 * 60_000;
  const ev = scoreHeadline({ title: 'ORCL Q2 EPS beats estimates, raises guidance', time: t0 }, 'ORCL', 'Oracle');
  const beforeEv = evaluateEventPulseAt(t0 - 60_000, [ev], 10);
  assert(beforeEv.intensity === 0 && beforeEv.sentiment === 0, 'Event pulse strictly causal (zero lookahead before publication)');

  const barsFlat = [
    { time: t0 - 15 * 60_000, close: 100 },
    { time: t0, close: 100 },
    { time: t0 + 15 * 60_000, close: 100.02 },
  ];
  const barsSurged = [
    { time: t0 - 15 * 60_000, close: 100 },
    { time: t0, close: 101.4 },
    { time: t0 + 15 * 60_000, close: 102.6 },
  ];
  const pulseFlat = evaluateEventPulseAt(t0 + 15 * 60_000, [ev], 0, { bars: barsFlat, barIdx: 2, recentStd: 0.002 });
  const pulseSurged = evaluateEventPulseAt(t0 + 15 * 60_000, [ev], 0, { bars: barsSurged, barIdx: 2, recentStd: 0.002 });
  assert(
    pulseSurged.pricedInRatio > 0.6 && pulseSurged.sentiment < pulseFlat.sentiment * 0.4,
    'Priced-In attenuation discounts already-realized news move',
    `flat=${pulseFlat.sentiment.toFixed(2)} vs surged=${pulseSurged.sentiment.toFixed(2)} (${Math.round(pulseSurged.pricedInRatio * 100)}% priced-in)`
  );

  const pead = computePeadProfile({
    surpriseHistory: [
      { surpriseRaw: 0.12 },
      { surpriseRaw: 0.08 },
      { surpriseRaw: 0.15 },
      { surpriseRaw: 0.10 },
    ],
  });
  assert(pead.beats === 4 && pead.peadBias > 0, 'PEAD profile computes positive bias on 4/4 beat streak', pead.label);

  // 4. All 7 Models + Ensemble fractional +1m (steps=0.2) scaling & zero NaNs
  const specs = [
    { key: '1m', steps: 0.2, label: '+1m' },
    { key: '5m', steps: 1, label: '+5m' },
    { key: '15m', steps: 3, label: '+15m' },
    { key: '30m', steps: 6, label: '+30m' },
    { key: '60m', steps: 12, label: '+60m' },
  ];
  const boc = new BOCPDModel({ hazardLambda: 36, volumeAdaptive: true });
  const flow = new OrderFlowModel();
  const ema = new EMATrendModel(6, 20);
  const ar1 = new AR1MeanReversionModel(60);
  const oug = new OUGarchModel();
  const hmm = new RegimeHMMModel();
  const xasset = new CrossAssetModel();

  const initRets = [];
  let px = 200;
  let bpx = 500;
  const bars = [];
  for (let i = 0; i < 65; i++) {
    const r = (i % 3 === 0 ? 0.0018 : -0.0009) + 0.0002 * Math.sin(i * 0.4);
    const br = (i % 3 === 0 ? 0.0011 : -0.0006);
    const prevPx = px;
    const prevBpx = bpx;
    px *= Math.exp(r);
    bpx *= Math.exp(br);
    bars.push({ time: t0 + i * 5 * 60_000, open: prevPx, high: Math.max(prevPx, px) * 1.001, low: Math.min(prevPx, px) * 0.999, close: px, volume: 100000 + (i % 5) * 20000 });
    if (i > 0 && i <= 25) initRets.push(r);
    flow.update(bars[i]);
    ema.update(px, flow.latest.relVol);
    if (i === 25) {
      boc.calibratePrior(initRets);
      oug.calibrateVariance(initRets);
    }
    if (i > 0) {
      boc.update(r, { relVol: flow.latest.relVol, orderFlow: flow.latest.pressure, eventIntensity: i === 64 ? 0.8 : 0, eventSentiment: i === 64 ? 0.5 : 0 });
      ar1.update(r);
      oug.update(px, r);
      hmm.update(r);
      xasset.update(px, bpx, r, br);
    } else {
      oug.update(px, null);
      xasset.update(px, bpx, null, null);
    }
  }
  const predStd = boc.history[boc.history.length - 1].predStd;
  const inputs = {
    BOCPD: enrichModelQuantiles(px, boc.forecast(px, specs), predStd),
    OrderFlow: enrichModelQuantiles(px, flow.forecast(px, specs, predStd), predStd),
    'OU-GARCH': enrichModelQuantiles(px, oug.forecast(px, specs), predStd),
    RegimeHMM: enrichModelQuantiles(px, hmm.forecast(px, specs), predStd),
    MarketBeta: enrichModelQuantiles(px, xasset.forecast(px, specs, predStd), predStd),
    'EMA+Vol': enrichModelQuantiles(px, ema.forecast(px, specs, 1.0, true), predStd),
    'AR(1)': enrichModelQuantiles(px, ar1.forecast(px, specs), predStd),
  };
  const ens = buildEnsembleForecast(px, inputs, specs, null, predStd);

  let anyNaN = false;
  for (const [m, fc] of [...Object.entries(inputs), ['Ensemble', ens]]) {
    for (const s of specs) {
      const it = fc[s.key];
      if (!it || !Number.isFinite(it.price) || !Number.isFinite(it.p10) || !Number.isFinite(it.p90) || !Number.isFinite(it.probUp)) {
        anyNaN = true;
        console.error('Bad forecast:', m, s.key, it);
      }
    }
  }
  assert(!anyNaN, 'All 7 base models + Ensemble produce finite P10/P50/P90 & P(UP) for +1m..+60m');
  assert(
    ens['1m'].sigmaK < ens['5m'].sigmaK &&
      ens['5m'].sigmaK < ens['15m'].sigmaK &&
      ens['15m'].sigmaK < ens['30m'].sigmaK &&
      ens['30m'].sigmaK < ens['60m'].sigmaK,
    'Ensemble predictive std grows monotonically from +1m to +60m',
    `1m=${(ens['1m'].sigmaK * 100).toFixed(3)}% < 5m=${(ens['5m'].sigmaK * 100).toFixed(3)}% < 60m=${(ens['60m'].sigmaK * 100).toFixed(3)}%`
  );

  // 5. LLM prompt builder, fenced JSON extractor & quantile sanitizer
  const { systemPrompt, userPrompt } = buildForecastPrompt({
    symbol: 'TSLA',
    companyName: 'Tesla, Inc.',
    currentPrice: 363.10,
    timestampIso: new Date().toISOString(),
    recentBars: bars.slice(-5),
    quantForecasts: { Ensemble: ens, BOCPD: inputs.BOCPD },
  });
  assert(
    systemPrompt.includes('PRICED IN') && userPrompt.includes('TSLA') && userPrompt.includes('horizons'),
    'LLM prompt includes priced-in instructions, bars, and JSON schema'
  );
  const parsedFence = extractJsonObject('```json\n{"bias":"LONG","confidence":0.72,"pricedInAssessment":"Low","contrarianVsQuant":true,"summary":"Test thesis","horizons":{"1m":{"p10":362.5,"p50":363.4,"p90":364.1,"probUp":0.62},"5m":{"p10":361.5,"p50":364.0,"p90":366.0,"probUp":0.65},"15m":{"p10":360,"p50":365,"p90":370,"probUp":0.68},"30m":{"p10":359,"p50":366,"p90":372,"probUp":0.70},"60m":{"p10":358,"p50":368,"p90":376,"probUp":0.71}}}\n```');
  const normLlm = normalizeLlmForecast(parsedFence, 363.10, specs);
  assert(
    normLlm.bias === 'LONG' &&
      normLlm.contrarianVsQuant === true &&
      normLlm.forecastMap['15m'].p10 <= normLlm.forecastMap['15m'].p50 &&
      normLlm.forecastMap['15m'].p50 <= normLlm.forecastMap['15m'].p90,
    'LLM fenced JSON parser & quantile normalizer produce valid bounded forecasts'
  );
}

async function runBrowserTests() {
  console.log(`\n=== PART B: END-TO-END HEADLESS CHROME SUITE (${URL}) ===`);
  const PORT = 9261;
  const chrome = spawn(
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    [
      '--headless=new',
      `--remote-debugging-port=${PORT}`,
      '--window-size=1440,1000',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      `--user-data-dir=/tmp/chrome-suite-${Date.now()}`,
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    let wsUrl = null;
    for (let i = 0; i < 40; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        wsUrl = list.find((t) => t.type === 'page')?.webSocketDebuggerUrl;
        if (wsUrl) break;
      } catch {}
      await sleep(200);
    }
    if (!wsUrl) throw new Error('Chrome CDP failed to start');

    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res);
      ws.addEventListener('error', rej);
    });

    let id = 1;
    const pending = new Map();
    const exceptions = [];
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        const { resolve, reject } = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) reject(new Error(m.error.message));
        else resolve(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        exceptions.push(m.params.exceptionDetails);
      }
    });
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const cur = id++;
        pending.set(cur, { resolve, reject });
        ws.send(JSON.stringify({ id: cur, method, params }));
      });
    const ev = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
      return r.result.value;
    };

    const waitReady = async (expectedTicker = null) => {
      for (let i = 0; i < 40; i++) {
        const st = await ev(`({
          rows: document.querySelectorAll('#scorecardBody tr').length,
          loading: !document.getElementById('chartLoadingOverlay')?.hidden,
          ticker: document.getElementById('activeTickerLabel')?.textContent,
        })`);
        if (st.rows > 0 && !st.loading && (!expectedTicker || st.ticker === expectedTicker)) {
          return true;
        }
        await sleep(300);
      }
      return false;
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url: URL });
    const loaded = await waitReady('TSLA');
    assert(loaded, 'Initial dashboard loads TSLA completely');

    // 1. Live feed & no NaNs
    const init = await ev(`({
      source: document.getElementById('sourceBadge')?.textContent?.trim(),
      hasNaN: document.body.textContent.includes('NaN'),
      horizonPills: [...document.querySelectorAll('#errorHorizonPills button')].map(b => b.textContent),
      ledgerPills: [...document.querySelectorAll('#ledgerHorizonPills button')].map(b => b.textContent),
      scorecardCols: document.querySelectorAll('#scorecardBody tr:first-child td').length,
      skillVal: document.getElementById('skillScoreVal')?.textContent,
      idioIr: document.getElementById('idioIrVal')?.textContent,
      contrarianFoot: document.getElementById('contrarianFootText')?.textContent,
      topbarH: Math.round(document.querySelector('.topbar').getBoundingClientRect().height),
    })`);
    assert(init.source.includes('Yahoo Finance'), 'Live Yahoo Finance feed active', init.source);
    assert(!init.hasNaN, 'Zero NaN values anywhere in DOM');
    assert(
      JSON.stringify(init.horizonPills) === JSON.stringify(['+1m', '+5m', '+15m', '+30m', '+60m']) &&
        !init.ledgerPills.includes('EOD'),
      'Horizons are +1m, +5m, +15m, +30m, +60m (no EOD)'
    );
    assert(init.scorecardCols === 11, 'Scorecard has 11 columns including Skill', `Skill=${init.skillVal}, ${init.idioIr}`);
    assert(init.topbarH <= 90, 'Compact single-row header with dropdown stock picker', `${init.topbarH}px`);

    // 2. Verify +1m Ledger rows occur EVERY MINUTE (not every 5 minutes!)
    const oneMinCheck = await ev(`(() => {
      document.querySelector('#ledgerHorizonPills [data-ledger-horizon="1m"]').click();
      const rows = [...document.querySelectorAll('#ledgerBody tr')];
      const times = rows.slice(0, 8).map(r => r.querySelector('.time-range')?.textContent?.trim());
      return { count: rows.length, times };
    })()`);
    const parseMin = (s) => {
      const m = (s || '').match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
      if (!m) return null;
      let h = Number(m[1]) % 12;
      if (m[3].toUpperCase() === 'PM') h += 12;
      return h * 60 + Number(m[2]);
    };
    const starts = oneMinCheck.times.map((t) => parseMin((t || '').split('→')[0]));
    const diffs = [];
    for (let i = 1; i < starts.length; i++) {
      if (starts[i - 1] !== null && starts[i] !== null) diffs.push(starts[i - 1] - starts[i]);
    }
    const oneMinGaps = diffs.filter((d) => d === 1).length;
    assert(
      oneMinGaps >= 4,
      '+1m Live Prediction Ledger records consecutive 1-minute intervals (not 5m)',
      `sample: ${oneMinCheck.times.slice(0, 5).join(' | ')}`
    );

    // 2b. Verify zero misleading Entry == Predicted LONG/SHORT rows in Ledger
    const noEqualDirMismatch = await ev(`(() => {
      const rows = [...document.querySelectorAll('#ledgerBody tr')];
      const bad = [];
      for (const r of rows) {
        const tds = r.querySelectorAll('td');
        if (tds.length < 4) continue;
        const entry = tds[2].textContent.trim();
        const predCell = tds[3].textContent.trim();
        const predPrice = predCell.split(/\\s+/)[0];
        if (entry === predPrice && (predCell.includes('LONG') || predCell.includes('SHORT'))) {
          bad.push(entry + ' vs ' + predCell);
        }
      }
      return bad;
    })()`);
    assert(
      noEqualDirMismatch.length === 0,
      'Sub-penny predictions (Entry == Predicted) show HOLD instead of LONG/SHORT',
      noEqualDirMismatch.length ? noEqualDirMismatch.join(', ') : 'all rows consistent'
    );

    // 3. Verify Ledger Model Filter across all models
    const modelCheck = await ev(`(() => {
      const sel = document.getElementById('ledgerModelSelect');
      const results = {};
      for (const m of ['Ensemble', 'BOCPD', 'OrderFlow', 'OU-GARCH', 'RegimeHMM', 'MarketBeta', 'EMA+Vol', 'AR(1)', 'all']) {
        sel.value = m;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        results[m] = document.querySelectorAll('#ledgerBody tr').length;
      }
      sel.value = 'Ensemble';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return results;
    })()`);
    assert(
      Object.values(modelCheck).every((c) => c >= 5),
      'Ledger model filter renders rows for every model + All Models',
      `BOCPD=${modelCheck.BOCPD}, all=${modelCheck.all}`
    );

    // 4. Add ORCL via form -> verify Today's Earnings, PEAD, Dividends, Scoped Stat-Arb, and Remove
    await ev(`(() => {
      document.getElementById('tickerInput').value = 'ORCL';
      document.getElementById('addTickerForm').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    })()`);
    await waitReady('ORCL');
    // Wait briefly for ORCL Stat-Arb scan
    for (let i = 0; i < 20; i++) {
      const done = await ev(`document.querySelectorAll('#statArbBody .pair-title').length`);
      if (done >= 4) break;
      await sleep(250);
    }
    const orcl = await ev(`({
      earningsHeader: document.getElementById('earningsBadge')?.textContent,
      earnCard: document.querySelector('#corpActionsStrip .corp-card')?.textContent?.replace(/\\s+/g, ' ').trim(),
      statArbHeading: document.getElementById('statArbHeading')?.textContent,
      statArbPairs: [...document.querySelectorAll('#statArbBody .pair-title')].map(e => e.textContent),
    })`);
    assert(
      /^Earnings:\s+(TODAY|[A-Z][a-z]{2}\s+\d+)/.test(orcl.earningsHeader),
      'ORCL displays live upcoming earnings date',
      orcl.earningsHeader
    );
    assert(orcl.earnCard.includes('PEAD'), 'ORCL Earnings card includes 4-quarter PEAD streak');
    assert(
      orcl.statArbHeading.includes('ORCL') &&
        orcl.statArbPairs.length >= 4 &&
        orcl.statArbPairs.every((p) => p.startsWith('ORCL /')),
      'Stat-Arb scanner scoped exclusively to active stock ORCL',
      orcl.statArbPairs.join(', ')
    );

    // 5. Catalyst Simulator (+ Inject Event & Clear Sim)
    await ev(`(() => {
      document.getElementById('eventTitleInput').value = 'ORCL announces $15B AI cloud contract';
      document.getElementById('eventCategorySelect').value = 'M&A/DEAL';
      document.getElementById('eventSentimentSelect').value = '0.85';
      document.getElementById('addEventForm').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    })()`);
    await sleep(900);
    const simOn = await ev(`({
      clearHidden: document.getElementById('clearSimEventsBtn')?.hidden,
      firstRow: document.querySelector('#eventsFeedList .event-title-link')?.textContent,
    })`);
    await ev(`document.getElementById('clearSimEventsBtn').click()`);
    await sleep(900);
    const simOff = await ev(`document.getElementById('clearSimEventsBtn')?.hidden`);
    assert(
      simOn.clearHidden === false && simOn.firstRow.includes('$15B AI cloud') && simOff === true,
      'Catalyst simulator injects event, updates feed, and Clear Sim reverts cleanly'
    );

    // 6. Live Poll 1-minute countdown & Refresh Now (must stay Live Yahoo, never SIM)
    await ev(`document.getElementById('playBtn').click()`);
    await sleep(300);
    const cd1 = await ev(`document.getElementById('nextEstimateCountdown')?.textContent`);
    await sleep(1400);
    const cd2 = await ev(`document.getElementById('nextEstimateCountdown')?.textContent`);
    await ev(`document.getElementById('stepBtn').click()`);
    await sleep(2500);
    const afterRefresh = await ev(`({
      status: document.getElementById('statusText')?.textContent,
      source: document.getElementById('sourceBadge')?.textContent?.trim(),
    })`);
    await ev(`document.getElementById('playBtn').click()`); // pause
    assert(
      /^Next est 0[01]:\d{2}$/.test(cd1) && cd1 !== cd2,
      '1-minute Live Poll countdown ticks down smoothly',
      `${cd1} → ${cd2}`
    );
    assert(
      afterRefresh.source.includes('Yahoo Finance') && afterRefresh.status.includes('updated'),
      'Refresh Now updates cleanly and preserves live Yahoo feed (never overwrites with SIM)',
      afterRefresh.status
    );

    // 7. Remove ORCL via dropdown remove button
    await ev(`document.getElementById('removeTickerBtn').click()`);
    await waitReady();
    const afterRem = await ev(`({
      active: document.getElementById('activeTickerLabel')?.textContent,
      opts: [...document.getElementById('tickerSelect').options].map(o => o.value),
    })`);
    assert(
      afterRem.active !== 'ORCL' && !afterRem.opts.includes('ORCL'),
      'Remove stock button removes ORCL and switches cleanly',
      `now active: ${afterRem.active}`
    );

    // 8. Replay mode sanity check
    await ev(`(() => {
      const m = document.getElementById('modeSelect');
      m.value = 'replay';
      m.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitReady();
    const beforeStep = await ev(`document.getElementById('statusText')?.textContent`);
    await ev(`document.getElementById('stepBtn').click()`);
    await sleep(400);
    const afterStep = await ev(`document.getElementById('statusText')?.textContent`);
    assert(
      beforeStep.includes('queued') && afterStep.includes('bars left'),
      'Replay mode steps causally through queued historical bars',
      `${beforeStep} → ${afterStep}`
    );

    // 9. On-Demand LLM Setup modal, browser-only localStorage persistence across reload, and mocked on-demand call
    const llmSetupRes = await ev(`(() => {
      document.getElementById('llmSetupBtn').click();
      const dlgOpen = document.getElementById('llmSetupDialog')?.open;
      const prov = document.getElementById('llmProviderSelect');
      prov.value = 'openai';
      prov.dispatchEvent(new Event('change', { bubbles: true }));
      const autoModel = document.getElementById('llmModelInput').value;
      document.getElementById('llmApiKeyInput').value = 'sk-test-local-only-key';
      document.getElementById('llmSetupForm').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      const saved = JSON.parse(localStorage.getItem('bocpd_llm_config_v1') || '{}');
      return {
        dlgOpen,
        autoModel,
        dlgClosedAfterSave: !document.getElementById('llmSetupDialog')?.open,
        badge: document.getElementById('llmConfigBadge')?.textContent,
        dotReady: document.getElementById('llmSetupDot')?.classList.contains('ready'),
        savedProvider: saved.provider,
        savedKey: saved.apiKey,
      };
    })()`);
    assert(
      llmSetupRes.dlgOpen &&
        llmSetupRes.dlgClosedAfterSave &&
        llmSetupRes.dotReady &&
        llmSetupRes.savedProvider === 'openai' &&
        llmSetupRes.savedKey === 'sk-test-local-only-key',
      'LLM setup modal saves provider, model, and API key strictly in browser localStorage',
      llmSetupRes.badge
    );

    // Reload page and confirm LLM config persisted without re-entering!
    await send('Page.navigate', { url: URL });
    await waitReady();
    const afterReloadLlm = await ev(`({
      badge: document.getElementById('llmConfigBadge')?.textContent,
      dotReady: document.getElementById('llmSetupDot')?.classList.contains('ready'),
    })`);
    assert(
      afterReloadLlm.dotReady && afterReloadLlm.badge.includes('OpenAI'),
      'LLM setup persists in localStorage across page reloads',
      afterReloadLlm.badge
    );

    // Mock fetch to OpenAI chat/completions in-page and click Ask LLM to verify full on-demand UI + Ledger flow
    const llmRunRes = await ev(`(async () => {
      const origFetch = window.fetch;
      window.fetch = async (url, opts) => {
        if (String(url).includes('api.openai.com/v1/chat/completions')) {
          const p = parseFloat((document.getElementById('currentPrice')?.textContent || '200').replace(/[^0-9.]/g, '')) || 200;
          const mockJson = {
            bias: 'LONG',
            confidence: 0.76,
            pricedInAssessment: 'Low',
            contrarianVsQuant: true,
            summary: 'Mocked LLM bullish catalyst thesis for verification.',
            catalysts: [{ name: 'Volume Breakout', impact: 'Bullish', pricedIn: 'Low' }],
            rationale: ['Strong buying pressure above VWAP', 'Positive PEAD drift'],
            risks: ['Macro reversal in QQQ'],
            horizons: {
              '1m':  { p10: p * 0.999, p50: p * 1.001, p90: p * 1.002, probUp: 0.62 },
              '5m':  { p10: p * 0.998, p50: p * 1.002, p90: p * 1.005, probUp: 0.65 },
              '15m': { p10: p * 0.996, p50: p * 1.004, p90: p * 1.009, probUp: 0.68 },
              '30m': { p10: p * 0.994, p50: p * 1.006, p90: p * 1.013, probUp: 0.70 },
              '60m': { p10: p * 0.992, p50: p * 1.009, p90: p * 1.018, probUp: 0.72 },
            },
          };
          return new Response(JSON.stringify({
            choices: [{ message: { content: JSON.stringify(mockJson) } }],
            usage: { prompt_tokens: 820, completion_tokens: 210 },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return origFetch(url, opts);
      };
      try {
        document.getElementById('llmRunBtn').click();
        for (let i = 0; i < 30; i++) {
          if (document.querySelector('#llmResultBody .llm-thesis')) break;
          await new Promise(r => setTimeout(r, 100));
        }
        const sel = document.getElementById('ledgerModelSelect');
        sel.value = 'LLM';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return {
          thesis: document.querySelector('#llmResultBody .llm-thesis')?.textContent,
          horizonCards: document.querySelectorAll('#llmResultBody .llm-h-card').length,
          contrarianShown: document.querySelector('#llmResultBody .contrarian-tag')?.textContent,
          llmLedgerRows: document.querySelectorAll('#ledgerBody tr').length,
        };
      } finally {
        window.fetch = origFetch;
      }
    })()`);
    assert(
      llmRunRes.thesis?.includes('Mocked LLM bullish') &&
        llmRunRes.horizonCards === 5 &&
        llmRunRes.llmLedgerRows === 5,
      'On-demand LLM forecast renders P10/P50/P90 cards, rationale, and logs 5 calls into Ledger',
      `cards=${llmRunRes.horizonCards}, ledger=${llmRunRes.llmLedgerRows}, ${llmRunRes.contrarianShown || ''}`
    );

    // Clear Saved Key removes key from localStorage cleanly
    const afterClearKey = await ev(`(() => {
      document.getElementById('llmSetupBtn').click();
      document.getElementById('llmClearKeyBtn').click();
      document.getElementById('llmCloseDialogBtn').click();
      const saved = JSON.parse(localStorage.getItem('bocpd_llm_config_v1') || '{}');
      return { savedKey: saved.apiKey, badge: document.getElementById('llmConfigBadge')?.textContent };
    })()`);
    assert(
      afterClearKey.savedKey === '' && afterClearKey.badge === 'LLM Not Configured',
      'Clear Saved Key wipes API key from browser localStorage cleanly'
    );

    assert(exceptions.length === 0, 'Zero uncaught JavaScript exceptions across full suite');
    ws.close();
  } finally {
    chrome.kill('SIGTERM');
  }
}

await runUnitTests();
await runBrowserTests();

console.log(`\n=== SUITE SUMMARY: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
