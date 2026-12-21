/**
 * 7-Indicator Trading Bot Stack & Causal Backtest Engine
 * Implements the complete rule-based stack:
 *  1. McGinley Dynamic (14)        — BASELINE · TREND (forbids the wrong half)
 *  2. Average True Range (14)      — STOP & SIZE (fixed 1.5x ATR stop, 1% equity risk)
 *  3. ADX (14, >25)                — TREND STRENGTH (chop filter)
 *  4. Supertrend (ATR 10, mult 3)  — CONFIRMATION · DIRECTION (must agree with baseline)
 *  5. RSI (14, midline 50)         — CONFIRMATION · MOMENTUM (no 70/30 overbought exits)
 *  6. Bollinger Band Width (20, 2) — VOLATILITY FILTER (width > 20-bar SMA)
 *  7. Donchian Channel (20, [1])   — EXIT (close breaks prior 20-bar low/high)
 *
 * Strictly causal bar-by-bar updates (zero future lookahead).
 * Also exposes `BotStackModel` as a companion multi-horizon forecasting model
 * for the Adaptive Ensemble, Scorecard, Chart, and LLM prompt.
 */

export const BOT_STACK_DEFAULTS = {
  mcginleyLen: 14,
  emaBaselineLen: 14,
  atrLen: 14,
  atrStopMult: 1.5,
  riskPct: 0.01,
  defaultEquity: 10_000,
  adxLen: 14,
  adxThreshold: 25,
  supertrendAtrLen: 10,
  supertrendMult: 3.0,
  rsiLen: 14,
  rsiMidline: 50,
  bbLen: 20,
  bbMult: 2.0,
  bbwSmaLen: 20,
  donchianLen: 20,
  feeRatePerSide: 0.001, // 0.1% per side
};

export class TradingBotStackEngine {
  constructor(opts = {}) {
    this.cfg = { ...BOT_STACK_DEFAULTS, ...opts };
    this.reset();
  }

  reset() {
    this.barCount = 0;
    this.prevBar = null;

    // 1. McGinley Dynamic (14) + EMA(14) comparison baseline
    this.md = null;
    this.prevMd = null;
    this.ema14 = null;
    this.prevEma14 = null;

    // 2. ATR(14) Wilder RMA
    this.trSeed = [];
    this.atr14 = null;

    // 3. ADX(14) Wilder DMI
    this.dmiTrSeed = [];
    this.dmiPlusSeed = [];
    this.dmiMinusSeed = [];
    this.smTr = null;
    this.smPlusDm = null;
    this.smMinusDm = null;
    this.dxSeed = [];
    this.adx = null;
    this.diPlus = 0;
    this.diMinus = 0;

    // 4. Supertrend (ATR 10, mult 3)
    this.stTrSeed = [];
    this.stAtr = null;
    this.stUpper = null;
    this.stLower = null;
    this.stDir = 0; // -1 bullish (price above band), +1 bearish (price below band), matches ta.supertrend
    this.stLine = null;

    // 5. RSI(14) Wilder RMA
    this.rsiGainSeed = [];
    this.rsiLossSeed = [];
    this.rsiAvgGain = null;
    this.rsiAvgLoss = null;
    this.rsi = 50;

    // 6. Bollinger Band Width (20, 2) vs SMA(20)
    this.bbCloses = [];
    this.bbwQueue = [];
    this.bbMid = null;
    this.bbUp = null;
    this.bbLo = null;
    this.bbw = 0;
    this.bbwSma = 0;

    // 7. Donchian Channel (20 bars, shifted [1])
    this.priorHighs = [];
    this.priorLows = [];

    // History per bar for charting & causal backtest
    this.history = [];
    this.latest = null;
  }

  /**
   * Strictly causal single-bar update using OHLC bar data.
   */
  update(bar, equity = this.cfg.defaultEquity) {
    const { open, high, low, close, time } = bar;
    const prev = this.prevBar;
    const prevClose = prev ? prev.close : close;
    const cfg = this.cfg;
    const idx = this.barCount;

    // --- 7. Donchian Channel [1] (computed BEFORE pushing current bar so strictly shifted [1]) ---
    const donchianReady = this.priorHighs.length >= cfg.donchianLen;
    let donchianHigh = null;
    let donchianLow = null;
    if (this.priorHighs.length > 0) {
      donchianHigh = -Infinity;
      donchianLow = Infinity;
      for (let i = 0; i < this.priorHighs.length; i++) {
        if (this.priorHighs[i] > donchianHigh) donchianHigh = this.priorHighs[i];
        if (this.priorLows[i] < donchianLow) donchianLow = this.priorLows[i];
      }
    }
    const exitLong = donchianReady && close < donchianLow;
    const exitShort = donchianReady && close > donchianHigh;

    // Push current bar's high/low into prior window for future bars
    this.priorHighs.push(high);
    this.priorLows.push(low);
    if (this.priorHighs.length > cfg.donchianLen) {
      this.priorHighs.shift();
      this.priorLows.shift();
    }

    // --- 1. McGinley Dynamic (14) + EMA(14) baseline ---
    this.prevMd = this.md;
    if (this.md === null) {
      this.md = close;
      this.prevMd = close;
    } else {
      const ratio = Math.max(0.5, Math.min(2.0, close / Math.max(this.md, 1e-8)));
      const denom = Math.max(1e-6, 0.6 * cfg.mcginleyLen * Math.pow(ratio, 4));
      this.md = this.md + (close - this.md) / denom;
    }
    const longOK = idx >= 1 && close > this.md && this.md > this.prevMd;
    const shortOK = idx >= 1 && close < this.md && this.md < this.prevMd;

    this.prevEma14 = this.ema14;
    const emaK = 2 / (cfg.emaBaselineLen + 1);
    if (this.ema14 === null) {
      this.ema14 = close;
      this.prevEma14 = close;
    } else {
      this.ema14 = close * emaK + this.ema14 * (1 - emaK);
    }
    const emaLongOK = idx >= 1 && close > this.ema14 && this.ema14 > this.prevEma14;
    const emaShortOK = idx >= 1 && close < this.ema14 && this.ema14 < this.prevEma14;

    // --- True Range (shared by ATR14, ADX14, Supertrend ATR10) ---
    const tr = prev
      ? Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose))
      : Math.max(high - low, 1e-6);

    // --- 2. ATR (14) Wilder RMA ---
    if (this.atr14 === null) {
      this.trSeed.push(tr);
      if (this.trSeed.length === cfg.atrLen) {
        this.atr14 = this.trSeed.reduce((a, b) => a + b, 0) / cfg.atrLen;
      }
    } else {
      this.atr14 = (this.atr14 * (cfg.atrLen - 1) + tr) / cfg.atrLen;
    }
    const effAtr =
      this.atr14 !== null
        ? this.atr14
        : this.trSeed.reduce((a, b) => a + b, 0) / Math.max(1, this.trSeed.length);
    const atrReady = this.atr14 !== null;
    const stopDist = cfg.atrStopMult * effAtr;
    const stopLong = close - stopDist;
    const stopShort = close + stopDist;
    const riskDollars = Math.max(1, equity * cfg.riskPct);
    const posQty = stopDist > 1e-8 ? riskDollars / stopDist : 0;

    // --- 3. ADX (14) Wilder DMI ---
    if (prev) {
      const upMove = high - prev.high;
      const downMove = prev.low - low;
      const plusDm = upMove > downMove && upMove > 0 ? upMove : 0;
      const minusDm = downMove > upMove && downMove > 0 ? downMove : 0;

      if (this.smTr === null) {
        this.dmiTrSeed.push(tr);
        this.dmiPlusSeed.push(plusDm);
        this.dmiMinusSeed.push(minusDm);
        if (this.dmiTrSeed.length === cfg.adxLen) {
          this.smTr = this.dmiTrSeed.reduce((a, b) => a + b, 0);
          this.smPlusDm = this.dmiPlusSeed.reduce((a, b) => a + b, 0);
          this.smMinusDm = this.dmiMinusSeed.reduce((a, b) => a + b, 0);
        }
      } else {
        this.smTr = this.smTr - this.smTr / cfg.adxLen + tr;
        this.smPlusDm = this.smPlusDm - this.smPlusDm / cfg.adxLen + plusDm;
        this.smMinusDm = this.smMinusDm - this.smMinusDm / cfg.adxLen + minusDm;
      }

      if (this.smTr !== null && this.smTr > 1e-12) {
        this.diPlus = (100 * this.smPlusDm) / this.smTr;
        this.diMinus = (100 * this.smMinusDm) / this.smTr;
        const diSum = this.diPlus + this.diMinus;
        const dx = diSum > 1e-12 ? (100 * Math.abs(this.diPlus - this.diMinus)) / diSum : 0;
        if (this.adx === null) {
          this.dxSeed.push(dx);
          if (this.dxSeed.length === cfg.adxLen) {
            this.adx = this.dxSeed.reduce((a, b) => a + b, 0) / cfg.adxLen;
          }
        } else {
          this.adx = (this.adx * (cfg.adxLen - 1) + dx) / cfg.adxLen;
        }
      }
    }
    const adxVal =
      this.adx !== null
        ? this.adx
        : this.dxSeed.length > 0
        ? this.dxSeed.reduce((a, b) => a + b, 0) / this.dxSeed.length
        : 0;
    const adxReady = this.adx !== null;
    const trendOK = adxReady && adxVal > cfg.adxThreshold;

    // --- 4. Supertrend (ATR 10, mult 3) ---
    if (this.stAtr === null) {
      this.stTrSeed.push(tr);
      if (this.stTrSeed.length === cfg.supertrendAtrLen) {
        this.stAtr = this.stTrSeed.reduce((a, b) => a + b, 0) / cfg.supertrendAtrLen;
      }
    } else {
      this.stAtr = (this.stAtr * (cfg.supertrendAtrLen - 1) + tr) / cfg.supertrendAtrLen;
    }
    const stReady = this.stAtr !== null;
    if (stReady) {
      const hl2 = (high + low) / 2;
      const basicUpper = hl2 + cfg.supertrendMult * this.stAtr;
      const basicLower = hl2 - cfg.supertrendMult * this.stAtr;

      if (this.stUpper === null || this.stLower === null) {
        this.stUpper = basicUpper;
        this.stLower = basicLower;
        this.stDir = close >= hl2 ? -1 : 1; // -1 bullish, +1 bearish
      } else {
        const prevUpper = this.stUpper;
        const prevLower = this.stLower;
        this.stUpper = basicUpper < prevUpper || prevClose > prevUpper ? basicUpper : prevUpper;
        this.stLower = basicLower > prevLower || prevClose < prevLower ? basicLower : prevLower;

        if (this.stDir < 0) {
          // Previously bullish (price above lower band)
          if (close < this.stLower) {
            this.stDir = 1;
          }
        } else {
          // Previously bearish (price below upper band)
          if (close > this.stUpper) {
            this.stDir = -1;
          }
        }
      }
      this.stLine = this.stDir < 0 ? this.stLower : this.stUpper;
    }
    const confirmLong = stReady && this.stDir < 0;
    const confirmShort = stReady && this.stDir > 0;

    // --- 5. RSI (14) Midline 50 ---
    if (prev) {
      const delta = close - prevClose;
      const gain = delta > 0 ? delta : 0;
      const loss = delta < 0 ? -delta : 0;

      if (this.rsiAvgGain === null) {
        this.rsiGainSeed.push(gain);
        this.rsiLossSeed.push(loss);
        if (this.rsiGainSeed.length === cfg.rsiLen) {
          this.rsiAvgGain = this.rsiGainSeed.reduce((a, b) => a + b, 0) / cfg.rsiLen;
          this.rsiAvgLoss = this.rsiLossSeed.reduce((a, b) => a + b, 0) / cfg.rsiLen;
        }
      } else {
        this.rsiAvgGain = (this.rsiAvgGain * (cfg.rsiLen - 1) + gain) / cfg.rsiLen;
        this.rsiAvgLoss = (this.rsiAvgLoss * (cfg.rsiLen - 1) + loss) / cfg.rsiLen;
      }

      if (this.rsiAvgGain !== null) {
        if (this.rsiAvgLoss < 1e-12) {
          this.rsi = this.rsiAvgGain < 1e-12 ? 50 : 100;
        } else {
          const rs = this.rsiAvgGain / this.rsiAvgLoss;
          this.rsi = 100 - 100 / (1 + rs);
        }
      }
    }
    const rsiReady = this.rsiAvgGain !== null;
    const momLong = rsiReady && this.rsi > cfg.rsiMidline;
    const momShort = rsiReady && this.rsi < cfg.rsiMidline;

    // --- 6. Bollinger Band Width (20, 2) vs SMA(20) ---
    this.bbCloses.push(close);
    if (this.bbCloses.length > cfg.bbLen) {
      this.bbCloses.shift();
    }
    let bbwReady = false;
    if (this.bbCloses.length >= cfg.bbLen) {
      const n = this.bbCloses.length;
      const mid = this.bbCloses.reduce((a, b) => a + b, 0) / n;
      let varSum = 0;
      for (let i = 0; i < n; i++) {
        const d = this.bbCloses[i] - mid;
        varSum += d * d;
      }
      const std = Math.sqrt(varSum / n);
      this.bbMid = mid;
      this.bbUp = mid + cfg.bbMult * std;
      this.bbLo = mid - cfg.bbMult * std;
      this.bbw = mid > 1e-8 ? (this.bbUp - this.bbLo) / mid : 0;

      this.bbwQueue.push(this.bbw);
      if (this.bbwQueue.length > cfg.bbwSmaLen) {
        this.bbwQueue.shift();
      }
      this.bbwSma = this.bbwQueue.reduce((a, b) => a + b, 0) / this.bbwQueue.length;
      bbwReady = this.bbwQueue.length >= Math.min(cfg.bbwSmaLen, 10);
    }
    const volOK = bbwReady && this.bbw > this.bbwSma;

    // --- Combined 7-Indicator Stack Rules ---
    const enterLong = longOK && trendOK && confirmLong && momLong && volOK;
    const enterShort = shortOK && trendOK && confirmShort && momShort && volOK;
    const stackReady = atrReady && adxReady && stReady && rsiReady && bbwReady && donchianReady;

    // Count how many entry gates pass for the active baseline side
    const biasSide = longOK ? 'LONG' : shortOK ? 'SHORT' : 'FLAT';
    const gatesLong = [longOK, trendOK, confirmLong, momLong, volOK];
    const gatesShort = [shortOK, trendOK, confirmShort, momShort, volOK];
    const activeGatesPassed =
      biasSide === 'LONG'
        ? gatesLong.filter(Boolean).length
        : biasSide === 'SHORT'
        ? gatesShort.filter(Boolean).length
        : Math.max(gatesLong.filter(Boolean).length, gatesShort.filter(Boolean).length);

    // Determine primary blocker when not entering
    let blocker = null;
    if (!stackReady) {
      blocker = 'Warming up indicators';
    } else if (!enterLong && !enterShort) {
      if (!longOK && !shortOK) blocker = 'McGinley mixed (flat)';
      else if (!trendOK) blocker = `ADX ${adxVal.toFixed(1)} ≤ ${cfg.adxThreshold} (chop)`;
      else if (!volOK) blocker = 'BBW squeeze (vol shrinking)';
      else if ((longOK && !confirmLong) || (shortOK && !confirmShort)) blocker = 'Supertrend disagrees';
      else if ((longOK && !momLong) || (shortOK && !momShort)) blocker = 'RSI 50 disagrees';
    }

    const snap = {
      barIdx: idx,
      time,
      open,
      high,
      low,
      close,
      stackReady,
      // 1. McGinley Dynamic
      md: this.md,
      prevMd: this.prevMd,
      mdSlopePct: this.prevMd > 1e-8 ? ((this.md - this.prevMd) / this.prevMd) * 100 : 0,
      longOK,
      shortOK,
      ema14: this.ema14,
      emaLongOK,
      emaShortOK,
      // 2. ATR
      atr: effAtr,
      atrPct: close > 1e-8 ? (effAtr / close) * 100 : 0,
      atrReady,
      stopDist,
      stopLong,
      stopShort,
      posQty,
      riskDollars,
      // 3. ADX
      adx: adxVal,
      diPlus: this.diPlus,
      diMinus: this.diMinus,
      adxReady,
      trendOK,
      // 4. Supertrend
      stLine: this.stLine,
      stDir: this.stDir,
      stReady,
      confirmLong,
      confirmShort,
      // 5. RSI
      rsi: this.rsi,
      rsiReady,
      momLong,
      momShort,
      // 6. BBW
      bbMid: this.bbMid,
      bbUp: this.bbUp,
      bbLo: this.bbLo,
      bbw: this.bbw,
      bbwSma: this.bbwSma,
      bbwRatio: this.bbwSma > 1e-9 ? this.bbw / this.bbwSma : 1.0,
      bbwReady,
      volOK,
      // 7. Donchian
      donchianHigh,
      donchianLow,
      donchianReady,
      exitLong,
      exitShort,
      // Stack Verdict
      biasSide,
      enterLong,
      enterShort,
      activeGatesPassed,
      blocker,
    };

    this.history.push(snap);
    this.latest = snap;
    this.prevBar = bar;
    this.barCount += 1;
    return snap;
  }

  /**
   * Run a strictly causal backtest over recorded bar history with configurable
   * ablation switches (matching the backtest prompts in the tweet slides).
   */
  runBacktest({
    equity = this.cfg.defaultEquity,
    baseline = 'mcginley', // 'mcginley' | 'ema'
    useAdxFilter = true,
    useSupertrend = true,
    useRsi = true,
    useBbwFilter = true,
    feeRatePerSide = this.cfg.feeRatePerSide,
  } = {}) {
    let curEquity = equity;
    let peakEquity = equity;
    let maxDrawdownPct = 0;
    let totalFeesDollar = 0;
    let pos = null; // { side: 'LONG'|'SHORT', entryIdx, entryTime, entryPrice, stopPrice, qty, entryFee }
    const trades = [];

    for (let i = 0; i < this.history.length; i++) {
      const s = this.history[i];
      if (!s.atrReady || !s.donchianReady) continue;

      // 1. Manage open position (fixed 1.5x ATR stop checked first, then 20-bar Donchian exit; NO trailing stop, NO RSI 70 exit)
      if (pos) {
        let exitPrice = null;
        let exitReason = null;

        if (pos.side === 'LONG') {
          if (s.low <= pos.stopPrice) {
            exitPrice = Math.min(s.open, pos.stopPrice);
            exitReason = '1.5× ATR Stop';
          } else if (s.exitLong) {
            exitPrice = s.close;
            exitReason = 'Donchian 20 Low';
          }
        } else {
          if (s.high >= pos.stopPrice) {
            exitPrice = Math.max(s.open, pos.stopPrice);
            exitReason = '1.5× ATR Stop';
          } else if (s.exitShort) {
            exitPrice = s.close;
            exitReason = 'Donchian 20 High';
          }
        }

        if (exitPrice !== null) {
          const exitFee = Math.abs(pos.qty * exitPrice) * feeRatePerSide;
          const grossPnl =
            pos.side === 'LONG'
              ? (exitPrice - pos.entryPrice) * pos.qty
              : (pos.entryPrice - exitPrice) * pos.qty;
          const netPnl = grossPnl - pos.entryFee - exitFee;
          const retPct =
            pos.side === 'LONG'
              ? ((exitPrice - pos.entryPrice) / pos.entryPrice) * 100
              : ((pos.entryPrice - exitPrice) / pos.entryPrice) * 100;

          totalFeesDollar += exitFee;
          curEquity = Math.max(1, curEquity + netPnl);
          if (curEquity > peakEquity) peakEquity = curEquity;
          const ddPct = peakEquity > 0 ? ((peakEquity - curEquity) / peakEquity) * 100 : 0;
          if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

          trades.push({
            side: pos.side,
            entryIdx: pos.entryIdx,
            exitIdx: i,
            entryTime: pos.entryTime,
            exitTime: s.time,
            entryPrice: pos.entryPrice,
            exitPrice,
            stopPrice: pos.stopPrice,
            qty: pos.qty,
            grossPnl,
            netPnl,
            fees: pos.entryFee + exitFee,
            retPct,
            rMultiple: pos.riskDollars > 0 ? grossPnl / pos.riskDollars : 0,
            exitReason,
          });
          pos = null;
        }
      }

      // 2. Entry check when flat
      if (!pos && s.stackReady) {
        const baseLong = baseline === 'ema' ? s.emaLongOK : s.longOK;
        const baseShort = baseline === 'ema' ? s.emaShortOK : s.shortOK;
        const adxPass = !useAdxFilter || s.trendOK;
        const stLongPass = !useSupertrend || s.confirmLong;
        const stShortPass = !useSupertrend || s.confirmShort;
        const rsiLongPass = !useRsi || s.momLong;
        const rsiShortPass = !useRsi || s.momShort;
        const bbwPass = !useBbwFilter || s.volOK;

        const goLong = baseLong && adxPass && stLongPass && rsiLongPass && bbwPass && !s.exitLong;
        const goShort = baseShort && adxPass && stShortPass && rsiShortPass && bbwPass && !s.exitShort;

        if (goLong || goShort) {
          const side = goLong ? 'LONG' : 'SHORT';
          const stopDist = Math.max(s.stopDist, s.close * 0.0005);
          const riskDollars = curEquity * this.cfg.riskPct;
          // Size by 1% equity risk / (1.5 * ATR), capped at 2x intraday equity notional
          const rawQty = riskDollars / stopDist;
          const maxQty = (curEquity * 2.0) / Math.max(s.close, 0.01);
          const qty = Math.min(rawQty, maxQty);
          const entryFee = Math.abs(qty * s.close) * feeRatePerSide;
          totalFeesDollar += entryFee;

          pos = {
            side,
            entryIdx: i,
            entryTime: s.time,
            entryPrice: s.close,
            stopPrice: side === 'LONG' ? s.close - stopDist : s.close + stopDist,
            qty,
            riskDollars: qty * stopDist,
            entryFee,
          };
        }
      }

      // Mark-to-market drawdown check on open position
      if (pos) {
        const unrl =
          pos.side === 'LONG'
            ? (s.close - pos.entryPrice) * pos.qty - pos.entryFee
            : (pos.entryPrice - s.close) * pos.qty - pos.entryFee;
        const mtmEq = Math.max(1, curEquity + unrl);
        if (mtmEq > peakEquity) peakEquity = mtmEq;
        const ddPct = peakEquity > 0 ? ((peakEquity - mtmEq) / peakEquity) * 100 : 0;
        if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
      }
    }

    // Aggregate metrics
    const closedCount = trades.length;
    const wins = trades.filter((t) => t.grossPnl > 0);
    const losses = trades.filter((t) => t.grossPnl <= 0);
    const grossWinSum = wins.reduce((s, t) => s + t.grossPnl, 0);
    const grossLossSum = Math.abs(losses.reduce((s, t) => s + t.grossPnl, 0));
    const profitFactor =
      grossLossSum > 1e-6 ? grossWinSum / grossLossSum : grossWinSum > 0 ? Infinity : null;
    const winRatePct = closedCount > 0 ? (wins.length / closedCount) * 100 : null;
    const avgWinPct =
      wins.length > 0 ? wins.reduce((s, t) => s + t.retPct, 0) / wins.length : null;
    const avgLossPct =
      losses.length > 0 ? losses.reduce((s, t) => s + t.retPct, 0) / losses.length : null;

    // Include unrealized PnL of open position in mark-to-market return
    const lastSnap = this.history[this.history.length - 1];
    let unrealizedPnl = 0;
    let openPosition = null;
    if (pos && lastSnap) {
      unrealizedPnl =
        pos.side === 'LONG'
          ? (lastSnap.close - pos.entryPrice) * pos.qty - pos.entryFee
          : (pos.entryPrice - lastSnap.close) * pos.qty - pos.entryFee;
      const openRetPct =
        pos.side === 'LONG'
          ? ((lastSnap.close - pos.entryPrice) / pos.entryPrice) * 100
          : ((pos.entryPrice - lastSnap.close) / pos.entryPrice) * 100;
      openPosition = {
        ...pos,
        currentPrice: lastSnap.close,
        unrealizedPnl,
        retPct: openRetPct,
      };
    }

    const equityFinal = curEquity + unrealizedPnl;
    const netReturnPct = ((equityFinal - equity) / equity) * 100;

    return {
      tradeCount: closedCount,
      totalEntries: closedCount + (openPosition ? 1 : 0),
      wins: wins.length,
      losses: losses.length,
      winRatePct,
      profitFactor,
      maxDrawdownPct,
      avgWinPct,
      avgLossPct,
      totalFeesDollar,
      totalFeesPct: (totalFeesDollar / equity) * 100,
      equityFinal,
      netReturnPct,
      openPosition,
      trades,
    };
  }

  /**
   * Run the full 7-indicator stack backtest alongside the 4 tweet ablation checks:
   *  - Full 7-Indicator Stack
   *  - EMA(14) Baseline instead of McGinley Dynamic (Slide 2)
   *  - Without ADX > 25 Filter (Slide 4)
   *  - Without Supertrend(10, 3) Confirmation (Slide 5)
   *  - Without Bollinger Band Width Filter (Slide 7)
   */
  runAblationSuite(equity = this.cfg.defaultEquity) {
    return {
      full: this.runBacktest({ equity }),
      emaBaseline: this.runBacktest({ equity, baseline: 'ema' }),
      noAdx: this.runBacktest({ equity, useAdxFilter: false }),
      noSupertrend: this.runBacktest({ equity, useSupertrend: false }),
      noBbw: this.runBacktest({ equity, useBbwFilter: false }),
    };
  }
}

/**
 * BotStackModel: 8th companion forecasting model for the multi-horizon ensemble.
 * Translates the 7-indicator Trading Bot Stack into strictly causal multi-horizon
 * price projections (+1m, +5m, +15m, +30m, +60m):
 *  - Full alignment (McGinley + Supertrend + RSI 50 + ADX > 25 + BBW expanding) ->
 *    strong ATR-scaled trend continuation in the agreed direction.
 *  - Partial alignment (baseline + 1 confirmation, or chop filter active) ->
 *    heavily damped/flat HOLD projection so the model sits out in ranges.
 *  - Donchian exit break -> dampens prior trend continuation immediately.
 */
export class BotStackModel {
  constructor(opts = {}) {
    this.engine = new TradingBotStackEngine(opts);
  }

  reset() {
    this.engine.reset();
  }

  update(bar, equity) {
    return this.engine.update(bar, equity);
  }

  get latest() {
    return this.engine.latest;
  }

  get history() {
    return this.engine.history;
  }

  runBacktest(opts) {
    return this.engine.runBacktest(opts);
  }

  runAblationSuite(equity) {
    return this.engine.runAblationSuite(equity);
  }

  forecast(currentPrice, horizons = [1, 3, 6, 12], predStd = 0.002) {
    const out = {};
    const s = this.engine.latest;
    const safePrice = Math.max(currentPrice, 1e-6);
    const atrRet = s && s.atr > 0 ? s.atr / safePrice : Math.max(predStd, 1e-4);
    const barSigma = Math.max(predStd, atrRet * 0.58, 1e-4);

    // Compute signed trend conviction in [-1, +1] strictly from the 7-indicator rules
    let signedConviction = 0;
    if (s && s.stackReady) {
      if (s.enterLong && !s.exitLong) {
        // Full 5/5 entry gate alignment: scale by ADX strength, RSI distance from 50, BBW expansion
        const adxBoost = Math.min(1.35, 0.75 + Math.max(0, s.adx - 25) / 35);
        const rsiBoost = Math.min(1.25, 0.8 + Math.max(0, s.rsi - 50) / 40);
        const bbwBoost = Math.min(1.2, 0.85 + Math.max(0, s.bbwRatio - 1) * 0.5);
        signedConviction = Math.min(1.0, 0.55 * adxBoost * rsiBoost * bbwBoost);
      } else if (s.enterShort && !s.exitShort) {
        const adxBoost = Math.min(1.35, 0.75 + Math.max(0, s.adx - 25) / 35);
        const rsiBoost = Math.min(1.25, 0.8 + Math.max(0, 50 - s.rsi) / 40);
        const bbwBoost = Math.min(1.2, 0.85 + Math.max(0, s.bbwRatio - 1) * 0.5);
        signedConviction = -Math.min(1.0, 0.55 * adxBoost * rsiBoost * bbwBoost);
      } else if (s.longOK && s.confirmLong && s.momLong && !s.exitLong) {
        // Direction confirmed, waiting on ADX/BBW filter -> very light drift (usually inside deadzone)
        signedConviction = s.trendOK || s.volOK ? 0.14 : 0.04;
      } else if (s.shortOK && s.confirmShort && s.momShort && !s.exitShort) {
        signedConviction = s.trendOK || s.volOK ? -0.14 : -0.04;
      } else {
        // Chop, squeeze, or mixed baseline -> sit out (HOLD)
        signedConviction = 0;
      }
    }

    const decay = 0.86;
    for (const item of horizons) {
      const key = typeof item === 'object' ? item.key : item;
      const k = Math.max(0.2, typeof item === 'object' ? item.steps : item);
      const cumFactor = (1 - Math.pow(decay, k)) / (1 - decay);
      const rawRet = signedConviction * barSigma * 0.22 * cumFactor;
      const sigmaK = barSigma * Math.sqrt(k);
      const maxMove = sigmaK * 1.15;
      const logRetK = Math.max(-maxMove, Math.min(maxMove, rawRet));

      out[key] = {
        key,
        steps: k,
        minutes: Math.round(k * 5),
        label: typeof item === 'object' && item.label ? item.label : `+${Math.round(k * 5)}m`,
        price: safePrice * Math.exp(logRetK),
        sigmaK,
        direction: logRetK >= 0 ? 'UP' : 'DOWN',
        expectedPct: (Math.exp(logRetK) - 1) * 100,
      };
    }
    return out;
  }
}
