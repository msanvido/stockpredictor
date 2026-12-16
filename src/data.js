/**
 * Browser-side Yahoo Finance 5-minute intraday fetcher with CORS proxy fallback
 * + offline/after-hours realistic synthetic fallback so the tool always runs.
 */

const PROXIES = [
  (url) => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`,
  (url) => `https://corsproxy.io/?${encodeURIComponent(url)}`,
  (url) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`,
];

let publicProxiesDownUntil = 0;

async function fetchJsonWithTimeout(url, timeoutMs = 3500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

function parseYahooChart(json, symbol) {
  const result = json?.chart?.result?.[0];
  if (!result || !result.timestamp) return null;

  const ts = result.timestamp;
  const quote = result.indicators?.quote?.[0];
  if (!quote) return null;

  const bars = [];
  let lastRawClose = null;
  let lastRawTime = 0;

  for (let i = 0; i < ts.length; i++) {
    const close = quote.close?.[i];
    const open = quote.open?.[i];
    const high = quote.high?.[i];
    const low = quote.low?.[i];
    if (close == null || open == null) continue;
    const barTime = ts[i] * 1000;
    const barHigh = high ?? close;
    const barLow = low ?? close;
    const barVol = quote.volume?.[i] ?? 0;
    lastRawClose = close;
    lastRawTime = barTime;

    // Yahoo Finance often appends an in-progress mid-bar quote (e.g., 3:34 after 3:30).
    // Merge it into the current 5m bar instead of creating a phantom extra bar.
    const prev = bars[bars.length - 1];
    if (prev && barTime - prev.time < 270_000) {
      prev.close = close;
      prev.high = Math.max(prev.high, barHigh);
      prev.low = Math.min(prev.low, barLow);
      prev.volume = Math.max(prev.volume, barVol);
      continue;
    }

    bars.push({
      time: barTime,
      open,
      high: barHigh,
      low: barLow,
      close,
      volume: barVol,
    });
  }

  if (bars.length < 30) return null;
  const regTimeMs = (result.meta?.regularMarketTime || 0) * 1000;
  const liveTime = Math.max(regTimeMs, lastRawTime) || bars[bars.length - 1].time;
  const livePrice =
    lastRawTime >= regTimeMs && lastRawClose != null
      ? lastRawClose
      : result.meta?.regularMarketPrice ?? bars[bars.length - 1].close;

  return {
    ticker: symbol,
    source: 'Yahoo Finance (Live 5m)',
    currency: result.meta?.currency || 'USD',
    quote: {
      livePrice,
      liveTime,
      regularMarketPrice: result.meta?.regularMarketPrice ?? null,
      previousClose: result.meta?.previousClose ?? result.meta?.chartPreviousClose ?? null,
    },
    bars,
  };
}

export async function fetchIntradayBars(ticker, customProxy = '') {
  const symbol = ticker.trim().toUpperCase();
  const targetUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    symbol
  )}?range=5d&interval=5m&includePrePost=true`;

  const isLocalHost =
    typeof window !== 'undefined' &&
    ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);

  // 1. Custom proxy first if user explicitly entered one
  const proxyPrefix = typeof customProxy === 'string' ? customProxy.trim() : '';
  if (proxyPrefix) {
    try {
      const json = await fetchJsonWithTimeout(`${proxyPrefix}${encodeURIComponent(targetUrl)}`, 4000);
      const parsed = parseYahooChart(json, symbol);
      if (parsed) return parsed;
    } catch {
      // fall through
    }
  }

  // 2. Local server.py same-origin proxy (fast, zero CORS)
  if (isLocalHost) {
    try {
      const localUrl = `/api/chart?symbol=${encodeURIComponent(symbol)}&range=5d&interval=5m&includePrePost=true`;
      const json = await fetchJsonWithTimeout(localUrl, 6000);
      const parsed = parseYahooChart(json, symbol);
      if (parsed) return parsed;
    } catch {
      // fall through
    }
  }

  // 3. Race public CORS proxies in parallel with a tight timeout so static hosting never hangs
  if (Date.now() >= publicProxiesDownUntil) {
    try {
      const parsed = await Promise.any(
        PROXIES.map(async (buildUrl) => {
          const json = await fetchJsonWithTimeout(buildUrl(targetUrl), 4500);
          const result = parseYahooChart(json, symbol);
          if (!result) throw new Error('Invalid Yahoo payload');
          return result;
        })
      );
      if (parsed) return parsed;
    } catch {
      // Short circuit-breaker so switching tickers stays instant when public proxies are down
      publicProxiesDownUntil = Date.now() + 60_000;
    }
  }

  // 4. Fallback: generate realistic 5-day 5m regime-switching intraday bars
  const synthBars = generateSyntheticBars(symbol, 300);
  const lastSynth = synthBars[synthBars.length - 1];
  return {
    ticker: symbol,
    source: 'Simulated Feed (Offline Fallback)',
    currency: 'USD',
    quote: {
      livePrice: lastSynth.close,
      liveTime: lastSynth.time,
      regularMarketPrice: lastSynth.close,
      previousClose: synthBars[Math.max(0, synthBars.length - 78)].close,
    },
    bars: synthBars,
  };
}

function parseOneMinuteBars(json) {
  const result = json?.chart?.result?.[0];
  const ts = result?.timestamp;
  const quote = result?.indicators?.quote?.[0];
  const closes = quote?.close;
  if (!ts || !closes) return null;
  const out = [];
  for (let i = 0; i < ts.length; i++) {
    const c = closes[i];
    if (c == null || !Number.isFinite(c)) continue;
    const o = Number.isFinite(quote.open?.[i]) ? quote.open[i] : c;
    const h = Number.isFinite(quote.high?.[i]) ? quote.high[i] : Math.max(o, c);
    const l = Number.isFinite(quote.low?.[i]) ? quote.low[i] : Math.min(o, c);
    const v = Number.isFinite(quote.volume?.[i]) ? quote.volume[i] : 0;
    // Align timestamp to exact minute boundary
    const time = Math.round((ts[i] * 1000) / 60_000) * 60_000;
    const prev = out[out.length - 1];
    if (prev && prev.time === time) {
      prev.close = c;
      prev.high = Math.max(prev.high, h);
      prev.low = Math.min(prev.low, l);
      prev.volume = Math.max(prev.volume, v);
    } else {
      out.push({ time, open: o, high: h, low: l, close: c, volume: v });
    }
  }
  return out.length >= 10 ? out : null;
}

/**
 * Fetch 1-minute intraday bars (up to 5 days) for exact causal +1m forecast scoring.
 */
export async function fetchOneMinuteBars(ticker, customProxy = '') {
  const symbol = ticker.trim().toUpperCase();
  const targetUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    symbol
  )}?range=5d&interval=1m&includePrePost=true`;

  const isLocalHost =
    typeof window !== 'undefined' &&
    ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);

  const proxyPrefix = typeof customProxy === 'string' ? customProxy.trim() : '';
  if (proxyPrefix) {
    try {
      const json = await fetchJsonWithTimeout(`${proxyPrefix}${encodeURIComponent(targetUrl)}`, 4000);
      const bars = parseOneMinuteBars(json);
      if (bars) return bars;
    } catch {}
  }

  if (isLocalHost) {
    try {
      const localUrl = `/api/chart?symbol=${encodeURIComponent(symbol)}&range=5d&interval=1m&includePrePost=true`;
      const json = await fetchJsonWithTimeout(localUrl, 6000);
      const bars = parseOneMinuteBars(json);
      if (bars) return bars;
    } catch {}
  }

  if (Date.now() >= publicProxiesDownUntil) {
    try {
      const bars = await Promise.any(
        PROXIES.map(async (buildUrl) => {
          const json = await fetchJsonWithTimeout(buildUrl(targetUrl), 4500);
          const parsed = parseOneMinuteBars(json);
          if (!parsed) throw new Error('Invalid 1m payload');
          return parsed;
        })
      );
      if (bars) return bars;
    } catch {}
  }

  return null;
}

function hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function generateSyntheticBars(symbol, count = 300) {
  let seed = hashSeed(symbol);
  const rand = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const randn = () => {
    const u1 = Math.max(1e-7, rand());
    const u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };

  const basePrices = { TSLA: 350, META: 610, NVDA: 142, AAPL: 242, MSFT: 445, AMZN: 225, SPY: 605 };
  let price = basePrices[symbol] || 150 + (seed % 200);
  const now = Date.now();
  const fiveMin = 5 * 60 * 1000;
  const start = now - count * fiveMin;

  let regimeDrift = 0.00015;
  let regimeVol = 0.0028;
  const bars = [];

  for (let i = 0; i < count; i++) {
    if (i > 0 && rand() < 0.028) {
      // Regime shift!
      regimeDrift = (rand() - 0.48) * 0.0012;
      regimeVol = 0.0018 + rand() * 0.0038;
    }
    const r = regimeDrift + regimeVol * randn();
    const open = price;
    const close = open * Math.exp(r);
    const wick = Math.abs(randn()) * regimeVol * open * 0.5;
    bars.push({
      time: start + i * fiveMin,
      open,
      high: Math.max(open, close) + wick,
      low: Math.min(open, close) - wick,
      close,
      volume: Math.round(50000 + rand() * 250000),
    });
    price = close;
  }
  return bars;
}

/**
 * Generate one realistic next 5m tick for Demo/Live-Sim stepping
 */
export function generateNextTick(lastBar) {
  const drift = (Math.random() - 0.49) * 0.0008;
  const vol = 0.0026;
  const u1 = Math.max(1e-7, Math.random());
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * Math.random());
  const close = lastBar.close * Math.exp(drift + vol * z);
  return {
    time: lastBar.time + 5 * 60 * 1000,
    open: lastBar.close,
    high: Math.max(lastBar.close, close) * (1 + Math.random() * 0.0008),
    low: Math.min(lastBar.close, close) * (1 - Math.random() * 0.0008),
    close,
    volume: Math.round(60000 + Math.random() * 180000),
  };
}
