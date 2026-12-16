/**
 * Optional Browser-Only Real-Time Level-1 / Order-Book Imbalance (OFI) WebSocket Client.
 * Credentials are stored strictly in browser localStorage (never sent to any backend).
 *
 * Supported providers:
 *  - Finnhub (free tier): wss://ws.finnhub.io?token=API_KEY (real-time US trades)
 *  - Alpaca IEX (free tier): wss://stream.data.alpaca.markets/v2/iex (real-time L1 bid/ask + trades)
 *  - Polygon.io: wss://socket.polygon.io/stocks (real-time L1 quotes + trades)
 */

export const WS_STORAGE_KEY = 'bocpd_ws_config_v1';

export const WS_PROVIDERS = {
  none: {
    id: 'none',
    label: 'Disabled (Yahoo OHLCV proxy)',
    needsKey: false,
    needsSecret: false,
    hint: 'Uses Yahoo Finance 1m/5m bars without a real-time WebSocket feed.',
  },
  finnhub: {
    id: 'finnhub',
    label: 'Finnhub (Free Real-Time Trades WS)',
    needsKey: true,
    needsSecret: false,
    keyPlaceholder: 'Finnhub API token...',
    hint: 'Free Finnhub token streams live US trades directly to your browser and computes Lee-Ready signed trade-flow OFI.',
  },
  alpaca: {
    id: 'alpaca',
    label: 'Alpaca Markets IEX (Free L1 Quotes + Trades)',
    needsKey: true,
    needsSecret: true,
    keyPlaceholder: 'APCA-API-KEY-ID...',
    secretPlaceholder: 'APCA-API-SECRET-KEY...',
    hint: 'Free Alpaca IEX keys stream live Level-1 bid/ask size imbalance, spread (bps), and trade-at-ask vs trade-at-bid delta.',
  },
  polygon: {
    id: 'polygon',
    label: 'Polygon.io (Stocks L1 Quotes + Trades)',
    needsKey: true,
    needsSecret: false,
    keyPlaceholder: 'Polygon API key...',
    hint: 'Streams real-time L1 quotes and trades from wss://socket.polygon.io/stocks.',
  },
};

export function loadWsConfig() {
  const defaults = { provider: 'none', apiKey: '', apiSecret: '' };
  try {
    const raw = window.localStorage?.getItem(WS_STORAGE_KEY);
    if (!raw) return defaults;
    const p = JSON.parse(raw);
    const provider = p?.provider && WS_PROVIDERS[p.provider] ? p.provider : 'none';
    return {
      provider,
      apiKey: String(p?.apiKey || ''),
      apiSecret: String(p?.apiSecret || ''),
    };
  } catch {
    return defaults;
  }
}

export function saveWsConfig(cfg) {
  const provider = cfg?.provider && WS_PROVIDERS[cfg.provider] ? cfg.provider : 'none';
  const clean = {
    provider,
    apiKey: String(cfg?.apiKey || '').trim(),
    apiSecret: String(cfg?.apiSecret || '').trim(),
  };
  try {
    window.localStorage?.setItem(WS_STORAGE_KEY, JSON.stringify(clean));
  } catch {}
  return clean;
}

export function clearWsKeys() {
  return saveWsConfig({ provider: 'none', apiKey: '', apiSecret: '' });
}

export function isWsConfigured(cfg) {
  if (!cfg || !cfg.provider || cfg.provider === 'none') return false;
  const spec = WS_PROVIDERS[cfg.provider];
  if (!spec) return false;
  if (spec.needsKey && !cfg.apiKey?.trim()) return false;
  if (spec.needsSecret && !cfg.apiSecret?.trim()) return false;
  return true;
}

/**
 * Pure rolling Order Flow Imbalance (OFI) calculator + WebSocket manager.
 */
export class LiveOrderBookClient {
  constructor(onUpdate = null) {
    this.onUpdate = onUpdate;
    this.ws = null;
    this.config = { provider: 'none', apiKey: '', apiSecret: '' };
    this.symbol = null;
    this.connected = false;
    this.statusText = 'Off';
    this.resetMetrics();
  }

  resetMetrics() {
    this.bid = null;
    this.ask = null;
    this.bidSize = 0;
    this.askSize = 0;
    this.lastTradePrice = null;
    this.prevTradePrice = null;
    this.lastTickDir = 1;
    this.trades = []; // { time, signedVol, vol }
    this.quoteOfi = 0;
    this.tradeOfi = 0;
    this.ofi = 0;
    this.spreadBps = null;
    this.lastEventTime = null;
  }

  ingestQuote({ bid, ask, bidSize = 0, askSize = 0, time = Date.now() }) {
    if (bid > 0) this.bid = bid;
    if (ask > 0) this.ask = ask;
    if (bidSize >= 0) this.bidSize = bidSize;
    if (askSize >= 0) this.askSize = askSize;
    this.lastEventTime = time;

    if (this.bid > 0 && this.ask > 0 && this.ask >= this.bid) {
      const mid = 0.5 * (this.bid + this.ask);
      this.spreadBps = mid > 0 ? ((this.ask - this.bid) / mid) * 10000 : null;
    }
    const totSz = this.bidSize + this.askSize;
    if (totSz > 0) {
      const instImb = (this.bidSize - this.askSize) / totSz;
      this.quoteOfi = 0.65 * this.quoteOfi + 0.35 * instImb;
    }
    this._recomputeOfi();
    return this.getSnapshot();
  }

  ingestTrade({ price, size = 1, time = Date.now() }) {
    if (!(price > 0)) return this.getSnapshot();
    this.lastEventTime = time;
    const vol = Math.max(1, Number(size) || 1);

    // Lee-Ready classification: compare against live midpoint if quotes exist, else tick rule
    let dir = this.lastTickDir;
    if (this.bid > 0 && this.ask > 0) {
      const mid = 0.5 * (this.bid + this.ask);
      if (price > mid + 1e-6) dir = 1;
      else if (price < mid - 1e-6) dir = -1;
    } else if (this.lastTradePrice !== null) {
      if (price > this.lastTradePrice) dir = 1;
      else if (price < this.lastTradePrice) dir = -1;
    }
    this.lastTickDir = dir;
    this.prevTradePrice = this.lastTradePrice;
    this.lastTradePrice = price;

    this.trades.push({ time, signedVol: dir * vol, vol });
    const cutoff = time - 60_000; // rolling 60-second window
    while (this.trades.length > 0 && (this.trades[0].time < cutoff || this.trades.length > 400)) {
      this.trades.shift();
    }

    let sSum = 0;
    let vSum = 0;
    for (const t of this.trades) {
      sSum += t.signedVol;
      vSum += t.vol;
    }
    this.tradeOfi = vSum > 0 ? Math.max(-1, Math.min(1, sSum / vSum)) : 0;
    this._recomputeOfi();
    return this.getSnapshot();
  }

  _recomputeOfi() {
    const hasQuotes = this.bidSize + this.askSize > 0;
    const hasTrades = this.trades.length > 0;
    if (hasQuotes && hasTrades) {
      this.ofi = Math.max(-1, Math.min(1, 0.52 * this.quoteOfi + 0.48 * this.tradeOfi));
    } else if (hasQuotes) {
      this.ofi = Math.max(-1, Math.min(1, this.quoteOfi));
    } else if (hasTrades) {
      this.ofi = Math.max(-1, Math.min(1, this.tradeOfi));
    } else {
      this.ofi = 0;
    }
  }

  getSnapshot() {
    return {
      provider: this.config.provider,
      symbol: this.symbol,
      connected: this.connected,
      statusText: this.statusText,
      bid: this.bid,
      ask: this.ask,
      bidSize: this.bidSize,
      askSize: this.askSize,
      spreadBps: this.spreadBps,
      lastTradePrice: this.lastTradePrice,
      tradeCount60s: this.trades.length,
      quoteOfi: this.quoteOfi,
      tradeOfi: this.tradeOfi,
      ofi: this.ofi,
      lastEventTime: this.lastEventTime,
    };
  }

  disconnect() {
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.connected = false;
    this.statusText = this.config.provider === 'none' ? 'Off' : 'Disconnected';
  }

  connect(config, symbol) {
    this.disconnect();
    this.config = config || { provider: 'none', apiKey: '', apiSecret: '' };
    this.symbol = (symbol || '').trim().toUpperCase();
    this.resetMetrics();

    if (!isWsConfigured(this.config) || !this.symbol || typeof WebSocket === 'undefined') {
      this.statusText = 'Off';
      this.onUpdate?.(this.getSnapshot());
      return;
    }

    const { provider, apiKey, apiSecret } = this.config;
    const sym = this.symbol;
    this.statusText = 'Connecting...';
    this.onUpdate?.(this.getSnapshot());

    try {
      let url = '';
      if (provider === 'finnhub') {
        url = `wss://ws.finnhub.io?token=${encodeURIComponent(apiKey)}`;
      } else if (provider === 'alpaca') {
        url = 'wss://stream.data.alpaca.markets/v2/iex';
      } else if (provider === 'polygon') {
        url = 'wss://socket.polygon.io/stocks';
      }
      if (!url) return;

      const ws = new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.connected = true;
        this.statusText = `Live (${provider.toUpperCase()})`;
        if (provider === 'finnhub') {
          ws.send(JSON.stringify({ type: 'subscribe', symbol: sym }));
        } else if (provider === 'alpaca') {
          ws.send(JSON.stringify({ action: 'auth', key: apiKey, secret: apiSecret }));
        } else if (provider === 'polygon') {
          ws.send(JSON.stringify({ action: 'auth', params: apiKey }));
        }
        this.onUpdate?.(this.getSnapshot());
      };

      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        try {
          const msg = JSON.parse(ev.data);
          if (provider === 'finnhub') {
            if (msg.type === 'trade' && Array.isArray(msg.data)) {
              for (const t of msg.data) {
                if (t.s === sym && t.p > 0) {
                  this.ingestTrade({ price: t.p, size: t.v || 1, time: t.t || Date.now() });
                }
              }
              this.onUpdate?.(this.getSnapshot());
            }
          } else if (provider === 'alpaca' && Array.isArray(msg)) {
            let dirty = false;
            for (const item of msg) {
              if (item.T === 'success' && item.msg === 'authenticated') {
                ws.send(JSON.stringify({ action: 'subscribe', quotes: [sym], trades: [sym] }));
              } else if (item.T === 'q' && item.S === sym) {
                this.ingestQuote({ bid: item.bp, ask: item.ap, bidSize: item.bs, askSize: item.as });
                dirty = true;
              } else if (item.T === 't' && item.S === sym) {
                this.ingestTrade({ price: item.p, size: item.s });
                dirty = true;
              }
            }
            if (dirty) this.onUpdate?.(this.getSnapshot());
          } else if (provider === 'polygon' && Array.isArray(msg)) {
            let dirty = false;
            for (const item of msg) {
              if (item.ev === 'status' && item.status === 'auth_success') {
                ws.send(JSON.stringify({ action: 'subscribe', params: `Q.${sym},T.${sym}` }));
              } else if (item.ev === 'Q' && item.sym === sym) {
                this.ingestQuote({ bid: item.bp, ask: item.ap, bidSize: item.bs, askSize: item.as });
                dirty = true;
              } else if (item.ev === 'T' && item.sym === sym) {
                this.ingestTrade({ price: item.p, size: item.s });
                dirty = true;
              }
            }
            if (dirty) this.onUpdate?.(this.getSnapshot());
          }
        } catch {}
      };

      ws.onerror = () => {
        if (this.ws !== ws) return;
        this.statusText = 'WS Error';
        this.connected = false;
        this.onUpdate?.(this.getSnapshot());
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.connected = false;
        this.statusText = 'Disconnected';
        this.onUpdate?.(this.getSnapshot());
      };
    } catch {
      this.connected = false;
      this.statusText = 'WS Error';
      this.onUpdate?.(this.getSnapshot());
    }
  }
}
