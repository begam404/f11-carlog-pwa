/**
 * F11 차계부 v22 단위 테스트 — 홈 KPI·연/구간 유지비 리포트·15건 페이지네이션·미루기 최하단·눈에 띄는 로그 매핑·탱크 67L
 *
 * 실행: `node --test tests/test_v22.mjs`
 * 구성:
 *   A. reports.js — computeRangeReport (연 단위·구간 경계 inclusive·윤년 02-29·미래 예정 분리·빈 구간)
 *   B. reports.js — resolveYearRange / resolvePresetRange (월말 클램핑 경계 포함) / renderRangeReportHtml / renderScheduledSplitHtml
 *   C. calc.js — computeRecordPage (15건 + 더 보기 15건씩 · 필터 리셋)
 *   D. calc.js — sortCyclesWithSnoozeLast / isSnoozedCycle (미루기 항목 최하단)
 *   E. calc.js — buildNotableLogItems (눈에 띄는 로그 → OBD 스냅샷 인덱스/ID·리콜 ID 매핑)
 *   F. 탱크 기본값 분리 — 앱 설정·잔량 제안 67L · F11QR 공용 와이어 계약 F11QR_FUEL_TANK_L 70L
 *   F2. v23 잔량 제안 경계값 — 67L/70L 설정 × 만땅/42.5L/0L/null(fuel_pct 폴백)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  computeRangeReport,
  resolveYearRange,
  resolvePresetRange,
  renderRangeReportHtml,
  renderScheduledSplitHtml,
  renderReportHeadHtml,
  RANGE_PRESETS
} from '../js/reports.js';
import {
  computeRecordPage,
  RECORD_PAGE_STEP,
  sortCyclesWithSnoozeLast,
  isSnoozedCycle,
  buildNotableLogItems,
  findLatestTripFuelHint,
  addMonthsStr
} from '../js/calc.js';
import { VEHICLE_DEFAULTS } from '../js/config.js';
import { F11QR_FUEL_TANK_L } from '../js/qr-codec.js';

let seq = 0;
function rec(overrides = {}) {
  seq += 1;
  return {
    id: `rec_v22_${seq}`,
    tx_id: `tx_v22_${seq}`,
    date: '2026-12-01',
    category: '주유',
    part_code: '',
    title: '항목',
    amount: 0,
    odometer_km: null,
    deleted_at: '',
    ...overrides
  };
}

const TODAY = '2026-12-28';

/* -------------------------------------------------------------------------- */
/* A. computeRangeReport                                                       */
/* -------------------------------------------------------------------------- */

const YEAR_RECORDS = [
  rec({ date: '2025-12-20', category: '주유', amount: 60000, odometer_km: 168000 }),
  rec({ date: '2026-01-05', category: '주유', amount: 80000, odometer_km: 170000 }),
  rec({ date: '2026-06-15', category: '정비', amount: 300000, odometer_km: 173000 }),
  rec({ date: '2026-12-01', category: '통행료', amount: 12400 }),
  rec({ date: '2026-12-25', category: '주유', amount: 101000, odometer_km: 179366 }),
  rec({ date: '2026-12-31', category: '정비', amount: 200000, odometer_km: 180000 }), // 미래 예정
  rec({ date: '2027-01-02', category: '정비', amount: 50000, odometer_km: 180500 }), // 구간 밖
  rec({ date: '2026-03-01', category: '정비', amount: 99999, deleted_at: '2026-03-02T00:00:00Z' }) // 삭제
];

test('A1. 연 단위(2026-01-01~12-31) — 양 끝 포함 합산 · 미래(12-31)는 예정으로 분리 · 삭제/구간 밖 제외', () => {
  const r = computeRangeReport(YEAR_RECORDS, '2026-01-01', '2026-12-31', TODAY);
  assert.equal(r.start, '2026-01-01');
  assert.equal(r.end, '2026-12-31');
  assert.equal(r.today, TODAY);
  assert.equal(r.count, 5, '2026년 활성 기록 5건 (2025·2027·삭제 제외)');
  assert.equal(r.total, 693400); // 80,000 + 300,000 + 12,400 + 101,000 + 200,000
  assert.equal(r.confirmedTotal, 493400);
  assert.equal(r.confirmedCount, 4);
  assert.equal(r.scheduledTotal, 200000);
  assert.equal(r.scheduledCount, 1);
  assert.equal(r.hasScheduled, true);
  assert.equal(r.fuelTotal, 181000);
  assert.equal(r.maintTotal, 500000);
  assert.equal(r.otherTotal, 12400);
  assert.equal(r.zeroCostCount, 0);
  // 카테고리별 합계·비율 (금액 내림차순)
  assert.deepEqual(r.categories.map((c) => [c.category, c.amount, c.count, c.pct]), [
    ['정비', 500000, 2, 72.1],
    ['주유', 181000, 2, 26.1],
    ['통행료', 12400, 1, 1.8]
  ]);
  // 주행거리 구간·km당 유지비
  assert.equal(r.minOdo, 170000);
  assert.equal(r.maxOdo, 180000);
  assert.equal(r.spanKm, 10000);
  assert.equal(r.totalPerKm, 69); // 693,400 / 10,000
  assert.equal(r.fuelPerKm, 18); // 181,000 / 10,000
  assert.equal(r.maintPerKm, 51); // (693,400 - 181,000) / 10,000
  // 월별·연도별 버킷
  assert.equal(r.monthsSpan, 12);
  assert.equal(r.months[0].month, '2026-01');
  assert.equal(r.months[11].month, '2026-12');
  assert.equal(r.months[0].total, 80000);
  assert.equal(r.months[5].total, 300000);
  assert.equal(r.months[11].total, 313400); // 12,400 + 101,000 + 200,000
  assert.equal(r.maxMonthTotal, 313400);
  assert.equal(r.activeMonths, 3);
  assert.equal(r.avgMonthly, 231133); // round(693,400 / 3)
  assert.deepEqual(r.years, [{ year: '2026', fuel: 181000, maint: 500000, other: 12400, total: 693400, count: 5 }]);
});

test('A2. 기준일이 종료일 이후(2027-01-10)면 같은 구간도 전부 확정 — 예정 분리 없음', () => {
  const r = computeRangeReport(YEAR_RECORDS, '2026-01-01', '2026-12-31', '2027-01-10');
  assert.equal(r.total, 693400);
  assert.equal(r.confirmedTotal, 693400);
  assert.equal(r.scheduledTotal, 0);
  assert.equal(r.scheduledCount, 0);
  assert.equal(r.hasScheduled, false);
});

test('A3. 구간 경계 inclusive — 종료일 당일(12-25) 포함, 다음 날(12-31) 제외', () => {
  const r = computeRangeReport(YEAR_RECORDS, '2026-01-01', '2026-12-25', TODAY);
  assert.equal(r.count, 4);
  assert.equal(r.total, 493400); // 12-25 주유 101,000 포함
  assert.equal(r.hasScheduled, false);
  assert.equal(r.spanKm, 9366); // 170,000 ~ 179,366
  // 시작일 당일만 (12-25 ~ 12-25)
  const one = computeRangeReport(YEAR_RECORDS, '2026-12-25', '2026-12-25', TODAY);
  assert.equal(one.count, 1);
  assert.equal(one.total, 101000);
  assert.equal(one.monthsSpan, 1);
  assert.equal(one.months[0].month, '2026-12');
  // 시작일 12-26 ~ 종료일 12-31 → 미래 기록 1건만 예정
  const fut = computeRangeReport(YEAR_RECORDS, '2026-12-26', '2026-12-31', TODAY);
  assert.equal(fut.count, 1);
  assert.equal(fut.total, 200000);
  assert.equal(fut.confirmedCount, 0);
  assert.equal(fut.scheduledCount, 1);
  assert.equal(fut.hasScheduled, true);
  // 시작일이 종료일보다 뒤면 자동 스왑
  const rev = computeRangeReport(YEAR_RECORDS, '2026-12-31', '2026-12-25', TODAY);
  assert.equal(rev.start, '2026-12-25');
  assert.equal(rev.end, '2026-12-31');
  assert.equal(rev.count, 2);
});

test('A4. 윤년 2024-02-29 — 02-29 단일 구간·02-28~02-29·연 단위 모두 경계 포함', () => {
  const leap = [
    rec({ date: '2024-02-28', category: '주유', amount: 10000 }),
    rec({ date: '2024-02-29', category: '주유', amount: 50000 }),
    rec({ date: '2024-03-01', category: '주유', amount: 20000 })
  ];
  const day = computeRangeReport(leap, '2024-02-29', '2024-02-29', '2026-12-28');
  assert.equal(day.count, 1);
  assert.equal(day.total, 50000);
  assert.equal(day.monthsSpan, 1);
  assert.equal(day.months[0].month, '2024-02');

  const two = computeRangeReport(leap, '2024-02-28', '2024-02-29', '2026-12-28');
  assert.equal(two.count, 2);
  assert.equal(two.total, 60000);

  const year = computeRangeReport(leap, '2024-01-01', '2024-12-31', '2026-12-28');
  assert.equal(year.count, 3);
  assert.equal(year.total, 80000);
  assert.equal(year.monthsSpan, 12);
  assert.equal(year.months[1].month, '2024-02');
  assert.equal(year.months[1].total, 60000);
  assert.equal(year.hasScheduled, false, '과거 윤년 기록은 예정이 아니다');

  // 2월 29일이 없는 2026년 같은 구간(02-28~02-29)은 02-28 하루만
  const nonLeap = computeRangeReport([
    rec({ date: '2026-02-28', category: '주유', amount: 30000 })
  ], '2026-02-28', '2026-02-29', TODAY);
  assert.equal(nonLeap.count, 1);
  assert.equal(nonLeap.total, 30000);
});

test('A5. 빈 구간 — 기록 0건이면 total 0 · 카테고리 빈 배열 · km당 null', () => {
  const r = computeRangeReport(YEAR_RECORDS, '2023-01-01', '2023-12-31', TODAY);
  assert.equal(r.count, 0);
  assert.equal(r.total, 0);
  assert.equal(r.hasScheduled, false);
  assert.deepEqual(r.categories, []);
  assert.equal(r.monthsSpan, 12);
  assert.equal(r.totalPerKm, null);
  assert.equal(r.avgMonthly, 0);
  assert.deepEqual(computeRangeReport([], '2026-01-01', '2026-12-31', TODAY).categories, []);
  // 주행거리 2건 미만이면 km당 비용 null
  const one = computeRangeReport([rec({ date: '2026-05-05', category: '정비', amount: 120000, odometer_km: 175000 })], '2026-01-01', '2026-12-31', TODAY);
  assert.equal(one.totalPerKm, null);
  assert.equal(one.spanKm, 0);
});

/* -------------------------------------------------------------------------- */
/* B. 프리셋·연도 범위·HTML 렌더                                                  */
/* -------------------------------------------------------------------------- */

test('B1. resolveYearRange / resolvePresetRange — 올해·작년·최근 3개월·전체 (연도 경계 포함)', () => {
  assert.deepEqual(resolveYearRange(2026), { start: '2026-01-01', end: '2026-12-31' });
  assert.deepEqual(resolveYearRange('2025'), { start: '2025-01-01', end: '2025-12-31' });
  assert.deepEqual(RANGE_PRESETS.map((p) => p.key), ['thisYear', 'lastYear', 'recent3m', 'all']);

  const recs = [
    rec({ date: '2023-07-01', category: '정비', amount: 1000 }),
    rec({ date: '2025-05-05', category: '주유', amount: 1000 }),
    rec({ date: '2026-12-31', category: '정비', amount: 1000 }),
    rec({ date: '2026-12-01', category: '주유', amount: 1000, deleted_at: '2026-12-02T00:00:00Z' })
  ];
  assert.deepEqual(resolvePresetRange('thisYear', recs, TODAY), { start: '2026-01-01', end: '2026-12-31' });
  assert.deepEqual(resolvePresetRange('lastYear', recs, TODAY), { start: '2025-01-01', end: '2025-12-31' });
  assert.deepEqual(resolvePresetRange('recent3m', recs, TODAY), { start: '2026-09-29', end: '2026-12-28' });
  // '전체' — 활성 기록 최소~최대(미래 기록 포함)
  assert.deepEqual(resolvePresetRange('all', recs, TODAY), { start: '2023-07-01', end: '2026-12-31' });
  // 기록이 없으면 올해 1월 1일 ~ 오늘
  assert.deepEqual(resolvePresetRange('all', [], TODAY), { start: '2026-01-01', end: '2026-12-28' });
  // 연도 경계를 넘는 최근 3개월 (1월 15일 기준 → 전년 10월 16일)
  assert.deepEqual(resolvePresetRange('recent3m', [], '2026-01-15'), { start: '2025-10-16', end: '2026-01-15' });
  // 월말 오버플로 회귀 방지 — JS Date 월 가감 대신 목표 월 말일 클램핑 (진또리·닷 P2)
  assert.equal(addMonthsStr('2026-12-31', -3), '2026-09-30');
  assert.equal(addMonthsStr('2026-05-31', -3), '2026-02-28');
  assert.equal(addMonthsStr('2024-05-31', -3), '2024-02-29'); // 윤년 02-29
  assert.deepEqual(resolvePresetRange('recent3m', [], '2026-12-31'), { start: '2026-10-01', end: '2026-12-31' });
  assert.deepEqual(resolvePresetRange('recent3m', [], '2026-05-31'), { start: '2026-03-01', end: '2026-05-31' });
  assert.deepEqual(resolvePresetRange('recent3m', [], '2024-05-31'), { start: '2024-03-01', end: '2024-05-31' });
});

test('B2. renderRangeReportHtml — 총 지출·기간·확정/예정 분리·카테고리 비율 막대·km당·월별 차트', () => {
  const r = computeRangeReport(YEAR_RECORDS, '2026-01-01', '2026-12-31', TODAY);
  const html = renderRangeReportHtml(r);
  assert.ok(html.includes('구간 유지비 · 2026-01-01 ~ 2026-12-31'));
  assert.ok(html.includes('id="rangeTotal">693,400원</div>'));
  assert.ok(html.includes('id="rangeAvgMonthly">231,133원</div>'));
  assert.ok(html.includes('id="rangeMeta">기록 5건 · 12개월 구간</div>'));
  // 확정 vs 예정 분리
  assert.ok(html.includes('id="reportScheduledSplit"'));
  assert.ok(html.includes('확정'));
  assert.ok(html.includes('(오늘 12.28까지)'));
  assert.ok(html.includes('>493,400원</span>'));
  assert.ok(html.includes('예정 <span class="muted">(1건, 이후)</span>'));
  assert.ok(html.includes('>200,000원</span>'));
  // 카테고리별 합계·비율 막대 (금액 내림차순)
  assert.ok(html.includes('data-range-cat="정비"'));
  assert.ok(html.includes('<strong>500,000원</strong> <span class="muted">72.1%</span>'));
  assert.ok(html.includes('width:72.1%;background:#30D158'));
  assert.ok(html.includes('data-range-cat="주유"'));
  assert.ok(html.includes('<strong>181,000원</strong> <span class="muted">26.1%</span>'));
  assert.ok(html.includes('data-range-cat="통행료"'));
  assert.equal(html.indexOf('data-range-cat="정비"') < html.indexOf('data-range-cat="주유"'), true);
  // km당 유지비
  assert.ok(html.includes('총 원/km'));
  assert.ok(html.includes('69<span class="unit">원</span>'));
  assert.ok(html.includes('18<span class="unit">원</span>'));
  assert.ok(html.includes('51<span class="unit">원</span>'));
  assert.ok(html.includes('10,000km 구간'));
  // 12개월 구간 → 월별 SVG 차트
  assert.ok(html.includes('aria-label="선택 구간 월별 유지비 막대 그래프"'));
  assert.ok(html.includes('>월별 지출</div>'));
  assert.equal(html.includes('연도별 지출'), false);
});

test('B3. renderRangeReportHtml — 빈 구간 · 예정 없는 구간 · 24개월 초과는 연도별 지출 목록', () => {
  const empty = renderRangeReportHtml(computeRangeReport([], '2026-01-01', '2026-12-31', TODAY));
  assert.ok(empty.includes('id="rangeTotal">0원</div>'));
  assert.ok(empty.includes('선택한 구간에 지출 기록이 없습니다.'));
  assert.equal(empty.includes('rangeCategoryList'), false);
  assert.equal(empty.includes('reportScheduledSplit'), false);

  const past = renderRangeReportHtml(computeRangeReport(YEAR_RECORDS, '2026-01-01', '2026-06-30', TODAY));
  assert.equal(past.includes('reportScheduledSplit'), false);
  assert.ok(past.includes('id="rangeCategoryList"'));
  assert.ok(past.includes('aria-label="선택 구간 월별 유지비 막대 그래프"'));

  // 2024-01 ~ 2026-12 = 36개월 → 연도별 지출
  const longRecs = [
    rec({ date: '2024-06-01', category: '정비', amount: 400000 }),
    rec({ date: '2025-06-01', category: '정비', amount: 200000 }),
    rec({ date: '2026-06-01', category: '정비', amount: 100000 })
  ];
  const long = computeRangeReport(longRecs, '2024-01-01', '2026-12-31', TODAY);
  assert.equal(long.monthsSpan, 36);
  assert.equal(long.years.length, 3);
  const longHtml = renderRangeReportHtml(long);
  assert.ok(longHtml.includes('>연도별 지출</div>'));
  assert.equal(longHtml.includes('aria-label="선택 구간 월별 유지비 막대 그래프"'), false);
  assert.ok(longHtml.includes('data-range-year="2024"'));
  assert.ok(longHtml.includes('data-range-year="2026"'));
  assert.ok(longHtml.includes('<strong>400,000원</strong>'));
  // 24개월 이하는 월별 차트
  const mid = computeRangeReport(longRecs, '2025-01-01', '2026-12-31', TODAY);
  assert.equal(mid.monthsSpan, 24);
  assert.ok(renderRangeReportHtml(mid).includes('aria-label="선택 구간 월별 유지비 막대 그래프"'));
});

test('B4. renderScheduledSplitHtml · renderReportHeadHtml(kicker) — 예정 없으면 빈 문자열, 연 단위 라벨', () => {
  const r = computeRangeReport(YEAR_RECORDS, '2026-01-01', '2026-12-31', TODAY);
  const split = renderScheduledSplitHtml(r);
  assert.ok(split.includes('예정 포함'));
  assert.ok(split.includes('493,400원'));
  assert.ok(split.includes('200,000원'));
  assert.ok(split.includes('id="reportScheduledSplit"'));
  // 카드에서는 다른 id 를 써서 상세 모달과 같은 화면에서 중복 id 가 생기지 않게 한다
  assert.ok(renderScheduledSplitHtml(r, { id: 'reportHeadScheduledSplit' }).includes('id="reportHeadScheduledSplit"'));
  assert.equal(renderScheduledSplitHtml(r, { id: 'reportHeadScheduledSplit' }).includes('id="reportScheduledSplit"'), false);
  assert.equal(renderScheduledSplitHtml(computeRangeReport(YEAR_RECORDS, '2026-01-01', '2026-12-25', TODAY)), '');

  const head = renderReportHeadHtml({ months: 12, annualTotal: 693400, avgMonthly: 231133 }, { kicker: '2026년 유지비' });
  assert.ok(head.includes('>2026년 유지비</div>'));
  assert.ok(head.includes('693,400원'));
  assert.equal(head.includes('최근 12개월 유지비'), false);
  // 기본 호출은 기존 문구 유지
  assert.ok(renderReportHeadHtml({ months: 12, annualTotal: 1, avgMonthly: 1 }).includes('최근 12개월 유지비'));
});

/* -------------------------------------------------------------------------- */
/* C. computeRecordPage — 전체 기록 15건 + 더 보기                                  */
/* -------------------------------------------------------------------------- */

test('C1. computeRecordPage — 기본 15건 · 더 보기마다 +15건 · 남은 건수만큼 nextCount', () => {
  assert.equal(RECORD_PAGE_STEP, 15);
  const items = Array.from({ length: 64 }, (_, i) => i + 1);
  const p0 = computeRecordPage(items, undefined);
  assert.deepEqual(p0.shown, items.slice(0, 15));
  assert.equal(p0.total, 64);
  assert.equal(p0.visible, 15);
  assert.equal(p0.remaining, 49);
  assert.equal(p0.nextCount, 15);
  assert.equal(p0.hasMore, true);
  assert.equal(p0.nextVisible, 30);

  const p1 = computeRecordPage(items, p0.nextVisible);
  assert.equal(p1.visible, 30);
  assert.equal(p1.remaining, 34);
  assert.equal(p1.nextVisible, 45);

  const p2 = computeRecordPage(items, 45);
  assert.equal(p2.visible, 45);
  assert.equal(p2.remaining, 19);
  assert.equal(p2.nextVisible, 60);

  // 60건까지 펼친 뒤 마지막 남은 4건 → 64건에서 버튼 숨김
  const p3 = computeRecordPage(items, 60);
  assert.equal(p3.visible, 60);
  assert.equal(p3.remaining, 4);
  assert.equal(p3.nextCount, 4);
  assert.equal(p3.hasMore, true);
  assert.equal(p3.nextVisible, 64);

  const p4 = computeRecordPage(items, p3.nextVisible);
  assert.equal(p4.visible, 64);
  assert.equal(p4.remaining, 0);
  assert.equal(p4.nextCount, 0);
  assert.equal(p4.hasMore, false);
  assert.equal(p4.shown[p4.shown.length - 1], 64);
});

test('C2. computeRecordPage — 17건은 15 + 2건, 15건 이하면 버튼 없음(hasMore false), 빈 목록·최소 15건', () => {
  const s17 = computeRecordPage(Array.from({ length: 17 }, (_, i) => i), 15);
  assert.equal(s17.visible, 15);
  assert.equal(s17.remaining, 2);
  assert.equal(s17.nextCount, 2);
  assert.equal(s17.hasMore, true);
  assert.equal(s17.nextVisible, 17);
  assert.equal(computeRecordPage(Array.from({ length: 17 }, (_, i) => i), 17).hasMore, false);

  const s15 = computeRecordPage(Array.from({ length: 15 }, (_, i) => i), 15);
  assert.equal(s15.hasMore, false);
  assert.equal(s15.nextCount, 0);
  assert.equal(s15.shown.length, 15);

  const s7 = computeRecordPage([1, 2, 3, 4, 5, 6, 7], 15);
  assert.equal(s7.visible, 7);
  assert.equal(s7.hasMore, false);

  const empty = computeRecordPage(null, 15);
  assert.equal(empty.total, 0);
  assert.equal(empty.hasMore, false);
  assert.deepEqual(empty.shown, []);

  // visibleCount 가 15 미만이어도 최소 15건은 보여 준다 (필터 리셋 직후와 동일)
  assert.equal(computeRecordPage(Array.from({ length: 40 }, (_, i) => i), 3).visible, 15);
  // step 을 바꾸면 그 단위로
  const ten = computeRecordPage(Array.from({ length: 40 }, (_, i) => i), 10, 10);
  assert.equal(ten.visible, 10);
  assert.equal(ten.nextCount, 10);
  assert.equal(ten.nextVisible, 20);
});

/* -------------------------------------------------------------------------- */
/* D. sortCyclesWithSnoozeLast — 미루기 항목 최하단 정렬                            */
/* -------------------------------------------------------------------------- */

test('D1. isSnoozedCycle — snooze_days 또는 snooze_km > 0 (문자열 숫자 허용)', () => {
  assert.equal(isSnoozedCycle({ snooze_days: 30, snooze_km: 0 }), true);
  assert.equal(isSnoozedCycle({ snooze_days: 0, snooze_km: 5000 }), true);
  assert.equal(isSnoozedCycle({ snooze_days: '90', snooze_km: '0' }), true);
  assert.equal(isSnoozedCycle({ snooze_days: 0, snooze_km: 0 }), false);
  assert.equal(isSnoozedCycle({}), false);
  assert.equal(isSnoozedCycle(null), false);
});

test('D2. sortCyclesWithSnoozeLast — 임박/교체필요 → 정상 → 미루기 순, 각 그룹 내 기존 순서 유지', () => {
  const urgent1 = { part_code: 'BRAKE', name: '브레이크 패드', bucket: 'urgent', snooze_days: 0, snooze_km: 0 };
  const urgent2 = { part_code: 'ENG_OIL', name: '엔진오일', bucket: 'urgent', snooze_days: 30, snooze_km: 0 };
  const upcoming1 = { part_code: 'AIR', name: '에어필터', bucket: 'upcoming', snooze_days: 0, snooze_km: 0 };
  const ok1 = { part_code: 'CABIN', name: '에어컨필터', bucket: 'ok', snooze_days: 0, snooze_km: 0 };
  const ok2 = { part_code: 'COOLANT', name: '냉각수', bucket: 'ok', snooze_days: 0, snooze_km: 5000 };
  const ok3 = { part_code: 'TIRE', name: '타이어', bucket: 'ok', snooze_days: 0, snooze_km: 0 };

  const input = [urgent1, urgent2, upcoming1, ok1, ok2, ok3];
  const out = sortCyclesWithSnoozeLast(input);
  assert.deepEqual(out.map((c) => c.part_code), ['BRAKE', 'AIR', 'CABIN', 'TIRE', 'ENG_OIL', 'COOLANT']);
  // 원본 배열은 변하지 않는다
  assert.deepEqual(input.map((c) => c.part_code), ['BRAKE', 'ENG_OIL', 'AIR', 'CABIN', 'COOLANT', 'TIRE']);
  // 미루기 항목이 이미 맨 아래면 그대로
  assert.deepEqual(sortCyclesWithSnoozeLast([urgent1, ok1, ok2]).map((c) => c.part_code), ['BRAKE', 'CABIN', 'COOLANT']);
  // 모두 미루기면 기존 순서 유지
  assert.deepEqual(sortCyclesWithSnoozeLast([urgent2, ok2]).map((c) => c.part_code), ['ENG_OIL', 'COOLANT']);
  assert.deepEqual(sortCyclesWithSnoozeLast([]), []);
  assert.deepEqual(sortCyclesWithSnoozeLast(null), []);
});

/* -------------------------------------------------------------------------- */
/* E. buildNotableLogItems — 눈에 띄는 로그 → OBD 스냅샷 ID 매핑                     */
/* -------------------------------------------------------------------------- */

function flagsStub(scan) {
  if (scan.tx_id === 'tx_dtc') return [{ level: 'danger', text: 'DTC P0401' }, { level: 'warn', text: 'DPF 재생 중단' }];
  if (scan.tx_id === 'tx_low') return [{ level: 'warn', text: '배터리 저전압 11.6 V' }];
  return [];
}

test('E1. buildNotableLogItems — OBD 이상 스캔은 원본 인덱스(scanIndex)·scanId 로, 미완료 리콜은 recallId 로 매핑', () => {
  const scans = [
    { tx_id: 'tx_ok', scanned_at: '2026-12-28 09:00', odometer_km: 179500 }, // 이상 없음 → 제외
    { tx_id: 'tx_low', scanned_at: '2026-12-25 20:39', odometer_km: 179379 },
    { tx_id: 'tx_dtc', scanned_at: '2026-12-27T10:00:00Z', odometer_km: null } // UTC → KST 19:00
  ];
  const recalls = [
    { recall_id: 'RC-1', title: '연료펌프 점검', status: '미완료', issued_date: '2024-05-01', campaign_no: 'C-24' },
    { recall_id: 'RC-2', title: '완료된 리콜', status: '완료', issued_date: '2025-01-01' },
    { recall_id: 'RC-3', title: '해당없음', status: '해당없음', issued_date: '2025-01-01' }
  ];
  const items = buildNotableLogItems(scans, recalls, { flags: flagsStub, limit: 5 });
  assert.deepEqual(items.map((i) => i.kind), ['obd', 'obd', 'recall']);
  // 최신순: 12-27 19:00(KST) → 12-25 20:39 → 2024-05-01
  assert.equal(items[0].scanIndex, 2);
  assert.equal(items[0].scanId, 'tx_dtc');
  assert.equal(scans[items[0].scanIndex].tx_id, 'tx_dtc', 'scanIndex 로 원본 스캔을 찾을 수 있어야 한다');
  assert.equal(items[0].level, 'danger');
  assert.equal(items[0].label, '주의');
  assert.equal(items[0].title, 'DTC P0401 · DPF 재생 중단');
  assert.equal(items[0].meta, 'OBD 스캔 · 2026-12-27 19:00');

  assert.equal(items[1].scanIndex, 1);
  assert.equal(items[1].scanId, 'tx_low');
  assert.equal(items[1].level, 'warn');
  assert.equal(items[1].label, '확인');
  assert.equal(items[1].title, '배터리 저전압 11.6 V');
  assert.equal(items[1].meta, 'OBD 스캔 · 2026-12-25 20:39 · 179,379 km');

  assert.equal(items[2].kind, 'recall');
  assert.equal(items[2].recallId, 'RC-1');
  assert.equal(items[2].level, 'warn');
  assert.equal(items[2].label, '리콜');
  assert.equal(items[2].title, '미완료 리콜 · 연료펌프 점검');
  assert.equal(items[2].meta, 'RC-1 · 미완료 · C-24');
  assert.equal(items[2].scanIndex, undefined);
});

test('E2. buildNotableLogItems — limit 5 · 6건 이상이면 최신 5건만 · 이상 없으면 빈 배열 · flags 미전달 안전', () => {
  const scans = Array.from({ length: 7 }, (_, i) => ({
    tx_id: `tx_${i}`,
    scanned_at: `2026-12-0${i + 1} 10:00`,
    odometer_km: 170000 + i
  }));
  const allFlags = () => [{ level: 'warn', text: '확인 필요' }];
  const five = buildNotableLogItems(scans, [], { flags: allFlags, limit: 5 });
  assert.equal(five.length, 5);
  assert.deepEqual(five.map((i) => i.scanIndex), [6, 5, 4, 3, 2]);
  assert.equal(five[0].scanId, 'tx_6');

  const def = buildNotableLogItems(scans, [], { flags: allFlags });
  assert.equal(def.length, 5, 'limit 기본값 5');

  assert.deepEqual(buildNotableLogItems(scans, [], { flags: () => [] }), []);
  assert.deepEqual(buildNotableLogItems(scans, [], {}), [], 'flags 미전달이면 이상 항목 없음');
  assert.deepEqual(buildNotableLogItems(null, null, { flags: allFlags }), []);
  // scan_id 만 있는 스캔은 scanId 로 scan_id 를 쓴다
  const only = buildNotableLogItems([{ scan_id: 'scan_9', timestamp: '2026-12-28 08:00', flags: [] }], [], { flags: allFlags });
  assert.equal(only[0].scanId, 'scan_9');
  assert.equal(only[0].meta, 'OBD 스캔 · 2026-12-28 08:00');
});

/* -------------------------------------------------------------------------- */
/* F. 탱크 기본값 분리 — 앱 67L · F11QR 공용 계약 70L                              */
/* -------------------------------------------------------------------------- */

test('F1. 앱 탱크 기본값 67L 유지 · F11QR 공용 와이어 계약 F11QR_FUEL_TANK_L 70L 유지 (닷 P1 하위호환)', () => {
  // 앱 레이어(설정·UI·주유 잔량 제안)는 실측 만충 67L 유지
  assert.equal(VEHICLE_DEFAULTS.tankCapacityL, 67);
  // F11QR v1/v2 공용 계약(F11QR_V1.md / V2.md)의 QR 복원 파생 fuel_pct 는 공칭 70L 기준 — 하위호환 원복
  assert.equal(F11QR_FUEL_TANK_L, 70);
  const hint = findLatestTripFuelHint([
    { tx_id: 'q1', source: 'nbt_most2_trip', scanned_at: '2026-12-27 19:07', fuel_l: 33.5 }
  ], [], undefined);
  assert.equal(hint.tankL, 67);
  assert.equal(hint.pct, 50); // 33.5 / 67
  assert.equal(hint.litersToFull, 33.5); // 67 - 33.5
});

/* -------------------------------------------------------------------------- */
/* F2. v23 잔량 제안 경계값 — fuel_l ÷ 설정 탱크 우선, L 부재 시에만 fuel_pct   */
/* -------------------------------------------------------------------------- */

function tripScan(fuelL, fuelPct = undefined, stamp = '2026-12-28 10:00') {
  const row = { tx_id: `h_${seq++}`, source: 'nbt_most2_trip', scanned_at: stamp };
  if (fuelL !== undefined) row.fuel_l = fuelL;
  if (fuelPct !== undefined) {
    row.fuel_pct = fuelPct;
    row.fuel_level_pct = fuelPct;
  }
  return row;
}

test('F2a. 67L 설정 — 만땅 67L(QR fuel_pct 95.7 무시) → 100% · 가득까지 0L · 적용 시 만땅', () => {
  const h = findLatestTripFuelHint([tripScan(67, 95.7)], [], 67);
  assert.equal(h.tankL, 67);
  assert.equal(h.fuelL, 67);
  assert.equal(h.pct, 100); // 70L 기준 fuel_pct 95.7 대신 67/67
  assert.equal(h.litersToFull, 0);
  // [잔량 적용] 버튼: Math.round(pct) → 100%, 98 이상이면 '가득 채움' 체크
  const applyPct = Math.max(0, Math.min(100, Math.round(h.pct)));
  assert.equal(applyPct, 100);
  assert.equal(applyPct >= 98, true);
});

test('F2b. 67L 설정 — 42.5L(QR fuel_pct 60.7 무시) → 63.4% · 가득까지 24.5L', () => {
  const h = findLatestTripFuelHint([tripScan(42.5, 60.7)], [], 67);
  assert.equal(h.pct, 63.4); // 42.5 / 67 = 63.43%
  assert.equal(h.litersToFull, 24.5);
});

test('F2c. 67L 설정 — 0L → 0% · 가득까지 67L (fuel_pct 폴백 금지)', () => {
  const h = findLatestTripFuelHint([tripScan(0, 60.7)], [], 67);
  assert.equal(h.fuelL, 0);
  assert.equal(h.pct, 0);
  assert.equal(h.litersToFull, 67);
});

test('F2d. 70L 설정 — 만땅 70L → 100% · 42.5L → 60.7% · 0L → 0%', () => {
  const full = findLatestTripFuelHint([tripScan(70, 95.7)], [], 70);
  assert.equal(full.tankL, 70);
  assert.equal(full.pct, 100);
  assert.equal(full.litersToFull, 0);

  const mid = findLatestTripFuelHint([tripScan(42.5, 12.3)], [], 70);
  assert.equal(mid.pct, 60.7); // 42.5 / 70 = 60.71%
  assert.equal(mid.litersToFull, 27.5);

  const empty = findLatestTripFuelHint([tripScan(0, 12.3)], [], 70);
  assert.equal(empty.pct, 0);
  assert.equal(empty.litersToFull, 70);
});

test('F2e. fuel_l 부재(null/빈값) 시에만 fuel_pct 폴백 — 67L·70L 설정', () => {
  const h67 = findLatestTripFuelHint([tripScan(null, 60.7)], [], 67);
  assert.equal(h67.fuelL, null);
  assert.equal(h67.pct, 60.7);
  assert.equal(h67.litersToFull, 26.3); // (100-60.7)/100*67

  const h70 = findLatestTripFuelHint([tripScan(undefined, 60.7)], [], 70);
  assert.equal(h70.fuelL, null);
  assert.equal(h70.pct, 60.7);
  assert.equal(h70.litersToFull, 27.5);

  // 빈 문자열 fuel_l + fuel_level_pct 만 있는 행도 폴백
  const emptyStr = findLatestTripFuelHint([
    { tx_id: 'e1', source: 'nbt_most2_trip', scanned_at: '2026-12-28 10:00', fuel_l: '', fuel_level_pct: 95.7 }
  ], [], 67);
  assert.equal(emptyStr.fuelL, null);
  assert.equal(emptyStr.pct, 95.7);

  // qrTrips payload 에 fuel_l 없이 fuel_pct 만 있어도 폴백
  const fromQr = findLatestTripFuelHint([], [
    { tx_id: 'q1', received_at: '2026-12-28T01:00:00Z', payload: { tx_id: 'q1', source: 'nbt_most2_trip', fuel_pct: 60.7 } }
  ], 67);
  assert.equal(fromQr.pct, 60.7);
});

test('F2f. 경계·이상값 — 탱크 초과 clamp 100 · 음수 fuel_l 은 없는 값 · 기본 탱크 67L', () => {
  // 탱크보다 많은 fuel_l 도 100% 로 clamp
  const over = findLatestTripFuelHint([tripScan(80, 50)], [], 67);
  assert.equal(over.pct, 100);
  assert.equal(over.litersToFull, 0);

  // 음수 fuel_l 은 무효 — fuel_pct 로 폴백, 그것도 없으면 후보 제외
  const negWithPct = findLatestTripFuelHint([tripScan(-3, 50)], [], 67);
  assert.equal(negWithPct.fuelL, null);
  assert.equal(negWithPct.pct, 50);
  assert.equal(findLatestTripFuelHint([tripScan(-3)], [], 67), null);

  // 설정값 미지정(기본 67L)에서도 fuel_l ÷ 67 우선
  const def = findLatestTripFuelHint([tripScan(67, 95.7)], [], undefined);
  assert.equal(def.tankL, 67);
  assert.equal(def.pct, 100);
});
