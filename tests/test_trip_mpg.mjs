/**
 * F11 차계부 v21 단위 테스트 — 트립별 구간연비 (calc.js computeTripFuelEfficiency)
 *
 * 실행: `node --test tests/test_trip_mpg.mjs`
 * 사용 데이터: 실제 12/27 주행요약 4건(trip_km/fuel_l) + 12/25~26 주유·짧은 구간 흐름
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { computeTripFuelEfficiency, TRIP_MPG_DEFAULTS } from '../js/calc.js';

function approx(actual, expected, eps = 1e-9) {
  assert.equal(typeof actual, 'number', `expected number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${expected} ± ${eps}, got ${actual}`);
}

/** 로컬 OBD 행(trip_km 필드 직접 보유) */
function tripScan(ts, tripKm, fuelL, extra = {}) {
  return {
    tx_id: extra.tx_id || `nbt_${ts.replace(/[^0-9]/g, '')}`,
    scanned_at: ts,
    timestamp: ts,
    source: 'nbt_most2_trip',
    odometer_km: null,
    trip_km: tripKm,
    fuel_l: fuelL,
    ...extra
  };
}

/** 시트 동기화 행처럼 trip_km/fuel_l 이 raw_json 에만 있는 형태 */
function sheetScan(tsUtc, { trip, fuel, odo = null, tx } = {}) {
  return {
    tx_id: tx || `nbt_${tsUtc.replace(/[^0-9]/g, '').slice(0, 14)}`,
    timestamp: tsUtc,
    scanned_at: tsUtc,
    source: 'nbt_most2_trip',
    odometer_km: null,
    fuel_l: '',
    raw_json: JSON.stringify({ trip_km: trip, fuel_l: fuel, odometer_km: odo })
  };
}

/* -------------------------------------------------------------------------- */
/* 1. 실제 12/27 샘플                                                          */
/* -------------------------------------------------------------------------- */

test('T1. 12/27 실데이터 — 774/46 → 775/46(누적 중) → 824/42(12.5) → 958/33(14.9)', () => {
  const rows = [
    tripScan('2026-12-27 10:20', 774, 46),
    tripScan('2026-12-27 11:24', 775, 46),
    tripScan('2026-12-27 15:14', 824, 42),
    tripScan('2026-12-27 19:07', 958, 33)
  ];
  const res = computeTripFuelEfficiency(rows);

  assert.equal(res.segmentCount, 2);
  assert.equal(res.rowCount, 4);
  assert.equal(res.invalidCount, 0);

  // 첫 구간은 11:24(775)가 아니라 10:20(774) 기준점에서 합산돼야 한다 (+49가 아니라 +50)
  assert.equal(res.segments[0].fromTs, '2026-12-27 10:20');
  assert.equal(res.segments[0].toTs, '2026-12-27 15:14');
  assert.equal(res.segments[0].distanceKm, 50);
  assert.equal(res.segments[0].fuelL, 4);
  approx(res.segments[0].kmPerL, 12.5);

  assert.equal(res.segments[1].fromTs, '2026-12-27 15:14');
  assert.equal(res.segments[1].toTs, '2026-12-27 19:07');
  assert.equal(res.segments[1].distanceKm, 134);
  assert.equal(res.segments[1].fuelL, 9);
  approx(res.segments[1].kmPerL, 134 / 9);

  // 최근 유효 구간 = 마지막 구간, 가중 평균 = Σkm / ΣL = 184 / 13
  approx(res.latestKmPerL, 134 / 9);
  assert.equal(res.totalDistanceKm, 184);
  assert.equal(res.totalFuelL, 13);
  approx(res.weightedAvgKmPerL, 184 / 13);
  assert.equal(res.latest.ts, '2026-12-27 19:07');

  // 11:24 행은 '누적 중'으로만 기록되고 구간에는 안 들어간다
  assert.equal(res.counts.short, 1);
  assert.equal(res.skipped.short[0].ts, '2026-12-27 11:24');
  assert.equal(res.skipped.short[0].dKm, 1);
  assert.equal(res.skipped.short[0].dFuel, 0);
  assert.equal(res.counts.refuel, 0);
  assert.equal(res.counts.anomaly, 0);
  assert.equal(res.counts.reset, 0);
});

test('T2. 시트 동기화 행(raw_json 에만 trip_km·fuel_l) · 뒤섞인 입력 · UTC ISO 시각 → 같은 결과', () => {
  // 입력 순서는 일부러 뒤섞음. UTC Z → KST(+9h) 10:20 / 11:24 / 15:14 / 19:07
  const rows = [
    sheetScan('2026-12-27T10:07:00Z', { trip: 958, fuel: 33, tx: 'nbt_20261227_100700_1' }),
    sheetScan('2026-12-27T01:20:00Z', { trip: 774, fuel: 46, tx: 'nbt_20261227_012000_1' }),
    sheetScan('2026-12-27T06:14:00Z', { trip: 824, fuel: 42, tx: 'nbt_20261227_061400_1' }),
    sheetScan('2026-12-27T02:24:00Z', { trip: 775, fuel: 46, tx: 'nbt_20261227_022400_1' })
  ];
  const res = computeTripFuelEfficiency(rows);
  assert.equal(res.segmentCount, 2);
  assert.equal(res.segments[0].fromTs, '2026-12-27 10:20');
  assert.equal(res.segments[0].toTs, '2026-12-27 15:14');
  assert.equal(res.segments[0].distanceKm, 50);
  assert.equal(res.segments[1].toTs, '2026-12-27 19:07');
  assert.equal(res.segments[1].distanceKm, 134);
  approx(res.weightedAvgKmPerL, 184 / 13);
  assert.equal(res.counts.short, 1);
});

test('T3. 12/26 앵커(570/64) + 12/27 4건 → 유효 3구간 가중 평균 388km / 31L', () => {
  const rows = [
    tripScan('2026-12-26 09:57', 570, 64),
    tripScan('2026-12-27 10:20', 774, 46),
    tripScan('2026-12-27 11:24', 775, 46),
    tripScan('2026-12-27 15:14', 824, 42),
    tripScan('2026-12-27 19:07', 958, 33)
  ];
  const res = computeTripFuelEfficiency(rows);
  assert.equal(res.segmentCount, 3);
  assert.equal(res.segments[0].distanceKm, 204);
  assert.equal(res.segments[0].fuelL, 18);
  approx(res.segments[0].kmPerL, 204 / 18);
  assert.equal(res.totalDistanceKm, 388);
  assert.equal(res.totalFuelL, 31);
  approx(res.weightedAvgKmPerL, 388 / 31);
  approx(res.latestKmPerL, 134 / 9);
  assert.equal(res.counts.short, 1);
  // recent 는 최신순 최대 5개
  assert.equal(res.recent.length, 3);
  assert.equal(res.recent[0].ts, '2026-12-27 19:07');
  assert.equal(res.recent[2].ts, '2026-12-27 10:20');
});

/* -------------------------------------------------------------------------- */
/* 2. 리셋 · 누적 중 · 이상치                                                  */
/* -------------------------------------------------------------------------- */

test('T4. 주유 리셋 9L → 67L: 구간 미계산 + 주유 감지 + 새 기준점', () => {
  const rows = [
    tripScan('2026-12-25 10:23', 554, 9),
    tripScan('2026-12-25 17:28', 554, 9),
    tripScan('2026-12-25 18:14', 555, 67), // 주유 (9 → 67)
    tripScan('2026-12-25 20:14', 655, 62)  // 100km / 5L = 20.0
  ];
  const res = computeTripFuelEfficiency(rows);
  assert.equal(res.segmentCount, 1);
  assert.equal(res.counts.refuel, 1);
  assert.equal(res.skipped.refuel[0].ts, '2026-12-25 18:14');
  assert.equal(res.skipped.refuel[0].prevFuelL, 9);
  assert.equal(res.skipped.refuel[0].fuelL, 67);
  // 주유 시점이 새 기준점이 되어 555km 기준 +100km 로 계산된다
  assert.equal(res.segments[0].fromTs, '2026-12-25 18:14');
  assert.equal(res.segments[0].distanceKm, 100);
  assert.equal(res.segments[0].fuelL, 5);
  approx(res.segments[0].kmPerL, 20);
});

test('T5. 짧은 구간(15km / -3L)은 누적 중 — 기준점 유지 후 다음 유효 행에서 합산', () => {
  const rows = [
    tripScan('2026-12-25 18:44', 563, 66),
    tripScan('2026-12-26 09:14', 578, 63), // +15km / -3L → Δ거리<30 이라 누적 중
    tripScan('2026-12-26 10:14', 663, 58)  // 기준점 563/66 부터 +100km / -8L = 12.5
  ];
  const res = computeTripFuelEfficiency(rows);
  assert.equal(res.segmentCount, 1);
  assert.equal(res.counts.short, 1);
  assert.equal(res.skipped.short[0].ts, '2026-12-26 09:14');
  assert.equal(res.skipped.short[0].dKm, 15);
  assert.equal(res.skipped.short[0].dFuel, 3);
  assert.equal(res.segments[0].fromTs, '2026-12-25 18:44');
  assert.equal(res.segments[0].distanceKm, 100);
  assert.equal(res.segments[0].fuelL, 8);
  approx(res.segments[0].kmPerL, 12.5);
});

test('T6. 경계값 — 정확히 30km / 2L 은 유효 구간, 29km 또는 1.9L 은 누적 중', () => {
  const ok = computeTripFuelEfficiency([
    tripScan('2026-12-01 10:00', 1000, 40),
    tripScan('2026-12-01 11:00', 1030, 38) // 30km / 2L
  ]);
  assert.equal(ok.segmentCount, 1);
  assert.equal(ok.counts.short, 0);
  approx(ok.latestKmPerL, 15);

  const shortKm = computeTripFuelEfficiency([
    tripScan('2026-12-01 10:00', 1000, 40),
    tripScan('2026-12-01 11:00', 1029, 35) // 29km → 누적 중
  ]);
  assert.equal(shortKm.segmentCount, 0);
  assert.equal(shortKm.counts.short, 1);

  const shortFuel = computeTripFuelEfficiency([
    tripScan('2026-12-01 10:00', 1000, 40),
    tripScan('2026-12-01 11:00', 1050, 40 - 1.9) // Δfuel 1.9L → 누적 중
  ]);
  assert.equal(shortFuel.segmentCount, 0);
  assert.equal(shortFuel.counts.short, 1);
});

test('T7. 이상치 제외 — km/L < 3 (100km/40L=2.5) · km/L > 40 (100km/2L=50)', () => {
  const low = computeTripFuelEfficiency([
    tripScan('2026-12-10 10:00', 1000, 50),
    tripScan('2026-12-10 11:00', 1100, 10) // 100km / 40L = 2.5
  ]);
  assert.equal(low.segmentCount, 0);
  assert.equal(low.counts.anomaly, 1);
  approx(low.skipped.anomaly[0].kmPerL, 2.5);
  assert.equal(low.skipped.anomaly[0].ts, '2026-12-10 11:00');
  assert.equal(low.latest, null);
  assert.equal(low.weightedAvgKmPerL, null);

  const high = computeTripFuelEfficiency([
    tripScan('2026-12-10 10:00', 1000, 50),
    tripScan('2026-12-10 11:00', 1100, 48) // 100km / 2L = 50
  ]);
  assert.equal(high.segmentCount, 0);
  assert.equal(high.counts.anomaly, 1);
  approx(high.skipped.anomaly[0].kmPerL, 50);

  // 이상치 뒤에는 새 기준점으로 정상 구간이 이어진다
  const recover = computeTripFuelEfficiency([
    tripScan('2026-12-10 10:00', 1000, 50),
    tripScan('2026-12-10 11:00', 1100, 10),  // 이상치 (2.5) → 기준점 1100/10
    tripScan('2026-12-10 12:00', 1200, 8)    // 100km / 2L = 50 → 또 이상치
  ]);
  assert.equal(recover.counts.anomaly, 2);
  assert.equal(recover.segmentCount, 0);
});

/* -------------------------------------------------------------------------- */
/* 3. 거리 소스 (odometer_km 우선 · trip_km 폴백 · 혼용 리셋)                  */
/* -------------------------------------------------------------------------- */

test('T8. odometer_km 우선 사용 — 같은 행에 trip_km 이 있어도 odometer_km 차이로 계산', () => {
  const rows = [
    { tx_id: 'a', scanned_at: '2026-12-20 10:00', odometer_km: 179000, trip_km: 100, fuel_l: 40 },
    { tx_id: 'b', scanned_at: '2026-12-20 11:00', odometer_km: 179100, trip_km: 150, fuel_l: 36 }
  ];
  const res = computeTripFuelEfficiency(rows);
  assert.equal(res.segmentCount, 1);
  assert.equal(res.segments[0].source, 'odometer');
  assert.equal(res.segments[0].distanceKm, 100); // trip_km 차이 50 이 아님
  assert.equal(res.segments[0].fuelL, 4);
  approx(res.segments[0].kmPerL, 25);
});

test('T9. 거리 소스 혼용(odometer_km ↔ trip_km)은 기준점만 갱신하고 구간을 끊는다', () => {
  const rows = [
    { tx_id: 'a', scanned_at: '2026-12-20 10:00', odometer_km: 179000, trip_km: 100, fuel_l: 40 },
    { tx_id: 'b', scanned_at: '2026-12-20 11:00', odometer_km: null, trip_km: 200, fuel_l: 36 }, // 소스 불일치
    { tx_id: 'c', scanned_at: '2026-12-20 12:00', odometer_km: null, trip_km: 300, fuel_l: 32 }  // trip 기준 100km/4L = 25
  ];
  const res = computeTripFuelEfficiency(rows);
  assert.equal(res.segmentCount, 1);
  assert.equal(res.counts.reset, 1);
  assert.equal(res.skipped.reset[0].reason, 'source');
  assert.equal(res.skipped.reset[0].ts, '2026-12-20 11:00');
  assert.equal(res.segments[0].source, 'trip');
  assert.equal(res.segments[0].fromTs, '2026-12-20 11:00');
  assert.equal(res.segments[0].distanceKm, 100);
  approx(res.segments[0].kmPerL, 25);
});

test('T10. Δ거리 <= 0 (트립 리셋·주행거리 역전)은 기준점만 갱신', () => {
  const rows = [
    tripScan('2026-12-18 10:00', 900, 40),
    tripScan('2026-12-18 11:00', 850, 35), // 트립 리셋 → Δ거리 -50
    tripScan('2026-12-18 12:00', 950, 30)  // 850 기준 +100km / -5L = 20
  ];
  const res = computeTripFuelEfficiency(rows);
  assert.equal(res.counts.reset, 1);
  assert.equal(res.skipped.reset[0].reason, 'distance');
  assert.ok(res.skipped.reset[0].dKm <= 0);
  assert.equal(res.segmentCount, 1);
  assert.equal(res.segments[0].fromTs, '2026-12-18 11:00');
  assert.equal(res.segments[0].distanceKm, 100);
  approx(res.segments[0].kmPerL, 20);
});

/* -------------------------------------------------------------------------- */
/* 4. 무효 행 제외 · 중복 tx_id · 빈 입력                                      */
/* -------------------------------------------------------------------------- */

test('T11. 무효 행(연료 0/빈값, 거리 없음, 시각 없음, BLE 스캔)은 계산에서 제외', () => {
  const rows = [
    tripScan('2026-12-22 09:00', 1000, 50),
    { tx_id: 'nofuel', scanned_at: '2026-12-22 09:30', trip_km: 1020, fuel_l: '' },          // 연료 없음
    { tx_id: 'zerofuel', scanned_at: '2026-12-22 09:40', trip_km: 1025, fuel_l: 0 },           // 연료 0
    { tx_id: 'nodist', scanned_at: '2026-12-22 09:50', odometer_km: null, fuel_l: 45 },        // 거리 없음
    { tx_id: 'notime', scanned_at: '', timestamp: '', trip_km: 1060, fuel_l: 40 },             // 시각 없음
    { tx_id: 'ble', scanned_at: '2026-12-22 09:55', odometer_km: 179300, fuel_l: '', boost_bar: 0 }, // BLE 스캔(연료 없음)
    tripScan('2026-12-22 11:00', 1100, 46) // 1000 기준 +100km / -4L = 25
  ];
  const res = computeTripFuelEfficiency(rows);
  assert.equal(res.rowCount, 2);
  assert.equal(res.invalidCount, 5);
  assert.equal(res.segmentCount, 1);
  assert.equal(res.segments[0].distanceKm, 100);
  assert.equal(res.segments[0].fuelL, 4);
  approx(res.segments[0].kmPerL, 25);
});

test('T12. 같은 tx_id 사본(로컬 행 ↔ outbox/시트)은 한 번만 계산', () => {
  const a = tripScan('2026-12-22 09:00', 1000, 50, { tx_id: 'tx_dup_a' });
  const b = tripScan('2026-12-22 11:00', 1100, 46, { tx_id: 'tx_dup_b' });
  const res = computeTripFuelEfficiency([a, { ...a }, b, { ...b }]);
  assert.equal(res.rowCount, 2);
  assert.equal(res.segmentCount, 1);
  assert.equal(res.segments[0].distanceKm, 100);
  approx(res.segments[0].kmPerL, 25);
});

test('T13. 빈 입력 · 단일 행 · 잘못된 입력 → segments 0, latest null, weighted null', () => {
  for (const input of [[], null, undefined, 'nope', [tripScan('2026-12-22 09:00', 1000, 50)]]) {
    const res = computeTripFuelEfficiency(input);
    assert.equal(res.segmentCount, 0);
    assert.equal(res.latest, null);
    assert.equal(res.latestKmPerL, null);
    assert.equal(res.weightedAvgKmPerL, null);
    assert.equal(res.recent.length, 0);
    assert.deepEqual(res.segments, []);
  }
  const single = computeTripFuelEfficiency([tripScan('2026-12-22 09:00', 1000, 50)]);
  assert.equal(single.rowCount, 1);
  assert.equal(single.invalidCount, 0);
});

test('T14. recent 는 최신순 최대 5건 · 기본 임계값 노출', () => {
  const rows = [];
  for (let i = 0; i < 7; i += 1) {
    const hh = String(8 + i).padStart(2, '0');
    rows.push(tripScan(`2026-12-11 ${hh}:00`, 1000 + i * 100, 50 - i * 5)); // 각 100km / 5L = 20.0
  }
  const res = computeTripFuelEfficiency(rows);
  assert.equal(res.segmentCount, 6);
  assert.equal(res.recent.length, 5);
  assert.equal(res.recent[0].ts, '2026-12-11 14:00');
  assert.equal(res.recent[4].ts, '2026-12-11 10:00');
  assert.equal(res.recent[0].kmPerL, 20);
  assert.equal(res.thresholds.minDistanceKm, TRIP_MPG_DEFAULTS.minDistanceKm);
  assert.equal(res.thresholds.minFuelL, TRIP_MPG_DEFAULTS.minFuelL);
  assert.equal(res.thresholds.recentCount, 5);
});

test('T15. 옵션으로 임계값 변경 가능 (minDistanceKm 50 → 30km 구간이 누적 중)', () => {
  const rows = [
    tripScan('2026-12-01 10:00', 1000, 40),
    tripScan('2026-12-01 11:00', 1040, 38), // 40km / 2L
    tripScan('2026-12-01 12:00', 1100, 35)  // 기준점 1000 기준 100km / 5L = 20
  ];
  const strict = computeTripFuelEfficiency(rows, { minDistanceKm: 50 });
  assert.equal(strict.counts.short, 1);
  assert.equal(strict.segmentCount, 1);
  assert.equal(strict.segments[0].distanceKm, 100);
  approx(strict.segments[0].kmPerL, 20);

  const dflt = computeTripFuelEfficiency(rows);
  assert.equal(dflt.segmentCount, 2); // 40km/2L=20 → 기준점 갱신 → 60km/3L=20
  assert.equal(dflt.segments[1].distanceKm, 60);
  approx(dflt.segments[1].kmPerL, 20);
});

test('T16. 행 매핑 키 — segments.toKey / skipped.key 가 입력 행 tx_id 와 일치 (스캔 이력 인라인 표시용)', () => {
  const rows = [
    tripScan('2026-12-27 10:20', 774, 46, { tx_id: 'k1' }),
    tripScan('2026-12-27 11:24', 775, 46, { tx_id: 'k2' }),
    tripScan('2026-12-27 15:14', 824, 42, { tx_id: 'k3' }),
    tripScan('2026-12-27 19:07', 958, 33, { tx_id: 'k4' })
  ];
  const res = computeTripFuelEfficiency(rows);
  assert.equal(res.segments[0].fromKey, 'k1');
  assert.equal(res.segments[0].toKey, 'k3');
  assert.equal(res.segments[1].fromKey, 'k3');
  assert.equal(res.segments[1].toKey, 'k4');
  assert.equal(res.skipped.short[0].key, 'k2');

  // 주유 감지 · 소스 불일치 리셋 행에도 key 가 붙는다
  const r2 = computeTripFuelEfficiency([
    tripScan('2026-12-25 10:23', 554, 9, { tx_id: 'r1' }),
    tripScan('2026-12-25 18:14', 555, 67, { tx_id: 'r2' }),
    { tx_id: 'r3', scanned_at: '2026-12-25 19:14', odometer_km: 179500, fuel_l: 65 }
  ]);
  assert.equal(r2.skipped.refuel[0].key, 'r2');
  assert.equal(r2.skipped.reset[0].reason, 'source');
  assert.equal(r2.skipped.reset[0].key, 'r3');
});
