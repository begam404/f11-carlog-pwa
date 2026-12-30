/**
 * F11 차계부 v24 단위 테스트 — F11QR v2 bit 20 (trip_fuel_l) · 73열 스키마 · 정밀 트립 연비
 *
 * 실행: `node --test tests/test_v24.mjs` (또는 `npm test`)
 *  - 교차 테스트 기준 벡터 (현무 님 안내 NEXT6 R4 FUEL — bit 20 포함 QR)
 *  - bit 20 인코딩/디코딩(×100, 0.01 L) · 범위 밖(20001) 거부 · raw 0/미포함/v1 → null
 *  - 예약 비트 마스크 0xFFE00000 (bit 21 거부) · odometer_km(bit19) 바로 뒤 직렬화
 *  - 73열 OBD_COLUMNS/HEADERS · gas/Code.gs 72열→73열 자동 보충
 *  - trip_fuel_l 우선 정밀 연비(>= 1 km, >= 0.05 L) + 기존 탱크 잔량 폴백
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as q from '../js/qr-codec.js';
import {
  computeTripFuelEfficiency,
  computePreciseTripKmPerL,
  TRIP_MPG_DEFAULTS
} from '../js/calc.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function throwsCode(fn, code) {
  let caught = null;
  try { fn(); } catch (e) { caught = e; }
  assert.ok(caught, `expected throw (${code}) but returned normally`);
  assert.equal(caught.code, code, `expected code ${code}, got ${caught.code || caught.name}: ${caught.message}`);
  return caught;
}

function approx(actual, expected, eps = 1e-9) {
  assert.equal(typeof actual, 'number', `expected number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${expected} ± ${eps}, got ${actual}`);
}

/* -------------------------------------------------------------------------- */
/* 교차 테스트 기준 벡터 — bit 20 포함 QR (현무 님 제공)                          */
/* -------------------------------------------------------------------------- */
const CROSS_QR = 'F11:2:E*8HB0XOF000100HB0J80-50000000000000000100LUFZN2000000000+20O13L0N460PD2Q*AKWJTF1*L0AQ9 1';

test('V24-1. 교차 기준 벡터 — version 2 · trips[0] R4 전부 null · trips[1] odo/trip_fuel_l/idle_maf_kgh/dtc', () => {
  const page = q.decodeF11QrPage(CROSS_QR);
  assert.equal(page.version, 2);
  assert.equal(page.batchId, 123);
  assert.equal(page.tripCount, 2);
  assert.equal(page.trips.length, 2);

  const r4Keys = [
    'inj_c1_mg', 'inj_c2_mg', 'inj_c3_mg', 'inj_c4_mg', 'inj_max_dev_mg', 'oil_level_mm',
    'max_fuel_temp_c', 'rail_max_dev_bar', 'boost_max_dev_bar', 'idle_maf_kgh', 'ibs_v',
    'ibs_current_a', 'batt_temp_c', 'alt_max_a', 'egr_pct', 'clutch_fill_mbar', 'clutch_fast_ms',
    'vtg_oil_age', 'vtg_wear', 'trip_fuel_l'
  ];

  const t0 = page.trips[0];
  assert.equal(t0.tx_id, 'nbt_boot_123_1');
  assert.equal(t0.qr_version, 2);
  assert.equal(t0.odometer_km, null);
  assert.equal(t0.dtc_codes, '');
  for (const k of r4Keys) assert.equal(t0[k], null, `trips[0].${k} must be null`);

  const t1 = page.trips[1];
  assert.equal(t1.tx_id, 'nbt_boot_124_2');
  assert.equal(t1.odometer_km, 180123);
  assert.equal(t1.trip_fuel_l, 4.25);
  assert.equal(t1.idle_maf_kgh, 56.6);
  assert.equal(t1.dtc_codes, '12-123456-0F');
  // bit 20 만/19·15·9 등 나머지 R4 확장 필드는 모두 null
  for (const k of r4Keys) {
    if (k === 'trip_fuel_l' || k === 'idle_maf_kgh') continue;
    assert.equal(t1[k], null, `trips[1].${k} must be null`);
  }
  // raw_json 에도 실측 trip_fuel_l 이 보존된다 (v2 only)
  assert.deepEqual(JSON.parse(t1.raw_json).trip_fuel_l, 4.25);
  assert.equal('trip_fuel_l' in JSON.parse(t0.raw_json), false);
});

test('V24-2. 교차 기준 벡터 — 같은 두 주행을 v24 인코더로 되돌리면 QR 문자열이 바이트 단위로 일치', () => {
  const trips = [
    { tx_id: 'nbt_boot_123_1', samples: 10, trip_km: 0, trip_min: 0 },
    {
      tx_id: 'nbt_boot_124_2', samples: 20, trip_km: 0, trip_min: 0,
      idle_maf_kgh: 56.6, dtc_codes: '12-123456-0F', odometer_km: 180123, trip_fuel_l: 4.25
    }
  ];
  const frame = q.encodeF11QrPage(trips, { version: 2, batchId: 123 });
  assert.equal(frame[2], 2);
  assert.equal(q.buildF11QrText(frame, 2), CROSS_QR);
  // ext_bitmap(bit 9·15·19·20) + odometer 바로 뒤 trip_fuel_l 순서 확인
  const hex = Buffer.from(frame).toString('hex');
  assert.ok(hex.includes('821800' + 'b604' + '01121234560f' + '9bff0a' + 'a903'), `byte order mismatch: ${hex}`);
});

/* -------------------------------------------------------------------------- */
/* bit 20 계약 — uvarint ×100 (0.01 L), 유효 raw 1..20000                       */
/* -------------------------------------------------------------------------- */
function recBase(extBitmap, extBytes = []) {
  // 최소 v2 레코드: tx_type1(nbt_boot_1_2) + samples1/trip_km0/trip_min1 + flags0 + bitmap0 + ext_bitmap + ext
  return Uint8Array.from([
    1, 1, 2,
    1, 0, 1,
    0,
    0, 0, 0, 0,
    extBitmap & 0xFF, (extBitmap >>> 8) & 0xFF, (extBitmap >>> 16) & 0xFF, (extBitmap >>> 24) & 0xFF,
    ...extBytes
  ]);
}
const decRaw = (payload) => q.decodeF11QrPage(q.buildF11QrFrameRaw({ version: 2, payload }));

test('V24-3. bit 20 디코드 — raw 1→0.01 · 425→4.25 · 20000→200.00 · raw 0→null · 미포함→null', () => {
  assert.equal(decRaw(recBase(1 << 20, [...q.encodeUvarint(1)])).trips[0].trip_fuel_l, 0.01);
  assert.equal(decRaw(recBase(1 << 20, [...q.encodeUvarint(425)])).trips[0].trip_fuel_l, 4.25);
  assert.equal(decRaw(recBase(1 << 20, [...q.encodeUvarint(20000)])).trips[0].trip_fuel_l, 200);
  assert.equal(decRaw(recBase(1 << 20, [0])).trips[0].trip_fuel_l, null);
  assert.equal(decRaw(recBase(0)).trips[0].trip_fuel_l, null);
  // 하위호환: v1 은 trip_fuel_l 키 자체가 없다
  const v1trip = q.decodeTripRecordBytes(q.encodeTripRecord({ tx_id: 'nbt_boot_1_2', samples: 1, trip_km: 0, trip_min: 1, trip_fuel_l: 4.25 }, 1), 1).trip;
  assert.equal('trip_fuel_l' in v1trip, false);
  assert.equal(v1trip.raw_json.includes('trip_fuel_l'), false);
});

test('V24-4. bit 20 거부 — raw 20001(200.01 L) OUT_OF_RANGE · 예약 비트 22..31 RESERVED_EXT_BITMAP (v31: bit21 사용)', () => {
  throwsCode(() => decRaw(recBase(1 << 20, [...q.encodeUvarint(20001)])), 'OUT_OF_RANGE');
  throwsCode(() => decRaw(recBase(1 << 22)), 'RESERVED_EXT_BITMAP');
  throwsCode(() => decRaw(recBase(1 << 31)), 'RESERVED_EXT_BITMAP');
  // 예약 마스크 계약(v31 NEXT6 R5): 0xFFC00000 (bits 22..31), bit 20·21 은 사용 비트
  assert.equal(q.F11QR_EXT_RESERVED_MASK, 0xFFC00000);
  assert.equal(q.F11QR_EXT_RESERVED_MASK & (1 << 20), 0);
  assert.equal(q.F11QR_EXT_RESERVED_MASK & (1 << 21), 0);
  assert.equal(q.F11QR_EXT_RESERVED_MASK & (1 << 22), 1 << 22);
  assert.equal(q.F11QR_EXT_TRIP_FUEL_BIT, 20);
  assert.equal(q.F11QR_MAX_TRIP_FUEL_L, 200);
});

test('V24-5. bit 20 인코딩 — 라운드트립·0.01 L 스케일·경계(0.01/200)·상한 초과 거부·0/결측 비트 미설정', () => {
  const base = { tx_id: 'nbt_boot_9_1', samples: 5, trip_km: 12, trip_min: 10 };
  const rt = (extra) => q.decodeF11QrPage(q.buildF11QrText(q.encodeF11QrPage([{ ...base, ...extra }], { version: 2 }), 2)).trips[0];
  assert.equal(rt({ trip_fuel_l: 4.25 }).trip_fuel_l, 4.25);
  assert.equal(rt({ trip_fuel_l: 0.85 }).trip_fuel_l, 0.85);
  assert.equal(rt({ trip_fuel_l: 0.01 }).trip_fuel_l, 0.01);
  assert.equal(rt({ trip_fuel_l: 200 }).trip_fuel_l, 200);
  assert.equal(rt({ trip_fuel_l: 4.257 }).trip_fuel_l, 4.26); // ×100 반올림
  assert.equal(rt({ trip_fuel_l: null }).trip_fuel_l, null);
  assert.equal(rt({ trip_fuel_l: 0 }).trip_fuel_l, null);
  assert.equal(rt({}).trip_fuel_l, null);
  throwsCode(() => q.encodeTripRecord({ ...base, trip_fuel_l: 200.01 }, 2), 'OUT_OF_RANGE');
  throwsCode(() => q.encodeTripRecord({ ...base, trip_fuel_l: 250 }, 2), 'OUT_OF_RANGE');
});

test('V24-6. bit 20 은 bit 19(odometer_km) 바로 뒤 — 역순 페이로드면 값이 어긋난다', () => {
  // ext_bitmap = bit19 | bit20, 페이로드 = uvarint(180123) + uvarint(425) → 정상
  const bitmap = (1 << 19) | (1 << 20);
  const ok = decRaw(recBase(bitmap, [
    ...q.encodeUvarint(180123), ...q.encodeUvarint(425)
  ])).trips[0];
  assert.equal(ok.odometer_km, 180123);
  assert.equal(ok.trip_fuel_l, 4.25);
  // encodeTripRecord 로도 같은 순서 (odometer 다음 trip_fuel_l)
  const bytes = q.encodeTripRecord({
    tx_id: 'nbt_boot_9_1', samples: 5, trip_km: 0, trip_min: 0, odometer_km: 180123, trip_fuel_l: 4.25
  }, 2);
  const { trip } = q.decodeTripRecordBytes(bytes, 2);
  assert.equal(trip.odometer_km, 180123);
  assert.equal(trip.trip_fuel_l, 4.25);
  // 바이트열: ... bitmap LE(bit19|bit20) = 00 00 18 00 → 확장 bitmap 18 00 00 00, 이후 odo → fuel 순서
  const tail = Buffer.from(bytes).toString('hex');
  assert.ok(tail.endsWith('9bff0aa903'), `expected odo(9bff0a) + fuel(a903) tail, got ${tail}`);
});

test('V24-7. normalizeTripFuelL — 문자열/0/음수/상한 초과/비숫자/null', () => {
  assert.equal(q.normalizeTripFuelL(4.25), 4.25);
  assert.equal(q.normalizeTripFuelL('4.25'), 4.25);
  assert.equal(q.normalizeTripFuelL(0.01), 0.01);
  assert.equal(q.normalizeTripFuelL(200), 200);
  assert.equal(q.normalizeTripFuelL(0), null);
  assert.equal(q.normalizeTripFuelL(-1), null);
  assert.equal(q.normalizeTripFuelL(0.004), null); // raw 반올림 0
  assert.equal(q.normalizeTripFuelL(200.01), null);
  assert.equal(q.normalizeTripFuelL(null), null);
  assert.equal(q.normalizeTripFuelL(''), null);
  assert.equal(q.normalizeTripFuelL('abc'), null);
  assert.equal(q.normalizeTripFuelL(NaN), null);
});

test('V24-8. 73열 OBD_COLUMNS · r4ExtToObdCols·buildObdPayloadFromTrip 가 trip_fuel_l 을 나른다', () => {
  assert.equal(q.OBD_COLUMNS.length, 73);
  assert.equal(q.OBD_COLUMNS[71], 'vtg_wear');
  assert.equal(q.OBD_COLUMNS[72], 'trip_fuel_l');

  const cols = q.r4ExtToObdCols({ qr_version: 2, trip_fuel_l: 4.25, vtg_wear: 315 });
  assert.equal(cols.trip_fuel_l, 4.25);
  assert.equal(cols.vtg_wear, 315);
  assert.equal(q.r4ExtToObdCols({}).trip_fuel_l, '');

  const page = q.decodeF11QrPage(CROSS_QR);
  const p1 = q.buildObdPayloadFromTrip(page.trips[1]);
  assert.equal(p1.trip_fuel_l, 4.25);
  assert.equal(p1.odometer_km, 180123);
  const p0 = q.buildObdPayloadFromTrip(page.trips[0]);
  assert.equal(p0.trip_fuel_l, '');
  assert.equal(p0.odometer_km, null);
  // v1 은 trip_fuel_l 이 빈 값
  const v1page = q.decodeF11QrPage(
    q.buildF11QrText(q.encodeF11QrPage([{ tx_id: 'nbt_boot_3_1', samples: 1, trip_km: 5, trip_min: 5, fuel_l: 30 }]), 1), 1
  );
  assert.equal(q.buildObdPayloadFromTrip(v1page.trips[0]).trip_fuel_l, '');
});

/* -------------------------------------------------------------------------- */
/* gas/Code.gs 73열 템플릿 · 72열 → 73열 자동 보충                               */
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
    HEADERS, normalizeObdPayload_, migrateObdHeaders, migrateObdHeaders_, handleAppendObd_, ensureObdSchema_, objectToRow_
  };`, ctx, { filename: 'gas/Code.gs' });
  ctx.__GAS_TEST__.__props = () => propsStore;
  return ctx.__GAS_TEST__;
}

function makeMockSheet(headerRow, rows = []) {
  const st = {
    headers: [...headerRow], rows: rows.map((r) => [...r]),
    setValueCalls: [], frozen: false, maxCols: Math.max(headerRow.length, 1)
  };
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
    setBackground() { return this; },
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
    setFrozenRows: () => { st.frozen = true; }
  };
}

test('V24-9. gas/Code.gs — 73열 헤더(trip_fuel_l 마지막) · 구 72열 템플릿은 trip_fuel_l 한 열만 자동 보충', () => {
  const gas0 = loadGas();
  const T73 = gas0.HEADERS['OBD스캔'];
  assert.equal(T73.length, 73);
  assert.equal(T73[72], 'trip_fuel_l');
  assert.equal(gas0.normalizeObdPayload_({ trip_fuel_l: 4.25 }).trip_fuel_l, 4.25);

  // 구 72열 템플릿 시트 (v23 이전) — 헤더 72개 + 데이터 1행
  const T72 = T73.slice(0, 72);
  const oldRow = new Array(72).fill('');
  oldRow[0] = 'obd_old'; oldRow[1] = 'tx_old';
  const obd = makeMockSheet(T72, [oldRow]);
  const ss = { getSheetByName: (n) => (n === 'OBD스캔' ? obd : null) };
  const gas = loadGas({ SpreadsheetApp: { getActiveSpreadsheet: () => ss } });
  gas.__props().OBD_SCHEMA_COLS = '72'; // 라이브가 v23 템플릿 상태
  const payload = {
    tx_id: 'nbt_boot_124_2', scanned_at: '2026-12-29 09:00', source: 'nbt_most2_trip',
    qr_version: 2, odometer_km: 180123, trip_fuel_l: 4.25
  };
  const res = gas.handleAppendObd_(ss, payload);
  assert.equal(res.ok, true);
  assert.equal(res.deduped, false);
  assert.equal(res.schema, 'template-73');
  assert.equal(obd.st.headers.length, 73);
  assert.deepEqual([...obd.st.headers], [...T73]);
  assert.equal(gas.__props().OBD_SCHEMA_COLS, '73');
  assert.deepEqual(obd.st.rows[0], oldRow, '기존 데이터 행 보존');
  const newRow = obd.st.rows[1];
  assert.equal(newRow.length, 73);
  assert.equal(newRow[1], 'nbt_boot_124_2');
  assert.equal(newRow[3], 180123);
  assert.equal(newRow[72], 4.25);
});

/* -------------------------------------------------------------------------- */
/* calc.js — 정밀 트립 연비(trip_fuel_l) 우선 + 탱크 잔량 폴백                    */
/* -------------------------------------------------------------------------- */
function tscan(ts, tripKm, fuelL, extra = {}) {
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

test('V24-10. computePreciseTripKmPerL — >=1 km & >=0.05 L → trip_km/trip_fuel_l 소수 1자리, 경계 미달은 null', () => {
  assert.equal(TRIP_MPG_DEFAULTS.preciseMinKm, 1);
  assert.equal(TRIP_MPG_DEFAULTS.preciseMinFuelL, 0.05);
  assert.equal(computePreciseTripKmPerL(60, 4.25), 14.1); // 14.1176 → 14.1
  assert.equal(computePreciseTripKmPerL(12, 0.85), 14.1);
  assert.equal(computePreciseTripKmPerL(50, 3.6), 13.9);  // 13.888 → 13.9
  assert.equal(computePreciseTripKmPerL(1, 0.05), 20);    // 경계 통과
  assert.equal(computePreciseTripKmPerL(0.9, 0.2), null); // 거리 미달
  assert.equal(computePreciseTripKmPerL(5, 0.049), null);// 연료 미달
  assert.equal(computePreciseTripKmPerL(null, 4.25), null);
  assert.equal(computePreciseTripKmPerL(5, 'abc'), null);
});

test('V24-11. 정밀 트립 우선 — 짧은 시내 구간(12 km / 0.85 L)도 누적 없이 즉시 14.1 km/L', () => {
  const rows = [
    tscan('2026-12-29 08:00', 12, null, { tx_id: 'p1', trip_fuel_l: 0.85, fuel_l: null }),
    tscan('2026-12-29 09:10', 8, null, { tx_id: 'p2', trip_fuel_l: 0.62, fuel_l: null })  // 8/0.62=12.903 → 12.9
  ];
  const res = computeTripFuelEfficiency(rows);
  assert.equal(res.segmentCount, 2);
  assert.equal(res.counts.short, 0);
  assert.equal(res.rowCount, 2);
  assert.equal(res.segments[0].precise, true);
  assert.equal(res.segments[0].source, 'trip_fuel');
  assert.equal(res.segments[0].distanceKm, 12);
  assert.equal(res.segments[0].fuelL, 0.85);
  assert.equal(res.segments[0].kmPerL, 14.1);
  assert.equal(res.segments[0].fromKey, 'p1');
  assert.equal(res.segments[0].toKey, 'p1');
  assert.equal(res.segments[1].kmPerL, 12.9);
  assert.equal(res.latestKmPerL, 12.9);
  // 가중 평균 = Σkm / ΣL = 20 / 1.47
  approx(res.weightedAvgKmPerL, 20 / 1.47);
  assert.equal(res.totalDistanceKm, 20);
  assert.equal(res.totalFuelL, 1.47);
});

test('V24-12. 같은 행에 탱크 fuel_l·odometer 가 있어도 trip_fuel_l 있으면 정밀 연비가 우선', () => {
  const rows = [
    { tx_id: 'a', scanned_at: '2026-12-29 10:00', odometer_km: 180000, trip_km: 60, fuel_l: 40, trip_fuel_l: 4.25 },
    { tx_id: 'b', scanned_at: '2026-12-29 11:00', odometer_km: 180100, trip_km: 100, fuel_l: 36 } // 폴백 (a 기준 +100km / -4L)
  ];
  const res = computeTripFuelEfficiency(rows);
  assert.equal(res.segmentCount, 2);
  assert.equal(res.segments[0].precise, true);
  assert.equal(res.segments[0].kmPerL, 14.1); // 60 / 4.25 (odometer 차분 100/4=25 가 아님)
  assert.equal(res.segments[0].distanceKm, 60);
  assert.equal(res.segments[0].fuelL, 4.25);
  // 다음 폴백 행은 정밀 트립 행의 탱크 잔량(40)부터 차분 → +100km / 4L = 25
  assert.equal(res.segments[1].precise, undefined);
  assert.equal(res.segments[1].source, 'odometer');
  assert.equal(res.segments[1].fromKey, 'a');
  assert.equal(res.segments[1].toKey, 'b');
  assert.equal(res.segments[1].distanceKm, 100);
  assert.equal(res.segments[1].fuelL, 4);
  assert.equal(res.segments[1].kmPerL, 25);
});

test('V24-13. trip_fuel_l 임계 미달(0.049 L)이거나 trip_km 미달(0.9 km)이면 정밀 아님 → 기존 폴백 그대로', () => {
  // 12/27 실제 데이터 (trip_fuel_l 없음) → v21 결과 유지
  const fallbackRows = [
    tscan('2026-12-27 10:20', 774, 46, { tx_id: 'k1' }),
    tscan('2026-12-27 11:24', 775, 46, { tx_id: 'k2' }),
    tscan('2026-12-27 15:14', 824, 42, { tx_id: 'k3' }),
    tscan('2026-12-27 19:07', 958, 33, { tx_id: 'k4' })
  ];
  const r0 = computeTripFuelEfficiency(fallbackRows);
  assert.equal(r0.segmentCount, 2);
  assert.equal(r0.segments[0].distanceKm, 50);
  approx(r0.segments[0].kmPerL, 12.5);
  approx(r0.latestKmPerL, 134 / 9);
  assert.equal(r0.counts.short, 1);
  assert.equal(r0.segments.some((s) => s.precise), false);

  // 임계 미달 trip_fuel_l 은 정밀row 로 보지 않고, fuel_l 이 있으면 기존 폴백 행으로 쓴다
  const tinyFuel = computeTripFuelEfficiency([
    tscan('2026-12-29 10:00', 1000, 40, { tx_id: 'x1', trip_fuel_l: 0.049 }),
    tscan('2026-12-29 11:00', 1030, 38, { tx_id: 'x2', trip_fuel_l: 0.04 }) // 둘 다 폴백 → 30km / 2L = 15
  ]);
  assert.equal(tinyFuel.segmentCount, 1);
  assert.equal(tinyFuel.segments[0].precise, undefined);
  assert.equal(tinyFuel.segments[0].distanceKm, 30);
  assert.equal(tinyFuel.segments[0].kmPerL, 15);

  // trip_km 0.9 km 는 정밀 아님 (trip_fuel_l 0.05) — fuel_l 없으면 무효 행
  const tinyKm = computeTripFuelEfficiency([
    tscan('2026-12-29 10:00', 0.9, null, { tx_id: 'y1', trip_fuel_l: 0.05, fuel_l: null })
  ]);
  assert.equal(tinyKm.rowCount, 0);
  assert.equal(tinyKm.invalidCount, 1);
});

test('V24-14. 시트 행(raw_json 에만 trip_km·trip_fuel_l) · UTC ISO 시각 · 정밀+폴백 혼합 가중 평균', () => {
  const rows = [
    { tx_id: 's1', scanned_at: '2026-12-29T01:00:00Z', timestamp: '2026-12-29T01:00:00Z', source: 'nbt_most2_trip',
      odometer_km: null, fuel_l: '', raw_json: JSON.stringify({ trip_km: 28, trip_fuel_l: 1.98 }) }, // 10:00 KST 28/1.98=14.14→14.1
    { tx_id: 's2', scanned_at: '2026-12-29T02:00:00Z', timestamp: '2026-12-29T02:00:00Z', source: 'nbt_most2_trip',
      odometer_km: null, fuel_l: 50, trip_km: 40, raw_json: JSON.stringify({ trip_km: 40, fuel_l: 50 }) } // 폴백 기준점
  ];
  const res = computeTripFuelEfficiency(rows);
  assert.equal(res.segmentCount, 1);
  assert.equal(res.segments[0].precise, true);
  assert.equal(res.segments[0].ts, '2026-12-29 10:00');
  assert.equal(res.segments[0].kmPerL, 14.1);
  assert.equal(res.rowCount, 2);

  // 정밀 1구간 + 폴백 1구간 혼합
  const mixed = [
    tscan('2026-12-29 08:00', 20, 35, { tx_id: 'm1', trip_fuel_l: 1.5 }), // 20/1.5=13.3 (정밀)
    tscan('2026-12-29 09:00', 20, 35, { tx_id: 'm2' }),                  // 기준점 (Δ0)
    tscan('2026-12-29 10:00', 120, 30, { tx_id: 'm3' })                  // +100km / -5L = 20.0 (폴백)
  ];
  const rm = computeTripFuelEfficiency(mixed);
  assert.equal(rm.segmentCount, 2);
  assert.equal(rm.segments[0].precise, true);
  assert.equal(rm.segments[0].kmPerL, 13.3);
  assert.equal(rm.segments[1].precise, undefined);
  assert.equal(rm.segments[1].kmPerL, 20);
  assert.equal(rm.totalDistanceKm, 120);
  assert.equal(rm.totalFuelL, 6.5);
  approx(rm.weightedAvgKmPerL, 120 / 6.5);
});

test('V24-15. 정밀 트립에 탱크 fuel_l 이 없으면 다음 폴백 행은 기준만 갱신(reason=fuel) · 정밀 이상치는 anomaly', () => {
  const rows = [
    tscan('2026-12-29 08:00', 15, null, { tx_id: 'q1', trip_fuel_l: 1.0 }),           // 15 km/L 정밀, 탱크 잔량 없음
    tscan('2026-12-29 09:00', 115, 40, { tx_id: 'q2' }),                              // 탱크 잔량만 있음 → 기준 갱신
    tscan('2026-12-29 10:00', 215, 35, { tx_id: 'q3' })                               // 100km / 5L = 20
  ];
  const res = computeTripFuelEfficiency(rows);
  assert.equal(res.segments.length, 2);
  assert.equal(res.segments[0].precise, true);
  assert.equal(res.segments[0].kmPerL, 15);
  assert.equal(res.skipped.reset.length, 1);
  assert.equal(res.skipped.reset[0].reason, 'fuel');
  assert.equal(res.skipped.reset[0].key, 'q2');
  assert.equal(res.segments[1].precise, undefined);
  assert.equal(res.segments[1].kmPerL, 20);

  // 정밀 이상치: 100km / 1L = 100 km/L (> maxKmPerL 40) → anomaly(precise) 제외, 새 기준점
  const anom = computeTripFuelEfficiency([
    tscan('2026-12-29 10:00', 100, null, { tx_id: 'z1', trip_fuel_l: 1.0 }),
    tscan('2026-12-29 11:00', 30, null, { tx_id: 'z2', trip_fuel_l: 2.0 }) // 15 km/L
  ]);
  assert.equal(anom.segments.length, 1);
  assert.equal(anom.skipped.anomaly.length, 1);
  assert.equal(anom.skipped.anomaly[0].precise, true);
  assert.equal(anom.segments[0].kmPerL, 15);
});
