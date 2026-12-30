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
import {
  TimeOfDayProfile,
  extractMicrostructure1m,
  AdaptiveConformalCalibrator,
} from '../src/calibration.js';
import { analyzeOptionsChain, bsGreeks } from '../src/options.js';
import { buildOptionsSurface, evaluateSelection } from '../src/options_surface.js';
import { OPTIONS_FIELD_GUIDE, buildPickerPlaybook } from '../src/options_guide.js';
import { LiveOrderBookClient } from '../src/orderbook.js';
import { HELP_TOPICS, buildHorizonHelp } from '../src/help.js';
import { TradingBotStackEngine, BotStackModel } from '../src/botstack.js';
import { PullbackBXEngine } from '../src/pullback.js';

const UNIT_ONLY = process.argv.includes('--unit-only');
const URL = process.argv.find((a, idx) => idx >= 2 && !a.startsWith('--')) || 'http://localhost:8080/';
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

  // 6. Time-of-Day Seasonality Profile (strictly causal across prior days + session phases)
  const todProf = new TimeOfDayProfile();
  // Day 1 at 09:35 ET (14:35 UTC in winter) with 500k vol
  const d1Open = Date.UTC(2026, 11, 14, 14, 35, 0);
  const d2Open = Date.UTC(2026, 11, 15, 14, 35, 0);
  const d2Mid = Date.UTC(2026, 11, 15, 17, 30, 0); // 12:30 ET
  todProf.update({ time: d1Open, volume: 500000 }, 0.004);
  const openRes = todProf.update({ time: d2Open, volume: 1000000 }, 0.008);
  const midRes = todProf.update({ time: d2Mid, volume: 100000 }, 0.001);
  assert(
    openRes.phase === 'OPEN' &&
      Math.abs(openRes.relVolTod - 2.0) < 0.05 &&
      midRes.phase === 'MIDDAY' &&
      openRes.momentumMult > midRes.momentumMult &&
      midRes.reversionMult > openRes.reversionMult,
    'TOD Profile normalizes volume vs prior days and distinguishes OPEN vs MIDDAY regimes',
    `OPEN relVol=${openRes.relVolTod.toFixed(2)}x, MIDDAY revMult=${midRes.reversionMult}`
  );

  // 7. Strictly Causal 1-Minute Microstructure Extractor (ignores future 1m bars!)
  const m1Bars = [];
  let mPx = 100;
  for (let i = 0; i < 20; i++) {
    const prev = mPx;
    mPx *= 1 + (i < 15 ? 0.0005 : -0.05); // huge crash AFTER i=14!
    m1Bars.push({
      time: t0 + i * 60_000,
      open: prev,
      high: Math.max(prev, mPx) * 1.0003,
      low: Math.min(prev, mPx) * 0.9997,
      close: mPx,
      volume: 10000 + i * 1000,
    });
  }
  const m1BeforeCrash = extractMicrostructure1m(m1Bars, t0 + 14 * 60_000);
  assert(
    m1BeforeCrash.ready && m1BeforeCrash.microFlow > 0.2 && m1BeforeCrash.vwapSlopePct > 0,
    '1m Microstructure is strictly causal (zero lookahead into future bars)',
    `microFlow=${(m1BeforeCrash.microFlow * 100).toFixed(0)}%, vwapSlope=+${m1BeforeCrash.vwapSlopePct.toFixed(3)}%`
  );

  // 8. Adaptive Conformal Calibrator (widens P10-P90 on miscoverage + persists state)
  const cal = new AdaptiveConformalCalibrator(['15m']);
  for (let i = 0; i < 12; i++) {
    cal.observe('15m', { originPrice: 100, actualPrice: 103, p10Price: 99, p90Price: 101, probUp: 0.90 });
  }
  const calWide = cal.getSummary();
  const calClone = new AdaptiveConformalCalibrator(['15m']);
  calClone.importState(cal.exportState());
  assert(
    calWide.avgQuantileScale > 1.15 && Math.abs(calClone.getSummary().avgQuantileScale - calWide.avgQuantileScale) < 1e-6,
    'Adaptive Conformal Inference widens intervals on miscoverage & round-trips state',
    `scale=${calWide.avgQuantileScale.toFixed(2)}x`
  );

  // 9. Options Chain IV, Expected Move, Max Pain & Dealer GEX Analyzer
  const mockChain = {
    available: true,
    symbol: 'TSLA',
    spot: 360,
    expirationDate: Math.floor(Date.now() / 1000) + 4 * 86400,
    calls: [
      { strike: 350, bid: 13.5, ask: 14.0, vol: 4000, oi: 12000, iv: 0.54 },
      { strike: 360, bid: 8.2, ask: 8.6, vol: 9000, oi: 25000, iv: 0.52 },
      { strike: 375, bid: 3.0, ask: 3.2, vol: 6000, oi: 30000, iv: 0.50 },
    ],
    puts: [
      { strike: 345, bid: 2.8, ask: 3.0, vol: 3000, oi: 8000, iv: 0.59 },
      { strike: 360, bid: 7.9, ask: 8.3, vol: 5000, oi: 7000, iv: 0.53 },
      { strike: 370, bid: 13.0, ask: 13.4, vol: 1000, oi: 2000, iv: 0.51 },
    ],
  };
  const optAn = analyzeOptionsChain(mockChain, 360, 40);
  assert(
    optAn.available &&
      optAn.atmIvPct > 50 &&
      optAn.gexRegime === 'PINNING' &&
      optAn.netGexM > 0 &&
      optAn.callWall === 375 &&
      optAn.expectedMovePct > 3,
    'Options analyzer computes ATM IV, straddle Expected Move, Call Wall & Positive GEX pinning',
    `IV=${optAn.atmIvPct.toFixed(1)}%, GEX=+${optAn.netGexM.toFixed(1)}M (${optAn.gexRegime}), Move=±${optAn.expectedMovePct.toFixed(1)}%`
  );
  const guideComplete =
    OPTIONS_FIELD_GUIDE.length === 20 &&
    OPTIONS_FIELD_GUIDE.every(
      (c, i) =>
        c.num === String(i + 1).padStart(2, '0') &&
        c.title &&
        c.pick &&
        c.takeaway &&
        c.read.length >= 2 &&
        c.matters.length >= 3
    );
  const guidePlaybook = buildPickerPlaybook(optAn, null);
  assert(
    guideComplete &&
      guidePlaybook.cards.length === 5 &&
      guidePlaybook.cards.some((c) => c.label === 'Premium Bias' && c.action.includes('selling')) &&
      guidePlaybook.cards.some((c) => c.label === 'Dealer Gamma' && c.action.includes('Range')) &&
      guidePlaybook.cards.some((c) => c.label === 'Skew / Wing Pricing' && c.action.includes('Puts rich')),
    'Options Field Guide defines all 20 concepts & picker playbook responds to VRP, GEX and skew',
    `${OPTIONS_FIELD_GUIDE.length} concepts · ${guidePlaybook.cards.length} live picker cards`
  );

  // 10. 2-Factor Market + Sector Beta + VIX Regime Model
  const ca2f = new CrossAssetModel();
  let sp2 = 100, mp2 = 100, sec2 = 100;
  for (let i = 0; i < 40; i++) {
    const mr = 0.002 * Math.sin(i * 0.5);
    const sr = 0.003 * Math.cos(i * 0.7);
    const rr = 1.2 * mr + 0.8 * sr + 0.0001 * (i % 2 ? 1 : -1);
    mp2 *= Math.exp(mr);
    sec2 *= Math.exp(sr);
    sp2 *= Math.exp(rr);
    ca2f.update(sp2, mp2, i > 0 ? rr : null, i > 0 ? mr : null, sec2, i > 0 ? sr : null, 29.5, 0.02);
  }
  const ca2Tel = ca2f.getTelemetry();
  assert(
    ca2Tel.ready && ca2Tel.hasSector && ca2Tel.beta > 0.8 && ca2Tel.sectorBeta > 0.4 && ca2Tel.vixRegime === 'ELEVATED',
    '2-Factor CrossAssetModel estimates Market + Sector betas and ^VIX regime',
    `mktβ=${ca2Tel.beta.toFixed(2)}, secβ=${ca2Tel.sectorBeta.toFixed(2)}, VIX=${ca2Tel.vixLevel} (${ca2Tel.vixRegime})`
  );

  // 11. Live Level-1 Order Book OFI Client (Quote Imbalance + Lee-Ready Trade OFI)
  const ob = new LiveOrderBookClient();
  ob.ingestQuote({ bid: 360.00, ask: 360.10, bidSize: 900, askSize: 100 });
  ob.ingestTrade({ price: 360.10, size: 500 });
  ob.ingestTrade({ price: 360.10, size: 300 });
  const obSnap = ob.getSnapshot();
  assert(
    obSnap.ofi > 0.4 && obSnap.spreadBps > 2 && obSnap.spreadBps < 3.5,
    'Live L1 OrderBookClient computes positive OFI & bid-ask spread in bps',
    `OFI=+${(obSnap.ofi * 100).toFixed(0)}%, spread=${obSnap.spreadBps.toFixed(2)}bps`
  );

  // 12. LLM Prompt includes Self-Calibration Track Record, Options GEX & Debate notes
  const { userPrompt: richPrompt } = buildForecastPrompt({
    symbol: 'TSLA',
    companyName: 'Tesla, Inc.',
    currentPrice: 360,
    timestampIso: new Date().toISOString(),
    recentBars: bars.slice(-5),
    options: optAn,
    tod: openRes,
    micro1m: m1BeforeCrash,
    conformal: calWide,
    llmTrackRecord: { total: 4, hits: 2, hitRatePct: 50, meanEdgePct: -0.05, calibrationBiasPct: 18.5, recent: [] },
    debateNotes: { bullCase: 'Strong breakout', bearCase: 'Overbought VWAP', keyCheck: 'Check 1m flow' },
  });
  assert(
    richPrompt.includes('Options Chain') &&
      richPrompt.includes('SELF-CALIBRATION') &&
      richPrompt.includes('OVERCONFIDENT') &&
      richPrompt.includes('BULL vs. BEAR DEBATE'),
    'Enriched LLM prompt embeds Options GEX, Self-Calibration feedback & Bull-vs-Bear Debate'
  );

  // 13. Contextual (i) Help coverage: every data-help key in index.html maps to HELP_TOPICS + horizon helper
  const htmlSrc = fs.readFileSync(new globalThis.URL('../index.html', import.meta.url), 'utf8');
  const helpKeys = [...new Set([...htmlSrc.matchAll(/data-help="([^"]+)"/g)].map((m) => m[1]))];
  const missingHelp = helpKeys.filter((k) => !HELP_TOPICS[k]);
  const hHelp = buildHorizonHelp('15m', { weights: { BOCPD: 0.3, OrderFlow: 0.25 }, ens: ens['15m'] });
  assert(
    helpKeys.length >= 30 &&
      missingHelp.length === 0 &&
      hHelp.title.includes('+15 Minute') &&
      hHelp.how.includes('BOCPD'),
    'Every data-help topic in index.html & all 5 horizon explanations are defined',
    `${helpKeys.length} static topics + 9 models + 5 horizons`
  );

  // 14. 7-Indicator Trading Bot Stack: all 7 rules, causality, backtest & BotStackModel
  // Build a synthetic sequence: 30 bars tight sideways chop -> 50 bars strong uptrend -> 25 bars breakdown
  const botEngine = new TradingBotStackEngine();
  const botModel = new BotStackModel();
  const synthBars = [];
  let pBot = 100;
  for (let i = 0; i < 105; i++) {
    const prevP = pBot;
    if (i < 30) {
      // Tight sideways chop around $100
      pBot = 100 + Math.sin(i * 1.4) * 0.12;
    } else if (i < 80) {
      // Expanding strong uptrend
      pBot = prevP * 1.0055;
    } else {
      // Sharp reversal below Donchian 20 low
      pBot = prevP * 0.991;
    }
    const spread = i < 30 ? 0.08 : i < 80 ? pBot * 0.004 : pBot * 0.005;
    const bar = {
      time: t0 + i * 5 * 60_000,
      open: prevP,
      high: Math.max(prevP, pBot) + spread,
      low: Math.min(prevP, pBot) - spread,
      close: pBot,
      volume: 100000,
    };
    synthBars.push(bar);
    botEngine.update(bar, 10_000);
    botModel.update(bar, 10_000);
  }

  const chopSnap = botEngine.history[29];
  const trendSnap = botEngine.history[65];
  const breakSnap = botEngine.history[96];

  // Causality check: truncating future bars yields identical snapshot at index 65
  const causalEngine = new TradingBotStackEngine();
  for (let i = 0; i <= 65; i++) causalEngine.update(synthBars[i], 10_000);
  const causalSnap65 = causalEngine.latest;
  assert(
    Math.abs(causalSnap65.md - trendSnap.md) < 1e-12 &&
      Math.abs(causalSnap65.adx - trendSnap.adx) < 1e-12 &&
      Math.abs(causalSnap65.rsi - trendSnap.rsi) < 1e-12 &&
      Math.abs(causalSnap65.bbw - trendSnap.bbw) < 1e-12 &&
      causalSnap65.donchianLow === trendSnap.donchianLow,
    '7-Indicator Bot Stack is strictly causal (zero lookahead into future bars)'
  );

  // Verify McGinley Dynamic, ATR stop/size, ADX > 25, Supertrend, RSI > 50, BBW expanding on strong trend
  const expectedQty = (10_000 * 0.01) / (1.5 * trendSnap.atr);
  assert(
    trendSnap.longOK &&
      !trendSnap.shortOK &&
      trendSnap.adx > 25 &&
      trendSnap.trendOK &&
      trendSnap.confirmLong &&
      trendSnap.stDir < 0 &&
      trendSnap.rsi > 70 &&
      trendSnap.momLong &&
      trendSnap.volOK &&
      trendSnap.enterLong &&
      Math.abs(trendSnap.posQty - expectedQty) < 1e-6 &&
      Math.abs(trendSnap.stopLong - (trendSnap.close - 1.5 * trendSnap.atr)) < 1e-6,
    'All 7 indicator rules fire cleanly on strong expanding uptrend (holding through RSI > 70)',
    `MD=$${trendSnap.md.toFixed(2)}, ADX=${trendSnap.adx.toFixed(1)}, RSI=${trendSnap.rsi.toFixed(1)}, ATR=$${trendSnap.atr.toFixed(2)}`
  );

  // Verify chop blocks trades (ADX <= 25 or flat baseline) and breakdown triggers Donchian exitLong
  assert(
    !chopSnap.enterLong && !chopSnap.enterShort && breakSnap.exitLong,
    'Chop filter blocks entries in sideways range & Donchian(20) [1] triggers exitLong on breakdown',
    `chop ADX=${chopSnap.adx.toFixed(1)}, break close=$${breakSnap.close.toFixed(2)} < donchLow=$${breakSnap.donchianLow.toFixed(2)}`
  );

  // Verify backtest & ablation suite produce finite results and BotStackModel integrates cleanly
  const ablation = botEngine.runAblationSuite(10_000);
  const bsFc = enrichModelQuantiles(pBot, botModel.forecast(pBot, specs, predStd), predStd);
  const bsFinite = specs.every((s) => Number.isFinite(bsFc[s.key]?.price) && Number.isFinite(bsFc[s.key]?.p10) && Number.isFinite(bsFc[s.key]?.p90));
  assert(
    ablation.full.tradeCount >= 1 &&
      Number.isFinite(ablation.full.maxDrawdownPct) &&
      Number.isFinite(ablation.emaBaseline.netReturnPct) &&
      bsFinite,
    'Causal Bot Stack backtest, 5-variant ablation suite & BotStackModel multi-horizon forecasts succeed',
    `stack trades=${ablation.full.tradeCount}, netRet=${ablation.full.netReturnPct.toFixed(2)}%, PF=${ablation.full.profitFactor === Infinity ? '∞' : ablation.full.profitFactor?.toFixed(2) ?? '—'}`
  );

  // Verify LLM prompt includes 7-Indicator Bot Stack telemetry when passed
  const { userPrompt: botPrompt } = buildForecastPrompt({
    symbol: 'TSLA',
    companyName: 'Tesla, Inc.',
    currentPrice: trendSnap.close,
    timestampIso: new Date().toISOString(),
    recentBars: synthBars.slice(60, 66),
    botStack: trendSnap,
  });
  assert(
    botPrompt.includes('7-Indicator Bot Stack') &&
      botPrompt.includes('McGinley(14)') &&
      botPrompt.includes('Supertrend(10,3)') &&
      botPrompt.includes('Donchian(20)'),
    'LLM prompt embeds 7-Indicator Bot Stack telemetry'
  );

  // 15. Pullback vs. Falling Knife (BX + Market Structure): causality, HTF BX, all 5 Decision Matrix states & backtest
  const pbEngine = new PullbackBXEngine('5m_15m');
  const pbBars = [];
  const pbStart = Math.floor(t0 / (15 * 60_000)) * (15 * 60_000);
  let pPb = 100;
  for (let i = 0; i < 210; i++) {
    const prevP = pPb;
    if (i < 54) {
      // Base / soft downtrend so 15m RSI & its 14-SMA anchor low (~30-40)
      pPb = prevP * (i % 3 === 0 ? 1.001 : 0.9985);
    } else if (i < 76) {
      // Fresh bull breakout into green band -> 15m RSI rises to ~75 while 14-SMA lags at ~48 -> DON'T CHASE
      pPb = prevP * (i % 5 === 0 ? 0.9992 : 1.0028);
    } else if (i < 81) {
      // Clean pullback to the green middle line while 15m BX stays strongly GREEN -> CONDITIONS_MET!
      pPb = prevP * 0.9972;
    } else if (i < 105) {
      // Digestion inside green band -> HOLD_PLAN (even if BX softens)
      pPb = prevP * (i % 2 === 0 ? 1.0004 : 0.9997);
    } else if (i < 122) {
      // Rally up to touch prior Equal High target
      pPb = prevP * 1.0032;
    } else if (i < 166) {
      // Exhaustion stall -> 15m RSI drops below 14-SMA (BX turns RED) while band stays green,
      // then price drops to test the green middle line -> SKIP_KNIFE!
      if (i < 156) pPb = prevP * (i % 2 === 0 ? 1.0005 : 0.9999);
      else pPb = prevP * 0.9968;
    } else {
      // Full structure breakdown -> red band (NO_SETUP)
      pPb = prevP * 0.991;
    }
    const bar = {
      time: pbStart + i * 5 * 60_000,
      open: prevP,
      high: Math.max(prevP, pPb) * 1.0018,
      low: Math.min(prevP, pPb) * 0.9982,
      close: pPb,
      volume: 80000,
    };
    pbBars.push(bar);
    pbEngine.update(bar);
  }

  // Causality check: truncating future bars yields identical snapshot at index 100
  const pbCausal = new PullbackBXEngine('5m_15m');
  for (let i = 0; i <= 100; i++) pbCausal.update(pbBars[i]);
  const pbSnap100 = pbEngine.history[100];
  assert(
    Math.abs(pbCausal.latest.mid - pbSnap100.mid) < 1e-12 &&
      Math.abs(pbCausal.latest.htfRsi - pbSnap100.htfRsi) < 1e-12 &&
      Math.abs(pbCausal.latest.bxSpread - pbSnap100.bxSpread) < 1e-12 &&
      pbCausal.latest.decision === pbSnap100.decision,
    'Pullback vs. Falling Knife (HTF BX + Band) is strictly causal (zero lookahead)'
  );

  // Check all 5 Decision Matrix states across the lifecycle
  const sawDontChase = pbEngine.history.slice(60, 76).some((s) => s.decision === 'DONT_CHASE');
  const sawCondMet = pbEngine.history.slice(75, 86).some((s) => s.decision === 'CONDITIONS_MET');
  const sawHoldPlan = pbEngine.history.slice(78, 122).some((s) => s.decision === 'HOLD_PLAN');
  const sawSkipKnife = pbEngine.history.slice(125, 175).some((s) => s.decision === 'SKIP_KNIFE');
  const sawNoSetup = pbEngine.history.slice(175, 210).some((s) => s.decision === 'NO_SETUP' && !s.bandGreen);
  assert(
    sawDontChase && sawCondMet && sawHoldPlan && sawSkipKnife && sawNoSetup,
    'Pullback BX Decision Matrix fires all 5 states (DONT_CHASE, CONDITIONS_MET, HOLD_PLAN, SKIP_KNIFE, NO_SETUP)',
    `dontChase=${sawDontChase}, condMet=${sawCondMet}, holdPlan=${sawHoldPlan}, skipKnife=${sawSkipKnife}, noSetup=${sawNoSetup}`
  );

  // Verify Playbook Backtest + Histogram + LLM prompt embedding
  const pbBt = pbEngine.runPlaybookBacktest();
  const pbHist = pbEngine.getBxHistogram(20);
  const { userPrompt: pbPrompt } = buildForecastPrompt({
    symbol: 'TSLA',
    companyName: 'Tesla, Inc.',
    currentPrice: pbSnap100.close,
    timestampIso: new Date().toISOString(),
    recentBars: pbBars.slice(95, 101),
    pullbackBx: pbSnap100,
  });
  assert(
    pbBt.qualified.tradeCount >= 1 &&
      pbBt.qualified.targetHits >= 1 &&
      pbBt.fallingKnives.tradeCount >= 1 &&
      pbHist.length > 0 &&
      pbPrompt.includes('Pullback vs. Falling Knife') &&
      pbPrompt.includes('EqualHighTarget'),
    'Playbook Backtest tracks Qualified Pullbacks / Equal-High hits / Skipped Knives, HTF BX histogram & LLM prompt',
    `qualified=${pbBt.qualified.tradeCount}, eqHighHits=${pbBt.qualified.targetHits}, knivesSkipped=${pbBt.fallingKnives.tradeCount}`
  );

  // 16. Black-Scholes Greeks + Calm Options Volatility Surface & Vertical Spread Payoff
  const cG = bsGreeks(true, 187.42, 190, 57 / 365, 0.38);
  const pG = bsGreeks(false, 187.42, 190, 57 / 365, 0.38);
  assert(
    Math.abs(cG.delta - pG.delta - 1.0) < 1e-6 &&
      cG.vega > 0 &&
      cG.gamma > 0 &&
      cG.theta < 0 &&
      pG.theta < 0,
    'Black-Scholes Greeks satisfy call-put delta parity, positive vega/gamma & negative daily theta',
    `callΔ=${cG.delta.toFixed(2)}, putΔ=${pG.delta.toFixed(2)}, θ=${cG.theta.toFixed(2)}, ν=${cG.vega.toFixed(2)}`
  );

  const synthSurface = buildOptionsSurface(null, {
    symbol: 'NVDA',
    spot: 187.42,
    changePct: 1.84,
    realizedVolPct: 36,
    atmIvPct: 39,
  });
  const singlePut = evaluateSelection(synthSurface, { expIdx: 4, strikeIdx: 6 }, 'auto');
  const callSpread = evaluateSelection(
    synthSurface,
    { expIdx: 5, longIdx: synthSurface.atmStrikeIdx + 1, shortIdx: synthSurface.atmStrikeIdx + 5 },
    'auto'
  );
  const spreadCapped =
    callSpread.payoffs[callSpread.payoffs.length - 1] > 0 &&
    Math.abs(
      callSpread.payoffs[callSpread.payoffs.length - 1] -
        callSpread.payoffs[callSpread.payoffs.length - 2]
    ) < 1e-6;
  assert(
    synthSurface.expirations.length === 12 &&
      synthSurface.strikes.length >= 15 &&
      singlePut.title.endsWith('put') &&
      singlePut.delta < 0 &&
      callSpread.isSpread &&
      callSpread.title.includes('call spread') &&
      callSpread.price > 0 &&
      spreadCapped,
    'Calm Options Surface builds 12-expiry matrix, single options & capped vertical spreads accurately',
    `${singlePut.title} ($${singlePut.price.toFixed(2)}) | ${callSpread.title} ($${callSpread.price.toFixed(2)}, Δ=${callSpread.delta.toFixed(2)})`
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
    for (let i = 0; i < 36; i++) {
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
      /^Earnings:\s+(TODAY|Post-Earnings|[A-Z][a-z]{2}\s+\d+)/.test(orcl.earningsHeader),
      'ORCL displays live earnings schedule / post-earnings status',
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

    // Mock fetch to OpenAI chat/completions in-page (with Bull vs Bear Debate enabled!) and click Ask LLM
    const llmRunRes = await ev(`(async () => {
      const origFetch = window.fetch;
      let callNum = 0;
      window.fetch = async (url, opts) => {
        if (String(url).includes('api.openai.com/v1/chat/completions')) {
          callNum += 1;
          const p = parseFloat((document.getElementById('currentPrice')?.textContent || '200').replace(/[^0-9.]/g, '')) || 200;
          if (callNum === 1) {
            return new Response(JSON.stringify({
              choices: [{ message: { content: JSON.stringify({
                bullCase: 'Momentum breakout above 1m VWAP with call-heavy flow.',
                bearCase: 'Positive dealer GEX pinning near call wall caps upside.',
                keyCheck: 'Watch whether 1m volume acceleration sustains above 1.5x.',
              }) } }],
              usage: { prompt_tokens: 700, completion_tokens: 90 },
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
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
        const deb = document.getElementById('llmDebateToggle');
        if (deb) deb.checked = true;
        document.getElementById('llmRunBtn').click();
        for (let i = 0; i < 30; i++) {
          if (document.querySelector('#llmResultBody .llm-thesis')) break;
          await new Promise(r => setTimeout(r, 100));
        }
        const sel = document.getElementById('ledgerModelSelect');
        sel.value = 'LLM';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return {
          callNum,
          thesis: document.querySelector('#llmResultBody .llm-thesis')?.textContent,
          debateBox: document.querySelector('#llmResultBody .llm-debate-box')?.textContent,
          horizonCards: document.querySelectorAll('#llmResultBody .llm-h-card').length,
          contrarianShown: document.querySelector('#llmResultBody .contrarian-tag')?.textContent,
          llmLedgerRows: document.querySelectorAll('#ledgerBody tr').length,
        };
      } finally {
        window.fetch = origFetch;
      }
    })()`);
    assert(
      llmRunRes.callNum === 2 &&
        llmRunRes.thesis?.includes('Mocked LLM bullish') &&
        llmRunRes.debateBox?.includes('Bull Case') &&
        llmRunRes.horizonCards === 5 &&
        llmRunRes.llmLedgerRows === 5,
      'On-demand LLM Bull-vs-Bear Debate + forecast renders debate box, 5 quantile cards & logs 5 calls into Ledger',
      `calls=${llmRunRes.callNum}, cards=${llmRunRes.horizonCards}, ledger=${llmRunRes.llmLedgerRows}, ${llmRunRes.contrarianShown || ''}`
    );

    // 10. Quant Edge Strip (Options IV/GEX, TOD/1m, 2-Factor VIX, Conformal + IndexedDB, Prompt Viewer, BYOK L1 Setup)
    await sleep(500);
    const edgeSnap = await ev(`({
      optIv: document.getElementById('optIvVal')?.textContent,
      optGex: document.getElementById('optGexBadge')?.textContent,
      todPhase: document.getElementById('todPhaseBadge')?.textContent,
      microVal: document.getElementById('micro1mVal')?.textContent,
      twoFactor: document.getElementById('twoFactorBetaVal')?.textContent,
      sectorBeta: document.getElementById('sectorBetaBadge')?.textContent,
      vix: document.getElementById('vixRegimeBadge')?.textContent,
      confCov: document.getElementById('conformalCovVal')?.textContent,
      dbMem: document.getElementById('dbMemoryBadge')?.textContent,
    })`);
    assert(
      edgeSnap.optIv?.includes('IV') &&
        edgeSnap.todPhase?.includes('ET') &&
        edgeSnap.twoFactor?.includes('β') &&
        edgeSnap.vix?.includes('VIX') &&
        edgeSnap.confCov?.includes('cov') &&
        /DB · \d+ calls/.test(edgeSnap.dbMem || ''),
      'All 5 Quant Edge cards render live Options IV/GEX, TOD/1m, 2F Beta/VIX, Conformal ACI & IndexedDB Memory',
      `${edgeSnap.optIv} | ${edgeSnap.todPhase} | ${edgeSnap.vix} | ${edgeSnap.confCov} | ${edgeSnap.dbMem}`
    );

    // 10b. 7-Indicator Trading Bot Stack panel, Chart Overlay toggle & Ablation table
    const botStackRes = await ev(`(() => {
      const verdict = document.getElementById('botStackVerdictBadge')?.textContent;
      const md = document.getElementById('botMcGinleyVal')?.textContent;
      const atr = document.getElementById('botAtrVal')?.textContent;
      const adx = document.getElementById('botAdxVal')?.textContent;
      const st = document.getElementById('botStVal')?.textContent;
      const rsi = document.getElementById('botRsiVal')?.textContent;
      const bbw = document.getElementById('botBbwVal')?.textContent;
      const donch = document.getElementById('botDonchianVal')?.textContent;
      const abRows = document.querySelectorAll('#botAblationBody tr').length;
      const btn = document.getElementById('toggleBotOverlayBtn');
      const beforePressed = btn?.getAttribute('aria-pressed');
      btn?.click();
      const afterPressed = btn?.getAttribute('aria-pressed');
      const legendActive = document.querySelector('#chartLegend [data-series="botOverlay"]')?.classList.contains('active');
      btn?.click();
      return { verdict, md, atr, adx, st, rsi, bbw, donch, abRows, beforePressed, afterPressed, legendActive };
    })()`);
    assert(
      botStackRes.md?.includes('$') &&
        botStackRes.atr?.includes('$') &&
        botStackRes.st?.includes('$') &&
        botStackRes.donch?.includes('$') &&
        botStackRes.abRows === 5 &&
        botStackRes.beforePressed === 'false' &&
        botStackRes.afterPressed === 'true' &&
        botStackRes.legendActive === true,
      '7-Indicator Bot Stack renders all 7 cards, 5-row ablation table & syncs Chart Overlay toggle',
      `${botStackRes.verdict} | MD ${botStackRes.md} | ADX ${botStackRes.adx} | RSI ${botStackRes.rsi}`
    );

    // 10c. Pullback vs. Falling Knife (BX + Market Structure) panel, Pairing switch & Band Overlay toggle
    const pbRes = await ev(`(() => {
      const dec = document.getElementById('pbDecisionBadge')?.textContent;
      const mid = document.getElementById('pbBandMidVal')?.textContent;
      const bx = document.getElementById('pbBxVal')?.textContent;
      const btRows = document.querySelectorAll('#pbBacktestBody tr').length;
      const histBars = document.querySelectorAll('#pbBxHistogram .pb-bx-bar').length;
      const btn = document.getElementById('togglePbBandBtn');
      const beforeP = btn?.getAttribute('aria-pressed');
      btn?.click();
      const afterP = btn?.getAttribute('aria-pressed');
      const legendOn = document.querySelector('#chartLegend [data-series="pullbackBand"]')?.classList.contains('active');
      btn?.click();
      const sel = document.getElementById('pbPairingSelect');
      sel.value = '15m_60m';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const bxTitle60 = document.getElementById('pbBxTitle')?.textContent;
      sel.value = '5m_15m';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return { dec, mid, bx, btRows, histBars, beforeP, afterP, legendOn, bxTitle60 };
    })()`);
    assert(
      pbRes.mid?.includes('$') &&
        pbRes.btRows === 3 &&
        pbRes.histBars > 0 &&
        pbRes.beforeP === 'false' &&
        pbRes.afterP === 'true' &&
        pbRes.legendOn === true &&
        pbRes.bxTitle60?.includes('60m BX'),
      'Pullback vs. Falling Knife panel renders Band/HTF BX, 3-row check table, switches pairing & syncs Band overlay',
      `${pbRes.dec} | Mid ${pbRes.mid} | BX ${pbRes.bx}`
    );

    // Prompt Viewer modal previews exact live System + User prompt
    const promptModalRes = await ev(`(() => {
      document.getElementById('llmViewPromptBtn').click();
      const open = document.getElementById('llmPromptDialog')?.open;
      const usr = document.getElementById('llmPromptUserPre')?.textContent || '';
      document.getElementById('llmPromptCloseBtn').click();
      return { open, hasOptions: usr.includes('Options Chain'), has2F: usr.includes('2-Factor Beta'), hasConf: usr.includes('Adaptive Conformal') };
    })()`);
    assert(
      promptModalRes.open && promptModalRes.hasOptions && promptModalRes.has2F && promptModalRes.hasConf,
      'Live LLM Prompt Viewer displays System + User prompt with Options, 2-Factor & Conformal context'
    );

    // BYOK L1 Order Book Setup saves to localStorage & clears cleanly
    const wsSetupRes = await ev(`(() => {
      document.getElementById('wsSetupBtn').click();
      const open = document.getElementById('wsSetupDialog')?.open;
      const prov = document.getElementById('wsProviderSelect');
      prov.value = 'alpaca';
      prov.dispatchEvent(new Event('change', { bubbles: true }));
      const secretVisible = !document.getElementById('wsSecretField')?.hidden;
      document.getElementById('wsApiKeyInput').value = 'pk-test-key';
      document.getElementById('wsApiSecretInput').value = 'sk-test-secret';
      document.getElementById('wsSetupForm').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      const saved = JSON.parse(localStorage.getItem('bocpd_ws_config_v1') || '{}');
      document.getElementById('wsSetupBtn').click();
      document.getElementById('wsClearKeyBtn').click();
      const cleared = JSON.parse(localStorage.getItem('bocpd_ws_config_v1') || '{}');
      return { open, secretVisible, savedProvider: saved.provider, savedKey: saved.apiKey, clearedProv: cleared.provider };
    })()`);
    assert(
      wsSetupRes.open &&
        wsSetupRes.secretVisible &&
        wsSetupRes.savedProvider === 'alpaca' &&
        wsSetupRes.savedKey === 'pk-test-key' &&
        wsSetupRes.clearedProv === 'none',
      'BYOK L1 Order Book setup saves/clears keys strictly in browser localStorage'
    );

    // Contextual (i) Help Popover opens on Horizon Cards & Model Scorecard rows and closes cleanly
    const helpPopRes = await ev(`(() => {
      const totalInfoBtns = document.querySelectorAll('.info-btn[data-help]').length;
      const horizonBtn = document.querySelector('#horizonCards .info-btn[data-help="horizon_1m"]');
      const beforeHorizon = document.querySelector('#errorHorizonPills .hp-btn.active')?.dataset?.horizon;
      horizonBtn?.click();
      const pop = document.getElementById('helpPopover');
      const open1 = pop?.matches(':popover-open');
      const title1 = document.getElementById('helpPopoverTitle')?.textContent;
      const how1 = document.getElementById('helpPopoverHow')?.textContent;
      const afterHorizon = document.querySelector('#errorHorizonPills .hp-btn.active')?.dataset?.horizon;

      const modelBtn = document.querySelector('#scorecardBody .info-btn[data-help="model_bocpd"]');
      modelBtn?.click();
      const open2 = pop?.matches(':popover-open');
      const title2 = document.getElementById('helpPopoverTitle')?.textContent;

      document.getElementById('helpPopoverCloseBtn')?.click();
      const closedAfter = !pop?.matches(':popover-open');
      return { totalInfoBtns, open1, title1, how1, unchangedHorizon: beforeHorizon === afterHorizon, open2, title2, closedAfter };
    })()`);
    assert(
      helpPopRes.totalInfoBtns >= 30 &&
        helpPopRes.open1 &&
        helpPopRes.title1?.includes('+1 Minute') &&
        helpPopRes.how1?.includes('1-minute') &&
        helpPopRes.unchangedHorizon &&
        helpPopRes.open2 &&
        helpPopRes.title2?.includes('BOCPD') &&
        helpPopRes.closedAfter,
      'Contextual (i) help popover opens on horizon cards & scorecard models without side effects and closes cleanly',
      `${helpPopRes.totalInfoBtns} info icons`
    );

    // 11. Accessible 6-Tab Workspace & Calm Options Volatility Surface (Today / Change / Rich or cheap / Drag Spread)
    const tabAndOptionsRes = await ev(`(async () => {
      const tabs = [...document.querySelectorAll('#workspaceTablist [role="tab"]')].map(t => t.dataset.tab);
      const initSelected = document.querySelector('#workspaceTablist [aria-selected="true"]')?.dataset.tab;
      const optPanelHiddenBefore = document.getElementById('panel-options')?.getAttribute('hidden');

      // Keyboard ArrowRight from Forecast -> Options
      const fcTab = document.getElementById('tab-forecast');
      fcTab.focus();
      fcTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await new Promise(r => setTimeout(r, 350));

      const afterArrowTab = document.querySelector('#workspaceTablist [aria-selected="true"]')?.dataset.tab;
      const optPanelHiddenAfter = document.getElementById('panel-options')?.hasAttribute('hidden');

      // Wait briefly for surface cells to render
      for (let i = 0; i < 30; i++) {
        if (document.querySelectorAll('#calmOptionsSurfaceRoot .cos-cell').length > 20) break;
        await new Promise(r => setTimeout(r, 150));
      }

      const cellCount = document.querySelectorAll('#calmOptionsSurfaceRoot .cos-cell').length;
      const smileCols = document.querySelectorAll('#calmOptionsSurfaceRoot .cos-smile-col').length;
      const payoffCols = document.querySelectorAll('#calmOptionsSurfaceRoot .cos-payoff-col').length;
      const todaySub = document.getElementById('cosBigSub')?.textContent;
      const todayVal = document.getElementById('cosBigVal')?.textContent;

      // Switch to Change mode
      document.querySelector('[data-cos-mode-btn="change"]')?.click();
      const changeSub = document.getElementById('cosBigSub')?.textContent;
      const changeVal = document.getElementById('cosBigVal')?.textContent;

      // Switch to Rich or cheap mode
      document.querySelector('[data-cos-mode-btn="rich"]')?.click();
      const richSub = document.getElementById('cosBigSub')?.textContent;

      // Back to Today and simulate horizontal drag across strikes on row 2 to build a vertical spread
      document.querySelector('[data-cos-mode-btn="today"]')?.click();
      const c1 = document.querySelector('.cos-cell[data-exp="2"][data-strike="11"]');
      const c2 = document.querySelector('.cos-cell[data-exp="2"][data-strike="15"]');
      c1?.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
      c2?.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      await new Promise(r => setTimeout(r, 60));

      const spreadTitle = document.getElementById('cosFooterTitle')?.textContent;
      const spreadCostLabel = document.getElementById('cosCostLabel')?.textContent;
      const spreadCapsuleVisible = !document.getElementById('cosSpreadCapsule')?.hidden;
      const clearBtnVisible = !document.getElementById('cosClearSpreadBtn')?.hidden;

      // Clear spread
      document.getElementById('cosClearSpreadBtn')?.click();
      const afterClearTitle = document.getElementById('cosFooterTitle')?.textContent;

      // Options Picking Field Guide: 20 cards, live playbook, category filter & expandable details
      const guideCards = document.querySelectorAll('#optionsFieldGuideRoot .og-card').length;
      const playbookCards = document.querySelectorAll('#optionsPickerPlaybook .og-pick-card').length;
      document.querySelector('[data-og-filter="gamma"]')?.click();
      const visibleGamma = [...document.querySelectorAll('#optionsFieldGuideRoot .og-card')].filter((c) => !c.hidden).length;
      const gammaBtnActive = document.querySelector('[data-og-filter="gamma"]')?.classList.contains('active');
      document.querySelector('[data-og-filter="all"]')?.click();
      const visibleAll = [...document.querySelectorAll('#optionsFieldGuideRoot .og-card')].filter((c) => !c.hidden).length;
      const firstGuideCard = document.querySelector('#optionsFieldGuideRoot .og-card');
      if (firstGuideCard) firstGuideCard.open = true;
      const guideExpanded = Boolean(firstGuideCard?.open && firstGuideCard.querySelector('.og-pick-rule'));

      // Cycle remaining tabs (Quant, Strategies, News, Stat-Arb) and back to Forecast
      for (const key of ['quant', 'strategies', 'news', 'statarb', 'forecast']) {
        document.getElementById('tab-' + key)?.click();
      }
      await new Promise(r => setTimeout(r, 120));
      const finalTab = document.querySelector('#workspaceTablist [aria-selected="true"]')?.dataset.tab;

      return {
        tabs,
        initSelected,
        optPanelHiddenBefore,
        afterArrowTab,
        optPanelHiddenAfter,
        cellCount,
        smileCols,
        payoffCols,
        todaySub,
        todayVal,
        changeSub,
        changeVal,
        richSub,
        spreadTitle,
        spreadCostLabel,
        spreadCapsuleVisible,
        clearBtnVisible,
        afterClearTitle,
        guideCards,
        playbookCards,
        visibleGamma,
        gammaBtnActive,
        visibleAll,
        guideExpanded,
        finalTab,
      };
    })()`);
    assert(
      JSON.stringify(tabAndOptionsRes.tabs) === JSON.stringify(['forecast', 'options', 'quant', 'strategies', 'news', 'statarb']) &&
        tabAndOptionsRes.initSelected === 'forecast' &&
        tabAndOptionsRes.optPanelHiddenBefore === 'until-found' &&
        tabAndOptionsRes.afterArrowTab === 'options' &&
        tabAndOptionsRes.optPanelHiddenAfter === false &&
        tabAndOptionsRes.finalTab === 'forecast',
      '6-tab workspace supports until-found panels, ArrowRight keyboard nav & clean tab cycling',
      tabAndOptionsRes.tabs.join(' · ')
    );
    assert(
      tabAndOptionsRes.cellCount >= 100 &&
        tabAndOptionsRes.smileCols >= 10 &&
        tabAndOptionsRes.payoffCols === tabAndOptionsRes.smileCols &&
        tabAndOptionsRes.todaySub === 'implied' &&
        tabAndOptionsRes.changeSub === 'points' &&
        (tabAndOptionsRes.richSub?.includes('vs RV') || tabAndOptionsRes.richSub?.includes('near fair')) &&
        tabAndOptionsRes.spreadTitle?.includes('spread') &&
        tabAndOptionsRes.spreadCapsuleVisible &&
        tabAndOptionsRes.clearBtnVisible &&
        !tabAndOptionsRes.afterClearTitle?.includes('spread'),
      'Calm Options Surface renders matrix, smile/payoff, Today/Change/Rich modes & drag-to-spread capsule',
      `${tabAndOptionsRes.cellCount} cells | ${tabAndOptionsRes.todayVal} | ${tabAndOptionsRes.spreadTitle}`
    );
    assert(
      tabAndOptionsRes.guideCards === 20 &&
        tabAndOptionsRes.playbookCards === 5 &&
        tabAndOptionsRes.visibleGamma === 5 &&
        tabAndOptionsRes.gammaBtnActive &&
        tabAndOptionsRes.visibleAll === 20 &&
        tabAndOptionsRes.guideExpanded,
      'Options Field Guide renders 20 concept cards, 5-card live picker playbook, category filters & expandable picker rules',
      `${tabAndOptionsRes.guideCards} cards · ${tabAndOptionsRes.playbookCards} picker cards · gamma filter=${tabAndOptionsRes.visibleGamma}`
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
if (!UNIT_ONLY) {
  await runBrowserTests();
}

console.log(`\n=== SUITE SUMMARY: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
