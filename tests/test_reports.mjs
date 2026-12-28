/**
 * F11 차계부 v18 단위 테스트 — 유지비 리포트 + 주유 잔량 제안 + gas/Code.gs v18 병합
 *
 * 실행: `node --test tests/test_reports.mjs`
 * 구성:
 *   A. reports.js 계산 (월별 추이 · 통행료 포함 · 원/km · 6개월 예상)
 *   B. reports.js 렌더 (빈 상태 · 누적 막대 SVG · 원/km · 예상 목록)
 *   C. calc.js findLatestTripFuelHint (QR 주행요약 fuel_l/fuel_pct 자동 제안)
 *   D. gas/Code.gs v18 (vm 로드 · migrateObdHeaders 안전 가드 · get_health_summary)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  classifySpendCategory,
  computeMonthlySpend,
  computeCostPerKm,
  computeUpcomingBudget,
  renderReportHeadHtml,
  renderMonthlySpendChart,
  renderPerKmHtml,
  renderForecastHtml
} from '../js/reports.js';
import { findLatestTripFuelHint } from '../js/calc.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REF_DEC_2026 = new Date(2026, 11, 15, 12, 0, 0);

function rec(overrides = {}) {
  return {
    id: `rec_${Math.random().toString(36).slice(2)}`,
    tx_id: `tx_${Math.random().toString(36).slice(2)}`,
    date: '2026-12-01',
    category: '주유',
    part_code: '',
    title: '항목',
    amount: 0,
    odometer_km: null,
    ...overrides
  };
}

/* -------------------------------------------------------------------------- */
/* A. reports.js 계산                                                          */
/* -------------------------------------------------------------------------- */

test('A1. classifySpendCategory — 주유 / 정비·수리 / 통행료·세금·세차·기타', () => {
  assert.equal(classifySpendCategory('주유'), 'fuel');
  assert.equal(classifySpendCategory(' 정비 '), 'maint');
  assert.equal(classifySpendCategory('수리'), 'maint');
  assert.equal(classifySpendCategory('통행료'), 'other');
  assert.equal(classifySpendCategory('세금·보험·검사'), 'other');
  assert.equal(classifySpendCategory('세차'), 'other');
  assert.equal(classifySpendCategory('기타'), 'other');
  assert.equal(classifySpendCategory('사용자정의'), 'other');
  assert.equal(classifySpendCategory(''), 'other');
});

test('A2. computeMonthlySpend — 12개월 버킷 · 통행료 합산 · 삭제 기록 제외 · 0원 기록 건수 포함', () => {
  const records = [
    rec({ date: '2026-01-03', category: '주유', amount: 90000, odometer_km: 100000 }),
    rec({ date: '2026-12-02', category: '주유', amount: 85000, odometer_km: 100800 }),
    rec({ date: '2026-12-10', category: '정비', part_code: 'ENG_OIL', title: '엔진오일', amount: 180000, odometer_km: 100800 }),
    rec({ date: '2026-12-11', category: '수리', title: '범퍼 수리', amount: 250000, odometer_km: 100900 }),
    // 통행료 (category=통행료, part_code=TOLL) → other 로 집계되어야 한다
    rec({ date: '2026-12-12', category: '통행료', part_code: 'TOLL', title: '서울TG → 판교', amount: 12400, memo: '18:40' }),
    // 세금·보험·검사도 other
    rec({ date: '2026-06-15', category: '세금·보험·검사', part_code: 'TAX_CAR', amount: 500000 }),
    // 0원 리콜: 금액 0, 건수에는 포함
    rec({ date: '2026-12-13', category: '정비', part_code: 'RECALL', amount: 0, title: '리콜 0원' }),
    // 소프트 삭제는 제외
    rec({ date: '2026-12-14', category: '주유', amount: 999999, deleted_at: '2026-12-14T00:00:00Z' }),
    // 12개월 창 밖(2025-12)은 제외
    rec({ date: '2025-12-31', category: '주유', amount: 777777 })
  ];

  const m = computeMonthlySpend(records, 12, REF_DEC_2026);
  assert.equal(m.rows.length, 12);
  assert.equal(m.fromMonth, '2026-01');
  assert.equal(m.toMonth, '2026-12');
  assert.equal(m.annualFuel, 90000 + 85000);
  assert.equal(m.annualMaint, 180000 + 250000 + 0);
  assert.equal(m.annualOther, 12400 + 500000);
  assert.equal(m.annualTotal, 90000 + 85000 + 180000 + 250000 + 12400 + 500000);
  assert.equal(m.annualCount, 7);

  const jan = m.rows.find((r) => r.month === '2026-01');
  assert.deepEqual({ fuel: jan.fuel, maint: jan.maint, other: jan.other, total: jan.total, count: jan.count },
    { fuel: 90000, maint: 0, other: 0, total: 90000, count: 1 });

  const jun = m.rows.find((r) => r.month === '2026-06');
  assert.equal(jun.other, 500000);

  const dec = m.rows.find((r) => r.month === '2026-12');
  assert.equal(dec.fuel, 85000);
  assert.equal(dec.maint, 430000); // 180000 + 250000 + 0원 리콜
  assert.equal(dec.other, 12400); // 통행료
  assert.equal(dec.total, 85000 + 430000 + 12400);
  assert.equal(dec.count, 5); // 주유·정비·수리·통행료·0원 리콜

  // activeMonths = 지출(건수) 있는 달: 1월, 6월, 12월 → 3개월
  assert.equal(m.activeMonths, 3);
  assert.equal(m.avgMonthly, Math.round(m.annualTotal / 3));
  assert.equal(m.maxTotal, dec.total);
});

test('A3. computeMonthlySpend — 빈 기록/모두 범위 밖이면 0', () => {
  const empty = computeMonthlySpend([], 12, REF_DEC_2026);
  assert.equal(empty.annualTotal, 0);
  assert.equal(empty.activeMonths, 0);
  assert.equal(empty.avgMonthly, 0);
  assert.equal(empty.maxTotal, 0);
  assert.equal(empty.rows.length, 12);

  const old = computeMonthlySpend([rec({ date: '2024-01-01', amount: 50000 })], 12, REF_DEC_2026);
  assert.equal(old.annualTotal, 0);
  assert.equal(old.activeMonths, 0);
});

test('A4. computeCostPerKm — 통행료 포함 전체 원/km · 주유/비주유 분리 · 구간 부족 시 null', () => {
  const records = [
    rec({ date: '2026-01-03', category: '주유', amount: 90000, odometer_km: 100000 }),
    rec({ date: '2026-12-02', category: '주유', amount: 95000, odometer_km: 101000 }),
    rec({ date: '2026-12-10', category: '정비', amount: 180000, odometer_km: 101000 }),
    rec({ date: '2026-12-12', category: '통행료', part_code: 'TOLL', amount: 15000, odometer_km: 101000 }),
    // 주행거리 없는 기록도 금액에는 포함, 구간에는 미영향
    rec({ date: '2026-12-13', category: '세차', amount: 10000, odometer_km: null }),
    rec({ date: '2026-12-14', category: '주유', amount: 999999, odometer_km: 1, deleted_at: 'x' }),
    // 12개월 창 밖(2024) 기록은 별도 months 를 주지 않으면 원/km 계산에서 제외된다
    rec({ date: '2024-02-01', category: '정비', amount: 120000, odometer_km: 90000 })
  ];
  const c = computeCostPerKm(records, 12, REF_DEC_2026);
  assert.equal(c.spanKm, 1000);
  assert.equal(c.minOdo, 100000);
  assert.equal(c.maxOdo, 101000);
  // 총액 = 90000+95000+180000+15000+10000 = 390000 / 1000 = 390원/km
  assert.equal(c.totalPerKm, 390);
  // 주유 = 185000 / 1000 = 185원/km
  assert.equal(c.fuelPerKm, 185);
  // 유지(비주유: 정비 + 통행료 + 세차) = 205000 / 1000 = 205원/km
  assert.equal(c.maintPerKm, 205);
  assert.equal(c.fuelPerKm + c.maintPerKm, c.totalPerKm);

  // 주행거리 기록이 2건 미만/동일 → null
  const noSpan = computeCostPerKm([rec({ date: '2026-12-01', category: '주유', amount: 50000, odometer_km: 100000 })], 12, REF_DEC_2026);
  assert.equal(noSpan.spanKm, 0);
  assert.equal(noSpan.totalPerKm, null);
  assert.equal(noSpan.fuelPerKm, null);
  assert.equal(noSpan.maintPerKm, null);
});

test('A5. computeUpcomingBudget — urgent+upcoming · part_code 최신 실지불액 견적 · 이력없음', () => {
  const cycleStatuses = {
    urgent: [
      { part_code: 'ENG_OIL', name: '엔진오일 교환', bucket: 'urgent', daysRemaining: 20 },
      { part_code: 'BRAKE_PAD', name: '브레이크 패드', bucket: 'urgent', daysRemaining: 61 }
    ],
    upcoming: [
      { part_code: 'TRANS_OIL_8HP', name: '미션오일(8HP)', bucket: 'upcoming', daysRemaining: 140 },
      { part_code: 'AIR_FILTER', name: '에어필터', bucket: 'upcoming', daysRemaining: 170 }
    ],
    ok: [
      { part_code: 'CABIN_FILTER', name: '캐빈필터', bucket: 'ok', daysRemaining: 300 }
    ]
  };
  const records = [
    rec({ date: '2025-03-01', category: '정비', part_code: 'ENG_OIL', amount: 150000 }),
    rec({ date: '2026-02-01', category: '정비', part_code: 'ENG_OIL', amount: 180000 }), // 최신
    rec({ date: '2026-01-10', category: '정비', part_code: 'TRANS_OIL_8HP', amount: 320000 }),
    rec({ date: '2026-02-01', category: '정비', part_code: 'ENG_OIL', amount: 999999, deleted_at: 'x' }), // 삭제 제외
    rec({ date: '2026-03-01', category: '정비', part_code: 'AIR_FILTER', amount: 0 }), // 0원(무상)은 견적 기준 아님
    rec({ date: '2026-01-01', category: '정비', part_code: 'CABIN_FILTER', amount: 40000 }) // ok 버킷은 제외
  ];
  const b = computeUpcomingBudget(cycleStatuses, records);
  assert.equal(b.items.length, 4);
  assert.equal(b.knownCount, 2);
  assert.equal(b.unknownCount, 2);
  assert.equal(b.totalEstimated, 180000 + 320000);
  const oil = b.items.find((i) => i.part_code === 'ENG_OIL');
  assert.equal(oil.estimatedAmount, 180000);
  assert.equal(oil.refDate, '2026-02-01');
  const pad = b.items.find((i) => i.part_code === 'BRAKE_PAD');
  assert.equal(pad.estimatedAmount, null);
  const air = b.items.find((i) => i.part_code === 'AIR_FILTER');
  assert.equal(air.estimatedAmount, null);

  const empty = computeUpcomingBudget({ urgent: [], upcoming: [] }, records);
  assert.equal(empty.items.length, 0);
  assert.equal(empty.totalEstimated, 0);
  assert.equal(empty.knownCount, 0);
  assert.equal(empty.unknownCount, 0);
});

/* -------------------------------------------------------------------------- */
/* B. reports.js 렌더                                                          */
/* -------------------------------------------------------------------------- */

test('B1. renderMonthlySpendChart — 빈 상태 메시지 (기록 없음 / 전부 범위 밖)', () => {
  const box = { innerHTML: 'x' };
  renderMonthlySpendChart(box, computeMonthlySpend([], 12, REF_DEC_2026));
  assert.equal(box.innerHTML, '<div class="empty-state">최근 12개월 지출 기록이 없습니다.</div>');

  const box2 = { innerHTML: '' };
  renderMonthlySpendChart(box2, computeMonthlySpend([rec({ date: '2020-01-01', amount: 50000 })], 12, REF_DEC_2026));
  assert.equal(box2.innerHTML.includes('최근 12개월 지출 기록이 없습니다.'), true);
  assert.equal(box2.innerHTML.includes('<svg'), false);
});

test('B2. renderMonthlySpendChart — SVG 막대 · 전설에 통행료·기타 포함', () => {
  const records = [
    rec({ date: '2026-10-02', category: '주유', amount: 90000 }),
    rec({ date: '2026-11-10', category: '정비', amount: 200000 }),
    rec({ date: '2026-12-12', category: '통행료', part_code: 'TOLL', amount: 12400 }),
    rec({ date: '2026-12-20', category: '주유', amount: 80000 })
  ];
  const monthly = computeMonthlySpend(records, 12, REF_DEC_2026);
  const box = { innerHTML: '' };
  renderMonthlySpendChart(box, monthly);
  const html = box.innerHTML;
  assert.ok(html.includes('<svg class="chart-svg"'));
  assert.ok(html.includes('aria-label="최근 12개월 월별 유지비 막대 그래프"'));
  assert.ok(html.includes('통행료·기타'));
  assert.ok(html.includes('세금·통행료·기타: 12,400원'), '통행료 막대 title 에 금액이 포함돼야 한다');
  assert.ok(html.includes('주유 <strong>17만</strong>'));
  assert.ok(html.includes('정비·수리 <strong>20만</strong>'));
  assert.ok(html.includes('통행료·기타 <strong>1.2만</strong>'));
  // 12개월 중 최대 달(11월: 200,000 → 최신 12월 92,400)만 위에 값 라벨 표시
  assert.ok(html.includes('>20만</text>'));
  assert.ok(html.includes('1월'), '첫 달 라벨');
  assert.ok(html.includes('12월'), '마지막 달 라벨');
});

test('B3. renderReportHeadHtml · renderPerKmHtml · renderForecastHtml', () => {
  const monthly = computeMonthlySpend([
    rec({ date: '2026-12-01', category: '주유', amount: 120000 })
  ], 12, REF_DEC_2026);
  const head = renderReportHeadHtml(monthly);
  assert.ok(head.includes('최근 12개월 유지비'));
  assert.ok(head.includes('120,000원'));
  assert.ok(head.includes('월평균'));

  const perKm = renderPerKmHtml({ spanKm: 1000, totalPerKm: 390, fuelPerKm: 185, maintPerKm: 205 });
  assert.ok(perKm.includes('총 원/km'));
  assert.ok(perKm.includes('390<span class="unit">원</span>'));
  assert.ok(perKm.includes('185<span class="unit">원</span>'));
  assert.ok(perKm.includes('205<span class="unit">원</span>'));
  assert.equal(perKm.includes('1,000km 구간'), true);
  assert.ok(renderPerKmHtml({ totalPerKm: null }).includes('주행거리 기록 2건 이상'));

  const fc = renderForecastHtml({
    totalEstimated: 500000,
    knownCount: 1,
    unknownCount: 1,
    items: [
      { part_code: 'ENG_OIL', name: '엔진오일 <교환>', bucket: 'urgent', estimatedAmount: 500000, daysRemaining: 12 },
      { part_code: 'X', name: '미정항목', bucket: 'upcoming', estimatedAmount: null, daysRemaining: 150 }
    ]
  });
  assert.ok(fc.includes('향후 6개월 예상 유지비'));
  assert.ok(fc.includes('500,000원'));
  assert.ok(fc.includes('1건 추정 · 미정 1건'));
  assert.ok(fc.includes('3개월 이내'));
  assert.ok(fc.includes('4~6개월'));
  assert.ok(fc.includes('엔진오일 &lt;교환&gt;'), '이름은 XML 이스케이프');
  assert.ok(fc.includes('이력없음'));

  const none = renderForecastHtml({ totalEstimated: 0, knownCount: 0, unknownCount: 0, items: [] });
  assert.ok(none.includes('6개월 내 도래 예정 항목이 없습니다.'));
});

/* -------------------------------------------------------------------------- */
/* C. calc.js findLatestTripFuelHint                                           */
/* -------------------------------------------------------------------------- */

test('C1. findLatestTripFuelHint — 후보 없음/BLE 스캔 제외 → null', () => {
  assert.equal(findLatestTripFuelHint([], [], 70), null);
  assert.equal(findLatestTripFuelHint(null, null, 70), null);
  // BLE 스캔(source=pwa_ble)은 주행요약이 아니다
  const ble = [{ tx_id: 'ble1', source: 'pwa_ble', timestamp: '2026-12-26 18:00', fuel_level_pct: 55, fuel_l: 38 }];
  assert.equal(findLatestTripFuelHint(ble, [], 70), null);
  // 주행요약이지만 잔량 값이 없는 경우
  const noFuel = [{ tx_id: 't0', source: 'nbt_most2_trip', scanned_at: '2026-12-26 18:00', fuel_l: null, fuel_level_pct: '' }];
  assert.equal(findLatestTripFuelHint(noFuel, [], 70), null);
});

test('C2. findLatestTripFuelHint — 최신 주행요약 fuel_l/fuel_pct · 가득까지 L · 시각 라벨', () => {
  const scans = [
    { tx_id: 't1', source: 'nbt_most2_trip', scanned_at: '2026-12-20 08:30', fuel_l: 42, fuel_level_pct: 60 },
    { tx_id: 't2', source: 'nbt_most2_trip', scanned_at: '2026-12-26 18:40', fuel_l: 24.5, fuel_level_pct: 35 },
    { tx_id: 't3', source: 'nbt_most2_trip', scanned_at: '2026-12-25 09:00', fuel_l: null, fuel_level_pct: null },
    { tx_id: 't4', source: 'nbt_most2_trip', scanned_at: '2026-12-27 07:10', fuel_l: null, fuel_level_pct: '' } // 잔량 없음 → 제외
  ];
  const h = findLatestTripFuelHint(scans, [], 70);
  assert.equal(h.txId, 't2');
  assert.equal(h.fuelL, 24.5);
  assert.equal(h.pct, 35);
  assert.equal(h.tankL, 70);
  assert.equal(h.litersToFull, 45.5); // 70 - 24.5
  assert.equal(h.dateLabel, '2026-12-26 18:40');
});

test('C3. findLatestTripFuelHint — fuel_pct 없고 fuel_l 만 있으면 탱크 대비 % 환산 · qrTrips payload + tx_id 중복 보충', () => {
  const obdScans = [
    // 로컬 QR 행: fuel_level_pct 가 '' 로 비고 fuel_l 만 있는 상태
    { tx_id: 'qr_1', source: 'nbt_most2_trip', scanned_at: '2026-12-26 19:05', fuel_l: 21, fuel_level_pct: '' }
  ];
  const qrTrips = [
    {
      tx_id: 'qr_1',
      received_at: '2026-12-26T10:05:30Z',
      payload: { tx_id: 'qr_1', source: 'nbt_most2_trip', scanned_at: '2026-12-26 19:05', fuel_l: 21, fuel_pct: 30 }
    },
    {
      tx_id: 'qr_0',
      received_at: '2026-12-24T01:00:00Z',
      payload: { tx_id: 'qr_0', source: 'nbt_most2_trip', scanned_at: '2026-12-24 09:00', fuel_l: 49, fuel_pct: 70 }
    }
  ];
  const h = findLatestTripFuelHint(obdScans, qrTrips, 70);
  assert.equal(h.txId, 'qr_1');
  assert.equal(h.fuelL, 21);
  assert.equal(h.pct, 30, 'obdScans 에서 빈 pct 를 qrTrips payload 의 fuel_pct 로 보충');
  assert.equal(h.litersToFull, 49);
  assert.equal(h.dateLabel, '2026-12-26 19:05');

  // pct 가 어디에도 없으면 fuel_l / tank 로 환산 (21 / 70 = 30%)
  const h2 = findLatestTripFuelHint(
    [{ tx_id: 'qr_2', source: 'nbt_most2_trip', scanned_at: '2026-12-26 19:05', fuel_l: 14.7, fuel_level_pct: '' }],
    [],
    70
  );
  assert.equal(h2.pct, 21); // 14.7/70 = 0.21 → 21%
  assert.equal(h2.litersToFull, 55.3);
  assert.equal(findLatestTripFuelHint([{ tx_id: 'x', source: 'nbt_most2_trip', fuel_l: 10 }], [], 70).dateLabel, '시각 미기록');
});

test('C4. findLatestTripFuelHint — qrTrips 만 있어도 최신순 정렬 (received_at fallback)', () => {
  const qrTrips = [
    { tx_id: 'a', received_at: '2026-12-25T01:00:00Z', payload: { tx_id: 'a', scanned_at: '', fuel_l: 30, fuel_pct: 42.9 } },
    { tx_id: 'b', received_at: '2026-12-26T01:00:00Z', payload: { tx_id: 'b', scanned_at: '', fuel_l: 40, fuel_pct: 57.1 } }
  ];
  const h = findLatestTripFuelHint([], qrTrips, 70);
  assert.equal(h.txId, 'b');
  assert.equal(h.fuelL, 40);
  assert.equal(h.pct, 57.1);
  // scanned_at 이 비면 받은 시각(received_at, UTC ISO Z)을 KST 로 바꿔 표시한다
  assert.equal(h.dateLabel, '2026-12-26 10:00');
  // 시각 정보가 전혀 없으면 '시각 미기록'
  const noStamp = findLatestTripFuelHint([{ tx_id: 'c', source: 'nbt_most2_trip', fuel_l: 30, fuel_level_pct: 42.9 }], [], 70);
  assert.equal(noStamp.dateLabel, '시각 미기록');
});

/* -------------------------------------------------------------------------- */
/* D. gas/Code.gs v18                                                          */
/* -------------------------------------------------------------------------- */

function loadGas(globals = {}) {
  const code = fs.readFileSync(path.join(__dirname, '..', 'gas', 'Code.gs'), 'utf8');
  const propsStore = {};
  const ctx = vm.createContext({
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (Object.prototype.hasOwnProperty.call(propsStore, k) ? propsStore[k] : null),
        setProperty: (k, v) => { propsStore[k] = String(v); }
      })
    },
    ...globals
  });
  vm.runInContext(`${code}\n;globalThis.__GAS_TEST__ = {
    HEADERS, normalizeObdPayload_, migrateObdHeaders, migrateObdHeaders_,
    buildHealthSummary_, doPost, toNumOrNull_, handleAppendObd_, ensureObdSchema_,
    readSheetObjects_, readHeaderRow_, objectToRow_
  };`, ctx, { filename: 'gas/Code.gs' });
  ctx.__GAS_TEST__.__props = () => propsStore;
  return ctx.__GAS_TEST__;
}

function makeMockSheet(headerRow, rows = []) {
  const st = { headers: [...headerRow], rows: rows.map((r) => [...r]), setValueCalls: [], frozen: false, styled: false, maxCols: Math.max(headerRow.length, 1) };
  const range = (row, col, numRows = 1, numCols = 1) => ({
    getValues: () => {
      if (row === 1) {
        const out = [];
        for (let c = col - 1; c < col - 1 + numCols; c++) out.push(st.headers[c] === undefined ? '' : st.headers[c]);
        return [out];
      }
      const out = [];
      for (let r = row - 2; r < row - 2 + numRows; r++) {
        const line = [];
        for (let c = col - 1; c < col - 1 + numCols; c++) line.push((st.rows[r] || [])[c] === undefined ? '' : st.rows[r][c]);
        out.push(line);
      }
      return out;
    },
    setValues: (vals) => { st.rows.push(...vals); return range(row, col, numRows, numCols); },
    setValue: (v) => {
      st.setValueCalls.push({ row, col, v });
      if (row === 1) st.headers[col - 1] = v;
      return range(row, col);
    },
    setBackground() { st.styled = true; return this; },
    setFontColor() { return this; },
    setFontWeight() { return this; }
  });
  return {
    st,
    getLastColumn: () => st.headers.length,
    getMaxColumns: () => st.maxCols,
    insertColumnsAfter: (after, n) => {
      st.maxCols = Math.max(st.maxCols, after + n);
      while (st.headers.length < st.maxCols) st.headers.push('');
    },
    getLastRow: () => 1 + st.rows.length,
    getRange: range,
    appendRow: (row) => { st.rows.push([...row]); },
    setFrozenRows: (v) => { st.frozen = true; }
  };
}

test('D1. gas/Code.gs v24 — vm 로드 + 신규 심볼 존재 (migrateObdHeaders / get_health_summary) · 73열 템플릿', () => {
  const gas = loadGas();
  assert.equal(gas.HEADERS['OBD스캔'].length, 73);
  assert.equal(gas.HEADERS['OBD스캔'][72], 'trip_fuel_l');
  assert.equal(typeof gas.migrateObdHeaders, 'function');
  assert.equal(typeof gas.migrateObdHeaders_, 'function');
  assert.equal(typeof gas.buildHealthSummary_, 'function');
  assert.equal(typeof gas.doPost, 'function');
  assert.ok(fs.readFileSync(path.join(__dirname, '..', 'gas', 'Code.gs'), 'utf8').includes("action === 'get_health_summary'"));
  // 새 별칭 3종 (max_egt_c → egt_pre_dpf_c, max_boost_bar → boost_bar, avg_batt_v → battery_v)
  const n = gas.normalizeObdPayload_({ max_egt_c: 612, max_boost_bar: 1.4, avg_batt_v: 12.35 });
  assert.equal(n.egt_pre_dpf_c, 612);
  assert.equal(n.boost_bar, 1.4);
  assert.equal(n.battery_v, 12.35);
  // 표준 키가 이미 있으면 별칭은 덮어쓰지 않는다
  const n2 = gas.normalizeObdPayload_({ egt_pre_dpf_c: 500, max_egt_c: 612, boost_bar: 0.9, max_boost_bar: 1.4, battery_v: 12.1, avg_batt_v: 12.35 });
  assert.equal(n2.egt_pre_dpf_c, 500);
  assert.equal(n2.boost_bar, 0.9);
  assert.equal(n2.battery_v, 12.1);
});

test('D2. migrateObdHeaders — 라이브 v2.0 28열 헤더는 거부(SCHEMA_MISMATCH)하고 1비트도 바꾸지 않는다', () => {
  const LIVE_28 = [
    'tx_id', 'scanned_at', 'source', 'odometer_km', 'battery_v', 'coolant_c', 'oil_c', 'intake_c', 'fuel_pct', 'boost_bar',
    'atf_c', 'dpf_soot', 'dtc_codes', 'raw_json', 'memo', 'fuel_l', 'range_km', 'battery_soc_pct', 'ambient_temp_c',
    'start_clt_c', 'warmup_to_75c_s', 'min_batt_v', 'max_clt_c', 'max_eoil_c', 'max_atf_c', 'diffp_idle_hpa',
    'diffp_load_hpa', 'dpf_regen_interrupted'
  ];
  const obd = makeMockSheet(LIVE_28, [['tx_1', '2026-12-26 09:00', 'nbt_most2_trip', 100000]]);
  const ss = { getSheetByName: (name) => (name === 'OBD스캔' ? obd : null), getSpreadsheetTimeZone: () => 'Asia/Seoul' };
  const gas = loadGas({ SpreadsheetApp: { getActiveSpreadsheet: () => ss } });
  const res = gas.migrateObdHeaders();
  assert.equal(res.ok, false);
  assert.equal(res.skipped, true);
  assert.equal(res.code, 'SCHEMA_MISMATCH');
  assert.equal(res.column, 1);
  assert.equal(res.found, 'tx_id');
  assert.equal(res.expected, 'scan_id');
  assert.equal(obd.st.setValueCalls.length, 0);
  assert.equal(obd.st.headers.length, 28);
  assert.equal(obd.st.rows.length, 1);
});

test('D3. migrateObdHeaders — 구 44열 템플릿 시트는 기존 헤더·데이터 보존 + 누락 29열만 보충(73열)', () => {
  const gas0 = loadGas();
  const TEMPLATE_73 = gas0.HEADERS['OBD스캔'];
  const OLD_44 = TEMPLATE_73.slice(0, 44);
  const obd = makeMockSheet(OLD_44, [['obd_1', 'tx_1', '2026-12-01 09:00', 100000, 'Vgate']]);
  const ss = { getSheetByName: (name) => (name === 'OBD스캔' ? obd : null) };
  const gas = loadGas({ SpreadsheetApp: { getActiveSpreadsheet: () => ss } });
  const res = gas.migrateObdHeaders();
  assert.equal(res.ok, true);
  assert.equal(res.added, 29);
  assert.equal(res.totalCols, 73);
  assert.equal(obd.st.headers.length, 73);
  assert.deepEqual([...obd.st.headers], [...TEMPLATE_73]);
  assert.deepEqual(obd.st.rows, [['obd_1', 'tx_1', '2026-12-01 09:00', 100000, 'Vgate']], '기존 데이터 행은 그대로');
  assert.equal(obd.st.frozen, true);
  assert.equal(obd.st.styled, true);
  assert.equal(gas.__props().OBD_SCHEMA_COLS, '73');
  // 이미 73열이면 added 0
  const res2 = gas.migrateObdHeaders();
  assert.equal(res2.ok, true);
  assert.equal(res2.added, 0);
});

test('D4. buildHealthSummary_ — 최근 10건 스캔·DPF/배터리 요약·유가·누적 지출·미완료 리콜', () => {
  const gas0 = loadGas();
  const H = gas0.HEADERS;
  const toRow = (tab, obj) => H[tab].map((c) => (obj[c] === undefined || obj[c] === null ? '' : obj[c]));

  const recRows = [
    toRow('기록', { id: 'r1', tx_id: 'a', date: '2026-11-01', category: '주유', title: '경유', amount: 80000, odometer_km: 99000, unit_price: 1600 }),
    toRow('기록', { id: 'r2', tx_id: 'b', date: '2026-12-01', category: '주유', title: '경유', amount: 90000, odometer_km: 100500, unit_price: 1750 }),
    toRow('기록', { id: 'r3', tx_id: 'c', date: '2026-12-10', category: '정비', title: '오일', amount: 180000 }),
    toRow('기록', { id: 'r4', tx_id: 'd', date: '2026-12-11', category: '주유', title: '삭제', amount: 999999, deleted_at: '2026-12-11T00:00:00Z' }),
    toRow('기록', { id: 'r5', tx_id: 'e', date: '2026-12-12', category: '통행료', title: '하이패스', amount: 12000 })
  ];
  // 12건 스캔: 최신 10건만 집계되어야 함(가장 오래된 2건에 큰 이상값)
  const scanObjs = [];
  for (let i = 1; i <= 12; i++) {
    const day = String(i).padStart(2, '0');
    scanObjs.push(toRow('OBD스캔', {
      scan_id: `s${i}`, tx_id: `tx${i}`, timestamp: `2026-12-${day} 09:00`, source: 'nbt_most2_trip',
      fuel_l: 30 + i, fuel_level_pct: 40 + i, dpf_soot_g: 5 + i, dpf_ash_g: 12.3, dpf_dist_since_km: 300,
      dpf_avg_regen_km: 420, diffp_idle_hpa: 10 + i, diffp_load_hpa: 100 + i, min_batt_v: i === 12 ? 11.4 : 12.2,
      dpf_regen_interrupted: i === 12 ? 'TRUE' : 'FALSE'
    }));
  }
  // 가장 오래된 2건(1일, 2일)에 이상값 (recent 10=3일~12일 → 1·2일은 제외)
  scanObjs[0] = toRow('OBD스캔', { scan_id: 's1', tx_id: 'tx1', timestamp: '2026-12-01 09:00', min_batt_v: 1.0, diffp_idle_hpa: 9999, dpf_regen_interrupted: 'TRUE' });
  scanObjs[1] = toRow('OBD스캔', { scan_id: 's2', tx_id: 'tx2', timestamp: '2026-12-02 09:00', min_batt_v: 2.0, diffp_idle_hpa: 8888, dpf_regen_interrupted: 'TRUE' });

  const sheets = {
    '기록': makeMockSheet(H['기록'], recRows),
    '교환주기': makeMockSheet(H['교환주기'], [toRow('교환주기', { part_code: 'ENG_OIL', name: '엔진오일' })]),
    '리콜': makeMockSheet(H['리콜'], [
      toRow('리콜', { recall_id: 'RC-1', status: '미완료' }),
      toRow('리콜', { recall_id: 'RC-2', status: '예약' }),
      toRow('리콜', { recall_id: 'RC-3', status: '완료' }),
      toRow('리콜', { recall_id: 'RC-4', status: '해당없음' })
    ]),
    'OBD스캔': makeMockSheet(H['OBD스캔'], scanObjs)
  };
  const ss = {
    getSheetByName: (name) => sheets[name] || null,
    getSpreadsheetTimeZone: () => 'Asia/Seoul'
  };
  const gas = loadGas({
    SpreadsheetApp: { getActiveSpreadsheet: () => ss },
    Utilities: { formatDate: (d, tz, fmt) => String(d) }
  });
  const res = gas.buildHealthSummary_(ss);
  assert.equal(res.ok, true);
  assert.equal(res.vehicle.maxOdometerKm, 100500);
  assert.equal(res.vehicle.recordCount, 4); // 삭제 1건 제외
  assert.equal(res.vehicle.totalSpendKrw, 80000 + 90000 + 180000 + 12000);
  assert.equal(res.fuel.latestPrice, 1750);
  assert.equal(res.fuel.avgPrice, Math.round((1600 + 1750) / 2));
  assert.equal(res.fuel.recentFillCount, 2);
  assert.equal(res.maintenance.cyclesCount, 1);
  assert.equal(res.maintenance.openRecalls, 2);
  const d = res.dpfBatterySummary;
  assert.equal(d.recentTripCount, 10);
  assert.equal(d.latestTimestamp, '2026-12-12 09:00');
  assert.equal(d.latestFuelL, 42); // i=12 → 30+12
  assert.equal(d.latestFuelPct, 52); // 40+12
  assert.equal(d.latestDpfSootG, 17);
  assert.equal(d.latestDpfAshG, 12.3);
  assert.equal(d.minBattV, 11.4, '최신 10건 안의 최저 전압 (1·2일 제외)');
  assert.equal(d.interruptedRegenCount, 1);
  // recent 10건 = 3일..12일 → idle 평균 = (13+14+...+22)/10 = 17.5
  assert.equal(d.avgDiffpIdleHpa, 17.5);
  // load 평균 = (103+104+...+112)/10 = 107.5
  assert.equal(d.avgDiffpLoadHpa, 107.5);
});

test('D5. doPost get_health_summary — 토큰 검증 후 잠금 없이 요약 반환', () => {
  const gas0 = loadGas();
  const H = gas0.HEADERS;
  const sheets = {
    '기록': makeMockSheet(H['기록'], []),
    '교환주기': makeMockSheet(H['교환주기'], []),
    '리콜': makeMockSheet(H['리콜'], []),
    'OBD스캔': makeMockSheet(H['OBD스캔'], [])
  };
  const ss = { getSheetByName: (n) => sheets[n] || null, getSpreadsheetTimeZone: () => 'Asia/Seoul' };
  let captured = null;
  const gas = loadGas({
    SpreadsheetApp: { getActiveSpreadsheet: () => ss },
    Utilities: { formatDate: (d) => String(d) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (k === 'API_TOKEN' ? 'secret-token' : null) }) },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (txt) => ({ _txt: txt, setMimeType() { captured = txt; return this; } })
    },
    LockService: { getScriptLock: () => { throw new Error('read-only action must not take lock'); } }
  });
  // 잘못된 토큰 → UNAUTHORIZED
  gas.doPost({ postData: { contents: JSON.stringify({ token: 'wrong', action: 'get_health_summary' }) } });
  assert.equal(JSON.parse(captured).ok, false);
  assert.equal(JSON.parse(captured).code, 'UNAUTHORIZED');

  // 올바른 토큰 → ok:true 요약
  gas.doPost({ postData: { contents: JSON.stringify({ token: 'secret-token', action: 'get_health_summary' }) } });
  const out = JSON.parse(captured);
  assert.equal(out.ok, true);
  assert.equal(out.vehicle.recordCount, 0);
  assert.equal(out.maintenance.openRecalls, 0);
  assert.equal(out.dpfBatterySummary.recentTripCount, 0);
});

/* -------------------------------------------------------------------------- */
/* D6~D8 (v20/v24) — 73열 R4 템플릿 · SCHEMA_MISMATCH 안전 보존 · r4Summary      */
/* -------------------------------------------------------------------------- */
const LIVE_28 = [
  'tx_id', 'scanned_at', 'source', 'odometer_km', 'battery_v', 'coolant_c', 'oil_c', 'intake_c', 'fuel_pct', 'boost_bar',
  'atf_c', 'dpf_soot', 'dtc_codes', 'raw_json', 'memo', 'fuel_l', 'range_km', 'battery_soc_pct', 'ambient_temp_c',
  'start_clt_c', 'warmup_to_75c_s', 'min_batt_v', 'max_clt_c', 'max_eoil_c', 'max_atf_c', 'diffp_idle_hpa',
  'diffp_load_hpa', 'dpf_regen_interrupted'
];

function v2ScanPayload(overrides = {}) {
  return {
    tx_id: 'nbt_20261228_083015_601', scanned_at: '2026-12-28T09:12:45Z', source: 'nbt_most2_trip',
    adapter: 'HU_NBT F11QR v2', odometer_km: 179550, battery_v: 14.32, coolant_c: 88, oil_c: 94.4, intake_c: 21,
    fuel_pct: 60.6, boost_bar: 1.48, atf_c: 74, dpf_soot: 18.74, dtc_codes: '12-4A2B00-2F',
    raw_json: '{}', memo: 'trip 28km 42m', fuel_l: 42.4, range_km: 612, battery_soc_pct: 84,
    ambient_temp_c: 3.6, start_clt_c: 6, warmup_to_75c_s: 420, min_batt_v: 12.18, max_clt_c: 92,
    max_eoil_c: 98.2, max_atf_c: 79, diffp_idle_hpa: 11.4, diffp_load_hpa: 142.8, dpf_regen_interrupted: 0,
    qr_version: 2, inj_c1_mg: 0.42, inj_c2_mg: -0.38, inj_c3_mg: 1.18, inj_c4_mg: -1.22, inj_max_dev_mg: 2.4,
    oil_level_mm: 64.2, max_fuel_temp_c: 46, rail_max_dev_bar: 18, boost_max_dev_bar: 0.14, idle_maf_kgh: 38.6,
    ibs_v: 14.28, ibs_current_a: 12.4, batt_temp_c: 18, alt_max_a: 94, egr_pct: 28.4,
    clutch_fill_mbar: [120, 95, 140, 80, 110], clutch_fast_ms: [24, 18, 32, 16, 22],
    vtg_oil_age: 48200, vtg_wear: 315, trip_fuel_l: 4.25,
    ...overrides
  };
}

test('D6. handleAppendObd_ — 라이브 v2.0 28열 시트는 헤더 무변경(SCHEMA_MISMATCH) + 실제 헤더 이름으로 안전 append·tx_id 멱등', () => {
  const obd = makeMockSheet(LIVE_28, []);
  const ss = { getSheetByName: (name) => (name === 'OBD스캔' ? obd : null), getSpreadsheetTimeZone: () => 'Asia/Seoul' };
  const gas = loadGas({ SpreadsheetApp: { getActiveSpreadsheet: () => ss } });
  const payload = v2ScanPayload();
  const res = gas.handleAppendObd_(ss, payload);
  assert.equal(res.ok, true);
  assert.equal(res.deduped, false);
  assert.equal(res.schema, 'header-driven');
  assert.equal(res.tx_id, payload.tx_id);
  // 라이브 28열 헤더는 한 글자도 바뀌지 않는다 (setValue 0, 열 확장 0)
  assert.equal(obd.st.setValueCalls.length, 0);
  assert.deepEqual(obd.st.headers, LIVE_28);
  assert.equal(obd.st.maxCols, 28);
  assert.equal(gas.__props().OBD_SCHEMA_COLS, undefined, 'SCHEMA_MISMATCH 면 템플릿 스키마로 표시하지 않는다');
  // 행은 28열·실제 헤더 순서로 매핑
  assert.equal(obd.st.rows.length, 1);
  const row = obd.st.rows[0];
  assert.equal(row.length, 28);
  const byHeader = Object.fromEntries(LIVE_28.map((h, i) => [h, row[i]]));
  assert.equal(byHeader.tx_id, payload.tx_id);
  assert.equal(byHeader.scanned_at, payload.scanned_at);
  assert.equal(byHeader.source, 'nbt_most2_trip');
  assert.equal(byHeader.odometer_km, 179550, 'v20: 양수 odometer_km 를 그대로 기록');
  assert.equal(byHeader.oil_c, 94.4);
  assert.equal(byHeader.fuel_pct, 60.6);
  assert.equal(byHeader.dpf_soot, 18.74);
  assert.equal(byHeader.dtc_codes, '12-4A2B00-2F');
  assert.equal(byHeader.dpf_regen_interrupted, 'FALSE');
  // 같은 tx_id 재전송 → dedupe (행 추가 없음)
  const res2 = gas.handleAppendObd_(ss, payload);
  assert.equal(res2.ok, true);
  assert.equal(res2.deduped, true);
  assert.equal(obd.st.rows.length, 1);
  // sync_all 읽기도 실제 헤더 이름으로 28열 객체를 돌려준다
  const objs = gas.readSheetObjects_(ss, 'OBD스캔');
  assert.equal(objs.length, 1);
  assert.equal(objs[0].tx_id, payload.tx_id);
  assert.equal(objs[0].odometer_km, 179550);
});

test('D7. handleAppendObd_ — 44열 템플릿 시트는 73열 자동 보충 후 R4·trip_fuel_l 컬럼 포함 행 추가', () => {
  const gas0 = loadGas();
  const TEMPLATE_73 = gas0.HEADERS['OBD스캔'];
  const OLD_44 = TEMPLATE_73.slice(0, 44);
  const oldRow = new Array(44).fill('');
  oldRow[0] = 'obd_old'; oldRow[1] = 'tx_old'; oldRow[2] = '2026-12-01 09:00'; oldRow[3] = 100000;
  const obd = makeMockSheet(OLD_44, [oldRow]);
  const ss = { getSheetByName: (name) => (name === 'OBD스캔' ? obd : null) };
  const gas = loadGas({ SpreadsheetApp: { getActiveSpreadsheet: () => ss } });
  const payload = v2ScanPayload();
  const res = gas.handleAppendObd_(ss, payload);
  assert.equal(res.ok, true);
  assert.equal(res.deduped, false);
  assert.equal(res.schema, 'template-73');
  assert.equal(obd.st.headers.length, 73);
  assert.deepEqual([...obd.st.headers], [...TEMPLATE_73]);
  assert.equal(gas.__props().OBD_SCHEMA_COLS, '73');
  assert.equal(obd.st.rows.length, 2);
  assert.deepEqual(obd.st.rows[0], oldRow, '기존 데이터 행 보존');
  const newRow = obd.st.rows[1];
  assert.equal(newRow.length, 73);
  const col = (name) => TEMPLATE_73.indexOf(name);
  assert.equal(newRow[col('tx_id')], payload.tx_id);
  assert.equal(newRow[col('odometer_km')], 179550);
  assert.equal(newRow[col('adapter')], 'HU_NBT F11QR v2');
  assert.equal(newRow[col('dtc_stored')], '12-4A2B00-2F');
  assert.equal(newRow[col('qr_version')], 2);
  assert.equal(newRow[col('inj_c1_mg')], 0.42);
  assert.equal(newRow[col('oil_level_mm')], 64.2);
  assert.equal(newRow[col('egr_pct')], 28.4);
  assert.equal(newRow[col('clutch_c_fill_mbar')], 140);
  assert.equal(newRow[col('clutch_e_fast_ms')], 22);
  assert.equal(newRow[col('vtg_oil_age')], 48200);
  assert.equal(newRow[col('vtg_wear')], 315);
  assert.equal(newRow[col('trip_fuel_l')], 4.25);
  // 같은 tx_id 재전송 dedupe
  const res2 = gas.handleAppendObd_(ss, payload);
  assert.equal(res2.deduped, true);
  assert.equal(obd.st.rows.length, 2);
});

test('D8. buildHealthSummary_ — r4Summary (인젝터 편차·EGR 평균·IBS·DTC·최신 클러치·오일레벨)', () => {
  const gas0 = loadGas();
  const H = gas0.HEADERS;
  const toRow = (tab, obj) => H[tab].map((c) => (obj[c] === undefined || obj[c] === null ? '' : obj[c]));
  const scanRows = [
    toRow('OBD스캔', {
      scan_id: 's1', tx_id: 'tx1', timestamp: '2026-12-27 09:00', fuel_l: 30, dpf_regen_interrupted: 'FALSE',
      qr_version: 2, inj_c1_mg: 0.2, inj_c2_mg: -0.1, inj_c3_mg: 0.3, inj_c4_mg: -0.4, inj_max_dev_mg: 0.8,
      oil_level_mm: 63.8, egr_pct: 24.0, ibs_v: 14.3, ibs_current_a: 4.2, batt_temp_c: 12, alt_max_a: 90,
      dtc_stored: '', clutch_a_fill_mbar: 118, clutch_b_fill_mbar: 96, clutch_c_fill_mbar: 138, clutch_d_fill_mbar: 82, clutch_e_fill_mbar: 108,
      clutch_a_fast_ms: 22, clutch_b_fast_ms: 17, clutch_c_fast_ms: 30, clutch_d_fast_ms: 15, clutch_e_fast_ms: 20,
      vtg_oil_age: 48200, vtg_wear: 315
    }),
    toRow('OBD스캔', {
      scan_id: 's2', tx_id: 'tx2', timestamp: '2026-12-28 09:00', fuel_l: 42, dpf_regen_interrupted: 'FALSE',
      qr_version: 2, inj_c1_mg: 0.42, inj_c2_mg: -0.38, inj_c3_mg: 1.18, inj_c4_mg: -1.22, inj_max_dev_mg: 2.4,
      oil_level_mm: 64.2, egr_pct: 28.4, ibs_v: 14.28, ibs_current_a: 12.4, batt_temp_c: -6, alt_max_a: 94,
      dtc_stored: '12-4A2B00-2F', clutch_a_fill_mbar: 120, clutch_b_fill_mbar: 95, clutch_c_fill_mbar: 140,
      clutch_d_fill_mbar: 80, clutch_e_fill_mbar: 110, clutch_a_fast_ms: 24, clutch_b_fast_ms: 18,
      clutch_c_fast_ms: 32, clutch_d_fast_ms: 16, clutch_e_fast_ms: 22, vtg_oil_age: 48300, vtg_wear: 320
    })
  ];
  const sheets = {
    '기록': makeMockSheet(H['기록'], []),
    '교환주기': makeMockSheet(H['교환주기'], []),
    '리콜': makeMockSheet(H['리콜'], []),
    'OBD스캔': makeMockSheet(H['OBD스캔'], scanRows)
  };
  const ss = { getSheetByName: (n) => sheets[n] || null, getSpreadsheetTimeZone: () => 'Asia/Seoul' };
  const gas = loadGas({ SpreadsheetApp: { getActiveSpreadsheet: () => ss }, Utilities: { formatDate: (d) => String(d) } });
  const res = gas.buildHealthSummary_(ss);
  const r4 = res.r4Summary;
  assert.ok(r4, 'r4Summary 존재');
  assert.equal(r4.latestOilLevelMm, 64.2);
  assert.equal(r4.avgInjMaxDevMg, 1.6); // (0.8 + 2.4) / 2
  assert.equal(r4.latestInjC1Mg, 0.42);
  assert.equal(r4.latestInjC4Mg, -1.22);
  assert.equal(r4.avgEgrPct, 26.2); // (24.0 + 28.4) / 2
  assert.equal(r4.latestIbsV, 14.28);
  assert.equal(r4.minBattTempC, -6);
  assert.equal(r4.maxAltA, 94);
  assert.equal(r4.latestDtc, '12-4A2B00-2F');
  assert.deepEqual([...r4.latestClutch.fill_mbar], [120, 95, 140, 80, 110]);
  assert.deepEqual([...r4.latestClutch.fast_ms], [24, 18, 32, 16, 22]);
  assert.equal(r4.latestClutch.timestamp, '2026-12-28 09:00');
});
