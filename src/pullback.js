/**
 * Pullback vs. Falling Knife Engine (BX + Market Structure Playbook)
 * Strictly causal multi-timeframe implementation of:
 *  - Smart Money Trading Band (Green/Red cycle band + Middle Line discount entry)
 *  - Multi-Timeframe BX (BXTrender proxy: RSI(14) vs its own 14-period SMA, ONE timeframe up)
 *  - Exact 5-State Entry Decision Matrix:
 *      1. CONDITIONS_MET : Green band + Middle-line test + HTF BX green
 *      2. DONT_CHASE     : Green band + HTF BX green, price extended above middle line
 *      3. SKIP_KNIFE     : Green band + Middle-line test, but HTF BX red (falling knife)
 *      4. NO_SETUP       : Trading band is red (even if HTF BX is green)
 *      5. HOLD_PLAN      : Already in trade and HTF BX turns red (BX is entry filter ONLY)
 *  - Target = Touch of prior Equal High; Stop = Trading-timeframe bar closes with band red
 *  - Causal Playbook Backtest comparing Qualified Pullbacks vs. Skipped Falling Knives vs. Early BX-Red Exits
 */

export const PULLBACK_PAIRINGS = {
  '5m_15m': {
    id: '5m_15m',
    bandMin: 5,
    bxMin: 15,
    label: '5m Band → 15m BX',
    bandLabel: '5m Band',
    bxLabel: '15m BX',
  },
  '15m_60m': {
    id: '15m_60m',
    bandMin: 15,
    bxMin: 60,
    label: '15m Band → 60m BX',
    bandLabel: '15m Band',
    bxLabel: '60m BX',
  },
};

class CausalRsiSmaTracker {
  constructor(rsiLen = 14, smaLen = 14) {
    this.rsiLen = rsiLen;
    this.smaLen = smaLen;
    this.reset();
  }

  reset() {
    this.prevClose = null;
    this.gainSeed = [];
    this.lossSeed = [];
    this.avgGain = null;
    this.avgLoss = null;
    this.rsiHistory = [];
  }

  _evalWithClose(close, mutate = false) {
    if (this.prevClose === null) {
      if (mutate) this.prevClose = close;
      return { rsi: 50, rsiSma: 50, spread: 0, ready: false, samples: 0 };
    }

    const delta = close - this.prevClose;
    const gain = delta > 0 ? delta : 0;
    const loss = delta < 0 ? -delta : 0;

    let avgGain = this.avgGain;
    let avgLoss = this.avgLoss;

    if (avgGain === null) {
      const nextGains = mutate ? this.gainSeed : [...this.gainSeed];
      const nextLosses = mutate ? this.lossSeed : [...this.lossSeed];
      nextGains.push(gain);
      nextLosses.push(loss);
      if (nextGains.length >= this.rsiLen) {
        avgGain = nextGains.reduce((a, b) => a + b, 0) / nextGains.length;
        avgLoss = nextLosses.reduce((a, b) => a + b, 0) / nextLosses.length;
        if (mutate) {
          this.avgGain = avgGain;
          this.avgLoss = avgLoss;
        }
      } else if (nextGains.length >= 3) {
        // Warm preview before full 14 HTF bars accumulate
        avgGain = nextGains.reduce((a, b) => a + b, 0) / nextGains.length;
        avgLoss = nextLosses.reduce((a, b) => a + b, 0) / nextLosses.length;
      }
    } else {
      avgGain = (avgGain * (this.rsiLen - 1) + gain) / this.rsiLen;
      avgLoss = (avgLoss * (this.rsiLen - 1) + loss) / this.rsiLen;
      if (mutate) {
        this.avgGain = avgGain;
        this.avgLoss = avgLoss;
      }
    }

    if (mutate) this.prevClose = close;

    if (avgGain === null || avgLoss === null) {
      return { rsi: 50, rsiSma: 50, spread: 0, ready: false, samples: this.rsiHistory.length };
    }

    const rsi =
      avgLoss < 1e-12
        ? avgGain < 1e-12
          ? 50
          : 100
        : 100 - 100 / (1 + avgGain / avgLoss);

    const hist = mutate ? this.rsiHistory : [...this.rsiHistory];
    hist.push(rsi);
    if (hist.length > this.smaLen) hist.shift();
    const rsiSma = hist.reduce((a, b) => a + b, 0) / hist.length;
    const spread = rsi - rsiSma;
    // Ready once we have at least 6 RSI samples (full fidelity at 14)
    const ready = hist.length >= Math.min(this.smaLen, 6) && this.avgGain !== null;

    return {
      rsi,
      rsiSma,
      spread,
      ready,
      samples: hist.length,
    };
  }

  commit(close) {
    return this._evalWithClose(close, true);
  }

  preview(close) {
    return this._evalWithClose(close, false);
  }
}

class CausalBandTracker {
  constructor({ midLen = 21, fastLen = 9, atrLen = 14, swingLookback = 24 } = {}) {
    this.midLen = midLen;
    this.fastLen = fastLen;
    this.atrLen = atrLen;
    this.swingLookback = swingLookback;
    this.reset();
  }

  reset() {
    this.prevBar = null;
    this.mid = null;
    this.prevMid = null;
    this.fast = null;
    this.trSeed = [];
    this.atr = null;
    this.recentHighs = [];
    this.recentLows = [];
    this.barCount = 0;
  }

  _eval(bar, mutate = false) {
    const midK = 2 / (this.midLen + 1);
    const fastK = 2 / (this.fastLen + 1);
    const prev = this.prevBar;
    const tr = prev
      ? Math.max(bar.high - bar.low, Math.abs(bar.high - prev.close), Math.abs(bar.low - prev.close))
      : Math.max(bar.high - bar.low, bar.close * 0.001);

    const prevMid = this.mid === null ? bar.close : this.mid;
    const mid = this.mid === null ? bar.close : bar.close * midK + this.mid * (1 - midK);
    const fast = this.fast === null ? bar.close : bar.close * fastK + this.fast * (1 - fastK);

    let atr = this.atr;
    if (atr === null) {
      const seed = mutate ? this.trSeed : [...this.trSeed];
      seed.push(tr);
      if (seed.length >= this.atrLen) {
        atr = seed.reduce((a, b) => a + b, 0) / seed.length;
        if (mutate) this.atr = atr;
      } else {
        atr = seed.reduce((a, b) => a + b, 0) / Math.max(1, seed.length);
      }
    } else {
      atr = (atr * (this.atrLen - 1) + tr) / this.atrLen;
      if (mutate) this.atr = atr;
    }

    // Prior swing high (Equal High target) & prior swing low (structure-break reference)
    // Computed strictly from prior completed bars BEFORE appending current bar!
    let priorSwingHigh = bar.high;
    let priorSwingLow = bar.low;
    if (this.recentHighs.length > 0) {
      priorSwingHigh = Math.max(...this.recentHighs);
      priorSwingLow = Math.min(...this.recentLows);
    }

    if (mutate) {
      this.prevMid = prevMid;
      this.mid = mid;
      this.fast = fast;
      this.prevBar = bar;
      this.recentHighs.push(bar.high);
      this.recentLows.push(bar.low);
      if (this.recentHighs.length > this.swingLookback) {
        this.recentHighs.shift();
        this.recentLows.shift();
      }
      this.barCount += 1;
    }

    const effAtr = Math.max(atr || 0, bar.close * 0.0005);
    const bandUpper = mid + 1.0 * effAtr;
    const bandLower = mid - 1.0 * effAtr;

    const midRising = mid >= prevMid;
    const structureBroken = this.recentLows.length >= 6 && bar.close < priorSwingLow && !midRising;
    // Band stays GREEN through normal middle-line pullbacks while fast cycle (EMA9) stays above
    // middle line (EMA21) and price holds above the lower band; flips RED on cycle cross or structure break.
    const bandGreen =
      !structureBroken &&
      bar.close >= bandLower &&
      (fast >= mid || (bar.close > mid && midRising));

    // Equal-high target: prior swing high if above current close, else 1.5x ATR projection
    const equalHighTarget = Math.max(priorSwingHigh, mid + 1.5 * effAtr);

    // Middle-line discount zone test vs extended ("don't chase")
    const distToMidAtr = (bar.close - mid) / effAtr;
    const touchedMiddle = bar.low <= mid + 0.35 * effAtr;
    const heldBand = bar.close >= bandLower - 0.15 * effAtr;
    const notExtended = bar.close <= mid + 0.55 * effAtr;
    const atMiddleLine = touchedMiddle && heldBand && notExtended;
    const isExtended = bar.close > mid + 0.55 * effAtr;

    const ready = (mutate ? this.barCount : this.barCount + 1) >= Math.min(this.atrLen, 10);

    return {
      ready,
      mid,
      prevMid,
      fast,
      atr: effAtr,
      bandUpper,
      bandLower,
      bandGreen,
      structureBroken,
      priorSwingHigh,
      priorSwingLow,
      equalHighTarget,
      distToMidAtr,
      atMiddleLine,
      isExtended,
    };
  }

  commit(bar) {
    return this._eval(bar, true);
  }

  preview(bar) {
    return this._eval(bar, false);
  }
}

export class PullbackBXEngine {
  constructor(pairingId = '5m_15m') {
    this.pairing = PULLBACK_PAIRINGS[pairingId] || PULLBACK_PAIRINGS['5m_15m'];
    this.reset();
  }

  setPairing(pairingId) {
    this.pairing = PULLBACK_PAIRINGS[pairingId] || PULLBACK_PAIRINGS['5m_15m'];
    this.reset();
  }

  reset() {
    this.bandTracker = new CausalBandTracker();
    this.bxTracker = new CausalRsiSmaTracker(14, 14);
    this.bandBucket = null;
    this.bxBucket = null;
    this.bxBarHistory = []; // completed + latest HTF BX snapshots for mini histogram
    this.activeTrade = null;
    this.history = [];
    this.latest = null;
  }

  _bucketStart(timeMs, stepMin) {
    const ms = stepMin * 60_000;
    return Math.floor(timeMs / ms) * ms;
  }

  /**
   * Strictly causal single 5-minute bar update.
   */
  update(bar) {
    const bandStep = this.pairing.bandMin;
    const bxStep = this.pairing.bxMin;

    // 1. Update Trading Band (either direct 5m or causally aggregated 15m)
    let bandSnap;
    let isBandBarClose = true;
    if (bandStep <= 5) {
      bandSnap = this.bandTracker.commit(bar);
    } else {
      const bStart = this._bucketStart(bar.time, bandStep);
      if (this.bandBucket && this.bandBucket.bucketStart !== bStart) {
        this.bandTracker.commit(this.bandBucket);
        this.bandBucket = null;
      }
      if (!this.bandBucket) {
        this.bandBucket = {
          bucketStart: bStart,
          time: bar.time,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
        };
      } else {
        this.bandBucket.time = bar.time;
        this.bandBucket.high = Math.max(this.bandBucket.high, bar.high);
        this.bandBucket.low = Math.min(this.bandBucket.low, bar.low);
        this.bandBucket.close = bar.close;
      }
      // Check if this 5m bar finishes the 15m bucket (minute % 15 === 10 for Yahoo open-timestamped bars)
      const minuteOffset = Math.floor((bar.time - bStart) / 60_000);
      isBandBarClose = minuteOffset >= bandStep - 5;
      bandSnap = this.bandTracker.preview(this.bandBucket);
    }

    // 2. Update Higher-Timeframe BX (ONE timeframe up: RSI(14) vs 14-period SMA of RSI)
    const bxStart = this._bucketStart(bar.time, bxStep);
    if (this.bxBucket && this.bxBucket.bucketStart !== bxStart) {
      const committedBx = this.bxTracker.commit(this.bxBucket.close);
      this.bxBarHistory.push({
        time: this.bxBucket.bucketStart,
        rsi: committedBx.rsi,
        rsiSma: committedBx.rsiSma,
        spread: committedBx.spread,
        bxGreen: committedBx.spread > 0,
        ready: committedBx.ready,
      });
      if (this.bxBarHistory.length > 48) this.bxBarHistory.shift();
      this.bxBucket = null;
    }
    if (!this.bxBucket) {
      this.bxBucket = {
        bucketStart: bxStart,
        time: bar.time,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
      };
    } else {
      this.bxBucket.time = bar.time;
      this.bxBucket.high = Math.max(this.bxBucket.high, bar.high);
      this.bxBucket.low = Math.min(this.bxBucket.low, bar.low);
      this.bxBucket.close = bar.close;
    }
    const bxSnap = this.bxTracker.preview(this.bxBucket.close);
    const bxGreen = bxSnap.ready && bxSnap.spread > 0;
    const bxRed = bxSnap.ready && bxSnap.spread <= 0;
    const ready = bandSnap.ready && bxSnap.ready;

    // 3. Stateful Live Trade Tracking (enforces "Red BX after entry: NOT an exit — Hold the plan")
    let lastExitReason = null;
    if (this.activeTrade) {
      if (bar.high >= this.activeTrade.targetPrice) {
        lastExitReason = 'Equal High Target Hit';
        this.activeTrade = null;
      } else if (isBandBarClose && !bandSnap.bandGreen) {
        lastExitReason = 'Band Closed Red (Stop)';
        this.activeTrade = null;
      } else if (bxRed) {
        this.activeTrade.bxTurnedRedInTrade = true;
      }
    }

    // 4. Exact 5-State Entry Decision Matrix (Slide 3, Section 06)
    let decision = 'WARMING';
    let decisionLabel = 'Warming Up';
    let decisionAction = 'Waiting for HTF BX & Band history';
    let badgeTone = 'neutral';

    if (ready) {
      if (this.activeTrade) {
        decision = 'HOLD_PLAN';
        decisionLabel = this.activeTrade.bxTurnedRedInTrade ? 'HOLD PLAN (BX RED)' : 'IN TRADE · HOLD';
        decisionAction = this.activeTrade.bxTurnedRedInTrade
          ? 'HTF BX turned red after entry — NOT an exit. Hold to Equal High target or red-band close.'
          : `Manage to Equal High $${this.activeTrade.targetPrice.toFixed(2)} or trading bar close with band red.`;
        badgeTone = 'info';
      } else if (!bandSnap.bandGreen) {
        decision = 'NO_SETUP';
        decisionLabel = 'NO SETUP · RED BAND';
        decisionAction = bxGreen
          ? 'Trading band is red — green HTF BX is never permission to ignore a red band.'
          : bandSnap.structureBroken
          ? 'Structure broken below swing low & band red — skip relief rallies.'
          : 'Trading band is red — wait for structure reclaim & green band.';
        badgeTone = 'down';
      } else if (bandSnap.atMiddleLine && bxGreen) {
        decision = 'CONDITIONS_MET';
        decisionLabel = 'REAL PULLBACK · ENTRY';
        decisionAction = `Green band + middle-line test ($${bandSnap.mid.toFixed(2)}) + ${this.pairing.bxLabel} green. Target $${bandSnap.equalHighTarget.toFixed(2)}.`;
        badgeTone = 'up';
        // Open tracked playbook position
        this.activeTrade = {
          entryIdx: this.history.length,
          entryTime: bar.time,
          entryPrice: bar.close,
          midAtEntry: bandSnap.mid,
          targetPrice: bandSnap.equalHighTarget,
          bxTurnedRedInTrade: false,
        };
      } else if (bandSnap.atMiddleLine && !bxGreen) {
        decision = 'SKIP_KNIFE';
        decisionLabel = 'SKIP · FALLING KNIFE';
        decisionAction = `Price hit green middle line, but ${this.pairing.bxLabel} is RED — discount without buyers.`;
        badgeTone = 'warn';
      } else if (bxGreen && bandSnap.isExtended) {
        decision = 'DONT_CHASE';
        decisionLabel = "DON'T CHASE · WAIT";
        decisionAction = `Green band & ${this.pairing.bxLabel} green, but price is extended above middle line ($${bandSnap.mid.toFixed(2)}). Set limit at middle line.`;
        badgeTone = 'neutral';
      } else {
        decision = 'WAIT';
        decisionLabel = 'WATCHING · NO TEST';
        decisionAction = `Green band active; waiting for middle-line pullback ($${bandSnap.mid.toFixed(2)}) with ${this.pairing.bxLabel} green.`;
        badgeTone = 'neutral';
      }
    }

    // 4-Point Pre-Entry Checklist (Slide 5)
    const checklist = {
      bandGreen: ready && bandSnap.bandGreen,
      htfBxGreen: ready && bxGreen,
      limitAtMiddle: ready && bandSnap.bandGreen && bandSnap.atMiddleLine,
      targetAndStopSet:
        ready &&
        bandSnap.bandGreen &&
        Number.isFinite(bandSnap.equalHighTarget) &&
        bandSnap.equalHighTarget > bandSnap.mid,
    };
    const checklistPassed = Object.values(checklist).filter(Boolean).length;

    const snap = {
      barIdx: this.history.length,
      time: bar.time,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      pairing: this.pairing,
      ready,
      isBandBarClose,
      // Band & Structure
      mid: bandSnap.mid,
      bandUpper: bandSnap.bandUpper,
      bandLower: bandSnap.bandLower,
      atr: bandSnap.atr,
      bandGreen: bandSnap.bandGreen,
      structureBroken: bandSnap.structureBroken,
      priorSwingHigh: bandSnap.priorSwingHigh,
      priorSwingLow: bandSnap.priorSwingLow,
      equalHighTarget: bandSnap.equalHighTarget,
      distToMidAtr: bandSnap.distToMidAtr,
      atMiddleLine: bandSnap.atMiddleLine,
      isExtended: bandSnap.isExtended,
      // Higher-Timeframe BX (One Level Up)
      htfRsi: bxSnap.rsi,
      htfRsiSma: bxSnap.rsiSma,
      bxSpread: bxSnap.spread,
      bxReady: bxSnap.ready,
      bxGreen,
      bxRed,
      // Decision & Active Trade
      decision,
      decisionLabel,
      decisionAction,
      badgeTone,
      activeTrade: this.activeTrade ? { ...this.activeTrade } : null,
      lastExitReason,
      checklist,
      checklistPassed,
    };

    this.history.push(snap);
    this.latest = snap;
    return snap;
  }

  /**
   * Returns the recent HTF BX histogram series (completed buckets + live forming bucket).
   */
  getBxHistogram(limit = 28) {
    const list = [...this.bxBarHistory];
    if (this.bxBucket && this.latest) {
      list.push({
        time: this.bxBucket.bucketStart,
        rsi: this.latest.htfRsi,
        rsiSma: this.latest.htfRsiSma,
        spread: this.latest.bxSpread,
        bxGreen: this.latest.bxGreen,
        ready: this.latest.bxReady,
        live: true,
      });
    }
    return list.slice(-limit);
  }

  /**
   * Strictly causal Playbook Backtest comparing:
   *  1. Qualified Pullbacks (Green Band + Middle-Line Test + HTF BX Green; exit ONLY on Equal High or Red Band close)
   *  2. Skipped Falling Knives (Green Band + Middle-Line Test while HTF BX Red — what the BX filter saved you from!)
   *  3. Mistake #2: Selling the Red (same qualified entries as #1, but exiting early when HTF BX turns red mid-trade)
   */
  runPlaybookBacktest() {
    const simulate = ({ requireBxGreen = true, onlyBxRed = false, exitOnBxRed = false }) => {
      let pos = null;
      const trades = [];

      for (let i = 0; i < this.history.length; i++) {
        const s = this.history[i];
        if (!s.ready) continue;

        if (pos) {
          let exitPrice = null;
          let exitReason = null;

          if (s.high >= pos.targetPrice) {
            exitPrice = Math.max(s.open, pos.targetPrice);
            exitReason = 'Equal High';
          } else if (s.isBandBarClose && !s.bandGreen) {
            exitPrice = s.close;
            exitReason = 'Band Red Stop';
          } else if (exitOnBxRed && s.bxRed) {
            exitPrice = s.close;
            exitReason = 'Early BX Red';
          }

          if (exitPrice !== null) {
            const retPct = ((exitPrice - pos.entryPrice) / pos.entryPrice) * 100;
            trades.push({
              entryIdx: pos.entryIdx,
              exitIdx: i,
              entryPrice: pos.entryPrice,
              exitPrice,
              targetPrice: pos.targetPrice,
              retPct,
              exitReason,
            });
            pos = null;
          }
        }

        if (!pos && s.bandGreen && s.atMiddleLine) {
          const bxMatch = onlyBxRed ? s.bxRed : !requireBxGreen || s.bxGreen;
          if (bxMatch && s.equalHighTarget > s.close * 1.0005) {
            pos = {
              entryIdx: i,
              entryPrice: s.close,
              targetPrice: s.equalHighTarget,
            };
          }
        }
      }

      const wins = trades.filter((t) => t.retPct > 0);
      const losses = trades.filter((t) => t.retPct <= 0);
      const targetHits = trades.filter((t) => t.exitReason === 'Equal High').length;
      const bandStops = trades.filter((t) => t.exitReason === 'Band Red Stop').length;
      const earlyBxExits = trades.filter((t) => t.exitReason === 'Early BX Red').length;
      const winRatePct = trades.length > 0 ? (wins.length / trades.length) * 100 : null;
      const avgRetPct =
        trades.length > 0 ? trades.reduce((acc, t) => acc + t.retPct, 0) / trades.length : null;
      const sumWin = wins.reduce((acc, t) => acc + t.retPct, 0);
      const sumLoss = Math.abs(losses.reduce((acc, t) => acc + t.retPct, 0));
      const profitFactor =
        sumLoss > 1e-6 ? sumWin / sumLoss : sumWin > 0 ? Infinity : null;
      const totalRetPct = trades.reduce((acc, t) => acc + t.retPct, 0);

      return {
        tradeCount: trades.length,
        hasOpen: Boolean(pos),
        wins: wins.length,
        losses: losses.length,
        targetHits,
        bandStops,
        earlyBxExits,
        winRatePct,
        avgRetPct,
        profitFactor,
        totalRetPct,
        trades,
      };
    };

    return {
      qualified: simulate({ requireBxGreen: true, onlyBxRed: false, exitOnBxRed: false }),
      fallingKnives: simulate({ requireBxGreen: false, onlyBxRed: true, exitOnBxRed: false }),
      sellOnRedBx: simulate({ requireBxGreen: true, onlyBxRed: false, exitOnBxRed: true }),
    };
  }
}
