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
 * 최근 주유별 연비 (km/L) — Tesla minimal cockpit 세로 막대.
 * 이전 막대는 은은한 그레이, 최신 1건만 테슬라 블루(#3E6AE1).
 * 막대 위 값, 아래 날짜, 얇은 점선 기준선.
 */
export function renderFuelEconomyChart(container, fuelPoints) {
  const plotted = (fuelPoints || []).filter((p) => p.kmPerL !== null && p.kmPerL !== undefined).slice(-6);
  if (plotted.length === 0) {
    container.innerHTML = '<div class="empty-state">주유 기록이 2건 이상 쌓이면 연비 추이가 표시됩니다.</div>';
    return;
  }

  const W = 360;
  const H = 184;
  const padL = 28;
  const padR = 8;
  const padT = 26;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = plotted.map((p) => p.kmPerL);
  const rawMin = Math.min(...vals);
  const rawMax = Math.max(...vals);
  const margin = Math.max(0.4, (rawMax - rawMin) * 0.18);
  const lo = Math.max(0, Math.floor((rawMin - margin) * 2) / 2);
  let hi = Math.ceil((rawMax + margin) * 2) / 2;
  if (hi - lo < 1) hi = lo + 1;
  const span = hi - lo;
  const mid = lo + span / 2;

  const yAt = (v) => padT + ((hi - v) / span) * plotH;
  const yHi = yAt(hi);
  const yMid = yAt(mid);
  const yBase = yAt(lo);

  const slot = plotW / plotted.length;
  const barW = Math.min(26, slot * 0.48);

  const barsSvg = plotted.map((p, i) => {
    const isLatest = i === plotted.length - 1;
    const cx = padL + slot * i + slot / 2;
    const h = Math.max(2, ((p.kmPerL - lo) / span) * plotH);
    const yTop = yBase - h;
    const x = cx - barW / 2;
    const valY = Math.max(11, yTop - 6);
    const fill = isLatest ? 'url(#c1-bar-blue)' : 'url(#c1-bar-gray)';
    const dateFill = isLatest ? '#8E8E93' : '#6E6E73';
    return `
      <rect x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="3" fill="${fill}"/>
      <text x="${cx.toFixed(1)}" y="${valY.toFixed(1)}" text-anchor="middle" fill="#F5F5F5" font-size="12" font-weight="600" font-family="'Pretendard', -apple-system, sans-serif">${p.kmPerL.toFixed(1)}</text>
      <text x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="${dateFill}" font-size="11.5" font-weight="500" font-family="'Pretendard', -apple-system, sans-serif">${escapeXml(shortDate(p.date))}</text>
    `;
  }).join('');

  container.innerHTML = `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="최근 주유별 연비 그래프">
      <defs>
        <linearGradient id="c1-bar-gray" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#4A4A4F"/>
          <stop offset="100%" stop-color="#2E2E32"/>
        </linearGradient>
        <linearGradient id="c1-bar-blue" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#5A82F2"/>
          <stop offset="100%" stop-color="#3E6AE1"/>
        </linearGradient>
      </defs>
      <line x1="${padL}" y1="${yHi.toFixed(1)}" x2="${W - padR}" y2="${yHi.toFixed(1)}" stroke="#1F1F23" stroke-width="1" stroke-dasharray="2 3"/>
      <line x1="${padL}" y1="${yMid.toFixed(1)}" x2="${W - padR}" y2="${yMid.toFixed(1)}" stroke="#1F1F23" stroke-width="1" stroke-dasharray="2 3"/>
      <text x="${padL - 6}" y="${(yHi + 3.5).toFixed(1)}" text-anchor="end" fill="#5C5C60" font-size="10.5" font-family="'Pretendard', -apple-system, sans-serif">${hi.toFixed(1)}</text>
      <text x="${padL - 6}" y="${(yMid + 3.5).toFixed(1)}" text-anchor="end" fill="#5C5C60" font-size="10.5" font-family="'Pretendard', -apple-system, sans-serif">${mid.toFixed(1)}</text>
      ${barsSvg}
      <line x1="${padL}" y1="${yBase.toFixed(1)}" x2="${W - padR}" y2="${yBase.toFixed(1)}" stroke="#262626" stroke-width="1"/>
    </svg>
  `;
}

/**
 * 최근 주유 단가·금액 — Tesla minimal cockpit 세로 막대.
 * 막대 높이 = 주유 금액, 위: 금액(7.5만), 아래: 단가(1,580원) → 날짜 별도 줄(겹침 없음).
 * 최신 1건만 테슬라 블루(#3E6AE1).
 */
export function renderUnitPriceChart(container, fuelPoints) {
  const pts = (fuelPoints || []).filter((p) => p.unit_price !== null && p.unit_price > 0).slice(-6);
  if (pts.length === 0) {
    container.innerHTML = '<div class="empty-state">주유 단가 데이터가 없습니다.</div>';
    return;
  }

  const amounts = pts.map((p) => Number(p.amount) || 0);
  const maxAmt = Math.max(...amounts, 1);

  const cols = pts.map((p, i) => {
    const isLatest = i === pts.length - 1;
    const amt = Number(p.amount) || 0;
    const h = Math.max(4, Math.round((amt / maxAmt) * 100));
    return `
      <div class="price-col${isLatest ? ' latest' : ''}" title="${escapeXml(`${p.date} · ${formatNumber(p.unit_price)}원/L · ${formatKRW(p.amount)}`)}">
        <div class="price-amt">${escapeXml(compactWon(p.amount))}</div>
        <div class="price-track">
          <div class="price-bar" style="height:${h}%"></div>
        </div>
        <span class="price-unit">${formatNumber(p.unit_price)}원</span>
        <span class="price-date">${escapeXml(shortDate(p.date))}</span>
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
    const color = CATEGORY_COLORS[c.category] || '#3E6AE1';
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
