/**
 * High-DPI HTML5 Canvas chart with synchronized two-pane layout:
 * - Upper pane: Historical Actual Price, Past Predicted Price overlay with error
 *   stems/ribbon, BOCPD +/- 1 sigma and 2 sigma uncertainty cones, multi-model
 *   forecasts (+1m, +5m, +15m, +30m, +60m), regime shifts, and outcome markers.
 * - Lower pane: Historical Directional Edge bars (d * r %) aligned
 *   directly under each historical bar.
 */

function roundRectPath(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export class StockForecastChart {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.hoverX = null;
    this.hoverY = null;
    this.lastRenderState = null;
    this.visibility = {
      price: true,
      pastPred: true,
      ensemble: true,
      bocpd: true,
      orderFlow: true,
      ouGarch: true,
      hmm: true,
      marketBeta: true,
      botStack: true,
      botOverlay: false,
      pullbackBand: false,
      ema: true,
      ar1: true,
      llm: true,
      shifts: true,
      events: true,
      markers: true,
    };

    this.canvas.addEventListener('mousemove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      this.hoverX = e.clientX - rect.left;
      this.hoverY = e.clientY - rect.top;
      if (this.lastRenderState) this.render(this.lastRenderState);
    });
    this.canvas.addEventListener('mouseleave', () => {
      this.hoverX = null;
      this.hoverY = null;
      if (this.lastRenderState) this.render(this.lastRenderState);
    });
  }

  toggleSeries(seriesKey) {
    if (seriesKey in this.visibility) {
      this.visibility[seriesKey] = !this.visibility[seriesKey];
      if (this.lastRenderState) this.render(this.lastRenderState);
    }
    return this.visibility[seriesKey];
  }

  render(state) {
    this.lastRenderState = state;
    const {
      bars,
      bocpdForecast,
      emaForecast,
      ar1Forecast,
      orderFlowForecast,
      ouGarchForecast,
      hmmForecast,
      marketBetaForecast,
      botStackForecast = null,
      botStackHistory = [],
      pullbackHistory = [],
      ensembleForecast,
      llmForecast = null,
      regimeShiftIndices = [],
      chartEvents = [], // [{ barIdx, time, title, category, sentiment, impact, manual }]
      scoredMarkers = [],
      historicalErrors = [], // [{ barIdx, originIdx, originPrice, originTime, side, predPrice, actualPrice, diffDollar, diffPct, directionalEdgePct, asymLossPct, outcomeType, correct }]
      errorHorizonKey = '15m',
      errorHorizonLabel = '+15m',
      sideFilter = 'both', // 'both' | 'long' | 'short'
      visibleHistory = 78,
    } = state;

    if (!bars || bars.length === 0) return;

    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    const W = Math.max(360, rect.width);
    const H = Math.max(340, rect.height);
    if (this.canvas.width !== Math.round(W * dpr) || this.canvas.height !== Math.round(H * dpr)) {
      this.canvas.width = Math.round(W * dpr);
      this.canvas.height = Math.round(H * dpr);
    }

    const ctx = this.ctx;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, W, H);

    // Layout geometry: Upper price pane + lower historical error sub-pane
    const pad = { top: 26, right: 82, bottom: 26, left: 14 };
    const paneGap = 24;
    const totalPlotH = H - pad.top - pad.bottom;
    const errPaneH = Math.max(72, Math.round(totalPlotH * 0.25));
    const pricePaneH = totalPlotH - errPaneH - paneGap;
    const priceTop = pad.top;
    const priceBottom = priceTop + pricePaneH;
    const errTop = priceBottom + paneGap;
    const errBottom = errTop + errPaneH;
    const plotW = W - pad.left - pad.right;

    const startIdx = Math.max(0, bars.length - visibleHistory);
    const histBars = bars.slice(startIdx);
    const futureSteps = 13; // +1m(0.45), +5m(1.5), +15m(3.5), +30m(6.5), +60m(12)
    const totalSlots = histBars.length + futureSteps;
    const plotHorizons = [
      { key: '1m', offset: 0.45, label: '+1m' },
      { key: '5m', offset: 1.5, label: '+5m' },
      { key: '15m', offset: 3.5, label: '+15m' },
      { key: '30m', offset: 6.5, label: '+30m' },
      { key: '60m', offset: 12, label: '+60m' },
    ];

    // Map visible historical errors by absolute barIdx
    const errByAbsIdx = new Map();
    const visibleErrors = [];
    for (const err of historicalErrors) {
      if (err.barIdx >= startIdx && err.barIdx < bars.length) {
        errByAbsIdx.set(err.barIdx, err);
        visibleErrors.push(err);
      }
    }

    // Map visible chart events by absolute barIdx (keep highest-impact event per bar)
    const eventByAbsIdx = new Map();
    const visibleEvents = [];
    for (const ev of chartEvents) {
      if (ev.barIdx >= startIdx && ev.barIdx < bars.length) {
        visibleEvents.push(ev);
        const existing = eventByAbsIdx.get(ev.barIdx);
        if (!existing || ev.impact >= existing.impact) {
          eventByAbsIdx.set(ev.barIdx, ev);
        }
      }
    }

    // Collect min/max price across visible history, past predictions, and enabled forecast series
    let minP = Infinity;
    let maxP = -Infinity;
    for (const b of histBars) {
      if (b.low < minP) minP = b.low;
      if (b.high > maxP) maxP = b.high;
    }
    if (this.visibility.pastPred) {
      for (const e of visibleErrors) {
        if (e.predPrice < minP) minP = e.predPrice;
        if (e.predPrice > maxP) maxP = e.predPrice;
      }
    }
    if (this.visibility.botOverlay && botStackHistory.length > 0) {
      for (let i = startIdx; i < Math.min(bars.length, botStackHistory.length); i++) {
        const bs = botStackHistory[i];
        if (!bs) continue;
        if (Number.isFinite(bs.md)) {
          minP = Math.min(minP, bs.md);
          maxP = Math.max(maxP, bs.md);
        }
        if (Number.isFinite(bs.stLine)) {
          minP = Math.min(minP, bs.stLine);
          maxP = Math.max(maxP, bs.stLine);
        }
        if (Number.isFinite(bs.donchianLow)) minP = Math.min(minP, bs.donchianLow);
        if (Number.isFinite(bs.donchianHigh)) maxP = Math.max(maxP, bs.donchianHigh);
      }
    }
    if (this.visibility.pullbackBand && pullbackHistory.length > 0) {
      for (let i = startIdx; i < Math.min(bars.length, pullbackHistory.length); i++) {
        const pb = pullbackHistory[i];
        if (!pb) continue;
        if (Number.isFinite(pb.bandLower)) minP = Math.min(minP, pb.bandLower);
        if (Number.isFinite(pb.bandUpper)) maxP = Math.max(maxP, pb.bandUpper);
      }
    }
    for (const h of plotHorizons) {
      if (this.visibility.bocpd && bocpdForecast?.[h.key]) {
        minP = Math.min(minP, bocpdForecast[h.key].lower2);
        maxP = Math.max(maxP, bocpdForecast[h.key].upper2);
      }
      const activeFcs = [
        this.visibility.ema ? emaForecast?.[h.key] : null,
        this.visibility.ar1 ? ar1Forecast?.[h.key] : null,
        this.visibility.orderFlow ? orderFlowForecast?.[h.key] : null,
        this.visibility.ouGarch ? ouGarchForecast?.[h.key] : null,
        this.visibility.hmm ? hmmForecast?.[h.key] : null,
        this.visibility.marketBeta ? marketBetaForecast?.[h.key] : null,
        this.visibility.botStack ? botStackForecast?.[h.key] : null,
        this.visibility.ensemble ? ensembleForecast?.[h.key] : null,
        this.visibility.llm ? llmForecast?.[h.key] : null,
      ];
      for (const fc of activeFcs) {
        if (fc) {
          minP = Math.min(minP, fc.price);
          maxP = Math.max(maxP, fc.price);
        }
      }
    }
    const pPad = (maxP - minP) * 0.09 || 1;
    minP -= pPad;
    maxP += pPad;

    const xForSlot = (slot) => pad.left + (slot / Math.max(1, totalSlots - 1)) * plotW;
    const yForPrice = (p) => priceTop + ((maxP - p) / (maxP - minP)) * pricePaneH;

    const nowSlot = histBars.length - 1;
    const nowX = xForSlot(nowSlot);
    const lastBar = histBars[nowSlot];
    const monoFont = '11px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

    // Forecast zone subtle tint (upper pane)
    const forecastZoneGrad = ctx.createLinearGradient(nowX, priceTop, pad.left + plotW, priceTop);
    forecastZoneGrad.addColorStop(0, 'rgba(59, 130, 246, 0.065)');
    forecastZoneGrad.addColorStop(1, 'rgba(16, 185, 129, 0.025)');
    ctx.fillStyle = forecastZoneGrad;
    ctx.fillRect(nowX, priceTop, pad.left + plotW - nowX, pricePaneH);

    // Horizontal grid lines + Y-axis labels (upper price pane)
    ctx.font = monoFont;
    ctx.textAlign = 'left';
    const gridRows = 4;
    for (let i = 0; i <= gridRows; i++) {
      const p = minP + (i / gridRows) * (maxP - minP);
      const y = yForPrice(p);
      ctx.strokeStyle = i === 0 || i === gridRows ? 'rgba(148, 163, 184, 0.14)' : 'rgba(148, 163, 184, 0.08)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + plotW, y);
      ctx.stroke();

      ctx.fillStyle = '#7c8ea8';
      ctx.fillText(`$${p.toFixed(2)}`, pad.left + plotW + 10, y + 3.5);
    }

    // Subtle vertical horizon guide lines (+5m, +15m, +30m, +60m)
    ctx.save();
    for (const offset of [1.5, 3.5, 6.5, 12]) {
      const hx = xForSlot(nowSlot + offset);
      ctx.strokeStyle = offset === 12 ? 'rgba(34, 211, 238, 0.20)' : 'rgba(148, 163, 184, 0.07)';
      ctx.lineWidth = 1;
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(hx, priceTop);
      ctx.lineTo(hx, priceBottom);
      ctx.stroke();
    }
    ctx.restore();

    // Regime shift vertical markers
    if (this.visibility.shifts) {
      ctx.save();
      let lastLabelX = -100;
      for (const idx of regimeShiftIndices) {
        if (idx >= startIdx && idx < bars.length) {
          const x = xForSlot(idx - startIdx);
          ctx.strokeStyle = 'rgba(245, 158, 11, 0.36)';
          ctx.lineWidth = 1.15;
          ctx.setLineDash([3, 4]);
          ctx.beginPath();
          ctx.moveTo(x, priceTop);
          ctx.lineTo(x, priceBottom);
          ctx.stroke();

          if (x - lastLabelX > 56 && Math.abs(x - nowX) > 38) {
            ctx.setLineDash([]);
            roundRectPath(ctx, x - 20, priceTop + 4, 40, 16, 4);
            ctx.fillStyle = 'rgba(245, 158, 11, 0.16)';
            ctx.fill();
            ctx.strokeStyle = 'rgba(245, 158, 11, 0.45)';
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.fillStyle = '#fbbf24';
            ctx.font = '600 9.5px "Inter", sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText('SHIFT', x, priceTop + 15);
            lastLabelX = x;
          }
        }
      }
      ctx.restore();
    }

    // News & Catalyst event vertical markers (bottom of upper price pane)
    if (this.visibility.events && visibleEvents.length > 0) {
      ctx.save();
      const sortedEvs = Array.from(eventByAbsIdx.values()).sort((a, b) => a.barIdx - b.barIdx);
      let lastEvLabelX = -100;
      for (const ev of sortedEvs) {
        const x = xForSlot(ev.barIdx - startIdx);
        const isBull = ev.sentiment > 0.1;
        const isBear = ev.sentiment < -0.1;
        const isDiv = ev.category === 'DIVIDEND';
        const isSplit = ev.category === 'SPLIT';
        const strokeCol = ev.manual || isSplit
          ? 'rgba(192, 132, 252, 0.55)'
          : isDiv
          ? 'rgba(20, 184, 166, 0.55)'
          : isBull
          ? 'rgba(52, 211, 153, 0.42)'
          : isBear
          ? 'rgba(251, 113, 133, 0.42)'
          : 'rgba(56, 189, 248, 0.42)';
        const fillBg = ev.manual || isSplit
          ? 'rgba(168, 85, 247, 0.22)'
          : isDiv
          ? 'rgba(20, 184, 166, 0.20)'
          : isBull
          ? 'rgba(16, 185, 129, 0.18)'
          : isBear
          ? 'rgba(244, 63, 94, 0.18)'
          : 'rgba(56, 189, 248, 0.18)';
        const textCol = ev.manual || isSplit
          ? '#d8b4fe'
          : isDiv
          ? '#5eead4'
          : isBull
          ? '#34d399'
          : isBear
          ? '#fda4af'
          : '#7dd3fc';

        ctx.strokeStyle = strokeCol;
        ctx.lineWidth = ev.manual || isDiv || isSplit ? 1.5 : 1.1;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(x, priceTop + 20);
        ctx.lineTo(x, priceBottom);
        ctx.stroke();

        if (x - lastEvLabelX > 48) {
          const pillLabel = ev.manual
            ? 'SIM'
            : isDiv
            ? 'DIV'
            : isSplit
            ? 'SPLIT'
            : ev.category === 'EARNINGS'
            ? 'EARN'
            : isBull
            ? 'NEWS+'
            : isBear
            ? 'NEWS−'
            : 'NEWS';
          const pillW = pillLabel.length > 4 ? 42 : 36;
          const px = Math.max(pad.left + 2, Math.min(pad.left + plotW - pillW - 2, x - pillW / 2));
          ctx.setLineDash([]);
          roundRectPath(ctx, px, priceBottom - 20, pillW, 15, 4);
          ctx.fillStyle = fillBg;
          ctx.fill();
          ctx.strokeStyle = strokeCol;
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = textCol;
          ctx.font = '700 8.8px "JetBrains Mono", monospace';
          ctx.textAlign = 'center';
          ctx.fillText(pillLabel, px + pillW / 2, priceBottom - 9.5);
          lastEvLabelX = x;
        }
      }
      ctx.restore();
    }

    // NOW divider line + badge (spans both panes)
    ctx.save();
    ctx.strokeStyle = 'rgba(96, 165, 250, 0.45)';
    ctx.lineWidth = 1.25;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(nowX, priceTop);
    ctx.lineTo(nowX, priceBottom);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(nowX, errTop);
    ctx.lineTo(nowX, errBottom);
    ctx.stroke();
    ctx.restore();

    ctx.save();
    roundRectPath(ctx, nowX - 21, 4, 42, 17, 5);
    ctx.fillStyle = 'rgba(59, 130, 246, 0.2)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(96, 165, 250, 0.45)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#93c5fd';
    ctx.font = '700 10px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.fillText('NOW', nowX, 16);
    ctx.restore();

    // BOCPD Uncertainty Cones (+/- 2 sigma, +/- 1 sigma)
    if (this.visibility.bocpd && lastBar && bocpdForecast) {
      const conePts = [{ slot: nowSlot, u2: lastBar.close, l2: lastBar.close, u1: lastBar.close, l1: lastBar.close }];
      for (const h of plotHorizons) {
        const bf = bocpdForecast[h.key];
        if (bf) {
          conePts.push({ slot: nowSlot + h.offset, u2: bf.upper2, l2: bf.lower2, u1: bf.upper1, l1: bf.lower1 });
        }
      }

      const grad2 = ctx.createLinearGradient(nowX, 0, pad.left + plotW, 0);
      grad2.addColorStop(0, 'rgba(59, 130, 246, 0.14)');
      grad2.addColorStop(1, 'rgba(59, 130, 246, 0.05)');
      ctx.fillStyle = grad2;
      ctx.beginPath();
      conePts.forEach((pt, idx) => {
        const x = xForSlot(pt.slot);
        const y = yForPrice(pt.u2);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      for (let i = conePts.length - 1; i >= 0; i--) {
        ctx.lineTo(xForSlot(conePts[i].slot), yForPrice(conePts[i].l2));
      }
      ctx.closePath();
      ctx.fill();

      ctx.save();
      ctx.strokeStyle = 'rgba(96, 165, 250, 0.22)';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      conePts.forEach((pt, idx) => {
        const x = xForSlot(pt.slot);
        const y = yForPrice(pt.u2);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.beginPath();
      conePts.forEach((pt, idx) => {
        const x = xForSlot(pt.slot);
        const y = yForPrice(pt.l2);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();

      const grad1 = ctx.createLinearGradient(nowX, 0, pad.left + plotW, 0);
      grad1.addColorStop(0, 'rgba(59, 130, 246, 0.28)');
      grad1.addColorStop(1, 'rgba(34, 211, 238, 0.14)');
      ctx.fillStyle = grad1;
      ctx.beginPath();
      conePts.forEach((pt, idx) => {
        const x = xForSlot(pt.slot);
        const y = yForPrice(pt.u1);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      for (let i = conePts.length - 1; i >= 0; i--) {
        ctx.lineTo(xForSlot(conePts[i].slot), yForPrice(conePts[i].l1));
      }
      ctx.closePath();
      ctx.fill();
    }

    // Historical Past Predicted Overlay + Error Stems (color-coded by Asymmetric Outcome)
    if (this.visibility.pastPred && visibleErrors.length > 0) {
      for (let idx = 0; idx < visibleErrors.length; idx++) {
        const e = visibleErrors[idx];
        const slot = e.barIdx - startIdx;
        const x = xForSlot(slot);
        const yAct = yForPrice(e.actualPrice);
        const yPred = yForPrice(e.predPrice);

        const isOvershoot = e.outcomeType === 'overshoot';
        const isShortfall = e.outcomeType === 'shortfall';
        const isFlat = e.outcomeType === 'flat';

        // Segment ribbon between consecutive error points
        if (idx > 0 && visibleErrors[idx - 1].barIdx === e.barIdx - 1) {
          const prev = visibleErrors[idx - 1];
          const px = xForSlot(prev.barIdx - startIdx);
          const pAct = yForPrice(prev.actualPrice);
          const pPred = yForPrice(prev.predPrice);
          ctx.beginPath();
          ctx.moveTo(px, pAct);
          ctx.lineTo(x, yAct);
          ctx.lineTo(x, yPred);
          ctx.lineTo(px, pPred);
          ctx.closePath();
          ctx.fillStyle = isOvershoot
            ? 'rgba(16, 185, 129, 0.13)'
            : isShortfall
            ? 'rgba(56, 189, 248, 0.10)'
            : isFlat
            ? 'rgba(148, 163, 184, 0.08)'
            : 'rgba(244, 63, 94, 0.13)';
          ctx.fill();
        }

        // Vertical error stem from Predicted to Actual
        ctx.strokeStyle = isOvershoot
          ? 'rgba(52, 211, 153, 0.52)'
          : isShortfall
          ? 'rgba(56, 189, 248, 0.48)'
          : isFlat
          ? 'rgba(148, 163, 184, 0.40)'
          : 'rgba(251, 113, 133, 0.56)';
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.moveTo(x, yPred);
        ctx.lineTo(x, yAct);
        ctx.stroke();
      }

      // 2. Dashed Cyan Past Predicted Line
      ctx.save();
      ctx.strokeStyle = 'rgba(34, 211, 238, 0.85)';
      ctx.lineWidth = 1.65;
      ctx.setLineDash([4, 3]);
      ctx.lineJoin = 'round';
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < visibleErrors.length; i++) {
        const e = visibleErrors[i];
        const x = xForSlot(e.barIdx - startIdx);
        const y = yForPrice(e.predPrice);
        const contiguous = i > 0 && visibleErrors[i - 1].barIdx === e.barIdx - 1;
        if (!started || !contiguous) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
      ctx.restore();
    }

    // Optional 7-Indicator Bot Stack Price Overlays: Donchian(20), McGinley Dynamic(14), Supertrend(10, 3)
    if (this.visibility.botOverlay && botStackHistory.length > 0) {
      const visBot = [];
      for (let slot = 0; slot < histBars.length; slot++) {
        const s = botStackHistory[startIdx + slot];
        if (s) visBot.push({ slot, s });
      }

      // 1. Donchian 20-bar Exit Channel (subtle shaded corridor + dashed high/low)
      const donchPts = visBot.filter((d) => Number.isFinite(d.s.donchianHigh) && Number.isFinite(d.s.donchianLow));
      if (donchPts.length > 1) {
        ctx.save();
        ctx.fillStyle = 'rgba(148, 163, 184, 0.05)';
        ctx.beginPath();
        donchPts.forEach((pt, idx) => {
          const x = xForSlot(pt.slot);
          const y = yForPrice(pt.s.donchianHigh);
          if (idx === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        for (let i = donchPts.length - 1; i >= 0; i--) {
          ctx.lineTo(xForSlot(donchPts[i].slot), yForPrice(donchPts[i].s.donchianLow));
        }
        ctx.closePath();
        ctx.fill();

        ctx.strokeStyle = 'rgba(148, 163, 184, 0.42)';
        ctx.lineWidth = 1.05;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        donchPts.forEach((pt, idx) => {
          const x = xForSlot(pt.slot);
          const y = yForPrice(pt.s.donchianHigh);
          if (idx === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();

        ctx.beginPath();
        donchPts.forEach((pt, idx) => {
          const x = xForSlot(pt.slot);
          const y = yForPrice(pt.s.donchianLow);
          if (idx === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
        ctx.restore();
      }

      // 2. McGinley Dynamic (14) Baseline
      const mdPts = visBot.filter((d) => Number.isFinite(d.s.md));
      if (mdPts.length > 1) {
        ctx.save();
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.85;
        ctx.lineJoin = 'round';
        ctx.beginPath();
        mdPts.forEach((pt, idx) => {
          const x = xForSlot(pt.slot);
          const y = yForPrice(pt.s.md);
          if (idx === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
        ctx.restore();
      }

      // 3. Supertrend (10, 3) Confirmation Band (green below price when bullish, rose above when bearish)
      const stPts = visBot.filter((d) => Number.isFinite(d.s.stLine) && d.s.stDir !== 0);
      if (stPts.length > 1) {
        ctx.save();
        ctx.lineWidth = 1.65;
        ctx.setLineDash([5, 3]);
        for (let i = 1; i < stPts.length; i++) {
          const prev = stPts[i - 1];
          const cur = stPts[i];
          if (prev.s.stDir !== cur.s.stDir) continue; // break cleanly on trend flip
          ctx.strokeStyle = cur.s.stDir < 0 ? 'rgba(52, 211, 153, 0.85)' : 'rgba(251, 113, 133, 0.85)';
          ctx.beginPath();
          ctx.moveTo(xForSlot(prev.slot), yForPrice(prev.s.stLine));
          ctx.lineTo(xForSlot(cur.slot), yForPrice(cur.s.stLine));
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    // Optional Smart Money Trading Band Overlay (Pullback vs. Falling Knife: Green/Red Band + Dashed Middle Line + Equal High Target)
    if (this.visibility.pullbackBand && pullbackHistory.length > 0) {
      const visPb = [];
      for (let slot = 0; slot < histBars.length; slot++) {
        const s = pullbackHistory[startIdx + slot];
        if (s && Number.isFinite(s.mid) && Number.isFinite(s.bandUpper) && Number.isFinite(s.bandLower)) {
          visPb.push({ slot, s });
        }
      }
      if (visPb.length > 1) {
        ctx.save();
        // Segment-colored green/red band fill
        for (let i = 1; i < visPb.length; i++) {
          const prev = visPb[i - 1];
          const cur = visPb[i];
          const x0 = xForSlot(prev.slot);
          const x1 = xForSlot(cur.slot);
          ctx.beginPath();
          ctx.moveTo(x0, yForPrice(prev.s.bandUpper));
          ctx.lineTo(x1, yForPrice(cur.s.bandUpper));
          ctx.lineTo(x1, yForPrice(cur.s.bandLower));
          ctx.lineTo(x0, yForPrice(prev.s.bandLower));
          ctx.closePath();
          ctx.fillStyle = cur.s.bandGreen
            ? 'rgba(16, 185, 129, 0.14)'
            : 'rgba(244, 63, 94, 0.14)';
          ctx.fill();

          // Outer band borders
          ctx.strokeStyle = cur.s.bandGreen
            ? 'rgba(52, 211, 153, 0.42)'
            : 'rgba(251, 113, 133, 0.42)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x0, yForPrice(prev.s.bandUpper));
          ctx.lineTo(x1, yForPrice(cur.s.bandUpper));
          ctx.moveTo(x0, yForPrice(prev.s.bandLower));
          ctx.lineTo(x1, yForPrice(cur.s.bandLower));
          ctx.stroke();
        }

        // Dashed Middle Line (Limit Order Discount Entry Line)
        ctx.lineWidth = 1.65;
        ctx.setLineDash([4, 3]);
        for (let i = 1; i < visPb.length; i++) {
          const prev = visPb[i - 1];
          const cur = visPb[i];
          ctx.strokeStyle = cur.s.bandGreen ? '#34d399' : '#fb7185';
          ctx.beginPath();
          ctx.moveTo(xForSlot(prev.slot), yForPrice(prev.s.mid));
          ctx.lineTo(xForSlot(cur.slot), yForPrice(cur.s.mid));
          ctx.stroke();
        }

        // Current Equal-High Target horizontal dashed line when band is green
        const lastPb = visPb[visPb.length - 1]?.s;
        if (lastPb && lastPb.bandGreen && Number.isFinite(lastPb.equalHighTarget)) {
          const yTgt = yForPrice(lastPb.equalHighTarget);
          if (yTgt >= priceTop && yTgt <= priceBottom) {
            ctx.strokeStyle = 'rgba(52, 211, 153, 0.55)';
            ctx.lineWidth = 1.1;
            ctx.setLineDash([2, 3]);
            ctx.beginPath();
            ctx.moveTo(Math.max(pad.left, nowX - 180), yTgt);
            ctx.lineTo(pad.left + plotW, yTgt);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.font = '600 9px "JetBrains Mono", monospace';
            ctx.fillStyle = '#34d399';
            ctx.textAlign = 'right';
            ctx.fillText(`EQ HIGH $${lastPb.equalHighTarget.toFixed(2)}`, pad.left + plotW - 6, yTgt - 4);
          }
        }
        ctx.restore();
      }
    }

    // Historical Actual Price Area Fill & Line
    if (this.visibility.price && histBars.length > 1) {
      const areaGrad = ctx.createLinearGradient(0, priceTop, 0, priceBottom);
      areaGrad.addColorStop(0, 'rgba(226, 232, 240, 0.12)');
      areaGrad.addColorStop(0.75, 'rgba(59, 130, 246, 0.03)');
      areaGrad.addColorStop(1, 'rgba(15, 23, 42, 0)');

      ctx.beginPath();
      histBars.forEach((b, i) => {
        const x = xForSlot(i);
        const y = yForPrice(b.close);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.lineTo(xForSlot(histBars.length - 1), priceBottom);
      ctx.lineTo(xForSlot(0), priceBottom);
      ctx.closePath();
      ctx.fillStyle = areaGrad;
      ctx.fill();

      ctx.save();
      ctx.strokeStyle = '#f8fafc';
      ctx.lineWidth = 2.1;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      histBars.forEach((b, i) => {
        const x = xForSlot(i);
        const y = yForPrice(b.close);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();
    }

    // Outcome-matched markers on historical bars
    if (this.visibility.markers) {
      for (const m of scoredMarkers) {
        if (m.barIdx >= startIdx && m.barIdx < bars.length) {
          const x = xForSlot(m.barIdx - startIdx);
          const y = yForPrice(bars[m.barIdx].close);
          ctx.beginPath();
          ctx.arc(x, y, 3.6, 0, Math.PI * 2);
          ctx.fillStyle =
            m.outcomeType === 'overshoot'
              ? '#10b981'
              : m.outcomeType === 'shortfall'
              ? '#38bdf8'
              : m.outcomeType === 'flat'
              ? '#94a3b8'
              : '#f43f5e';
          ctx.fill();
          ctx.strokeStyle = '#070b14';
          ctx.lineWidth = 1.3;
          ctx.stroke();
        }
      }
    }

    // Forecast trajectories (+5m, +15m, +30m, +60m, EOD)
    const drawForecastLine = (fcMap, color, dashed = false, lineWidth = 2, glow = false) => {
      if (!fcMap || !lastBar) return;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      if (dashed) ctx.setLineDash([5, 4]);
      if (glow) {
        ctx.shadowColor = color;
        ctx.shadowBlur = 10;
      }
      ctx.beginPath();
      ctx.moveTo(nowX, yForPrice(lastBar.close));
      for (const h of plotHorizons) {
        if (fcMap[h.key]) {
          ctx.lineTo(xForSlot(nowSlot + h.offset), yForPrice(fcMap[h.key].price));
        }
      }
      ctx.stroke();

      ctx.shadowBlur = 0;
      ctx.setLineDash([]);
      for (const h of plotHorizons) {
        if (fcMap[h.key]) {
          const x = xForSlot(nowSlot + h.offset);
          const y = yForPrice(fcMap[h.key].price);
          ctx.beginPath();
          ctx.arc(x, y, glow ? (h.key === '1m' ? 3.5 : 4.0) : 2.8, 0, Math.PI * 2);
          ctx.fillStyle = color;
          ctx.fill();
          if (glow) {
            ctx.strokeStyle = '#070b14';
            ctx.lineWidth = 1.4;
            ctx.stroke();
          }
        }
      }
      ctx.restore();
    };

    if (this.visibility.ar1) drawForecastLine(ar1Forecast, '#a855f7', true, 1.4, false);
    if (this.visibility.ema) drawForecastLine(emaForecast, '#f59e0b', true, 1.6, false);
    if (this.visibility.botStack && botStackForecast) drawForecastLine(botStackForecast, '#a3e635', true, 1.8, false);
    if (this.visibility.hmm && hmmForecast) drawForecastLine(hmmForecast, '#fb923c', true, 1.7, false);
    if (this.visibility.marketBeta && marketBetaForecast) drawForecastLine(marketBetaForecast, '#818cf8', true, 1.7, false);
    if (this.visibility.ouGarch && ouGarchForecast) drawForecastLine(ouGarchForecast, '#14b8a6', true, 1.8, false);
    if (this.visibility.orderFlow && orderFlowForecast) drawForecastLine(orderFlowForecast, '#f472b6', true, 1.8, false);
    if (this.visibility.bocpd) drawForecastLine(bocpdForecast, '#60a5fa', false, 2.1, false);
    if (this.visibility.ensemble) drawForecastLine(ensembleForecast, '#34d399', false, 2.6, true);
    if (this.visibility.llm && llmForecast) drawForecastLine(llmForecast, '#facc15', true, 2.3, true);

    // Current Price Glowing Dot & Right-Axis Price Tag
    if (lastBar) {
      const nowY = yForPrice(lastBar.close);

      ctx.save();
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.22)';
      ctx.setLineDash([2, 3]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(nowX, nowY);
      ctx.lineTo(pad.left + plotW, nowY);
      ctx.stroke();
      ctx.restore();

      ctx.beginPath();
      ctx.arc(nowX, nowY, 8.5, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(52, 211, 153, 0.22)';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(nowX, nowY, 4, 0, Math.PI * 2);
      ctx.fillStyle = '#f8fafc';
      ctx.fill();
      ctx.strokeStyle = '#10b981';
      ctx.lineWidth = 2;
      ctx.stroke();

      const tagX = pad.left + plotW + 5;
      const tagY = Math.max(priceTop, Math.min(priceBottom - 18, nowY - 10));
      roundRectPath(ctx, tagX, tagY, pad.right - 9, 20, 5);
      ctx.fillStyle = '#2563eb';
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 10.5px "JetBrains Mono", monospace';
      ctx.textAlign = 'center';
      ctx.fillText(`$${lastBar.close.toFixed(2)}`, tagX + (pad.right - 9) / 2, tagY + 13.5);
    }

    // =========================================================================
    // LOWER PANE: Directional Edge Bars (d * r %, works for Long & Short)
    // =========================================================================
    ctx.save();
    roundRectPath(ctx, pad.left, errTop, plotW, errPaneH, 6);
    ctx.fillStyle = 'rgba(7, 11, 20, 0.42)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.10)';
    ctx.lineWidth = 1;
    ctx.stroke();

    const sideTag = sideFilter === 'long' ? 'LONG ONLY' : sideFilter === 'short' ? 'SHORT ONLY' : 'LONG & SHORT';
    ctx.font = '600 10px "Inter", sans-serif';
    ctx.fillStyle = '#8b9bb4';
    ctx.textAlign = 'left';
    ctx.fillText(`DIRECTIONAL EDGE · d × r (${errorHorizonLabel} · ${sideTag})`, pad.left + 2, errTop - 7);

    // Mini color key aligned right above lower pane
    if (plotW > 420) {
      ctx.textAlign = 'right';
      ctx.font = '500 9.5px "Inter", sans-serif';
      const keyRight = pad.left + plotW;
      ctx.fillStyle = '#fb7185';
      ctx.fillText('■ Wrong Way', keyRight, errTop - 7);
      ctx.fillStyle = '#38bdf8';
      ctx.fillText('■ Right (Shortfall)', keyRight - 84, errTop - 7);
      ctx.fillStyle = '#34d399';
      ctx.fillText('■ Favorable Overshoot', keyRight - 188, errTop - 7);
    }

    let maxAbsEdgePct = 0.25;
    for (const e of visibleErrors) {
      const a = Math.abs(e.directionalEdgePct ?? e.diffPct);
      if (a > maxAbsEdgePct) maxAbsEdgePct = a;
    }
    maxAbsEdgePct *= 1.15;

    const errZeroY = errTop + errPaneH / 2;
    const yForErr = (pct) => errZeroY - (pct / maxAbsEdgePct) * (errPaneH * 0.44);

    // Zero baseline + +/- guide lines
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.24)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.left, errZeroY);
    ctx.lineTo(pad.left + plotW, errZeroY);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
    ctx.setLineDash([2, 3]);
    for (const pct of [maxAbsEdgePct * 0.75, -maxAbsEdgePct * 0.75]) {
      const gy = yForErr(pct);
      ctx.beginPath();
      ctx.moveTo(pad.left, gy);
      ctx.lineTo(pad.left + plotW, gy);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Right-axis edge labels
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#34d399';
    ctx.fillText(`+${(maxAbsEdgePct * 0.75).toFixed(2)}%`, pad.left + plotW + 10, yForErr(maxAbsEdgePct * 0.75) + 3.5);
    ctx.fillStyle = '#7c8ea8';
    ctx.fillText(' 0.00%', pad.left + plotW + 10, errZeroY + 3.5);
    ctx.fillStyle = '#fb7185';
    ctx.fillText(`-${(maxAbsEdgePct * 0.75).toFixed(2)}%`, pad.left + plotW + 10, yForErr(-maxAbsEdgePct * 0.75) + 3.5);

    let hoverSlot = null;
    if (this.hoverX !== null && this.hoverX >= pad.left && this.hoverX <= pad.left + plotW) {
      hoverSlot = Math.max(
        0,
        Math.min(totalSlots - 1, Math.round(((this.hoverX - pad.left) / plotW) * (totalSlots - 1)))
      );
    }

    // Draw individual Directional Edge bars (d * r %)
    const slotW = plotW / Math.max(1, totalSlots - 1);
    const barW = Math.max(2.5, Math.min(9, slotW * 0.62));
    for (const e of visibleErrors) {
      const slot = e.barIdx - startIdx;
      const cx = xForSlot(slot);
      const edgePct = e.directionalEdgePct ?? e.diffPct;
      const yVal = yForErr(edgePct);
      const topY = Math.min(errZeroY, yVal);
      const h = Math.max(1.8, Math.abs(yVal - errZeroY));
      const isHovered = hoverSlot === slot;

      if (e.outcomeType === 'overshoot') {
        ctx.fillStyle = isHovered ? '#34d399' : 'rgba(16, 185, 129, 0.78)';
      } else if (e.outcomeType === 'shortfall') {
        ctx.fillStyle = isHovered ? '#7dd3fc' : 'rgba(56, 189, 248, 0.70)';
      } else if (e.outcomeType === 'flat') {
        ctx.fillStyle = isHovered ? '#cbd5e1' : 'rgba(148, 163, 184, 0.55)';
      } else {
        ctx.fillStyle = isHovered ? '#fb7185' : 'rgba(244, 63, 94, 0.78)';
      }
      ctx.fillRect(cx - barW / 2, topY, barW, h);

      if (isHovered) {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1;
        ctx.strokeRect(cx - barW / 2, topY, barW, h);
      }
    }

    // Future zone note inside lower error pane
    if (pad.left + plotW - nowX > 72) {
      ctx.font = '500 10px "Inter", sans-serif';
      ctx.fillStyle = 'rgba(148, 163, 184, 0.45)';
      ctx.textAlign = 'center';
      ctx.fillText('Pending future', nowX + (pad.left + plotW - nowX) / 2, errZeroY + 3.5);
    }
    ctx.restore();

    // X-axis labels along the bottom of the lower pane
    ctx.font = monoFont;
    ctx.fillStyle = '#7c8ea8';
    ctx.textAlign = 'center';
    const fmtTime = (ms) => {
      const d = new Date(ms);
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    };
    const tickIndices = [
      0,
      Math.floor(histBars.length * 0.33),
      Math.floor(histBars.length * 0.66),
      histBars.length - 1,
    ];
    let lastTickX = -100;
    for (const i of tickIndices) {
      if (histBars[i]) {
        const tx = xForSlot(i);
        if (tx - lastTickX > 52) {
          ctx.fillText(fmtTime(histBars[i].time), tx, errBottom + 17);
          lastTickX = tx;
        }
      }
    }
    ctx.fillStyle = '#60a5fa';
    for (const h of [
      { offset: 3.5, label: '+15m' },
      { offset: 6.5, label: '+30m' },
      { offset: 12, label: '+60m' },
    ]) {
      ctx.fillText(h.label, xForSlot(nowSlot + h.offset), errBottom + 17);
    }

    // =========================================================================
    // INTERACTIVE HOVER CROSSHAIR & RICH TOOLTIP
    // =========================================================================
    if (hoverSlot !== null) {
      const cx = xForSlot(hoverSlot);

      ctx.save();
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.32)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(cx, priceTop);
      ctx.lineTo(cx, priceBottom);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx, errTop);
      ctx.lineTo(cx, errBottom);
      ctx.stroke();
      ctx.restore();

      if (hoverSlot <= nowSlot && histBars[hoverSlot]) {
        const b = histBars[hoverSlot];
        const absIdx = startIdx + hoverSlot;
        const histErr = errByAbsIdx.get(absIdx);
        const prev = histBars[hoverSlot - 1] || b;
        const deltaPct = ((b.close / prev.close) - 1) * 100;
        const cyAct = yForPrice(b.close);

        // Highlight error gap on hover if prediction exists for this bar
        if (histErr) {
          const cyPred = yForPrice(histErr.predPrice);
          ctx.save();
          ctx.strokeStyle =
            histErr.outcomeType === 'overshoot'
              ? '#34d399'
              : histErr.outcomeType === 'shortfall'
              ? '#38bdf8'
              : histErr.outcomeType === 'flat'
              ? '#94a3b8'
              : '#fb7185';
          ctx.lineWidth = 2.4;
          ctx.beginPath();
          ctx.moveTo(cx, cyPred);
          ctx.lineTo(cx, cyAct);
          ctx.stroke();

          ctx.beginPath();
          ctx.arc(cx, cyPred, 4.8, 0, Math.PI * 2);
          ctx.fillStyle = '#22d3ee';
          ctx.fill();
          ctx.strokeStyle = '#070b14';
          ctx.lineWidth = 1.6;
          ctx.stroke();
          ctx.restore();
        }

        // Highlight actual price point
        ctx.beginPath();
        ctx.arc(cx, cyAct, 5, 0, Math.PI * 2);
        ctx.fillStyle = '#f8fafc';
        ctx.fill();
        ctx.strokeStyle = '#3b82f6';
        ctx.lineWidth = 2;
        ctx.stroke();

        // Tooltip Card
        const nearEvent = this.visibility.events
          ? eventByAbsIdx.get(absIdx) || eventByAbsIdx.get(absIdx - 1) || eventByAbsIdx.get(absIdx + 1)
          : null;
        const botSnap = this.visibility.botOverlay ? botStackHistory[absIdx] : null;
        const pbSnap = this.visibility.pullbackBand ? pullbackHistory[absIdx] : null;
        const extraEvH = nearEvent ? 24 : 0;
        const extraBotH = botSnap && Number.isFinite(botSnap.md) ? 22 : 0;
        const extraPbH = pbSnap && Number.isFinite(pbSnap.mid) ? 22 : 0;
        const tipW = histErr ? 256 : nearEvent || extraBotH || extraPbH ? 252 : 170;
        const tipH = (histErr ? 150 : 68) + extraEvH + extraBotH + extraPbH;
        const tipX = cx + 14 + tipW > pad.left + plotW ? cx - tipW - 14 : cx + 14;
        const tipY = Math.max(priceTop + 4, Math.min(priceBottom - tipH - 4, cyAct - tipH / 2));

        this.drawTooltipBox(ctx, tipX, tipY, tipW, tipH);
        ctx.textAlign = 'left';
        ctx.font = '600 10.5px "JetBrains Mono", monospace';
        ctx.fillStyle = '#94a3b8';
        ctx.fillText(fmtTime(b.time), tipX + 10, tipY + 17);

        if (histErr) {
          const sideColor = histErr.side === 'LONG' ? '#34d399' : '#fb7185';
          ctx.textAlign = 'right';
          ctx.fillStyle = sideColor;
          ctx.fillText(
            histErr.side === 'LONG' ? 'LONG ▲ CALL' : 'SHORT ▼ CALL',
            tipX + tipW - 10,
            tipY + 17
          );

          const edge = histErr.directionalEdgePct;
          const edgeCol =
            histErr.outcomeType === 'flat' ? '#94a3b8' : edge > 0 ? '#34d399' : '#fb7185';
          const outcomeLabel =
            histErr.outcomeType === 'overshoot'
              ? '★ OVERSHOOT (0.2×)'
              : histErr.outcomeType === 'shortfall'
              ? '✓ RIGHT (1.0×)'
              : histErr.outcomeType === 'flat'
              ? '— FLAT PUSH'
              : '✕ WRONG WAY (2.5×)';
          const outcomeCol =
            histErr.outcomeType === 'overshoot'
              ? '#34d399'
              : histErr.outcomeType === 'shortfall'
              ? '#38bdf8'
              : histErr.outcomeType === 'flat'
              ? '#94a3b8'
              : '#fb7185';

          const entryTimeStr = histErr.originTime ? fmtTime(histErr.originTime) : errorHorizonLabel;

          ctx.textAlign = 'left';
          ctx.font = '500 10.5px "Inter", sans-serif';
          ctx.fillStyle = '#94a3b8';
          ctx.fillText(`Entry (${entryTimeStr})`, tipX + 10, tipY + 37);
          ctx.textAlign = 'right';
          ctx.font = '600 11px "JetBrains Mono", monospace';
          ctx.fillStyle = '#cbd5e1';
          ctx.fillText(`$${histErr.originPrice.toFixed(2)}`, tipX + tipW - 10, tipY + 37);

          ctx.textAlign = 'left';
          ctx.font = '500 10.5px "Inter", sans-serif';
          ctx.fillStyle = '#22d3ee';
          ctx.fillText(`Predicted (${errorHorizonLabel})`, tipX + 10, tipY + 55);
          ctx.textAlign = 'right';
          ctx.font = '600 11px "JetBrains Mono", monospace';
          ctx.fillStyle = '#67e8f9';
          ctx.fillText(`$${histErr.predPrice.toFixed(2)}`, tipX + tipW - 10, tipY + 55);

          ctx.textAlign = 'left';
          ctx.font = '500 10.5px "Inter", sans-serif';
          ctx.fillStyle = '#cbd5e1';
          ctx.fillText(errorHorizonKey === '1m' ? 'Actual (+1m Close)' : 'Actual Price', tipX + 10, tipY + 73);
          ctx.textAlign = 'right';
          ctx.font = '700 11px "JetBrains Mono", monospace';
          ctx.fillStyle = '#f8fafc';
          ctx.fillText(`$${histErr.actualPrice.toFixed(2)}`, tipX + tipW - 10, tipY + 73);

          ctx.textAlign = 'left';
          ctx.font = '500 10.5px "Inter", sans-serif';
          ctx.fillStyle = '#94a3b8';
          ctx.fillText('Dir. Edge (d × r)', tipX + 10, tipY + 92);
          ctx.textAlign = 'right';
          ctx.font = '700 11px "JetBrains Mono", monospace';
          ctx.fillStyle = edgeCol;
          ctx.fillText(`${edge > 0 ? '+' : ''}${edge.toFixed(2)}%`, tipX + tipW - 10, tipY + 92);

          ctx.textAlign = 'left';
          ctx.font = '500 10.5px "Inter", sans-serif';
          ctx.fillStyle = '#94a3b8';
          ctx.fillText('Asym. Loss', tipX + 10, tipY + 110);
          ctx.textAlign = 'right';
          ctx.font = '600 10.5px "JetBrains Mono", monospace';
          ctx.fillStyle = '#cbd5e1';
          ctx.fillText(`${histErr.asymLossPct.toFixed(2)}%`, tipX + tipW - 10, tipY + 110);

          ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(tipX + 10, tipY + 121);
          ctx.lineTo(tipX + tipW - 10, tipY + 121);
          ctx.stroke();

          ctx.textAlign = 'left';
          ctx.font = '500 10px "Inter", sans-serif';
          ctx.fillStyle = '#94a3b8';
          ctx.fillText('Outcome', tipX + 10, tipY + 138);
          ctx.textAlign = 'right';
          ctx.font = '700 10px "JetBrains Mono", monospace';
          ctx.fillStyle = outcomeCol;
          ctx.fillText(outcomeLabel, tipX + tipW - 10, tipY + 138);
        } else {
          ctx.textAlign = 'right';
          ctx.fillStyle = deltaPct >= 0 ? '#34d399' : '#fb7185';
          ctx.fillText(`${deltaPct >= 0 ? '+' : ''}${deltaPct.toFixed(2)}% (5m)`, tipX + tipW - 10, tipY + 17);

          ctx.textAlign = 'left';
          ctx.font = '700 13.5px "JetBrains Mono", monospace';
          ctx.fillStyle = '#f8fafc';
          ctx.fillText(`$${b.close.toFixed(2)}`, tipX + 10, tipY + 38);

          ctx.font = '500 10px "JetBrains Mono", monospace';
          ctx.fillStyle = '#7c8ea8';
          ctx.fillText(`H $${b.high.toFixed(2)}  L $${b.low.toFixed(2)}`, tipX + 10, tipY + 56);
        }

        if (extraBotH > 0 && botSnap) {
          const botLineY = tipY + tipH - (nearEvent ? 32 : 9) - extraPbH;
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(tipX + 10, botLineY - 13);
          ctx.lineTo(tipX + tipW - 10, botLineY - 13);
          ctx.stroke();

          ctx.textAlign = 'left';
          ctx.font = '600 9.5px "JetBrains Mono", monospace';
          ctx.fillStyle = '#a3e635';
          const stStr = Number.isFinite(botSnap.stLine) ? `${botSnap.stDir < 0 ? '▲' : '▼'}${botSnap.stLine.toFixed(1)}` : '—';
          ctx.fillText(
            `MD $${botSnap.md.toFixed(2)} · ST ${stStr} · ADX ${botSnap.adx.toFixed(0)} · RSI ${botSnap.rsi.toFixed(0)}`,
            tipX + 10,
            botLineY
          );
        }

        if (extraPbH > 0 && pbSnap) {
          const pbLineY = tipY + tipH - (nearEvent ? 32 : 9);
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(tipX + 10, pbLineY - 13);
          ctx.lineTo(tipX + tipW - 10, pbLineY - 13);
          ctx.stroke();

          ctx.textAlign = 'left';
          ctx.font = '600 9.5px "JetBrains Mono", monospace';
          ctx.fillStyle = pbSnap.bandGreen && pbSnap.bxGreen ? '#34d399' : pbSnap.bandGreen ? '#fbbf24' : '#fb7185';
          ctx.fillText(
            `Band ${pbSnap.bandGreen ? 'GRN' : 'RED'} ($${pbSnap.mid.toFixed(2)}) · ${pbSnap.pairing.bxLabel} ${pbSnap.bxGreen ? 'GRN' : 'RED'} (${pbSnap.bxSpread >= 0 ? '+' : ''}${pbSnap.bxSpread.toFixed(1)})`,
            tipX + 10,
            pbLineY
          );
        }

        if (nearEvent) {
          const evLineY = tipY + tipH - 10;
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(tipX + 10, evLineY - 14);
          ctx.lineTo(tipX + tipW - 10, evLineY - 14);
          ctx.stroke();

          const evCol = nearEvent.manual
            ? '#d8b4fe'
            : nearEvent.sentiment > 0.1
            ? '#34d399'
            : nearEvent.sentiment < -0.1
            ? '#fda4af'
            : '#7dd3fc';
          const prefix = nearEvent.manual ? 'SIM: ' : `${nearEvent.category}: `;
          const maxChars = Math.max(20, Math.floor((tipW - 22) / 5.9));
          const rawStr = `${prefix}${nearEvent.title}`;
          const trunc = rawStr.length > maxChars ? `${rawStr.slice(0, maxChars - 1)}…` : rawStr;

          ctx.textAlign = 'left';
          ctx.font = '600 9.5px "Inter", sans-serif';
          ctx.fillStyle = evCol;
          ctx.fillText(trunc, tipX + 10, evLineY);
        }
      } else if (hoverSlot > nowSlot && ensembleForecast) {
        const stepOffset = hoverSlot - nowSlot;
        let nearestH = plotHorizons[0];
        let bestDist = Infinity;
        for (const h of plotHorizons) {
          const d = Math.abs(h.offset - stepOffset);
          if (d < bestDist) {
            bestDist = d;
            nearestH = h;
          }
        }
        const hx = xForSlot(nowSlot + nearestH.offset);
        const ens = ensembleForecast[nearestH.key];
        const boc = bocpdForecast?.[nearestH.key];
        const flow = orderFlowForecast?.[nearestH.key];
        const oug = ouGarchForecast?.[nearestH.key];
        const hmm = hmmForecast?.[nearestH.key];
        const mbeta = marketBetaForecast?.[nearestH.key];
        const bstack = botStackForecast?.[nearestH.key];
        const ema = emaForecast?.[nearestH.key];
        const ar1 = ar1Forecast?.[nearestH.key];
        const llm = llmForecast?.[nearestH.key];

        if (ens) {
          const ey = yForPrice(ens.price);
          ctx.beginPath();
          ctx.arc(hx, ey, 6, 0, Math.PI * 2);
          ctx.fillStyle = '#34d399';
          ctx.fill();
          ctx.strokeStyle = '#070b14';
          ctx.lineWidth = 2;
          ctx.stroke();

          const rows = [
            ['Ensemble', ens ? `$${ens.price.toFixed(2)}` : '—', '#34d399'],
            ...(llm ? [['✦ LLM', `$${llm.price.toFixed(2)}`, '#facc15']] : []),
            ['BOCPD', boc ? `$${boc.price.toFixed(2)}` : '—', '#60a5fa'],
            ...(flow ? [['OrderFlow', `$${flow.price.toFixed(2)}`, '#f472b6']] : []),
            ...(oug ? [['OU-GARCH', `$${oug.price.toFixed(2)}`, '#14b8a6']] : []),
            ...(hmm ? [['RegimeHMM', `$${hmm.price.toFixed(2)}`, '#fb923c']] : []),
            ...(mbeta ? [['MarketBeta', `$${mbeta.price.toFixed(2)}`, '#818cf8']] : []),
            ...(bstack ? [['BotStack', `$${bstack.price.toFixed(2)}`, '#a3e635']] : []),
            ['EMA+Vol', ema ? `$${ema.price.toFixed(2)}` : '—', '#fbbf24'],
            ['AR(1)', ar1 ? `$${ar1.price.toFixed(2)}` : '—', '#c084fc'],
          ];

          const tipW = 212;
          const tipH = 34 + rows.length * 16 + 6;
          const tipX = hx - tipW - 14 < pad.left ? hx + 14 : hx - tipW - 14;
          const tipY = Math.max(priceTop + 4, Math.min(priceBottom - tipH - 4, ey - tipH / 2));

          this.drawTooltipBox(ctx, tipX, tipY, tipW, tipH);
          ctx.textAlign = 'left';
          ctx.font = '700 10.5px "JetBrains Mono", monospace';
          ctx.fillStyle = nearestH.key === '1m' ? '#67e8f9' : '#93c5fd';
          const hdrLabel = `${nearestH.label} FORECAST`;
          ctx.fillText(hdrLabel, tipX + 10, tipY + 17);

          ctx.textAlign = 'right';
          ctx.fillStyle = ens.expectedPct >= 0 ? '#34d399' : '#fb7185';
          ctx.fillText(`${ens.expectedPct >= 0 ? '+' : ''}${ens.expectedPct.toFixed(2)}%`, tipX + tipW - 10, tipY + 17);

          rows.forEach(([label, val, col], idx) => {
            const ry = tipY + 36 + idx * 16;
            ctx.textAlign = 'left';
            ctx.font = '500 10.5px "Inter", sans-serif';
            ctx.fillStyle = col;
            ctx.fillText(label, tipX + 10, ry);
            ctx.textAlign = 'right';
            ctx.font = '600 10.5px "JetBrains Mono", monospace';
            ctx.fillStyle = '#f1f5f9';
            ctx.fillText(val, tipX + tipW - 10, ry);
          });
        }
      }
    }

    ctx.restore();
  }

  drawTooltipBox(ctx, x, y, w, h) {
    ctx.save();
    roundRectPath(ctx, x, y, w, h, 8);
    ctx.fillStyle = 'rgba(10, 16, 30, 0.95)';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
    ctx.shadowBlur = 16;
    ctx.shadowOffsetY = 6;
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }
}
