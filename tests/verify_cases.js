/**
 * tests/verify.html 의 기존 단위 테스트 16건을 브라우저(verify.html)와 Node.js(test_qr_codec.mjs)가
 * 공유하도록 추출한 모듈. (2026-12-26 NEXT6 R2 — 원본 테스트 이름·기대값 무변경)
 */
import {
  computeFuelMetrics,
  computeCycleStatuses,
  computeSpendSummary,
  parseCsvRecords
} from '../js/calc.js';
import {
  decodeMode01,
  decodeDtcFrames,
  decodeVin,
  decodeKombiOdo,
  decodeIsoTpFrames,
  decodeEgsOilTemp,
  decodeVtgTorque,
  decodeDdeDriveBundle,
  decodeDdeDpfStatus,
  decodeDdeDpfHistory
} from '../js/obd.js';

/**
 * @param {{ test: (name: string, fn: Function) => void, eq: Function, approx: Function }} h
 * @returns {number} 등록된 테스트 수
 */
export function registerVerifyCases({ test, eq, approx }) {
  let count = 0;
  const t = (name, fn) => { count++; test(name, fn); };

  // 1. Fuel Economy Tests
  t('부분주유 단일 보정식 (35L + (100-80)*70/100 = 49L)', () => {
    const fm = computeFuelMetrics([
      { id: '1', date: '2026-10-01', category: '주유', amount: 80000, odometer_km: 100000, liters: 50, after_pct: 100, is_full: true },
      { id: '2', date: '2026-10-10', category: '주유', amount: 52500, odometer_km: 100686, liters: 35, after_pct: 80, is_full: false }
    ], 70);
    approx(fm.byId['2'].consumedL, 49.0, 0.01);
    approx(fm.byId['2'].kmPerL, 14.0, 0.05);
    eq(fm.byId['2'].isEstimated, true);
  });

  t('연속 부분주유 후 만땅 스팬 텔레스코핑 정확도', () => {
    const fm = computeFuelMetrics([
      { id: 'a', date: '2026-10-01', category: '주유', odometer_km: 100000, liters: 60, after_pct: 100, is_full: true, amount: 90000 },
      { id: 'b', date: '2026-10-08', category: '주유', odometer_km: 100400, liters: 20, after_pct: 85, is_full: false, amount: 30000 },
      { id: 'c', date: '2026-10-15', category: '주유', odometer_km: 100900, liters: 25, after_pct: 70, is_full: false, amount: 37500 },
      { id: 'd', date: '2026-10-22', category: '주유', odometer_km: 101400, liters: 55, after_pct: 100, is_full: true, amount: 82500 }
    ], 70);
    // Total full-to-full = 1400 km / (20 + 25 + 55 = 100 L) = 14.00 km/L
    approx(fm.byId['d'].confirmedSpanKmL, 14.0, 0.01);
  });

  t('주행거리 누락(null/0) 시 체인 단절 및 스파이크 방지', () => {
    const fm = computeFuelMetrics([
      { id: '1', date: '2026-10-01', category: '주유', odometer_km: 100000, liters: 50, after_pct: 100, is_full: true, amount: 75000 },
      { id: '2', date: '2026-10-10', category: '주유', odometer_km: null, liters: 40, after_pct: 100, is_full: true, amount: 60000 },
      { id: '3', date: '2026-10-20', category: '주유', odometer_km: 100700, liters: 48, after_pct: 100, is_full: true, amount: 72000 }
    ], 70);
    eq(fm.byId['2'].missingOdo, true);
    eq(fm.byId['2'].chainBreak, true);
    eq(fm.byId['3'].kmPerL, null);
    eq(fm.byId['3'].chainBreak, true);
  });

  t('0원 리콜 레코드 허용 및 지출 집계', () => {
    const sp = computeSpendSummary([
      { id: '1', category: '정비', amount: 0 },
      { id: '2', category: '주유', amount: 80000 }
    ]);
    eq(sp.totalAmount, 80000);
    eq(sp.recordCount, 2);
    eq(sp.zeroCostCount, 1);
  });

  // 2. Maintenance & Admin Cycle Tests
  t('FIXED_ANNUAL 조기 납부(1/5) 시 다음 기한은 내년 1/31 고정', () => {
    const cs = computeCycleStatuses(
      [{ part_code: 'TAX_CAR', name: '자동차세', rule_type: 'FIXED_ANNUAL', fixed_mmdd: '01-31', last_date: '2026-01-05' }],
      [],
      100000,
      new Date(2026, 11, 23, 12, 0, 0)
    );
    eq(cs.all[0].nextDueDate, '2027-01-31');
    eq(cs.all[0].bucket, 'urgent');
  });

  t('WINDOW_BIENNIAL 종합검사 유효기간 창(6/10~10/20) 수검중/예정 판정', () => {
    const cyc = [{ part_code: 'INSP', name: '종합검사', rule_type: 'WINDOW_BIENNIAL', window_start_mmdd: '06-10', window_end_mmdd: '10-20', last_date: '2025-07-15' }];
    const openState = computeCycleStatuses(cyc, [], 100000, new Date(2027, 5, 10, 12, 0, 0));
    eq(openState.all[0].windowState, 'open');
    eq(openState.all[0].bucket, 'urgent');

    const beforeState = computeCycleStatuses(cyc, [], 100000, new Date(2026, 11, 23, 12, 0, 0));
    eq(beforeState.all[0].windowState, 'before');
    eq(beforeState.all[0].windowStartDate, '2027-06-10');
  });

  t('SSOT: 기록 탭 최신 part_code 레코드로 교환주기 자동 갱신', () => {
    const cs = computeCycleStatuses(
      [{ part_code: 'ENG_OIL', name: '엔진오일', rule_type: 'RELATIVE', interval_km: 10000, interval_months: 12, last_date: '2025-01-01', last_km: 90000 }],
      [{ id: 'r1', date: '2026-12-01', category: '정비', part_code: 'ENG_OIL', odometer_km: 98000, amount: 180000 }],
      100000,
      new Date(2026, 11, 23, 12, 0, 0)
    );
    eq(cs.all[0].last_date, '2026-12-01');
    eq(cs.all[0].last_km, 98000);
    eq(cs.all[0].sourceIsRecord, true);
    eq(cs.all[0].nextDueKm, 108000);
  });

  t('미루기(snooze +30일, +5,000km) 시 다음 만기 연장 및 초과 해제', () => {
    const base = { part_code: 'ENG_OIL', name: '엔진오일', rule_type: 'RELATIVE', interval_km: 10000, interval_months: 12, last_date: '2026-01-01', last_km: 150000 };
    const a = computeCycleStatuses([base], [], 161000, new Date(2026, 11, 24, 12, 0, 0));
    eq(a.all[0].nextDueKm, 160000);
    eq(a.all[0].overdue, true);
    const b = computeCycleStatuses([{ ...base, snooze_days: 30, snooze_km: 5000 }], [], 161000, new Date(2026, 11, 24, 12, 0, 0));
    eq(b.all[0].nextDueKm, 165000);
    eq(b.all[0].overdue, false);
    eq(b.all[0].nextDueDate, '2027-01-31');
  });

  t('한글 헤더 CSV 파싱', () => {
    const rows = parseCsvRecords('날짜,카테고리,항목,금액,주행거리,주유량,만땅\n2026-12-01,주유,"GS칼텍스, 경유",80000,98000,50,true');
    eq(rows.length, 1);
    eq(rows[0].title, 'GS칼텍스, 경유');
    eq(rows[0].amount, 80000);
    eq(rows[0].is_full, true);
  });

  // 3. OBD / UDS Decoder Tests
  t('Mode 01 RPM/냉각수/MAP/전압/EGT 디코딩', () => {
    eq(decodeMode01('0C', '7E8 04 41 0C 0C 38'), 782); // 0x0C38 = 3128 * 0.25 = 782
    eq(decodeMode01('05', '7E8 03 41 05 80'), 88);     // 128 - 40 = 88
    eq(decodeMode01('0B', '7E8 03 41 0B 69'), 1050);   // 105 * 10
    approx(decodeMode01('42', '7E8 04 41 42 37 C8'), 14.28, 0.01);
    approx(decodeMode01('3C', '7E8 04 41 3C 07 21'), 142.5, 0.1);
  });

  t('Mode 03 DTC 디코딩 (P0401, U0100)', () => {
    const dtcs = decodeDtcFrames('03', '7E8 06 43 02 04 01 C1 00');
    eq(dtcs.includes('P0401'), true);
    eq(dtcs.includes('U0100'), true);
  });

  t('Mode 09 VIN 멀티프레임 디코딩', () => {
    const vin = decodeVin('7E8 10 14 49 02 01 57 42 41\n7E8 21 58 42 39 31 30 30 44\n7E8 22 44 30 30 30 30 30 31');
    eq(vin, 'WBAXB9100DD000001');
  });

  t('KOMBI D10D 멀티프레임(10 0B) 재조립 & expectedCanId 필터', () => {
    const odo = decodeKombiOdo('660F1100B62D10D0001\n660F12186A000000000');
    eq(odo.ok, true);
    eq(odo.km, 100000);

    const filtered = decodeIsoTpFrames(
      '612F104624034AA\n660F1100B62D10D0001\n660F12186A000000000',
      { extendedAddress: true, expectedCanId: '660' }
    );
    eq(filtered[0], 0x62);
    eq(filtered[1], 0xD1);
  });

  t('EGS DA12 미션오일 온도 (0x0052 -> 34°C, 0xFFFF -> invalid)', () => {
    const ok = decodeEgsOilTemp('618 F1 05 62 DA 12 00 52');
    eq(ok.ok, true);
    eq(ok.tempC, 34);
    const inv = decodeEgsOilTemp('618 F1 05 62 DA 12 FF FF');
    eq(inv.ok, false);
    eq(inv.invalid, true);
  });

  t('VTG 4003 전륜 토크 & 품질 바이트 검증', () => {
    // 2501 = 0x09C5 -> +1 Nm, quality 0x01 valid
    const v1 = decodeVtgTorque('4003', '619 F1 06 62 40 03 09 C5 01');
    eq(v1.ok, true);
    eq(v1.nm, 1);
    // invalid quality byte 0xFF
    const v2 = decodeVtgTorque('4003', '619 F1 06 62 40 03 09 C5 FF');
    eq(v2.ok, false);
  });

  t('DDE F303 동적 번들(Drive/DPF Status/History) 디코딩', () => {
    const drv = decodeDdeDriveBundle([0x37, 0xE6, 0x30, 0xE0, 0x55, 0xD3, 0x13, 0x20]);
    approx(drv.engineOilC, 43.1, 0.2);
    approx(drv.postIcC, 25.1, 0.2);

    const dpf = decodeDdeDpfStatus([0x04, 0x88, 0x01, 0x34, 0x55, 0x8B, 0x00, 0x00, 0x00, 0x02, 0x04, 0x00]);
    approx(dpf.sootG, 17.7, 0.2);
    eq(dpf.regenActive, true);
    eq(dpf.regenRequested, true);
    eq(dpf.regenBlocked, false);

    const hist = decodeDdeDpfHistory([0x00, 0x02, 0x8E, 0x2A, 0x00, 0x00, 0xB0, 0xEA, 0x01, 0xC0, 0x12, 0x34]);
    eq(hist.distSinceRegenKm, 167);
    eq(hist.timeSinceRegenS, 45290);
    eq(hist.avgRegenKm, 448);
  });

  return count;
}
