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
  if (s.length >= 10) return `${s.slice(5, 7)}.${s.slice(8, 10)}`;
  return s;
}

function compactWon(n) {
  const v = Number(n) || 0;
  if (v >= 10000) {
    const man = v / 10000;
    const txt = man >= 10 ? man.toFixed(0) : man.toFixed(1).replace(/\.0$/, '');
    return `${txt}만`;
  }
  return formatNumber(v);
}

/**
 * 최근 주유별 연비 (km/L) — 단순 꺾은선. 값과 날짜를 각 점에 직접 표시한다.
 */
export function renderFuelEconomyChart(container, fuelPoints) {
  const plotted = (fuelPoints || []).filter((p) => p.kmPerL !== null && p.kmPerL !== undefined).slice(-6);
  if (plotted.length === 0) {
    container.innerHTML = '<div class="empty-state">주유 기록이 2건 이상 쌓이면 연비 추이가 표시됩니다.</div>';
    return;
  }

  const W = 360;
  const H = 178;
  const padL = 26;
  const padR = 16;
  const padT = 24;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = plotted.map((p) => p.kmPerL);
  const rawMin = Math.min(...vals);
  const rawMax = Math.max(...vals);
  const spanV = Math.max(1.5, rawMax - rawMin + 1.2);
  const minV = Math.max(0, rawMin - (spanV - (rawMax - rawMin)) / 2);
  const maxV = minV + spanV;

  const xAt = (idx) => (plotted.length <= 1 ? padL + plotW / 2 : padL + (idx / (plotted.length - 1)) * plotW);
  const yAt = (v) => padT + ((maxV - v) / spanV) * plotH;

  let gridSvg = '';
  for (let t = 0; t <= 2; t++) {
    const val = minV + (spanV * t) / 2;
    const y = yAt(val);
    gridSvg += `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(226,232,240,0.08)" stroke-width="1"/>
      <text x="${padL - 4}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="#64748B" font-size="10" font-family="ui-monospace, monospace">${val.toFixed(1)}</text>
    `;
  }

  const coords = plotted.map((p, i) => ({ x: xAt(i), y: yAt(p.kmPerL), p }));
  const polyPts = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');

  const dotsSvg = coords.map((c, i) => {
    const anchor = i === 0 && plotted.length > 1 ? 'start' : (i === plotted.length - 1 && plotted.length > 1 ? 'end' : 'middle');
    const labelY = Math.max(11, c.y - 8);
    return `
      <circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="3.2" fill="#10B981" stroke="#0A192F" stroke-width="1.2"/>
      <text x="${c.x.toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="${anchor}" fill="#A7F3D0" font-size="10.5" font-weight="700" font-family="ui-monospace, monospace">${c.p.kmPerL.toFixed(1)}</text>
      <text x="${c.x.toFixed(1)}" y="${H - 9}" text-anchor="${anchor}" fill="#64748B" font-size="10" font-family="ui-monospace, monospace">${escapeXml(shortDate(c.p.date))}</text>
    `;
  }).join('');

  container.innerHTML = `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="최근 주유별 연비 그래프">
      ${gridSvg}
      <polyline points="${polyPts}" fill="none" stroke="#10B981" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
      ${dotsSvg}
    </svg>
  `;
}

/**
 * 최근 주유 단가·금액 — 최근 6건 세로 막대. 위: 주유 금액, 막대 위: 단가(원/L), 아래: 날짜.
 */
export function renderUnitPriceChart(container, fuelPoints) {
  const pts = (fuelPoints || []).filter((p) => p.unit_price !== null && p.unit_price > 0).slice(-6);
  if (pts.length === 0) {
    container.innerHTML = '<div class="empty-state">주유 단가 데이터가 없습니다.</div>';
    return;
  }

  const prices = pts.map((p) => p.unit_price);
  const minP = Math.min(...prices);
  const maxP = Math.max(...prices);
  const span = Math.max(60, maxP - minP);
  const base = minP - span * 0.25;
  const top = maxP + span * 0.25;
  const innerH = 74;

  const cols = pts.map((p) => {
    const frac = Math.max(0.08, Math.min(1, (p.unit_price - base) / (top - base)));
    const barPx = Math.max(8, Math.round(innerH * frac));
    return `
      <div class="price-col" title="${escapeXml(`${p.date} · ${formatNumber(p.unit_price)}원/L · ${formatKRW(p.amount)}`)}">
        <div class="price-amt">${escapeXml(compactWon(p.amount))}</div>
        <div class="price-track">
          <div class="price-bar" style="height:${barPx}px">
            <span class="price-unit">${formatNumber(p.unit_price)}원</span>
          </div>
        </div>
        <div class="price-date">${escapeXml(shortDate(p.date))}</div>
      </div>
    `;
  }).join('');

  container.innerHTML = `<div class="price-chart" role="img" aria-label="최근 주유 단가와 금액">${cols}</div>`;
}

export function renderCategorySpendChart(container, spendSummary) {
  const cats = spendSummary?.categories || [];
  if (cats.length === 0) {
    container.innerHTML = '<div class="empty-state">지출 기록이 없습니다.</div>';
    return;
  }

  const rows = cats.map((c) => {
    const color = CATEGORY_COLORS[c.category] || '#64FFDA';
    return `
      <div class="spend-row">
        <div class="spend-top">
          <span><span class="legend-dot" style="background:${color};margin-right:6px"></span><strong>${escapeXml(c.category)}</strong> <span class="muted">(${c.count}건)</span></span>
          <span class="num"><strong>${formatKRW(c.amount)}</strong> <span class="muted">${c.pct}%</span></span>
        </div>
        <div class="progress">
          <div class="progress-fill" style="width:${Math.min(100, c.pct)}%;background:${color}"></div>
        </div>
      </div>
    `;
  }).join('');

  container.innerHTML = rows;
}
