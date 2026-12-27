/**
 * F11 차계부 v18 — 유지비 리포트
 *   · 최근 12개월 월별 유지비 추이 (주유 / 정비·수리 / 세금·통행료·기타 누적 막대)
 *   · 총·유류·유지 원/km
 *   · 향후 6개월 예상 유지비 (교환주기 urgent + upcoming 항목 × 최근 실지불액)
 *
 * Antigravity 71f7cdf `js/reports.js` 를 이어받아 v13~v17 Tesla dark cockpit 스타일에 맞춰 다시 그렸다.
 * - `통행료`(category='통행료' 또는 part_code='TOLL')는 `기타` 묶음에 포함되어 월 총액·원/km·전체 지출에서 빠지지 않는다.
 * - 0원 기록(리콜·무상)은 건수에는 포함되지만 금액에는 0을 더한다.
 * - 순수 계산 함수(compute*)와 HTML/SVG 렌더 함수(render*)를 분리해 Node 단위 테스트에서 바로 검증한다.
 */
import {
  formatKRW,
  formatNumber,
  isActiveRecord,
  normalizeDateStr,
  toNumberOrNull
} from './calc.js';

/* -------------------------------------------------------------------------- */
/* 카테고리 분류 / 포맷 헬퍼                                                     */
/* -------------------------------------------------------------------------- */

/** 월별 리포트 3구간 분류 — 주유 / 정비·수리 / 그 외(세금·보험·검사·통행료·세차·기타·사용자 정의) */
export function classifySpendCategory(category) {
  const cat = String(category || '').trim();
  if (cat === '주유') return 'fuel';
  if (cat === '정비' || cat === '수리') return 'maint';
  return 'other';
}

function escapeXml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function compactWon(n) {
  const v = Math.round(Number(n) || 0);
  if (Math.abs(v) >= 10000) {
    const man = v / 10000;
    return `${man.toFixed(1).replace(/\.0$/, '')}만`;
  }
  return formatNumber(v);
}

function axisWon(v) {
  const n = Number(v) || 0;
  if (n <= 0) return '0';
  if (n >= 10000) {
    const man = n / 10000;
    return `${Number.isInteger(man) ? man : man.toFixed(1).replace(/\.0$/, '')}만`;
  }
  return formatNumber(n);
}

/** 축 최댓값을 보기 좋은 숫자(1·1.2·1.5·2·2.5·3·4·5·6·8·10 × 10^n)로 올림 */
function niceCeil(v) {
  const n = Number(v) || 0;
  if (n <= 0) return 10000;
  const exp = Math.pow(10, Math.floor(Math.log10(n)));
  const f = n / exp;
  const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  const pick = steps.find((s) => f <= s + 1e-9) || 10;
  return Math.round(pick * exp);
}

/* -------------------------------------------------------------------------- */
/* 순수 계산                                                                   */
/* -------------------------------------------------------------------------- */

function monthKey(dateStr) {
  const norm = normalizeDateStr(dateStr);
  return norm.length >= 7 ? norm.slice(0, 7) : '';
}

function addMonthsKey(year, month1, delta) {
  const d = new Date(year, month1 - 1 + delta, 1, 12, 0, 0);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * 최근 `months`개월(기준월 포함) 월별 지출.
 * @param {Array} records
 * @param {number} months 기본 12
 * @param {Date} refDate 기준일 (기본 now)
 */
export function computeMonthlySpend(records, months = 12, refDate = new Date()) {
  const spanMonths = Math.max(1, Math.round(toNumberOrNull(months) || 12));
  const active = (records || []).filter(isActiveRecord);
  const buckets = new Map();
  const y = refDate.getFullYear();
  const m = refDate.getMonth() + 1;

  for (let i = -(spanMonths - 1); i <= 0; i++) {
    const k = addMonthsKey(y, m, i);
    buckets.set(k, { month: k, fuel: 0, maint: 0, other: 0, total: 0, count: 0 });
  }

  let annualTotal = 0;
  let annualFuel = 0;
  let annualMaint = 0;
  let annualOther = 0;
  let annualCount = 0;

  for (const r of active) {
    const k = monthKey(r.date);
    const b = buckets.get(k);
    if (!b) continue;
    const amt = Math.max(0, toNumberOrNull(r.amount) || 0);
    const group = classifySpendCategory(r.category);
    if (group === 'fuel') {
      b.fuel += amt;
      annualFuel += amt;
    } else if (group === 'maint') {
      b.maint += amt;
      annualMaint += amt;
    } else {
      // 통행료·세금·보험·검사·세차·기타·사용자 정의 카테고리
      b.other += amt;
      annualOther += amt;
    }
    b.total += amt;
    b.count += 1;
    annualTotal += amt;
    annualCount += 1;
  }

  const rows = Array.from(buckets.values());
  const maxTotal = rows.reduce((mx, r) => Math.max(mx, r.total), 0);
  const activeMonths = rows.filter((r) => r.count > 0).length;
  return {
    months: spanMonths,
    fromMonth: rows.length ? rows[0].month : '',
    toMonth: rows.length ? rows[rows.length - 1].month : '',
    rows,
    maxTotal,
    annualTotal: Math.round(annualTotal),
    annualFuel: Math.round(annualFuel),
    annualMaint: Math.round(annualMaint),
    annualOther: Math.round(annualOther),
    annualCount,
    activeMonths,
    avgMonthly: activeMonths > 0 ? Math.round(annualTotal / activeMonths) : 0
  };
}

/**
 * 최근 `months`개월(기본 12개월 · 월별 리포트와 같은 창)의 주행거리 구간(min~max odometer) 대비 km당 비용.
 * 금액 합계는 그 창의 활성 기록 전체(통행료 포함), 구간은 주행거리가 양수인 기록의 최소~최대.
 * (AG 71f7cdf 는 전체 이력을 쒔지만, 카드 헤드라인 「최근 12개월 유지비」와 같은 창으로 맞춰
 *  오래된 이력의 금액이 최근 주행거리 구간에 섞이지 않게 했다.)
 */
export function computeCostPerKm(records, months = 12, refDate = new Date()) {
  const spanMonths = Math.max(1, Math.round(toNumberOrNull(months) || 12));
  const fromKey = addMonthsKey(refDate.getFullYear(), refDate.getMonth() + 1, -(spanMonths - 1));
  const toKey = addMonthsKey(refDate.getFullYear(), refDate.getMonth() + 1, 0);
  const active = (records || []).filter((r) => {
    if (!isActiveRecord(r)) return false;
    const k = monthKey(r.date);
    return k >= fromKey && k <= toKey;
  });
  let minOdo = null;
  let maxOdo = null;
  let totalAmt = 0;
  let fuelAmt = 0;
  let maintAmt = 0;

  for (const r of active) {
    const odo = toNumberOrNull(r.odometer_km);
    if (odo !== null && odo > 0) {
      if (minOdo === null || odo < minOdo) minOdo = odo;
      if (maxOdo === null || odo > maxOdo) maxOdo = odo;
    }
    const amt = Math.max(0, toNumberOrNull(r.amount) || 0);
    totalAmt += amt;
    if (classifySpendCategory(r.category) === 'fuel') fuelAmt += amt;
    else maintAmt += amt; // 정비·수리 + 통행료·세금·기타
  }

  const spanKm = (minOdo !== null && maxOdo !== null && maxOdo > minOdo) ? (maxOdo - minOdo) : 0;
  if (spanKm <= 0) {
    return {
      spanKm: 0,
      minOdo,
      maxOdo,
      totalPerKm: null,
      fuelPerKm: null,
      maintPerKm: null
    };
  }
  return {
    spanKm,
    minOdo,
    maxOdo,
    totalPerKm: Math.round(totalAmt / spanKm),
    fuelPerKm: Math.round(fuelAmt / spanKm),
    maintPerKm: Math.round(maintAmt / spanKm)
  };
}

/**
 * 향후 6개월 내 도래 예정 항목(urgent 3개월 이내 + upcoming 4~6개월)의 예상 유지비.
 * 각 항목의 part_code 로 가장 최근 활성 기록의 실지불 금액(>0)을 찾아 견적에 사용한다.
 */
export function computeUpcomingBudget(cycleStatuses, records) {
  const dueItems = [
    ...((cycleStatuses && cycleStatuses.urgent) || []),
    ...((cycleStatuses && cycleStatuses.upcoming) || [])
  ];
  const active = (records || []).filter(isActiveRecord);
  const latestByCode = new Map();
  const sorted = [...active].sort((a, b) =>
    normalizeDateStr(b.date).localeCompare(normalizeDateStr(a.date))
  );
  for (const r of sorted) {
    const code = String(r.part_code || '').trim().toUpperCase();
    const amt = toNumberOrNull(r.amount);
    if (code && amt !== null && amt > 0 && !latestByCode.has(code)) {
      latestByCode.set(code, { amount: amt, date: normalizeDateStr(r.date) });
    }
  }

  let totalEstimated = 0;
  let knownCount = 0;
  let unknownCount = 0;
  const items = dueItems.map((item) => {
    const code = String(item.part_code || '').trim().toUpperCase();
    const hist = latestByCode.get(code) || null;
    if (hist) {
      totalEstimated += hist.amount;
      knownCount++;
    } else {
      unknownCount++;
    }
    return {
      part_code: item.part_code,
      name: item.name || item.part_code || '이름 없음',
      bucket: item.bucket,
      estimatedAmount: hist ? hist.amount : null,
      refDate: hist ? hist.date : '',
      daysRemaining: item.daysRemaining ?? null
    };
  });

  return {
    totalEstimated: Math.round(totalEstimated),
    knownCount,
    unknownCount,
    items
  };
}

/* -------------------------------------------------------------------------- */
/* 렌더: 헤드라인 / 월별 막대 / km당 비용 / 6개월 예상                            */
/* -------------------------------------------------------------------------- */

/** 최근 12개월 총액 + 월평균 헤드라인 */
export function renderReportHeadHtml(monthly) {
  const m = monthly || {};
  const hasAny = (m.annualTotal || 0) > 0;
  const total = hasAny ? formatKRW(m.annualTotal) : formatKRW(0);
  const avg = hasAny && m.avgMonthly > 0 ? formatKRW(m.avgMonthly) : '-';
  return `
    <div class="report-headline">
      <div class="report-headline-main">
        <div class="report-kicker">최근 ${Number(m.months) || 12}개월 유지비</div>
        <div class="report-total num" id="reportTotal">${total}</div>
      </div>
      <div class="report-headline-side">
        <div class="report-kicker">월평균</div>
        <div class="report-avg num" id="reportAvgMonthly">${avg}</div>
      </div>
    </div>
  `;
}

/**
 * 월별 유지비 누적 막대 (Tesla cockpit 스타일 SVG).
 * @param {{ innerHTML: string }} container
 * @param {ReturnType<typeof computeMonthlySpend>} monthly
 */
export function renderMonthlySpendChart(container, monthly) {
  if (!container) return;
  const rows = (monthly && monthly.rows) || [];
  if (!rows.length || !monthly || (monthly.annualTotal || 0) <= 0) {
    container.innerHTML = '<div class="empty-state">최근 12개월 지출 기록이 없습니다.</div>';
    return;
  }

  const W = 360;
  const H = 172;
  const padL = 34;
  const padR = 6;
  const padT = 20;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxV = niceCeil(Math.max(10000, monthly.maxTotal || 0));
  const stepX = plotW / rows.length;
  const barW = Math.max(8, Math.min(18, stepX - 8));
  const yBase = padT + plotH;

  let grid = '';
  for (let i = 0; i <= 2; i++) {
    const v = (maxV * i) / 2;
    const y = padT + plotH - (v / maxV) * plotH;
    grid += `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${i === 0 ? '#262626' : '#1F1F23'}" stroke-width="1"${i === 0 ? '' : ' stroke-dasharray="2 3"'}/>
      <text x="${padL - 6}" y="${(y + 3.2).toFixed(1)}" text-anchor="end" fill="#5C5C60" font-size="9.5">${axisWon(v)}</text>
    `;
  }

  const maxIdx = rows.reduce((best, r, idx) => (r.total > rows[best].total ? idx : best), 0);

  let bars = '';
  rows.forEach((r, idx) => {
    const x = padL + idx * stepX + (stepX - barW) / 2;
    let curY = yBase;
    const segs = [
      { v: r.fuel, fill: 'url(#r-fuel)', lbl: '주유' },
      { v: r.maint, fill: 'url(#r-maint)', lbl: '정비·수리' },
      { v: r.other, fill: 'url(#r-other)', lbl: '세금·통행료·기타' }
    ];
    for (const s of segs) {
      if (!(s.v > 0)) continue;
      const h = Math.max(1.5, (s.v / maxV) * plotH);
      curY -= h;
      bars += `<rect x="${x.toFixed(1)}" y="${curY.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="${s.fill}"><title>${escapeXml(`${r.month} ${s.lbl}: ${formatKRW(s.v)}`)}</title></rect>`;
    }
    if (idx === maxIdx && r.total > 0) {
      const totalTop = yBase - (r.total / maxV) * plotH;
      bars += `<text x="${(x + barW / 2).toFixed(1)}" y="${Math.max(11, totalTop - 5).toFixed(1)}" text-anchor="middle" fill="#F5F5F5" font-size="10" font-weight="600">${compactWon(r.total)}</text>`;
    }
    if (idx === 0 || idx === rows.length - 1 || idx % 3 === 0) {
      bars += `<text x="${(x + barW / 2).toFixed(1)}" y="${H - 7}" text-anchor="middle" fill="#5C5C60" font-size="9.5">${Number(r.month.slice(5))}월</text>`;
    }
  });

  container.innerHTML = `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="최근 12개월 월별 유지비 막대 그래프">
      <defs>
        <linearGradient id="r-fuel" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#5A82F2"/>
          <stop offset="100%" stop-color="#3E6AE1"/>
        </linearGradient>
        <linearGradient id="r-maint" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#4BE073"/>
          <stop offset="100%" stop-color="#30D158"/>
        </linearGradient>
        <linearGradient id="r-other" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#AEAEB2"/>
          <stop offset="100%" stop-color="#6E6E73"/>
        </linearGradient>
      </defs>
      <g font-family="'Pretendard', -apple-system, BlinkMacSystemFont, sans-serif">
        ${grid}
        ${bars}
      </g>
    </svg>
    <div class="chart-legend report-legend num">
      <span class="legend-item"><span class="legend-dot" style="background:#3E6AE1"></span>주유 <strong>${compactWon(monthly.annualFuel)}</strong></span>
      <span class="legend-item"><span class="legend-dot" style="background:#30D158"></span>정비·수리 <strong>${compactWon(monthly.annualMaint)}</strong></span>
      <span class="legend-item"><span class="legend-dot" style="background:#8E8E93"></span>통행료·기타 <strong>${compactWon(monthly.annualOther)}</strong></span>
    </div>
  `;
}

/** km당 비용 3분할 KPI (총 / 유류 / 유지) */
export function renderPerKmHtml(costPerKm) {
  const c = costPerKm || {};
  if (c.totalPerKm === null || c.totalPerKm === undefined) {
    return '<div class="field-hint">주행거리 기록 2건 이상이 있으면 km당 비용을 계산합니다.</div>';
  }
  const won = (n) => `${formatNumber(n)}<span class="unit">원</span>`;
  return `
    <div class="report-kpi-grid">
      <div class="report-kpi">
        <div class="report-kpi-label">총 원/km</div>
        <div class="report-kpi-val num">${won(c.totalPerKm)}</div>
        <div class="report-kpi-meta num">${formatNumber(c.spanKm)}km 구간</div>
      </div>
      <div class="report-kpi">
        <div class="report-kpi-label">유류 원/km</div>
        <div class="report-kpi-val num">${won(c.fuelPerKm)}</div>
        <div class="report-kpi-meta">주유 합산</div>
      </div>
      <div class="report-kpi">
        <div class="report-kpi-label">유지 원/km</div>
        <div class="report-kpi-val num">${won(c.maintPerKm)}</div>
        <div class="report-kpi-meta">비주유 전체</div>
      </div>
    </div>
  `;
}

/** 향후 6개월 예상 유지비 (도래 항목 목록 최대 6건) */
export function renderForecastHtml(budget) {
  const b = budget || { items: [], totalEstimated: 0, knownCount: 0, unknownCount: 0 };
  const items = b.items || [];
  const subParts = [`${b.knownCount || 0}건 추정`];
  if (b.unknownCount > 0) subParts.push(`미정 ${b.unknownCount}건`);

  const itemsHtml = items.length
    ? items.slice(0, 6).map((it) => {
      const urgent = it.bucket === 'urgent';
      const badge = `<span class="badge ${urgent ? 'amber' : 'sky'}">${urgent ? '3개월 이내' : '4~6개월'}</span>`;
      const amt = it.estimatedAmount !== null && it.estimatedAmount !== undefined
        ? `<span class="report-forecast-amt num">${formatKRW(it.estimatedAmount)}</span>`
        : '<span class="report-forecast-amt is-unknown">이력없음</span>';
      return `
        <div class="report-forecast-item">
          <div class="report-forecast-name">${badge}<span class="report-forecast-item-name">${escapeXml(it.name)}</span></div>
          ${amt}
        </div>`;
    }).join('')
    : '<div class="empty-state report-empty">6개월 내 도래 예정 항목이 없습니다.</div>';

  return `
    <div class="report-section-title" style="display:flex;align-items:baseline;justify-content:space-between;gap:8px">
      <span>향후 6개월 예상 유지비</span>
      <strong class="report-forecast-total num" id="reportForecastTotal">${formatKRW(b.totalEstimated || 0)}</strong>
    </div>
    <div class="report-forecast-sub num">${subParts.join(' · ')}</div>
    <div class="report-forecast-list">${itemsHtml}</div>
  `;
}
