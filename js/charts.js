import { CATEGORY_COLORS } from './config.js';
import { formatKRW, formatNumber } from './calc.js';

function escapeXml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function shortDate(dateStr) {
  const s = String(dateStr || '');
  if (s.length >= 10) return `${s.slice(2, 4)}.${s.slice(5, 7)}.${s.slice(8, 10)}`;
  return s;
}

export function renderFuelEconomyChart(container, fuelPoints) {
  const valid = (fuelPoints || []).filter((p) => p.kmPerL !== null || p.chainBreak);
  if (valid.length === 0) {
    container.innerHTML = '<div class="empty-state">연비를 계산할 주유 기록이 2건 이상 필요합니다.</div>';
    return;
  }

  const plotted = valid.filter((p) => p.kmPerL !== null);
  if (plotted.length === 0) {
    container.innerHTML = '<div class="empty-state">주행거리와 잔량%가 입력된 주유 구간이 없습니다.</div>';
    return;
  }

  const W = 360;
  const H = 176;
  const padL = 34;
  const padR = 14;
  const padT = 16;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = plotted.map((p) => p.kmPerL);
  const confirmedVals = plotted.filter((p) => p.confirmedSpanKmL !== null).map((p) => p.confirmedSpanKmL);
  const allVals = [...vals, ...confirmedVals];
  const minV = Math.floor(Math.min(...allVals) - 1);
  const maxV = Math.ceil(Math.max(...allVals) + 1);
  const spanV = Math.max(2, maxV - minV);

  const xAt = (idx) => {
    if (valid.length <= 1) return padL + plotW / 2;
    return padL + (idx / (valid.length - 1)) * plotW;
  };
  const yAt = (v) => padT + ((maxV - v) / spanV) * plotH;

  let gridSvg = '';
  const ticks = 4;
  for (let t = 0; t <= ticks; t++) {
    const val = minV + (spanV * t) / ticks;
    const y = yAt(val);
    gridSvg += `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#1e293b" stroke-width="1"/>
      <text x="${padL - 5}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="#64748b" font-size="9">${val.toFixed(0)}</text>
    `;
  }

  // Segments: dashed sky-blue for estimated partial, solid emerald for confirmed full-to-full
  let segSvg = '';
  let dotsSvg = '';
  let xLabelsSvg = '';

  let prevCoord = null;
  const confirmedCoords = [];

  valid.forEach((p, idx) => {
    const x = xAt(idx);
    if (p.chainBreak && p.kmPerL === null) {
      prevCoord = null;
      dotsSvg += `
        <g>
          <line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${H - padB}" stroke="#ef4444" stroke-width="1" stroke-dasharray="2 3" opacity="0.6"/>
          <circle cx="${x.toFixed(1)}" cy="${(H - padB - 6).toFixed(1)}" r="3.5" fill="#ef4444"/>
          <title>${escapeXml(`${p.date} · 체인 단절 (${p.breakReason || ''})`)}</title>
        </g>
      `;
    } else if (p.kmPerL !== null) {
      const y = yAt(p.kmPerL);
      if (prevCoord) {
        if (p.isEstimated) {
          segSvg += `<line x1="${prevCoord.x.toFixed(1)}" y1="${prevCoord.y.toFixed(1)}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="#38bdf8" stroke-width="2" stroke-dasharray="4 3"/>`;
        } else {
          segSvg += `<line x1="${prevCoord.x.toFixed(1)}" y1="${prevCoord.y.toFixed(1)}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="#10b981" stroke-width="2.4"/>`;
        }
      }
      if (p.isEstimated) {
        dotsSvg += `
          <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4" fill="#0b111b" stroke="#38bdf8" stroke-width="2">
            <title>${escapeXml(`${p.date} · 추정 ${p.kmPerL} km/L (${p.deltaKm}km / ${p.consumedL}L)`)}</title>
          </circle>
        `;
      } else {
        dotsSvg += `
          <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4" fill="#10b981" stroke="#0b111b" stroke-width="1.2">
            <title>${escapeXml(`${p.date} · 확정 ${p.kmPerL} km/L (${p.deltaKm}km / ${p.consumedL}L)`)}</title>
          </circle>
        `;
      }
      prevCoord = { x, y };

      if (p.confirmedSpanKmL !== null) {
        confirmedCoords.push({ x, y: yAt(p.confirmedSpanKmL), v: p.confirmedSpanKmL, d: p.date });
      }
    }

    if (idx === 0 || idx === valid.length - 1 || (valid.length >= 5 && idx === Math.floor(valid.length / 2))) {
      const anchor = idx === 0 ? 'start' : (idx === valid.length - 1 ? 'end' : 'middle');
      xLabelsSvg += `<text x="${x.toFixed(1)}" y="${H - 8}" text-anchor="${anchor}" fill="#64748b" font-size="9">${escapeXml(shortDate(p.date))}</text>`;
    }
  });

  // Confirmed accumulated full-to-full overlay line if >= 2 spans
  let confirmedLineSvg = '';
  if (confirmedCoords.length >= 2) {
    const pts = confirmedCoords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
    confirmedLineSvg = `<polyline points="${pts}" fill="none" stroke="#10b981" stroke-width="1.5" opacity="0.55"/>`;
  }

  container.innerHTML = `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="구간 연비 그래프">
      ${gridSvg}
      ${confirmedLineSvg}
      ${segSvg}
      ${dotsSvg}
      ${xLabelsSvg}
    </svg>
    <div class="chart-legend">
      <span class="legend-item"><span class="legend-line"></span>만땅 확정(실선)</span>
      <span class="legend-item"><span class="legend-line dashed"></span>부분주유 보정추정(점선)</span>
      <span class="legend-item"><span class="legend-dot" style="background:#ef4444"></span>주행거리 누락/단절</span>
    </div>
  `;
}

export function renderUnitPriceChart(container, fuelPoints) {
  const pts = (fuelPoints || []).filter((p) => p.unit_price !== null && p.unit_price > 0);
  if (pts.length === 0) {
    container.innerHTML = '<div class="empty-state">주유 단가 데이터가 없습니다.</div>';
    return;
  }

  const W = 360;
  const H = 160;
  const padL = 42;
  const padR = 14;
  const padT = 16;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const prices = pts.map((p) => p.unit_price);
  const minP = Math.floor((Math.min(...prices) - 40) / 10) * 10;
  const maxP = Math.ceil((Math.max(...prices) + 40) / 10) * 10;
  const spanP = Math.max(60, maxP - minP);
  const avgP = prices.reduce((a, b) => a + b, 0) / prices.length;

  const xAt = (i) => (pts.length <= 1 ? padL + plotW / 2 : padL + (i / (pts.length - 1)) * plotW);
  const yAt = (v) => padT + ((maxP - v) / spanP) * plotH;

  let gridSvg = '';
  for (let t = 0; t <= 3; t++) {
    const val = minP + (spanP * t) / 3;
    const y = yAt(val);
    gridSvg += `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#1e293b" stroke-width="1"/>
      <text x="${padL - 5}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="#64748b" font-size="9">${formatNumber(val, 0)}</text>
    `;
  }

  const avgY = yAt(avgP);
  const avgSvg = `
    <line x1="${padL}" y1="${avgY.toFixed(1)}" x2="${W - padR}" y2="${avgY.toFixed(1)}" stroke="#f59e0b" stroke-width="1" stroke-dasharray="4 3" opacity="0.8"/>
    <text x="${W - padR}" y="${(avgY - 4).toFixed(1)}" text-anchor="end" fill="#f59e0b" font-size="8.5">평균 ${formatNumber(avgP, 0)}원</text>
  `;

  const polyPts = pts.map((p, i) => `${xAt(i).toFixed(1)},${yAt(p.unit_price).toFixed(1)}`).join(' ');
  const areaPts = `${xAt(0).toFixed(1)},${H - padB} ${polyPts} ${xAt(pts.length - 1).toFixed(1)},${H - padB}`;

  const dotsSvg = pts.map((p, i) => {
    const x = xAt(i);
    const y = yAt(p.unit_price);
    return `
      <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.6" fill="#f59e0b" stroke="#0b111b" stroke-width="1.2">
        <title>${escapeXml(`${p.date} · ${formatNumber(p.unit_price)}원/L`)}</title>
      </circle>
    `;
  }).join('');

  let xLabelsSvg = '';
  pts.forEach((p, i) => {
    if (i === 0 || i === pts.length - 1 || (pts.length >= 5 && i === Math.floor(pts.length / 2))) {
      const anchor = i === 0 ? 'start' : (i === pts.length - 1 ? 'end' : 'middle');
      xLabelsSvg += `<text x="${xAt(i).toFixed(1)}" y="${H - 7}" text-anchor="${anchor}" fill="#64748b" font-size="9">${escapeXml(shortDate(p.date))}</text>`;
    }
  });

  container.innerHTML = `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="주유 단가 추이 그래프">
      <defs>
        <linearGradient id="priceFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#f59e0b" stop-opacity="0.28"/>
          <stop offset="100%" stop-color="#f59e0b" stop-opacity="0.02"/>
        </linearGradient>
      </defs>
      ${gridSvg}
      <polygon points="${areaPts}" fill="url(#priceFill)"/>
      <polyline points="${polyPts}" fill="none" stroke="#f59e0b" stroke-width="2.2" stroke-linejoin="round"/>
      ${avgSvg}
      ${dotsSvg}
      ${xLabelsSvg}
    </svg>
  `;
}

export function renderCategorySpendChart(container, spendSummary) {
  const cats = spendSummary?.categories || [];
  if (cats.length === 0) {
    container.innerHTML = '<div class="empty-state">지출 기록이 없습니다.</div>';
    return;
  }

  const rows = cats.map((c) => {
    const color = CATEGORY_COLORS[c.category] || '#38bdf8';
    return `
      <div class="spend-row">
        <div class="spend-top">
          <span><span class="legend-dot" style="background:${color};margin-right:6px"></span><strong>${escapeXml(c.category)}</strong> <span style="color:#64748b">(${c.count}건)</span></span>
          <span><strong>${formatKRW(c.amount)}</strong> <span style="color:#94a3b8">${c.pct}%</span></span>
        </div>
        <div class="progress">
          <div class="progress-fill" style="width:${Math.min(100, c.pct)}%;background:${color}"></div>
        </div>
      </div>
    `;
  }).join('');

  container.innerHTML = rows;
}
