/**
 * Company News, Earnings & Macro Catalyst Engine.
 * Fetches live timestamped headlines (Yahoo Finance search) and upcoming earnings
 * dates (Nasdaq) via /api/events (or CORS proxy fallback), classifies each event's
 * category, relevance, impact, and directional sentiment, and computes strictly
 * causal time-decayed event pulses for BOCPD & forecasting.
 */

const CATEGORY_RULES = [
  {
    category: 'EARNINGS',
    impact: 0.95,
    pattern: /\b(earnings|eps|quarterly|q[1-4]\b|revenue|guidance|profit|outlook|results|beats estimates|misses estimates|ahead of earnings)\b/i,
  },
  {
    category: 'ANALYST',
    impact: 0.78,
    pattern: /\b(upgrade[ds]?|downgrade[ds]?|price target|outperform|underperform|overweight|underweight|buy rating|sell rating|analyst|wall street|citi|goldman|morgan stanley|jpmorgan|jefferies|wedbush|bernstein)\b/i,
  },
  {
    category: 'LEGAL/REG',
    impact: 0.85,
    pattern: /\b(sec\b|ftc\b|doj\b|antitrust|lawsuit|sued|probe|investigation|recall|fine[ds]?|penalty|tariff[s]?|ban\b|sanction|regulator|subpoena)\b/i,
  },
  {
    category: 'M&A/DEAL',
    impact: 0.82,
    pattern: /\b(acquir|acquisition|merger|buyout|takeover|partnership|deal\b|contract|alliance|joint venture|investment|stake)\b/i,
  },
  {
    category: 'PRODUCT/EXEC',
    impact: 0.70,
    pattern: /\b(launch|unveil|ai chip|ceo\b|cfo\b|resign|steps down|layoff|restructur|stock split|buyback|dividend|deliveries|robotaxi|fsd|blackwell|model)\b/i,
  },
];

const BULLISH_WORDS = [
  'beats', 'beat', 'tops', 'exceeds', 'surges', 'soars', 'jumps', 'rallies', 'gains',
  'upgrade', 'upgraded', 'raises', 'raised', 'higher', 'strong', 'record', 'boom',
  'breakthrough', 'leading', 'outperform', 'overweight', 'buy', 'bullish', 'sticking',
  'growth', 'expands', 'approval', 'approved', 'wins', 'deal', 'partnership', 'buyback',
  'optimistic', 'momentum', 'steadies', 'accelerat', 'rebound', 'profit',
];

const BEARISH_WORDS = [
  'misses', 'miss', 'falls', 'drops', 'slumps', 'plunges', 'tumbles', 'slides', 'sinks',
  'downgrade', 'downgraded', 'cuts', 'cut', 'lower', 'weak', 'warning', 'warns', 'risk',
  'lawsuit', 'sued', 'probe', 'investigation', 'antitrust', 'recall', 'delay', 'delayed',
  'layoffs', 'underperform', 'underweight', 'sell', 'bearish', 'worries', 'concern',
  'tariff', 'ban', 'fine', 'loss', 'decline', 'slowdown', 'headwind', 'shortfall',
];

export function scoreHeadline(raw, symbol, companyName = '') {
  const title = (raw.title || '').trim();
  const sym = symbol.trim().toUpperCase();
  const lowerTitle = title.toLowerCase();
  const companyToken = companyName
    .split(/[\s,\.]+/)[0]
    ?.toLowerCase()
    .replace(/[^a-z0-9]/g, '');

  // Determine event category & base impact
  let category = raw.category || 'NEWS';
  let baseImpact = raw.impact ?? 0.32;
  if (!raw.category) {
    for (const rule of CATEGORY_RULES) {
      if (rule.pattern.test(title)) {
        category = rule.category;
        baseImpact = rule.impact;
        break;
      }
    }
  }

  // Relevance: direct company/ticker mention vs broad market roundup
  const related = Array.isArray(raw.relatedTickers) ? raw.relatedTickers : [];
  const directMention =
    new RegExp(`\\b${sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(title) ||
    (companyToken && companyToken.length >= 3 && lowerTitle.includes(companyToken));
  const isRoundup = related.length >= 5 && !directMention;
  const relevance = raw.manual ? 1.0 : directMention ? 1.0 : isRoundup ? 0.32 : related.includes(sym) ? 0.65 : 0.25;

  // Sentiment scoring in [-1, +1]
  let sentiment = typeof raw.sentiment === 'number' ? raw.sentiment : 0;
  if (typeof raw.sentiment !== 'number') {
    let bullHits = 0;
    let bearHits = 0;
    for (const w of BULLISH_WORDS) {
      if (lowerTitle.includes(w)) bullHits += 1;
    }
    for (const w of BEARISH_WORDS) {
      if (lowerTitle.includes(w)) bearHits += 1;
    }
    if (bullHits + bearHits > 0) {
      sentiment = (bullHits - bearHits) / Math.max(2, bullHits + bearHits);
    }
  }
  sentiment = Math.max(-1, Math.min(1, sentiment));

  const effectiveImpact = Math.max(0.1, Math.min(1.0, baseImpact * relevance));

  return {
    id: raw.id || `${raw.time}-${Math.random().toString(36).slice(2, 7)}`,
    time: raw.time,
    title,
    publisher: raw.publisher || (raw.manual ? 'Manual Catalyst' : 'Market Wire'),
    link: raw.link || '',
    category,
    relevance,
    impact: effectiveImpact,
    sentiment,
    manual: Boolean(raw.manual),
  };
}

const ET_DAY_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function computeDaysToEarnings(earningsInfoOrStr, nowMs = Date.now()) {
  if (!earningsInfoOrStr) return null;
  let targetIso = null;
  if (typeof earningsInfoOrStr === 'object' && earningsInfoOrStr.isoDate) {
    targetIso = earningsInfoOrStr.isoDate;
  } else {
    const str = typeof earningsInfoOrStr === 'object' ? earningsInfoOrStr.date : earningsInfoOrStr;
    if (!str) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(str.trim())) {
      targetIso = str.trim();
    } else {
      const parsed = Date.parse(str);
      if (!Number.isFinite(parsed)) return null;
      const d = new Date(parsed);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      targetIso = `${y}-${m}-${day}`;
    }
  }

  const todayEtIso = ET_DAY_FMT.format(new Date(nowMs)); // YYYY-MM-DD in ET
  const [ty, tm, td] = targetIso.split('-').map(Number);
  const [ny, nm, nd] = todayEtIso.split('-').map(Number);
  const targetUtc = Date.UTC(ty, tm - 1, td);
  const todayUtc = Date.UTC(ny, nm - 1, nd);
  return Math.round((targetUtc - todayUtc) / (24 * 60 * 60 * 1000));
}

export function normalizeCorporateAction(action, symbol) {
  const type = (action.type || 'ACTION').toUpperCase();
  const isSplit = type === 'SPLIT';
  const isDiv = type === 'DIVIDEND';
  const isAnalyst = type === 'ANALYST';
  return {
    id: action.id || `${type}-${action.time}`,
    time: action.time,
    title: action.title || `${symbol} ${type}`,
    publisher: action.publisher || (action.upcoming ? 'Nasdaq Calendar' : 'Corporate Action'),
    link: '',
    category: isSplit ? 'SPLIT' : isDiv ? 'DIVIDEND' : isAnalyst ? 'ANALYST' : 'CAPGAIN',
    relevance: 1.0,
    impact: isSplit ? 0.88 : isAnalyst ? 0.78 : isDiv ? 0.55 : 0.45,
    sentiment: typeof action.sentiment === 'number' ? action.sentiment : 0,
    manual: false,
    isCorpAction: true,
    upcoming: Boolean(action.upcoming),
    amount: action.amount ?? null,
    ratio: action.ratio ?? null,
  };
}

/**
 * Compute Post-Earnings Announcement Drift (PEAD — Ball & Brown 1968; Bernard & Thomas 1989)
 * profile from the last 4 quarters of Yahoo earnings surprise history.
 */
export function computePeadProfile(earningsInfo) {
  const hist = earningsInfo?.surpriseHistory || [];
  const valid = hist.filter((q) => typeof q.surpriseRaw === 'number' && Number.isFinite(q.surpriseRaw));
  if (!valid.length) {
    return { beats: 0, misses: 0, total: 0, avgSurprisePct: 0, peadBias: 0, label: '' };
  }
  const beats = valid.filter((q) => q.surpriseRaw > 0.005).length;
  const misses = valid.filter((q) => q.surpriseRaw < -0.005).length;
  const avgRaw = valid.reduce((s, q) => s + q.surpriseRaw, 0) / valid.length;
  const avgSurprisePct = avgRaw * 100;
  // Subtle bounded PEAD directional bias in [-0.15, +0.15], weighted by consistency
  const consistency = (beats - misses) / valid.length;
  const peadBias = Math.max(-0.15, Math.min(0.15, Math.tanh(avgRaw * 4) * 0.10 + consistency * 0.05));
  const label = `${beats}/${valid.length} beats (${avgSurprisePct >= 0 ? '+' : ''}${avgSurprisePct.toFixed(1)}% avg)`;
  return { beats, misses, total: valid.length, avgSurprisePct, peadBias, label };
}

/**
 * Strictly causal event impulse at timestamp `barTimeMs`:
 * Only considers events published at or before `barTimeMs`.
 *  - Directional sentiment decays with ~35-minute half-life
 *  - Priced-In Discounting (Fama 1970 / Catalyst Forecast Training 2026):
 *    attenuates directional sentiment if the stock already moved in the headline's
 *    direction (excess of benchmark beta) since 15m before publication, while
 *    preserving full volatility / hazard expansion.
 *  - Volatility / changepoint intensity decays with ~90-minute half-life
 *  - Upcoming earnings within 2 trading days adds baseline pre-earnings vol & hazard boost
 */
export function evaluateEventPulseAt(
  barTimeMs,
  scoredEvents = [],
  daysToEarnings = null,
  priceContext = null
) {
  const dirHalfLifeMs = 35 * 60 * 1000;
  const volHalfLifeMs = 90 * 60 * 1000;
  const maxAgeMs = 6 * 60 * 60 * 1000; // 6 hours

  const bars = priceContext?.bars || null;
  const barIdx = typeof priceContext?.barIdx === 'number' ? priceContext.barIdx : (bars ? bars.length - 1 : -1);
  const benchByTime = priceContext?.benchByTime || null;
  const beta = Number.isFinite(priceContext?.beta) ? Math.max(0.2, Math.min(2.5, priceContext.beta)) : 1.0;
  const recentStd = Math.max(priceContext?.recentStd || 0.002, 0.0008);
  const peadBias = Number.isFinite(priceContext?.peadBias) ? priceContext.peadBias : 0;

  // Helper: strictly causal excess move from (eventTime - 15m) to barIdx
  const computeExcessMoveSince = (evTimeMs) => {
    if (!bars || barIdx <= 0) return 0;
    const curBar = bars[barIdx];
    if (!curBar || curBar.close <= 0) return 0;
    const anchorTarget = evTimeMs - 15 * 60 * 1000;
    // Walk backward causally from barIdx to find pre-event anchor bar
    let anchorIdx = Math.max(0, barIdx - 1);
    for (let j = barIdx - 1; j >= Math.max(0, barIdx - 80); j--) {
      anchorIdx = j;
      if (bars[j].time <= anchorTarget) break;
    }
    const anchorBar = bars[anchorIdx];
    if (!anchorBar || anchorBar.close <= 0) return 0;
    const stockRet = Math.log(curBar.close / anchorBar.close);

    let benchRet = 0;
    if (benchByTime) {
      const bCur = benchByTime.get(curBar.time);
      const bAnc = benchByTime.get(anchorBar.time);
      if (bCur && bAnc && bCur.close > 0 && bAnc.close > 0) {
        benchRet = Math.log(bCur.close / bAnc.close);
      }
    }
    return stockRet - beta * benchRet;
  };

  let rawSentimentSum = 0;
  let sentimentSum = 0;
  let intensitySum = 0;
  let peakIntensity = 0;
  let activeCount = 0;
  let latestEvent = null;
  let pricedInWeightSum = 0;
  let pricedInWeighted = 0;

  for (const ev of scoredEvents) {
    if (!ev || ev.time > barTimeMs) continue; // strictly causal!
    const ageMs = barTimeMs - ev.time;
    if (ageMs < 0 || ageMs > maxAgeMs) continue;

    const dirDecay = Math.exp((-Math.LN2 * ageMs) / dirHalfLifeMs);
    const volDecay = Math.exp((-Math.LN2 * ageMs) / volHalfLifeMs);

    const wInt = ev.impact * volDecay;
    const rawDirContrib = ev.sentiment * ev.impact * dirDecay;

    // Priced-In Attenuation: if stock already moved in the news direction, discount chasing
    let pricedIn = 0;
    if (Math.abs(ev.sentiment) > 0.08 && bars && barIdx > 0 && !(ev.manual && ageMs < 60_000)) {
      const excessMove = computeExcessMoveSince(ev.time);
      const alignedMove = Math.sign(ev.sentiment) * excessMove;
      if (alignedMove > 0) {
        const expectedCatalystMove = Math.max(recentStd * 2.4 * (0.6 + ev.impact), 0.003);
        pricedIn = Math.max(0, Math.min(0.90, alignedMove / (expectedCatalystMove * 1.45)));
      }
      const wDir = Math.abs(rawDirContrib);
      pricedInWeighted += pricedIn * wDir;
      pricedInWeightSum += wDir;
    }

    rawSentimentSum += rawDirContrib;
    sentimentSum += rawDirContrib * (1 - pricedIn);
    intensitySum += wInt;
    if (wInt > peakIntensity) peakIntensity = wInt;
    if (volDecay > 0.2) activeCount += 1;
    if (!latestEvent || ev.time > latestEvent.time) {
      latestEvent = ev;
    }
  }

  // Diminishing returns for multiple routine headlines so normal chatter doesn't saturate
  // the volatility cone, while a fresh high-impact catalyst (e.g. Earnings/Legal) spikes it.
  const combinedIntensity = peakIntensity + 0.32 * Math.max(0, intensitySum - peakIntensity);
  const dampedNewsIntensity = 1.25 * (1 - Math.exp(-combinedIntensity));

  // Earnings proximity adds regime-uncertainty & volatility expansion (without directional bias)
  let earningsProximityBoost = 0;
  if (typeof daysToEarnings === 'number' && daysToEarnings >= -1 && daysToEarnings <= 2) {
    earningsProximityBoost = daysToEarnings <= 0 ? 0.55 : daysToEarnings === 1 ? 0.35 : 0.20;
  }

  // Blend subtle PEAD prior when stock has a consistent earnings surprise track record
  const peadContrib = earningsProximityBoost > 0 ? peadBias * 0.8 : peadBias * 0.25;
  const intensity = Math.min(1.5, dampedNewsIntensity + earningsProximityBoost);
  const rawSentiment = Math.tanh(rawSentimentSum + peadContrib);
  const sentiment = Math.tanh(sentimentSum + peadContrib);
  const pricedInRatio = pricedInWeightSum > 1e-6 ? pricedInWeighted / pricedInWeightSum : 0;

  return {
    intensity, // [0, 1.5] drives BOCPD hazard & uncertainty cone widening
    sentiment, // [-1, +1] priced-in adjusted directional pulse
    rawSentiment,
    pricedInRatio, // [0, 0.90] fraction of active directional news already priced into stock
    peadContrib,
    activeCount,
    earningsProximityBoost,
    latestEvent,
  };
}

const eventsCache = new Map();
const EVENTS_TTL_MS = 120_000;

export async function fetchTickerEvents(symbol, customProxy = '') {
  const sym = symbol.trim().toUpperCase();
  const cached = eventsCache.get(sym);
  if (cached && Date.now() - cached.ts < EVENTS_TTL_MS) {
    return cached.data;
  }

  const isLocalHost =
    typeof window !== 'undefined' &&
    ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);

  const fetchJson = async (url, timeoutMs = 4000) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.json();
    } finally {
      clearTimeout(timer);
    }
  };

  let payload = null;
  if (isLocalHost) {
    try {
      payload = await fetchJson(`/api/events?symbol=${encodeURIComponent(sym)}`, 9000);
    } catch {
      payload = null;
    }
  }

  // Fallback for static hosting (GitHub Pages): race custom proxy + public CORS proxies
  let liveUnavailable = false;
  if (!payload) {
    const proxies = [
      ...(customProxy.trim()
        ? [async (u) => fetchJson(`${customProxy.trim()}${encodeURIComponent(u)}`, 5000)]
        : []),
      async (u) => fetchJson(`https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`, 5500),
      async (u) => {
        const w = await fetchJson(`https://api.allorigins.win/get?url=${encodeURIComponent(u)}`, 5500);
        if (!w || !w.contents) throw new Error('Empty allorigins wrapper');
        return JSON.parse(w.contents);
      },
      async (u) => fetchJson(`https://corsproxy.io/?url=${encodeURIComponent(u)}`, 4000),
      async (u) => fetchJson(`https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(u)}`, 4000),
    ];
    const fetchViaProxies = async (targetUrl) => {
      try {
        return await Promise.any(proxies.map((fn) => fn(targetUrl)));
      } catch {
        return null;
      }
    };

    const todayEtIso = ET_DAY_FMT.format(new Date());
    const [searchRaw, corpRaw, earnCalRaw, anaRaw] = await Promise.all([
      fetchViaProxies(`https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(sym)}&newsCount=12&quotesCount=1`),
      fetchViaProxies(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=5y&interval=1mo&events=div,splits,capitalGain`),
      fetchViaProxies(`https://api.nasdaq.com/api/calendar/earnings?date=${todayEtIso}`),
      fetchViaProxies(`https://api.nasdaq.com/api/analyst/${encodeURIComponent(sym)}/earnings-date`),
    ]);

    if (!searchRaw && !corpRaw && !earnCalRaw && !anaRaw) {
      liveUnavailable = true;
    }

    if (searchRaw || corpRaw || earnCalRaw || anaRaw) {
      const calRows = earnCalRaw?.data?.rows || [];
      const calMatch = calRows.find((r) => (r.symbol || '').toUpperCase() === sym);
      let earningsObj = null;
      if (calMatch) {
        const timing = (calMatch.time || '').includes('after')
          ? 'After Hours'
          : (calMatch.time || '').includes('pre')
          ? 'Pre-Market'
          : '';
        earningsObj = {
          date: new Date(`${todayEtIso}T16:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }),
          isoDate: todayEtIso,
          timing,
          epsForecast: calMatch.epsForecast || null,
          lastYearEps: calMatch.lastYearEPS || null,
          fiscalQuarter: calMatch.fiscalQuarterEnding || null,
          source: 'Nasdaq Calendar',
        };
      } else {
        const ann = anaRaw?.data?.announcement || '';
        const datePart = ann.includes(':') ? ann.split(':').slice(1).join(':').trim() : '';
        if (datePart) {
          earningsObj = { date: datePart, source: 'Nasdaq Analyst' };
        }
      }

      const cRes = corpRaw?.chart?.result?.[0];
      const metaPrice = cRes?.meta?.regularMarketPrice || null;
      const evMap = cRes?.events || {};
      const corpList = [];
      const divList = [];
      for (const d of Object.values(evMap.dividends || {})) {
        if (d.date && d.amount != null) {
          divList.push({ time: d.date * 1000, amount: Number(d.amount) });
          corpList.push({
            id: `div-${d.date}`,
            type: 'DIVIDEND',
            time: d.date * 1000,
            amount: Number(d.amount),
            title: `Cash Dividend $${Number(d.amount).toFixed(2)}/sh (Ex-Div)`,
          });
        }
      }
      for (const sp of Object.values(evMap.splits || {})) {
        if (sp.date) {
          const ratio = sp.splitRatio || `${sp.numerator}:${sp.denominator}`;
          corpList.push({
            id: `split-${sp.date}`,
            type: 'SPLIT',
            time: sp.date * 1000,
            ratio,
            title: `Stock Split (${ratio})`,
          });
        }
      }
      divList.sort((a, b) => a.time - b.time);
      const lastDiv = divList[divList.length - 1] || null;
      const ttmSum = divList
        .filter((d) => Date.now() - d.time <= 366 * 86400 * 1000)
        .reduce((s, d) => s + d.amount, 0);
      const dividendInfo = lastDiv
        ? {
            annualized: ttmSum > 0 ? `$${ttmSum.toFixed(2)}` : null,
            yieldPct: ttmSum > 0 && metaPrice ? `${((ttmSum / metaPrice) * 100).toFixed(2)}%` : null,
            exDividendDate: new Date(lastDiv.time).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }),
            lastAmount: lastDiv.amount,
          }
        : null;

      payload = {
        symbol: sym,
        companyName: searchRaw?.quotes?.[0]?.shortname || sym,
        earnings: earningsObj,
        earningsDate: earningsObj?.date || null,
        dividendInfo,
        corporateActions: corpList.sort((a, b) => b.time - a.time).slice(0, 16),
        news: (searchRaw?.news || [])
          .filter((n) => n.providerPublishTime && n.title)
          .map((n, idx) => ({
            id: n.uuid || `${n.providerPublishTime}-${idx}`,
            time: n.providerPublishTime * 1000,
            title: n.title,
            publisher: n.publisher || '',
            link: n.link || '',
            relatedTickers: n.relatedTickers || [],
          })),
      };
    }
  }

  const companyName = payload?.companyName || sym;
  const earnings = payload?.earnings || (payload?.earningsDate ? { date: payload.earningsDate } : null);
  const earningsDate = earnings?.date || payload?.earningsDate || null;
  const daysToEarnings = computeDaysToEarnings(earnings || earningsDate);
  const dividendInfo = payload?.dividendInfo || null;
  const corporateActions = (payload?.corporateActions || [])
    .map((a) => normalizeCorporateAction(a, sym))
    .sort((a, b) => b.time - a.time);

  const newsEvents = (payload?.news || [])
    .map((item) => scoreHeadline(item, sym, companyName))
    .sort((a, b) => b.time - a.time);

  // Include recent corporate actions (last 14 days or upcoming) in active causal events
  const fourteenDaysMs = 14 * 24 * 60 * 60 * 1000;
  const nowMs = Date.now();
  const recentCorpEvents = corporateActions.filter(
    (a) => a.upcoming || nowMs - a.time <= fourteenDaysMs
  );
  const events = [...recentCorpEvents, ...newsEvents].sort((a, b) => b.time - a.time);

  const result = {
    symbol: sym,
    companyName,
    earnings,
    earningsDate,
    daysToEarnings,
    dividendInfo,
    corporateActions,
    events,
    liveUnavailable,
    fetchedAt: Date.now(),
  };
  if (!liveUnavailable) {
    eventsCache.set(sym, { ts: Date.now(), data: result });
  }
  return result;
}
