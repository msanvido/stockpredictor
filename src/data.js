/**
 * Browser-side Yahoo Finance 5-minute intraday fetcher with CORS proxy fallback
 * + offline/after-hours realistic synthetic fallback so the tool always runs.
 */

const PROXIES = [
  (url) => `https://corsproxy.io/?${encodeURIComponent(url)}`,
  (url) => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`,
  (url) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`,
];

export async function fetchIntradayBars(ticker, customProxy = '') {
  const symbol = ticker.trim().toUpperCase();
  const targetUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    symbol
  )}?range=5d&interval=5m&includePrePost=true`;

  const localEndpoint = () =>
    `/api/chart?symbol=${encodeURIComponent(symbol)}&range=5d&interval=5m&includePrePost=true`;

  const isLocalHost =
    typeof window !== 'undefined' &&
    ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);

  const localCandidates = isLocalHost
    ? [{ url: localEndpoint(), via: 'Local Live Feed' }]
    : [];

  const candidates = customProxy.trim()
    ? [
        { url: `${customProxy.trim()}${encodeURIComponent(targetUrl)}`, via: 'Custom Proxy' },
        ...localCandidates,
        ...PROXIES.map((fn) => ({ url: fn(targetUrl), via: 'Public Proxy' })),
      ]
    : [
        ...localCandidates,
        ...PROXIES.map((fn) => ({ url: fn(targetUrl), via: 'Public Proxy' })),
      ];

  for (const candidate of candidates) {
    try {
      const resp = await fetch(candidate.url, { cache: 'no-store' });
      if (!resp.ok) continue;
      const json = await resp.json();
      const result = json?.chart?.result?.[0];
      if (!result || !result.timestamp) continue;

      const ts = result.timestamp;
      const quote = result.indicators?.quote?.[0];
      if (!quote) continue;

      const bars = [];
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

      if (bars.length >= 30) {
        return {
          ticker: symbol,
          source: 'Yahoo Finance (Live 5m)',
          currency: result.meta?.currency || 'USD',
          bars,
        };
      }
    } catch {
      // Try next candidate
    }
  }

  // Fallback: generate realistic 5-day 5m regime-switching intraday bars
  return {
    ticker: symbol,
    source: 'Simulated Feed (Offline Fallback)',
    currency: 'USD',
    bars: generateSyntheticBars(symbol, 300),
  };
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
