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
    return `${man.toFixed(1).replace(/\.0$/, '')}만`;
  }
  return formatNumber(v);
}

function chartFootHtml(parts) {
  return `<div class="chart-foot num">${parts.join('<span class="sep">·</span>')}</div>`;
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
 * 최근 주유 단가 추이 — Tesla minimal cockpit 라인·영역 차트 (기본 모드, 원/L).
 * Y축은 최근 6회 값의 min~max에 여유를 둔 구간으로 확대해 10~100원/L 변동도 선명하게 보인다.
 * 이전 점은 그레이, 최신 1건만 테슬라 블루(#3E6AE1)로 강조.
 */
export function renderUnitPriceChart(container, fuelPoints) {
  const pts = (fuelPoints || []).filter((p) => p.unit_price !== null && p.unit_price !== undefined && Number(p.unit_price) > 0).slice(-6);
  if (pts.length === 0) {
    container.innerHTML = '<div class="empty-state">주유 단가 데이터가 없습니다.</div>';
    return;
  }

  const W = 360;
  const H = 170; // 단가 라인 플롯 + 하단 금액 미니 막대 밴드 (390×844 첫 화면에서 FAB에 가리지 않게 컴팩트)
  const padL = 40;
  const padR = 14;
  const padT = 26;
  const plotW = W - padL - padR;
  const plotH = 78;
  const yBase = padT + plotH; // 104 — 단가 라인 플롯 바닥
  const barBase = yBase + 22; // 126 — 금액 미니 막대 바닥 (플롯 바닥 아래 전용 밴드)
  const barMaxH = 17; // plotH의 약 22% — 단가 선·점과 절대 겹치지 않는다
  const dateY = barBase + 14; // 140
  const amtY = H - 14; // 156

  const vals = pts.map((p) => Number(p.unit_price));
  const rawMin = Math.min(...vals);
  const rawMax = Math.max(...vals);
  const spread = rawMax - rawMin;
  const margin = Math.max(10, spread * 0.35);
  const step = spread > 200 ? 50 : (spread > 60 ? 20 : 10);
  const lo = Math.floor((rawMin - margin) / step) * step;
  let hi = Math.ceil((rawMax + margin) / step) * step;
  if (hi - lo < step * 2) hi = lo + step * 2;
  const span = hi - lo;
  const mid = lo + span / 2;

  const yAt = (v) => padT + ((hi - v) / span) * plotH;
  const slot = plotW / pts.length;
  const cxAt = (i) => padL + slot * i + slot / 2;
  const yHi = yAt(hi);
  const yMid = yAt(mid);
  const font = "'Pretendard', -apple-system, sans-serif";

  const coords = pts.map((p, i) => ({ x: cxAt(i), y: yAt(Number(p.unit_price)), p }));
  const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ');
  const areaPath = `${linePath} L${coords[coords.length - 1].x.toFixed(1)} ${yBase.toFixed(1)} L${coords[0].x.toFixed(1)} ${yBase.toFixed(1)} Z`;

  const dotsSvg = coords.map((c, i) => {
    const isLatest = i === coords.length - 1;
    const val = Number(c.p.unit_price);
    const labelY = Math.max(11, c.y - 9);
    const dot = isLatest
      ? `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="8" fill="#3E6AE1" fill-opacity="0.18"/>
         <circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="4" fill="#5A82F2" stroke="#3E6AE1" stroke-width="1"/>`
      : `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="3" fill="#111111" stroke="#6E6E73" stroke-width="1.5"/>`;
    return `
      ${dot}
      <text x="${c.x.toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="middle" fill="${isLatest ? '#F5F5F5' : '#9A9AA1'}" font-size="${isLatest ? '12' : '11.5'}" font-weight="${isLatest ? '600' : '500'}" font-family="${font}">${formatNumber(val)}</text>
    `;
  }).join('');

  // 보조 미니 막대: 주유금액(원) — 단가 라인 플롯 아래 전용 밴드에 은은한 슬레이트 반투명 막대로 표시
  const amounts = pts.map((p) => Math.max(0, Number(p.amount) || 0));
  const maxAmount = Math.max(...amounts, 1);
  const barW = Math.min(20, slot * 0.38);
  const barsSvg = pts.map((p, i) => {
    const isLatest = i === pts.length - 1;
    const h = amounts[i] > 0 ? Math.max(3, (amounts[i] / maxAmount) * barMaxH) : 0;
    if (h <= 0) return '';
    const x = cxAt(i) - barW / 2;
    return `<rect x="${x.toFixed(1)}" y="${(barBase - h).toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${isLatest ? '#AEAEB2' : '#8E8E93'}" fill-opacity="${isLatest ? '0.52' : '0.30'}"/>`;
  }).join('');

  // 날짜 + 금액 라벨(5만·9.8만·10.1만) — 금액은 날짜 바로 아래 미세 라벨
  const labelsSvg = pts.map((p, i) => {
    const isLatest = i === pts.length - 1;
    const cx = cxAt(i);
    return `
      <text x="${cx.toFixed(1)}" y="${dateY}" text-anchor="middle" fill="${isLatest ? '#8E8E93' : '#6E6E73'}" font-size="${isLatest ? '11' : '10.5'}" font-weight="500" font-family="${font}">${escapeXml(shortDate(p.date))}</text>
      <text x="${cx.toFixed(1)}" y="${amtY}" text-anchor="middle" fill="${isLatest ? '#9A9AA1' : '#5C5C60'}" font-size="9.5" font-weight="500" font-family="${font}">${escapeXml(compactWon(p.amount))}</text>
    `;
  }).join('');

  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  const latest = vals[vals.length - 1];
  const foot = [
    `최신 <strong>${formatNumber(latest)}원/L</strong>`,
    `평균 <strong>${formatNumber(Math.round(avg))}원/L</strong>`
  ];
  if (vals.length >= 2) {
    const d = Math.round(latest - vals[vals.length - 2]);
    foot.push(`전회 <strong>${d > 0 ? '+' : ''}${formatNumber(d)}원</strong>`);
  }

  container.innerHTML = `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="최근 주유 단가 추이 (원/L, Y축 확대) · 하단 막대 주유금액">
      <defs>
        <linearGradient id="c1-price-area" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#3E6AE1" stop-opacity="0.24"/>
          <stop offset="100%" stop-color="#3E6AE1" stop-opacity="0"/>
        </linearGradient>
      </defs>
      <text x="${W - padR}" y="11" text-anchor="end" fill="#6E6E73" font-size="9.5" font-weight="500" font-family="${font}">선: 단가(원/L) · 막대: 금액(원)</text>
      <line x1="${padL}" y1="${yHi.toFixed(1)}" x2="${W - padR}" y2="${yHi.toFixed(1)}" stroke="#1F1F23" stroke-width="1" stroke-dasharray="2 3"/>
      <line x1="${padL}" y1="${yMid.toFixed(1)}" x2="${W - padR}" y2="${yMid.toFixed(1)}" stroke="#1F1F23" stroke-width="1" stroke-dasharray="2 3"/>
      <line x1="${padL}" y1="${yBase.toFixed(1)}" x2="${W - padR}" y2="${yBase.toFixed(1)}" stroke="#262626" stroke-width="1"/>
      <text x="${padL - 6}" y="${(yHi + 3.5).toFixed(1)}" text-anchor="end" fill="#5C5C60" font-size="10.5" font-family="${font}">${formatNumber(hi)}</text>
      <text x="${padL - 6}" y="${(yMid + 3.5).toFixed(1)}" text-anchor="end" fill="#5C5C60" font-size="10.5" font-family="${font}">${formatNumber(mid)}</text>
      <text x="${padL - 6}" y="${(yBase + 3.5).toFixed(1)}" text-anchor="end" fill="#5C5C60" font-size="10.5" font-family="${font}">${formatNumber(lo)}</text>
      <text x="${padL - 6}" y="${(padT - 11).toFixed(1)}" text-anchor="end" fill="#5C5C60" font-size="9.5" font-family="${font}">원/L</text>
      <path d="${areaPath}" fill="url(#c1-price-area)"/>
      <path d="${linePath}" fill="none" stroke="#3E6AE1" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
      ${dotsSvg}
      <line x1="${padL}" y1="${barBase}" x2="${W - padR}" y2="${barBase}" stroke="#1F1F23" stroke-width="1"/>
      ${barsSvg}
      ${labelsSvg}
    </svg>
    ${chartFootHtml(foot)}
  `;
}

/**
 * 최근 주유 금액 — Tesla minimal cockpit 세로 막대 (보조 모드, 원).
 * 막대 높이 = 주유 금액, 위: 금액(10.1만), 아래: 단가(1,772원) → 날짜 별도 줄(겹침 없음).
 * 최신 1건만 테슬라 블루(#3E6AE1).
 */
export function renderFuelAmountChart(container, fuelPoints) {
  const pts = (fuelPoints || []).filter((p) => p.unit_price !== null && p.unit_price > 0).slice(-6);
  if (pts.length === 0) {
    container.innerHTML = '<div class="empty-state">주유 금액 데이터가 없습니다.</div>';
    return;
  }

  const amounts = pts.map((p) => Number(p.amount) || 0);
  const maxAmt = Math.max(...amounts, 1);

  const cols = pts.map((p, i) => {
    const isLatest = i === pts.length - 1;
    const amt = Number(p.amount) || 0;
    const h = Math.max(4, Math.round((amt / maxAmt) * 100));
    return `
      <div class="price-col${isLatest ? ' latest' : ''}" title="${escapeXml(`${p.date} · ${formatKRW(p.amount)} · ${formatNumber(p.unit_price)}원/L`)}">
        <div class="price-amt">${escapeXml(compactWon(p.amount))}</div>
        <div class="price-track">
          <div class="price-bar" style="height:${h}%"></div>
        </div>
        <span class="price-unit">${formatNumber(p.unit_price)}원</span>
        <span class="price-date">${escapeXml(shortDate(p.date))}</span>
      </div>
    `;
  }).join('');

  const total = amounts.reduce((a, b) => a + b, 0);
  const avg = total / amounts.length;
  const latest = amounts[amounts.length - 1];
  const foot = [
    `최신 <strong>${formatKRW(latest)}</strong>`,
    `평균 <strong>${formatKRW(avg)}</strong>`,
    `합계 <strong>${formatKRW(total)}</strong>`
  ];

  container.innerHTML = `<div class="price-chart" role="img" aria-label="최근 주유 금액">${cols}</div>${chartFootHtml(foot)}`;
}

/** Tab 1 주유 그래프 전환 — unitPrice(기본, 원/L) | amount(원). */
export function renderFuelPriceChart(container, fuelPoints, mode = 'unitPrice') {
  if (mode === 'amount') return renderFuelAmountChart(container, fuelPoints);
  return renderUnitPriceChart(container, fuelPoints);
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
