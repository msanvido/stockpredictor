/**
 * On-Demand Browser-Side LLM Catalyst & Stock Forecast Engine.
 *
 * Security & Privacy:
 *  - Provider, model, base URL, and API key are stored ONLY in the user's
 *    browser `localStorage` (`bocpd_llm_config_v1`). Nothing is ever sent to
 *    or stored on any backend server.
 *  - Requests are made directly from the browser via CORS-enabled provider APIs:
 *      1. Google Gemini (generativelanguage.googleapis.com)
 *      2. OpenAI (api.openai.com)
 *      3. Anthropic Claude (api.anthropic.com with direct-browser-access header)
 *      4. OpenRouter (openrouter.ai)
 *      5. Custom OpenAI-compatible / Local (Ollama, LM Studio, vLLM, etc.)
 *  - Only triggered explicitly on-demand when the user clicks "Ask LLM Forecast".
 */

export const LLM_STORAGE_KEY = 'bocpd_llm_config_v1';

export const LLM_PROVIDERS = {
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    defaultModel: 'gemini-2.5-flash',
    suggestedModels: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash'],
    keyPlaceholder: 'AIzaSy…',
    requiresKey: true,
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    helpHint: 'Direct browser CORS supported. Get a key at aistudio.google.com.',
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    defaultModel: 'gpt-4o-mini',
    suggestedModels: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4.1', 'o4-mini'],
    keyPlaceholder: 'sk-…',
    requiresKey: true,
    defaultBaseUrl: 'https://api.openai.com/v1',
    helpHint: 'Direct browser CORS supported. Uses /v1/chat/completions.',
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic Claude',
    defaultModel: 'claude-sonnet-4-5-20250929',
    suggestedModels: ['claude-sonnet-4-5-20250929', 'claude-haiku-4-5-20251001', 'claude-opus-4-1-20250805'],
    keyPlaceholder: 'sk-ant-…',
    requiresKey: true,
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    helpHint: 'Direct browser CORS enabled via anthropic-dangerous-direct-browser-access header.',
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    defaultModel: 'google/gemini-2.5-flash',
    suggestedModels: [
      'google/gemini-2.5-flash',
      'anthropic/claude-sonnet-4.5',
      'openai/gpt-4.1-mini',
      'deepseek/deepseek-r1',
    ],
    keyPlaceholder: 'sk-or-v1-…',
    requiresKey: true,
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    helpHint: 'One key for Gemini, Claude, OpenAI, DeepSeek, Qwen, GLM & more.',
  },
  custom: {
    id: 'custom',
    label: 'Custom / Local (Ollama, LM Studio)',
    defaultModel: 'llama3.1:8b',
    suggestedModels: ['llama3.1:8b', 'qwen2.5:14b', 'deepseek-r1:8b'],
    keyPlaceholder: 'Optional (leave blank for local Ollama)',
    requiresKey: false,
    defaultBaseUrl: 'http://localhost:11434/v1',
    helpHint: 'Any OpenAI-compatible /chat/completions endpoint (enable CORS on Ollama via OLLAMA_ORIGINS=*).',
  },
};

export function loadLlmConfig() {
  const defaults = {
    provider: 'gemini',
    model: LLM_PROVIDERS.gemini.defaultModel,
    apiKey: '',
    baseUrl: '',
    temperature: 0.2,
  };
  try {
    const raw = window.localStorage?.getItem(LLM_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    const provider = parsed?.provider && LLM_PROVIDERS[parsed.provider] ? parsed.provider : 'gemini';
    return {
      provider,
      model: String(parsed?.model || LLM_PROVIDERS[provider].defaultModel).trim(),
      apiKey: String(parsed?.apiKey || '').trim(),
      baseUrl: String(parsed?.baseUrl || '').trim(),
      temperature: Number.isFinite(Number(parsed?.temperature))
        ? Math.max(0, Math.min(1, Number(parsed.temperature)))
        : 0.2,
    };
  } catch {
    return defaults;
  }
}

export function saveLlmConfig(cfg) {
  const provider = cfg?.provider && LLM_PROVIDERS[cfg.provider] ? cfg.provider : 'gemini';
  const clean = {
    provider,
    model: String(cfg?.model || LLM_PROVIDERS[provider].defaultModel).trim() || LLM_PROVIDERS[provider].defaultModel,
    apiKey: String(cfg?.apiKey || '').trim(),
    baseUrl: String(cfg?.baseUrl || '').trim(),
    temperature: Number.isFinite(Number(cfg?.temperature))
      ? Math.max(0, Math.min(1, Number(cfg.temperature)))
      : 0.2,
  };
  try {
    window.localStorage?.setItem(LLM_STORAGE_KEY, JSON.stringify(clean));
  } catch {}
  return clean;
}

export function clearLlmApiKey() {
  const cur = loadLlmConfig();
  cur.apiKey = '';
  return saveLlmConfig(cur);
}

export function isLlmConfigured(cfg) {
  if (!cfg || !LLM_PROVIDERS[cfg.provider]) return false;
  const spec = LLM_PROVIDERS[cfg.provider];
  if (!cfg.model?.trim()) return false;
  if (spec.requiresKey && !cfg.apiKey?.trim()) return false;
  return true;
}

/**
 * Build a strictly causal, information-dense prompt inspired by
 * Fundamental Research Labs "Catalyst Forecast Training" (2026):
 *  - Explicit separation of catalyst outcomes vs. what is already priced in
 *  - Calibrated P10 / P50 / P90 quantile price targets + P(UP) for +1m..+60m
 *  - Written rationale & explicit contrarian check vs. the quant model consensus
 */
export function buildForecastPrompt(ctx) {
  const {
    symbol,
    companyName,
    currentPrice,
    timestampIso,
    recentBars = [],
    telemetry = {},
    quantForecasts = {},
    windowWinner = null,
    earnings = null,
    pead = null,
    dividendInfo = null,
    events = [],
    eventPulse = null,
    options = null,
    tod = null,
    micro1m = null,
    conformal = null,
    liveOfi = null,
    botStack = null,
    pullbackBx = null,
    llmTrackRecord = null,
    debateNotes = null,
  } = ctx;

  const barLines = recentBars.slice(-18).map((b, idx, arr) => {
    const prev = idx > 0 ? arr[idx - 1].close : b.open;
    const retPct = prev > 0 ? ((b.close / prev - 1) * 100).toFixed(2) : '0.00';
    const t = new Date(b.time).toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'America/New_York',
    });
    return `${t} ET | C=$${b.close.toFixed(2)} (${retPct >= 0 ? '+' : ''}${retPct}%) | H=$${b.high.toFixed(2)} L=$${b.low.toFixed(2)} | V=${Math.round(b.volume || 0)}`;
  });

  const quantLines = ['1m', '5m', '15m', '30m', '60m'].map((h) => {
    const ens = quantForecasts.Ensemble?.[h];
    const boc = quantForecasts.BOCPD?.[h];
    if (!ens) return null;
    const pUp = Math.round((ens.probUp ?? 0.5) * 100);
    return `+${h}: Ens=$${ens.price.toFixed(2)} (${ens.expectedPct >= 0 ? '+' : ''}${ens.expectedPct.toFixed(2)}%, P(UP)=${pUp}%, P10=$${(ens.p10 ?? boc?.lower1 ?? ens.price).toFixed(2)}, P90=$${(ens.p90 ?? boc?.upper1 ?? ens.price).toFixed(2)}, consensus=${ens.majorityDir || ens.direction})`;
  }).filter(Boolean);

  const eventLines = events.slice(0, 8).map((ev) => {
    const ageMin = Math.max(0, Math.round((Date.now() - ev.time) / 60_000));
    const ageStr = ageMin < 120 ? `${ageMin}m ago` : `${(ageMin / 60).toFixed(1)}h ago`;
    const sent = typeof ev.sentiment === 'number' ? `${ev.sentiment >= 0 ? '+' : ''}${ev.sentiment.toFixed(2)}` : '0.00';
    return `- [${ev.category}${ev.manual ? ' SIM' : ''}] (${ageStr}, sent=${sent}, impact=${Math.round((ev.impact || 0.5) * 100)}%) ${ev.title}`;
  });

  const earnLine = earnings?.date
    ? `Earnings: ${earnings.date}${earnings.timing ? ` (${earnings.timing})` : ''}${earnings.epsForecast ? ` · EPS Est ${earnings.epsForecast}` : ''}${earnings.revenueForecast ? ` · Rev ${earnings.revenueForecast}` : ''}${pead?.label ? ` · PEAD ${pead.label}` : ''}`
    : 'Earnings: No imminent date';

  const divLine = dividendInfo?.annualized
    ? `Dividend: ${dividendInfo.annualized}/yr (${dividendInfo.yieldPct || 'n/a'} yield), Ex-Div ${dividendInfo.exDividendDate || 'n/a'}`
    : 'Dividend: None';

  const optionsBlock = options?.available
    ? `- Options Chain (${options.expDateStr}, ${options.dteDays}d DTE): ATM IV=${options.atmIvPct?.toFixed(1) ?? 'n/a'}% (VRP=${options.vrpPct != null ? `${options.vrpPct >= 0 ? '+' : ''}${options.vrpPct.toFixed(1)}%` : 'n/a'}), Straddle ExpMove=±$${options.expectedMoveDollar?.toFixed(2) ?? 'n/a'} (±${options.expectedMovePct?.toFixed(2) ?? 'n/a'}%), P/C Vol=${options.pcVolRatio?.toFixed(2) ?? 'n/a'}, P/C OI=${options.pcOiRatio?.toFixed(2) ?? 'n/a'}, Skew=${options.skewPct != null ? `${options.skewPct >= 0 ? '+' : ''}${options.skewPct.toFixed(1)}%` : 'n/a'}, Net GEX=${options.netGexM >= 0 ? '+' : ''}${options.netGexM.toFixed(1)}M (${options.gexRegime}), CallWall=$${options.callWall ?? 'n/a'}, PutWall=$${options.putWall ?? 'n/a'}, MaxPain=$${options.maxPain ?? 'n/a'}`
    : '- Options Chain: Unavailable';

  const microBlock = micro1m?.ready
    ? `- 1m Microstructure (${micro1m.count}m): 1mVWAP=$${micro1m.vwap1m.toFixed(2)} (slope ${micro1m.vwapSlopePct >= 0 ? '+' : ''}${micro1m.vwapSlopePct.toFixed(3)}%), 1mVolAccel=${micro1m.volAccel.toFixed(2)}x, MicroFlow=${(micro1m.microFlow * 100).toFixed(0)}%, Exhaustion=${(micro1m.exhaustion * 100).toFixed(0)}%`
    : '- 1m Microstructure: Not loaded';

  const todBlock = tod
    ? `- Intraday Seasonality (ET ${tod.slotKey}): Phase=${tod.phase}, TOD-RelVol=${tod.relVolTod.toFixed(2)}x, TOD-VolRatio=${tod.volRatioTod.toFixed(2)}x`
    : '- Intraday Seasonality: n/a';

  const ofiBlock = liveOfi?.connected
    ? `- Live L1 Order Book (${liveOfi.provider.toUpperCase()}): Bid=${liveOfi.bid ?? 'n/a'}x${liveOfi.bidSize} / Ask=${liveOfi.ask ?? 'n/a'}x${liveOfi.askSize}, Spread=${liveOfi.spreadBps != null ? `${liveOfi.spreadBps.toFixed(1)}bps` : 'n/a'}, Live OFI=${(liveOfi.ofi * 100).toFixed(0)}% (${liveOfi.tradeCount60s} trades/60s)`
    : '- Live L1 Order Book: Disconnected (using OHLCV proxy)';

  const conformalBlock = conformal
    ? `- Adaptive Conformal Calibration: Empirical 80% Coverage=${conformal.empiricalCoveragePct.toFixed(0)}% (${conformal.samples} scored), QuantileScale=${conformal.avgQuantileScale.toFixed(2)}x, ProbTemp=${conformal.avgTemperature.toFixed(2)}`
    : '';

  const botStackBlock = botStack?.stackReady
    ? `- 7-Indicator Bot Stack: Verdict=${botStack.enterLong ? 'ENTER LONG' : botStack.enterShort ? 'ENTER SHORT' : `WAIT (${botStack.blocker || 'filtered'})`} (${botStack.activeGatesPassed}/5 gates), McGinley(14)=$${botStack.md.toFixed(2)} (${botStack.longOK ? 'LONG' : botStack.shortOK ? 'SHORT' : 'FLAT'}), ATR(14)=$${botStack.atr.toFixed(2)} (1.5x Stop=$${(botStack.shortOK ? botStack.stopShort : botStack.stopLong).toFixed(2)}), ADX(14)=${botStack.adx.toFixed(1)} (${botStack.trendOK ? '>25 TREND' : '<=25 CHOP'}), Supertrend(10,3)=$${botStack.stLine?.toFixed(2) ?? 'n/a'} (${botStack.confirmLong ? 'BULL' : 'BEAR'}), RSI(14)=${botStack.rsi.toFixed(1)} (${botStack.momLong ? '>50' : '<50'}), BBW=${(botStack.bbw * 100).toFixed(2)}% vs SMA ${(botStack.bbwSma * 100).toFixed(2)}% (${botStack.volOK ? 'EXPANDING' : 'SQUEEZE'}), Donchian(20) L=$${botStack.donchianLow?.toFixed(2) ?? 'n/a'} / H=$${botStack.donchianHigh?.toFixed(2) ?? 'n/a'}`
    : '';

  const pullbackBlock = pullbackBx?.ready
    ? `- Pullback vs. Falling Knife (${pullbackBx.pairing.label}): Decision=${pullbackBx.decisionLabel}, TradingBand=${pullbackBx.bandGreen ? 'GREEN' : 'RED'} (Mid=$${pullbackBx.mid.toFixed(2)}, Band=$${pullbackBx.bandLower.toFixed(2)}-$${pullbackBx.bandUpper.toFixed(2)}), ${pullbackBx.pairing.bxLabel}=${pullbackBx.bxGreen ? 'GREEN' : 'RED'} (RSI=${pullbackBx.htfRsi.toFixed(1)} vs 14-SMA=${pullbackBx.htfRsiSma.toFixed(1)}, spread=${pullbackBx.bxSpread >= 0 ? '+' : ''}${pullbackBx.bxSpread.toFixed(1)}), EqualHighTarget=$${pullbackBx.equalHighTarget.toFixed(2)}, Checklist=${pullbackBx.checklistPassed}/4`
    : '';

  let feedbackSection = '';
  if (llmTrackRecord && llmTrackRecord.total >= 1) {
    const recLines = (llmTrackRecord.recent || []).slice(0, 5).map(
      (r) => `  • ${r.horizonKey} ${r.predDir} (P(UP)=${Math.round((r.probUp ?? 0.5) * 100)}%): Entry=$${r.originPrice.toFixed(2)} -> Pred=$${r.predPrice.toFixed(2)} vs Actual=$${r.actualPrice.toFixed(2)} (${r.outcomeType}, edge ${r.directionalEdgePct >= 0 ? '+' : ''}${r.directionalEdgePct.toFixed(2)}%)`
    );
    const calNote = llmTrackRecord.calibrationBiasPct != null
      ? `Confidence Bias=${llmTrackRecord.calibrationBiasPct >= 0 ? '+' : ''}${llmTrackRecord.calibrationBiasPct.toFixed(1)}% (${llmTrackRecord.calibrationBiasPct > 8 ? 'OVERCONFIDENT — soften P(UP) toward 50%' : llmTrackRecord.calibrationBiasPct < -8 ? 'UNDERCONFIDENT' : 'well-calibrated'})`
      : '';
    feedbackSection = `\n=== YOUR RECENT SCORED TRACK RECORD ON ${symbol} (SELF-CALIBRATION) ===\nScored Calls: ${llmTrackRecord.total}, Hit Rate: ${llmTrackRecord.hitRatePct.toFixed(1)}%, Mean Dir Edge: ${llmTrackRecord.meanEdgePct >= 0 ? '+' : ''}${llmTrackRecord.meanEdgePct.toFixed(3)}%${calNote ? `, ${calNote}` : ''}\n${recLines.join('\n')}\nAdjust your P(UP) calibration and band widths based on any repeated error pattern above.\n`;
  }

  const debateSection = debateNotes
    ? `\n=== ADVERSARIAL BULL vs. BEAR DEBATE SYNTHESIS ===\nBULL CASE: ${debateNotes.bullCase}\nBEAR CASE: ${debateNotes.bearCase}\nDISCONFIRMING KEY CHECK: ${debateNotes.keyCheck}\nWeigh BOTH cases objectively before assigning probabilities.\n`
    : '';

  const systemPrompt = [
    'You are an institutional quantitative & catalyst-driven equity forecaster.',
    'Analyze the point-in-time market microstructure, 1m order flow, options-implied IV/GEX pinning, 2-factor market/sector/VIX regime, time-of-day seasonality, and recent news/earnings catalysts provided.',
    'Explicitly assess what is ALREADY PRICED IN versus remaining catalyst impact, and state whether you agree or take a calibrated CONTRARIAN stance against the quantitative ensemble.',
    'If a prior scored track record is provided, actively self-calibrate your P(UP) confidence and P10-P90 width to eliminate past overconfidence or bias.',
    'Be realistic and calibrated on intraday 1m-to-60m price magnitudes — do not predict extreme multi-percent moves over 1-5 minutes unless an active breaking catalyst justifies it.',
    'Return ONLY valid JSON matching the exact schema requested. No markdown fences, no commentary outside JSON.',
  ].join(' ');

  const userPrompt = `Ticker: ${symbol} (${companyName || symbol})
As-Of Time: ${timestampIso}
Current Price: $${currentPrice.toFixed(2)}

=== RECENT 5-MIN BARS (NEWEST LAST) ===
${barLines.join('\n') || 'None'}

=== QUANTITATIVE REGIME, OPTIONS & MICROSTRUCTURE ===
- BOCPD: RunLen=${telemetry.runLen ?? 'n/a'} bars, P(changepoint)=${telemetry.cpProbPct ?? 'n/a'}%, PredVol=${telemetry.annVolPct ?? 'n/a'}% ann.
- Order Flow: RelVol=${telemetry.relVol ?? 'n/a'}x, CMF=${telemetry.cmfPct ?? 'n/a'}%, VWAP=$${telemetry.vwap ?? 'n/a'} (${telemetry.vwapDistPct ?? 'n/a'}%), Pressure=${telemetry.pressure ?? 'n/a'}
${todBlock}
${microBlock}
${ofiBlock}
${optionsBlock}
- OU-GARCH: Half-Life=${telemetry.ouHalfLife ?? 'n/a'}, Lag1-rho=${telemetry.rho1 ?? 'n/a'}
- 2-State Gaussian HMM: ${telemetry.hmmRegime ?? 'n/a'} (P(Bull)=${telemetry.hmmBullPct ?? 'n/a'}%)
- 2-Factor Beta (${telemetry.benchSymbol || 'QQQ'} + ${telemetry.sectorSymbol || 'XLK'} + ^VIX): MktBeta=${telemetry.beta ?? 'n/a'}, SectorBeta=${telemetry.sectorBeta ?? 'n/a'}, VIX=${telemetry.vixLevel ?? 'n/a'} (${telemetry.vixRegime || 'NORMAL'}), 2F Spread Z=${telemetry.spreadZ ?? 'n/a'}
${conformalBlock}
${botStackBlock}
${pullbackBlock}
- Past-Window Quant Winner: ${windowWinner || 'n/a'}
- Quant Ensemble Forecasts:
${quantLines.join('\n') || 'None'}

=== NEWS, EARNINGS & CORPORATE ACTIONS ===
${earnLine}
${divLine}
Active Event Pulse: intensity=${eventPulse?.intensity?.toFixed(2) ?? '0.00'}, pricedInAdjSent=${eventPulse?.sentiment?.toFixed(2) ?? '0.00'}, pricedInRatio=${Math.round((eventPulse?.pricedInRatio || 0) * 100)}%
Recent Headlines & Analyst Actions:
${eventLines.join('\n') || '- No recent headlines'}
${feedbackSection}${debateSection}
=== REQUIRED OUTPUT JSON SCHEMA ===
{
  "bias": "LONG" | "SHORT" | "HOLD",
  "confidence": 0.0 to 1.0,
  "pricedInAssessment": "Low" | "Partial" | "Mostly Priced-In",
  "contrarianVsQuant": true | false,
  "summary": "2-3 concise sentences explaining directional thesis, priced-in assessment, and key horizon view.",
  "catalysts": [
    { "name": "short catalyst name", "impact": "Bullish" | "Bearish" | "Vol", "pricedIn": "Low" | "Partial" | "High" }
  ],
  "rationale": ["3 concise quantitative/catalyst bullet points"],
  "risks": ["2 concise invalidation risks"],
  "horizons": {
    "1m":  { "p10": number, "p50": number, "p90": number, "probUp": 0.05 to 0.95 },
    "5m":  { "p10": number, "p50": number, "p90": number, "probUp": 0.05 to 0.95 },
    "15m": { "p10": number, "p50": number, "p90": number, "probUp": 0.05 to 0.95 },
    "30m": { "p10": number, "p50": number, "p90": number, "probUp": 0.05 to 0.95 },
    "60m": { "p10": number, "p50": number, "p90": number, "probUp": 0.05 to 0.95 }
  }
}
Ensure for every horizon: p10 <= p50 <= p90 and prices are anchored realistically around $${currentPrice.toFixed(2)}.`;

  return { systemPrompt, userPrompt };
}

/**
 * Extract JSON object from raw LLM text (handles ```json fences or leading/trailing prose).
 */
export function extractJsonObject(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    throw new Error('Empty response from LLM');
  }
  const trimmed = rawText.trim();
  try {
    return JSON.parse(trimmed);
  } catch {}

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {}
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
  }
  throw new Error('Could not parse JSON forecast from LLM response');
}

/**
 * Sanitize & normalize parsed LLM forecast into the exact horizon structure
 * expected by StockForecastChart, Horizon Cards, and Live Prediction Ledger.
 */
export function normalizeLlmForecast(rawObj, currentPrice, horizonSpecs) {
  const safePrice = Math.max(currentPrice, 0.01);
  const rawHorizons = rawObj?.horizons || {};
  const forecastMap = {};

  for (const h of horizonSpecs) {
    const src = rawHorizons[h.key] || rawHorizons[`+${h.key}`] || {};
    // Sanity bound: prevent hallucinated prices far away from currentPrice
    const maxPctMove = h.key === '1m' ? 0.025 : h.key === '5m' ? 0.045 : h.key === '15m' ? 0.07 : 0.12;
    const clampP = (v, fallback) => {
      const num = Number(v);
      if (!Number.isFinite(num) || num <= 0) return fallback;
      return Math.max(safePrice * (1 - maxPctMove), Math.min(safePrice * (1 + maxPctMove), num));
    };

    const p50 = clampP(src.p50 ?? src.price, safePrice);
    const defaultSpan = safePrice * (0.0015 * Math.sqrt(Math.max(0.2, h.steps)));
    let p10 = clampP(src.p10, p50 - defaultSpan);
    let p90 = clampP(src.p90, p50 + defaultSpan);
    if (p10 > p50) p10 = Math.min(p50, p10);
    if (p90 < p50) p90 = Math.max(p50, p90);

    const probRaw = Number(src.probUp);
    const probUp = Number.isFinite(probRaw)
      ? Math.max(0.05, Math.min(0.95, probRaw > 1 ? probRaw / 100 : probRaw))
      : p50 > safePrice
      ? 0.55
      : p50 < safePrice
      ? 0.45
      : 0.5;

    const isSubPenny =
      Math.abs(p50 - safePrice) < 0.005 || Math.round(p50 * 100) === Math.round(safePrice * 100);
    const direction = isSubPenny ? 'HOLD' : p50 > safePrice ? 'UP' : 'DOWN';
    const expectedPct = ((p50 / safePrice) - 1) * 100;
    const sigmaK = Math.max(1e-5, Math.log(Math.max(p90, p50 + 1e-4) / Math.max(p10, 1e-4)) / (2 * 1.28155));

    forecastMap[h.key] = {
      key: h.key,
      steps: h.steps,
      minutes: Math.round(h.steps * 5),
      label: h.label,
      price: p50,
      p10,
      p50,
      p90,
      sigmaK,
      probUp,
      direction,
      inDeadzone: isSubPenny,
      expectedPct,
    };
  }

  const rawBias = String(rawObj?.bias || 'HOLD').toUpperCase();
  const bias = ['LONG', 'SHORT', 'HOLD'].includes(rawBias) ? rawBias : 'HOLD';
  const confRaw = Number(rawObj?.confidence);
  const confidence = Number.isFinite(confRaw)
    ? Math.max(0, Math.min(1, confRaw > 1 ? confRaw / 100 : confRaw))
    : 0.5;

  return {
    bias,
    confidence,
    pricedInAssessment: String(rawObj?.pricedInAssessment || 'Partial'),
    contrarianVsQuant: Boolean(rawObj?.contrarianVsQuant),
    summary: String(rawObj?.summary || '').trim(),
    catalysts: Array.isArray(rawObj?.catalysts) ? rawObj.catalysts.slice(0, 5) : [],
    rationale: Array.isArray(rawObj?.rationale) ? rawObj.rationale.map(String).slice(0, 5) : [],
    risks: Array.isArray(rawObj?.risks) ? rawObj.risks.map(String).slice(0, 4) : [],
    forecastMap,
  };
}

/**
 * Low-level single provider call returning { rawText, usage }.
 */
async function callProviderRaw(config, systemPrompt, userPrompt, signal) {
  const providerSpec = LLM_PROVIDERS[config.provider];
  const baseUrl = (config.baseUrl || providerSpec.defaultBaseUrl).replace(/\/+$/, '');
  const model = config.model.trim();
  const apiKey = config.apiKey.trim();

  let rawText = '';
  let usage = null;

  if (config.provider === 'gemini') {
    const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: config.temperature ?? 0.2,
          responseMimeType: 'application/json',
        },
      }),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(json?.error?.message || `Gemini HTTP ${resp.status}`);
    rawText = (json?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('\n');
    if (json?.usageMetadata) {
      usage = {
        inputTokens: json.usageMetadata.promptTokenCount ?? null,
        outputTokens: json.usageMetadata.candidatesTokenCount ?? null,
      };
    }
  } else if (config.provider === 'anthropic') {
    const url = `${baseUrl}/messages`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      signal,
      body: JSON.stringify({
        model,
        max_tokens: 1200,
        temperature: config.temperature ?? 0.2,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      }),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(json?.error?.message || `Anthropic HTTP ${resp.status}`);
    rawText = (json?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    if (json?.usage) {
      usage = {
        inputTokens: json.usage.input_tokens ?? null,
        outputTokens: json.usage.output_tokens ?? null,
      };
    }
  } else {
    const url = `${baseUrl}/chat/completions`;
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (config.provider === 'openrouter') {
      headers['HTTP-Referer'] = typeof window !== 'undefined' ? window.location.origin : 'https://localhost';
      headers['X-Title'] = 'BOCPD Intraday Predictor';
    }
    const isOpenAiReasoning = config.provider === 'openai' && /^o[134]/i.test(model);
    const body = {
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    };
    // OpenAI o1/o3/o4 reasoning models reject custom temperature
    if (!isOpenAiReasoning) {
      body.temperature = config.temperature ?? 0.2;
    }
    if ((config.provider === 'openai' || config.provider === 'openrouter') && !isOpenAiReasoning) {
      body.response_format = { type: 'json_object' };
    }
    const resp = await fetch(url, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify(body),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(json?.error?.message || `Provider HTTP ${resp.status}`);
    rawText = json?.choices?.[0]?.message?.content || '';
    if (json?.usage) {
      usage = {
        inputTokens: json.usage.prompt_tokens ?? null,
        outputTokens: json.usage.completion_tokens ?? null,
      };
    }
  }

  return { rawText, usage };
}

/**
 * Execute an on-demand LLM forecast call directly from the browser.
 * Optional `opts.debateMode = true` runs a 2-step adversarial Bull-vs-Bear debate
 * before synthesizing the final calibrated quantile forecast.
 */
export async function requestLlmForecast(config, promptContext, horizonSpecs, opts = {}) {
  const timeoutMs = typeof opts === 'number' ? opts : opts?.timeoutMs || 55000;
  const debateMode = Boolean(typeof opts === 'object' && opts?.debateMode);

  if (!isLlmConfigured(config)) {
    throw new Error('LLM provider/API key is not configured. Open LLM Setup first.');
  }

  const providerSpec = LLM_PROVIDERS[config.provider];
  const model = config.model.trim();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = performance.now();

  try {
    let debateNotes = null;
    let totalInTok = 0;
    let totalOutTok = 0;

    if (debateMode) {
      const basePrompt = buildForecastPrompt(promptContext);
      const debateSys =
        'You are running a rapid institutional Investment Committee Bull-vs-Bear adversarial debate. Return ONLY JSON: {"bullCase":"2 concise sentences","bearCase":"2 concise sentences","keyCheck":"1 sentence on what single metric breaks the tie"}.';
      const debateRes = await callProviderRaw(config, debateSys, basePrompt.userPrompt, ctrl.signal);
      if (debateRes.usage?.inputTokens) totalInTok += debateRes.usage.inputTokens;
      if (debateRes.usage?.outputTokens) totalOutTok += debateRes.usage.outputTokens;
      try {
        const dObj = extractJsonObject(debateRes.rawText);
        debateNotes = {
          bullCase: String(dObj.bullCase || '').trim(),
          bearCase: String(dObj.bearCase || '').trim(),
          keyCheck: String(dObj.keyCheck || '').trim(),
        };
      } catch {
        debateNotes = null;
      }
    }

    const { systemPrompt, userPrompt } = buildForecastPrompt({
      ...promptContext,
      debateNotes,
    });
    const finalRes = await callProviderRaw(config, systemPrompt, userPrompt, ctrl.signal);
    if (finalRes.usage?.inputTokens) totalInTok += finalRes.usage.inputTokens;
    if (finalRes.usage?.outputTokens) totalOutTok += finalRes.usage.outputTokens;

    const parsed = extractJsonObject(finalRes.rawText);
    const normalized = normalizeLlmForecast(parsed, promptContext.currentPrice, horizonSpecs);
    const latencyMs = Math.round(performance.now() - t0);

    return {
      ...normalized,
      symbol: promptContext.symbol,
      originPrice: promptContext.currentPrice,
      generatedAt: Date.now(),
      provider: config.provider,
      providerLabel: providerSpec.label,
      model,
      debateMode,
      debateNotes,
      promptUsed: { systemPrompt, userPrompt },
      latencyMs,
      usage: totalInTok > 0 ? { inputTokens: totalInTok, outputTokens: totalOutTok || null } : finalRes.usage,
    };
  } finally {
    clearTimeout(timer);
  }
}
