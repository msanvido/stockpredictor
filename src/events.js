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

export function computeDaysToEarnings(earningsDateStr, nowMs = Date.now()) {
  if (!earningsDateStr) return null;
  const parsed = Date.parse(earningsDateStr);
  if (!Number.isFinite(parsed)) return null;
  return Math.ceil((parsed - nowMs) / (24 * 60 * 60 * 1000));
}

/**
 * Strictly causal event impulse at timestamp `barTimeMs`:
 * Only considers events published at or before `barTimeMs`.
 *  - Directional sentiment decays with ~35-minute half-life
 *  - Volatility / changepoint intensity decays with ~90-minute half-life
 *  - Upcoming earnings within 2 trading days adds baseline pre-earnings vol & hazard boost
 */
export function evaluateEventPulseAt(barTimeMs, scoredEvents = [], daysToEarnings = null) {
  const dirHalfLifeMs = 35 * 60 * 1000;
  const volHalfLifeMs = 90 * 60 * 1000;
  const maxAgeMs = 6 * 60 * 60 * 1000; // 6 hours

  let sentimentSum = 0;
  let intensitySum = 0;
  let peakIntensity = 0;
  let activeCount = 0;
  let latestEvent = null;

  for (const ev of scoredEvents) {
    if (!ev || ev.time > barTimeMs) continue; // strictly causal!
    const ageMs = barTimeMs - ev.time;
    if (ageMs < 0 || ageMs > maxAgeMs) continue;

    const dirDecay = Math.exp((-Math.LN2 * ageMs) / dirHalfLifeMs);
    const volDecay = Math.exp((-Math.LN2 * ageMs) / volHalfLifeMs);

    const wInt = ev.impact * volDecay;
    sentimentSum += ev.sentiment * ev.impact * dirDecay;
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

  const intensity = Math.min(1.5, dampedNewsIntensity + earningsProximityBoost);
  const sentiment = Math.tanh(sentimentSum);

  return {
    intensity, // [0, 1.5] drives BOCPD hazard & uncertainty cone widening
    sentiment, // [-1, +1] drives BOCPD reset prior tilt & short-horizon drift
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
      payload = await fetchJson(`/api/events?symbol=${encodeURIComponent(sym)}`, 6000);
    } catch {
      payload = null;
    }
  }

  // Fallback for static hosting (GitHub Pages): try custom proxy if provided
  if (!payload && customProxy.trim()) {
    try {
      const target = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(sym)}&newsCount=12&quotesCount=1`;
      const raw = await fetchJson(`${customProxy.trim()}${encodeURIComponent(target)}`, 3500);
      payload = {
        symbol: sym,
        companyName: raw.quotes?.[0]?.shortname || sym,
        earningsDate: null,
        news: (raw.news || [])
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
    } catch {
      payload = null;
    }
  }

  const companyName = payload?.companyName || sym;
  const earningsDate = payload?.earningsDate || null;
  const daysToEarnings = computeDaysToEarnings(earningsDate);
  const events = (payload?.news || [])
    .map((item) => scoreHeadline(item, sym, companyName))
    .sort((a, b) => b.time - a.time);

  const result = {
    symbol: sym,
    companyName,
    earningsDate,
    daysToEarnings,
    events,
    fetchedAt: Date.now(),
  };
  eventsCache.set(sym, { ts: Date.now(), data: result });
  return result;
}
