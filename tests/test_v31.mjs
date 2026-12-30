/**
 * F11 차계부 v31 단위 테스트 — F11QR v2 bit 21 (음수 포함 8HP 클러치 적응값) · 예약 마스크 0xFFC00000 · R4 적응값 표시
 *
 * 실행: `node --test tests/test_v31.mjs` (또는 `npm test`)
 *  - Vector C 공식 테스트 벡터: hex 44B · QR 72자 decode/encode byte-exact
 *  - 10 × ZigZag svarint (scale 1): mbar A→E -1000..+1000, ms A→E -200..+200
 *  - 생략 규칙: 하나라도 유효+범위 밖 없음 → bit21=1(없는 칸 0), 전부 없음/범위 밖 하나 → bit21=0 (clamp 금지)
 *  - 디코더 범위 초과 거부 · 예약 비트 bit22..31 거부 (마스크 0xFFC00000) · bit16 클러치 블록 무변경
 *  - 부록 A-2 벡터·CROSS_QR·v1 하위호환 100% 무변경 · 73열 계약 유지(raw_json 보존)
 *  - R4 진단 스냅샷 `8HP 적응값 (mbar / ms)` 표시(값 있을 때만) · 버전 범프 v31
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as q from '../js/qr-codec.js';
import { formatNumber, formatKstTimestamp_ } from '../js/calc.js';
import { r4ExtToObdCols } from '../js/qr-codec.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const INDEX_HTML = read('index.html');
const APP_JS = read('js/app.js');
const SW_JS = read('sw.js');
const CSS = read('css/app.css');
const PKG = JSON.parse(read('package.json'));
const README = read('README.md');
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const v2Vectors = JSON.parse(read('tests/f11qr_v2_vectors.json'));
const vectorsDoc = JSON.parse(read('tests/qr_vectors.json'));

function throwsCode(fn, code) {
  let caught = null;
  try { fn(); } catch (e) { caught = e; }
  assert.ok(caught, `expected throw (${code}) but returned normally`);
  assert.equal(caught.code, code, `expected code ${code}, got ${caught.code || caught.name}: ${caught.message}`);
  return caught;
}

const hexToU8 = (hex) => Uint8Array.from(Buffer.from(hex, 'hex'));
const u8ToHex = (bytes) => Buffer.from(bytes).toString('hex');

/* -------------------------------------------------------------------------- */
/* Vector C 공식 테스트 벡터 (코덱스 NEXT6 R5)                                    */
/* -------------------------------------------------------------------------- */
const VECTOR_C_HEX = '463102006e2935010001010001ea0f010a0508000000000000002000ab035a001780030f1c00012a8c17d998';
const VECTOR_C_QR = 'F11:2:E*8HB0V-DOV6100V50+A0G+10C1N01000000000224*RL0HBV/2IH0DO3S60/VH*MR';
const VECTOR_C_MBAR = [-214, 45, 0, -12, 192];
const VECTOR_C_MS = [-8, 14, 0, -1, 21];

function vectorCTripInput() {
  const t = { tx_id: 'nbt_boot_2026_1', samples: 10, trip_km: 5, trip_min: 8 };
  ['a', 'b', 'c', 'd', 'e'].forEach((ch, i) => {
    t[`clutch_${ch}_adapt_mbar`] = VECTOR_C_MBAR[i];
    t[`clutch_${ch}_adapt_ms`] = VECTOR_C_MS[i];
  });
  return t;
}

/* -------------------------------------------------------------------------- */
/* 1. Vector C decode / encode byte-exact                                       */
/* -------------------------------------------------------------------------- */
test('V31-1. Vector C 디코드 (hex 44B·QR 72자) — ext_bitmap 0x00200000 · mbar/ms A→E 값·개별 키·배열·raw_json 보존', () => {
  for (const input of [hexToU8(VECTOR_C_HEX), VECTOR_C_QR]) {
    const page = q.decodeF11QrPage(input);
    assert.equal(page.version, 2);
    assert.equal(page.frameBytes, 44, '프레임 44B');
    assert.equal(page.batchId, 20261230);
    assert.equal(page.pageIndex, 0);
    assert.equal(page.pageCount, 1);
    assert.equal(page.tripCount, 1);
    assert.equal(page.base45Chars, 72 - 'F11:2:'.length, 'QR 72자');
    const t = page.trips[0];
    assert.equal(t.tx_id, 'nbt_boot_2026_1');
    assert.equal(t.samples, 10);
    assert.equal(t.trip_km, 5);
    assert.equal(t.trip_min, 8);
    assert.equal(t.qr_version, 2);
    assert.deepEqual(t.clutch_adapt_mbar, VECTOR_C_MBAR);
    assert.deepEqual(t.clutch_adapt_ms, VECTOR_C_MS);
    ['a', 'b', 'c', 'd', 'e'].forEach((ch, i) => {
      assert.equal(t[`clutch_${ch}_adapt_mbar`], VECTOR_C_MBAR[i], `clutch_${ch}_adapt_mbar`);
      assert.equal(t[`clutch_${ch}_adapt_ms`], VECTOR_C_MS[i], `clutch_${ch}_adapt_ms`);
    });
    // 기존 bit16 클러치·다른 R4 확장 필드는 결측 그대로
    assert.equal(t.clutch_fill_mbar, null);
    assert.equal(t.clutch_fast_ms, null);
    assert.equal(t.inj_c1_mg, null);
    assert.equal(t.trip_fuel_l, null);
    assert.equal(t.odometer_km, null);
    // raw_json 에 적응값 10키가 보존된다 (73열 시트 무해)
    const raw = JSON.parse(t.raw_json);
    assert.equal(raw.clutch_a_adapt_mbar, -214);
    assert.equal(raw.clutch_e_adapt_mbar, 192);
    assert.equal(raw.clutch_a_adapt_ms, -8);
    assert.equal(raw.clutch_e_adapt_ms, 21);
    assert.equal('trip_fuel_l' in raw, false);
  }
  // ext_bitmap 위치·값 확인: 헤더 12B + tx_type 1 + pid 2 + tail 1 + samples/km/min 3 + flags 1 + bitmap 4 = offset 24
  const bytes = hexToU8(VECTOR_C_HEX);
  const extBitmap = (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16) | (bytes[27] << 24)) >>> 0;
  assert.equal(extBitmap, 0x00200000, 'ext_bitmap = bit21');
});

test('V31-2. Vector C 인코드 byte-exact — 개별 키 입력·배열 입력 모두 같은 hex 44B·QR 72자', () => {
  const opts = { version: 2, batchId: 20261230, pageIndex: 0, pageCount: 1 };
  const frame = q.encodeF11QrPage([vectorCTripInput()], opts);
  assert.equal(frame.length, 44);
  assert.equal(u8ToHex(frame), VECTOR_C_HEX, 'hex byte-exact');
  assert.equal(q.buildF11QrText(frame, 2), VECTOR_C_QR, 'QR byte-exact');

  // 배열(clutch_adapt_mbar / clutch_adapt_ms)만으로도 같은 바이트
  const arrTrip = {
    tx_id: 'nbt_boot_2026_1', samples: 10, trip_km: 5, trip_min: 8,
    clutch_adapt_mbar: [...VECTOR_C_MBAR], clutch_adapt_ms: [...VECTOR_C_MS]
  };
  const frame2 = q.encodeF11QrPage([arrTrip], opts);
  assert.equal(u8ToHex(frame2), VECTOR_C_HEX, '배열 입력도 hex byte-exact');

  // 디코딩된 trip 을 그대로 다시 인코딩해도 같은 바이트 (roundtrip)
  const decoded = q.decodeF11QrPage(VECTOR_C_QR).trips[0];
  const frame3 = q.encodeF11QrPage([decoded], opts);
  assert.equal(u8ToHex(frame3), VECTOR_C_HEX, '디코드→재인코드 byte-exact');
});

/* -------------------------------------------------------------------------- */
/* 2. 예약 비트 마스크 0xFFC00000                                               */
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
const svarints = (arr) => arr.flatMap((v) => [...q.encodeSvarint(v)]);

test('V31-3. 예약 비트 마스크 0xFFC00000 — bit22 거부 · bit31 거부 · bit21 은 사용 비트로 디코드', () => {
  assert.equal(q.F11QR_EXT_RESERVED_MASK, 0xFFC00000);
  assert.equal(q.F11QR_EXT_ADAPT_BIT, 21);
  assert.equal(q.F11QR_EXT_RESERVED_MASK & (1 << 21), 0, 'bit21 은 사용 비트');
  assert.equal(q.F11QR_EXT_RESERVED_MASK & (1 << 20), 0, 'bit20 은 사용 비트');
  assert.equal(q.F11QR_EXT_RESERVED_MASK & (1 << 22), 1 << 22, 'bit22 부터 예약');
  throwsCode(() => decRaw(recBase(1 << 22)), 'RESERVED_EXT_BITMAP');
  throwsCode(() => decRaw(recBase(1 << 31)), 'RESERVED_EXT_BITMAP');
  throwsCode(() => decRaw(recBase((1 << 21) | (1 << 22), [...svarints([...VECTOR_C_MBAR, ...VECTOR_C_MS])])), 'RESERVED_EXT_BITMAP');
  // bit21 만 켠 최소 레코드도 정상 디코드
  const t = decRaw(recBase(1 << 21, [...svarints([...VECTOR_C_MBAR, ...VECTOR_C_MS])])).trips[0];
  assert.deepEqual(t.clutch_adapt_mbar, VECTOR_C_MBAR);
  assert.deepEqual(t.clutch_adapt_ms, VECTOR_C_MS);
});

/* -------------------------------------------------------------------------- */
/* 3. 디코더 범위 검증                                                          */
/* -------------------------------------------------------------------------- */
test('V31-4. 디코더 범위 검증 — mbar -1000..+1000 · ms -200..+200, 초과 거부 · 경계 허용 · 블록 잘림 거부', () => {
  const rt = (mbar, ms) => decRaw(recBase(1 << 21, [...svarints([...mbar, ...ms])])).trips[0];
  // 경계값 허용
  const lo = rt([-1000, 1000, 0, -1000, 1000], [-200, 200, 0, -200, 200]);
  assert.deepEqual(lo.clutch_adapt_mbar, [-1000, 1000, 0, -1000, 1000]);
  assert.deepEqual(lo.clutch_adapt_ms, [-200, 200, 0, -200, 200]);
  // mbar 범위 초과 (A~E 각 위치)
  for (let i = 0; i < 5; i++) {
    const bad = [0, 0, 0, 0, 0]; bad[i] = 1001;
    throwsCode(() => rt(bad, [0, 0, 0, 0, 0]), 'OUT_OF_RANGE');
    const bad2 = [0, 0, 0, 0, 0]; bad2[i] = -1001;
    throwsCode(() => rt(bad2, [0, 0, 0, 0, 0]), 'OUT_OF_RANGE');
  }
  // ms 범위 초과
  for (let i = 0; i < 5; i++) {
    const bad = [0, 0, 0, 0, 0]; bad[i] = 201;
    throwsCode(() => rt([0, 0, 0, 0, 0], bad), 'OUT_OF_RANGE');
    const bad2 = [0, 0, 0, 0, 0]; bad2[i] = -201;
    throwsCode(() => rt([0, 0, 0, 0, 0], bad2), 'OUT_OF_RANGE');
  }
  // 블록이 짧으면 거부 (10개 중 9개만)
  const shortBytes = [...svarints([...VECTOR_C_MBAR, ...VECTOR_C_MS])].slice(0, -1);
  throwsCode(() => decRaw(recBase(1 << 21, shortBytes)), 'BAD_VARINT');
});

/* -------------------------------------------------------------------------- */
/* 4. 인코더 생략 규칙 (clamp 금지)                                               */
/* -------------------------------------------------------------------------- */
function roundTripExt(extra) {
  const frame = q.encodeF11QrPage([{ tx_id: 'nbt_boot_9_1', samples: 5, trip_km: 0, trip_min: 0, ...extra }], { version: 2, batchId: 9 });
  const hex = u8ToHex(frame);
  // ext_bitmap 은 레코드 끝쪽(CRC 앞) — 파서로 정확히 읽기 위해 decode 결과의 적응값 유무를 함께 본다
  return { frame, hex, trip: q.decodeF11QrPage(frame).trips[0] };
}

test('V31-5. 인코더 생략 규칙 — 전부 없으면 bit21=0 · 범위 밖 키 하나라도 있으면 bit21=0(throw·clamp 금지) · 없는 칸은 0', () => {
  // (a) 전부 없음 → bit21=0, 적응값 null
  const none = roundTripExt({});
  assert.equal(none.trip.clutch_adapt_mbar, null);
  assert.equal(none.trip.clutch_adapt_ms, null);
  assert.equal(none.trip.clutch_a_adapt_mbar, null);
  assert.equal(none.hex.includes('00200000'), false, 'bit21 미설정');

  // (b) 하나라도 유효 → bit21=1, 나머지 칸 0
  const one = roundTripExt({ clutch_c_adapt_mbar: 77 });
  assert.deepEqual(one.trip.clutch_adapt_mbar, [0, 0, 77, 0, 0], '없는 칸 0');
  assert.deepEqual(one.trip.clutch_adapt_ms, [0, 0, 0, 0, 0]);
  assert.equal(one.trip.clutch_c_adapt_mbar, 77);
  assert.equal(one.trip.clutch_a_adapt_mbar, 0);
  assert.ok(one.hex.includes('00200000'), 'ext_bitmap bit21 LE=00 00 20 00');

  // (c) 경계값 ±1000 / ±200 은 유효 (bit21=1)
  const edge = roundTripExt({
    clutch_a_adapt_mbar: -1000, clutch_b_adapt_mbar: 1000, clutch_c_adapt_ms: -200, clutch_d_adapt_ms: 200
  });
  assert.equal(edge.trip.clutch_a_adapt_mbar, -1000);
  assert.equal(edge.trip.clutch_b_adapt_mbar, 1000);
  assert.equal(edge.trip.clutch_c_adapt_ms, -200);
  assert.equal(edge.trip.clutch_d_adapt_ms, 200);

  // (d) 범위 밖 키가 하나라도 있으면 — throw 없이 clamp 없이 블록 전체 생략(bit21=0)
  for (const bad of [
    { clutch_a_adapt_mbar: 1001 },
    { clutch_a_adapt_mbar: -1001 },
    { clutch_e_adapt_mbar: 1001, clutch_a_adapt_mbar: -214 },
    { clutch_a_adapt_ms: 201 },
    { clutch_e_adapt_ms: -201, clutch_b_adapt_mbar: 45 }
  ]) {
    const r = roundTripExt(bad);
    assert.equal(r.trip.clutch_adapt_mbar, null, `범위 밖 → bit21=0: ${JSON.stringify(bad)}`);
    assert.equal(r.trip.clutch_adapt_ms, null);
    assert.equal(r.hex.includes('00200000'), false, `bit21 미설정: ${JSON.stringify(bad)}`);
    // clamp 금지: 범위 밖 값이 1000/200 으로 잘려 실리지 않는다
    assert.equal(r.trip.clutch_a_adapt_mbar, null);
  }
  // 배열 입력도 같은 규칙
  const arrBad = roundTripExt({ clutch_adapt_mbar: [0, 0, 0, 0, 1500], clutch_adapt_ms: [1, 2, 3, 4, 5] });
  assert.equal(arrBad.trip.clutch_adapt_mbar, null);
  const arrOk = roundTripExt({ clutch_adapt_mbar: [1, 2, 3, 4, 5] });
  assert.deepEqual(arrOk.trip.clutch_adapt_mbar, [1, 2, 3, 4, 5]);
  // 숫자가 아닌 값은 기존 코덱 규칙대로 BAD_FIELD_TYPE
  throwsCode(() => q.encodeTripRecord({ tx_id: 'nbt_boot_9_1', samples: 5, trip_km: 0, trip_min: 0, clutch_a_adapt_mbar: 'abc' }, 2), 'BAD_FIELD_TYPE');
});

/* -------------------------------------------------------------------------- */
/* 5. 기존 bit16 클러치 블록 무변경 · 직렬화 순서                                 */
/* -------------------------------------------------------------------------- */
test('V31-6. bit16(양수 0..20000 / 0..5000, uvarint) 무변경 — 같은 바이트 · bit16 뒤에 bit21 순서', () => {
  const fill = [120, 95, 140, 80, 110];
  const fast = [24, 18, 32, 16, 22];
  // bit16 단독: ext_bitmap=bit16, 블록은 uvarint 5 + 5 (v30 과 동일)
  const t16 = q.decodeF11QrPage(q.buildF11QrText(q.encodeF11QrPage([{
    tx_id: 'nbt_boot_12_3', samples: 10, trip_km: 5, trip_min: 8, clutch_fill_mbar: fill, clutch_fast_ms: fast
  }], { version: 2, batchId: 123 }), 2)).trips[0];
  assert.deepEqual(t16.clutch_fill_mbar, fill);
  assert.deepEqual(t16.clutch_fast_ms, fast);
  assert.equal(t16.clutch_adapt_mbar, null, 'bit21 은 꺼짐');
  const expectedBit16 = [...fill, ...fast].map((v) => u8ToHex(q.encodeUvarint(v))).join('');
  const frame16 = q.encodeF11QrPage([{
    tx_id: 'nbt_boot_12_3', samples: 10, trip_km: 5, trip_min: 8, clutch_fill_mbar: fill, clutch_fast_ms: fast
  }], { version: 2, batchId: 123 });
  assert.ok(u8ToHex(frame16).includes('00000100' + expectedBit16), `bit16 블록 바이트: ${u8ToHex(frame16)}`);

  // bit16 + bit21 동시: bit16 블록 바이트는 그대로, 그 뒤에 bit21 10×svarint
  const both = q.encodeF11QrPage([{
    tx_id: 'nbt_boot_12_3', samples: 10, trip_km: 5, trip_min: 8,
    clutch_fill_mbar: fill, clutch_fast_ms: fast,
    clutch_adapt_mbar: [...VECTOR_C_MBAR], clutch_adapt_ms: [...VECTOR_C_MS]
  }], { version: 2, batchId: 123 });
  const adaptHex = svarints([...VECTOR_C_MBAR, ...VECTOR_C_MS]).map((b) => b.toString(16).padStart(2, '0')).join('');
  assert.ok(u8ToHex(both).includes('00002100' + expectedBit16 + adaptHex), `bit16 → bit21 순서: ${u8ToHex(both)}`);
  const tb = q.decodeF11QrPage(both).trips[0];
  assert.deepEqual(tb.clutch_fill_mbar, fill);
  assert.deepEqual(tb.clutch_fast_ms, fast);
  assert.deepEqual(tb.clutch_adapt_mbar, VECTOR_C_MBAR);
  assert.deepEqual(tb.clutch_adapt_ms, VECTOR_C_MS);
  // bit16 범위 계약 그대로 (음수·상한 초과 거부)
  throwsCode(() => q.encodeTripRecord({ tx_id: 'nbt_boot_12_3', samples: 1, trip_km: 0, trip_min: 0, clutch_a_fill_mbar: -1 }, 2), 'OUT_OF_RANGE');
  throwsCode(() => q.encodeTripRecord({ tx_id: 'nbt_boot_12_3', samples: 1, trip_km: 0, trip_min: 0, clutch_a_fast_ms: 5001 }, 2), 'OUT_OF_RANGE');
});

/* -------------------------------------------------------------------------- */
/* 6. 하위호환 — 부록 A-2 벡터 · CROSS_QR · v1 100% 무변경                        */
/* -------------------------------------------------------------------------- */
test('V31-7. 하위호환 — 부록 A-2 v2 벡터 4종·v1 벡터·CROSS_QR 무변경 디코드 (적응값 키는 null, raw_json 무변경)', () => {
  assert.equal(v2Vectors.length, 5);
  const R4_EXT_KEY_RE = /^(qr_version|inj_.*|oil_level_mm|max_fuel_temp_c|rail_max_dev_bar|boost_max_dev_bar|idle_maf_kgh|ibs_.*|batt_temp_c|alt_max_a|egr_pct|clutch_.*|vtg_.*)$/;
  for (const vec of v2Vectors) {
    const page = q.decodeF11QrPage(vec.qr);
    const exp = vec.expected;
    assert.equal(page.version, exp.version, vec.name);
    assert.equal(page.batchId, exp.batch_id, vec.name);
    for (let i = 0; i < exp.trips.length; i++) {
      const got = page.trips[i];
      for (const [k, ev] of Object.entries(exp.trips[i])) {
        if (exp.version === 1 && R4_EXT_KEY_RE.test(k)) continue; // v1 은 기존 키 구성 그대로
        assert.deepEqual(got[k], ev, `${vec.name} trip[${i}].${k}`);
      }
      if (exp.version === 2) {
        assert.equal(got.clutch_adapt_mbar, null, `${vec.name} 적응값 없음`);
        assert.equal(got.clutch_adapt_ms, null);
        assert.equal(got.clutch_a_adapt_mbar, null);
        assert.equal(/adapt/.test(got.raw_json), false, `${vec.name} raw_json 에 adapt 키 없음`);
      }
    }
  }
  // v1 공개 벡터 — decoded_trip 완전 일치 (v1 은 적응값 키 자체가 없다)
  for (const vec of vectorsDoc.vectors) {
    const got = q.decodeF11QrPage(vec.qr_text).trips[0];
    assert.deepEqual(got, vec.decoded_trip, `${vec.id} decoded_trip`);
    assert.equal('clutch_adapt_mbar' in got, false);
  }
  // CROSS_QR (v24 교차 벡터) — 같은 QR 로 되돌린다
  const CROSS_QR = 'F11:2:E*8HB0XOF000100HB0J80-50000000000000000100LUFZN2000000000+20O13L0N460PD2Q*AKWJTF1*L0AQ9 1';
  const cross = q.decodeF11QrPage(CROSS_QR);
  assert.equal(cross.batchId, 123);
  assert.equal(cross.trips[1].trip_fuel_l, 4.25);
  assert.equal(cross.trips[1].clutch_adapt_mbar, null);
  const reCross = q.buildF11QrText(q.encodeF11QrPage([
    { tx_id: 'nbt_boot_123_1', samples: 10, trip_km: 0, trip_min: 0 },
    {
      tx_id: 'nbt_boot_124_2', samples: 20, trip_km: 0, trip_min: 0,
      idle_maf_kgh: 56.6, dtc_codes: '12-123456-0F', odometer_km: 180123, trip_fuel_l: 4.25
    }
  ], { version: 2, batchId: 123 }), 2);
  assert.equal(reCross, CROSS_QR);
});

/* -------------------------------------------------------------------------- */
/* 7. 73열 계약 유지 — 적응값은 raw_json 안에만, payload 컬럼 신설 없음            */
/* -------------------------------------------------------------------------- */
test('V31-8. 73열 계약 유지 — buildObdPayloadFromTrip 은 적응값 컬럼을 만들지 않고 raw_json 에만 보존', () => {
  assert.equal(q.OBD_COLUMNS.length, 73);
  assert.equal(q.OBD_COLUMNS.some((c) => /_adapt_/.test(c)), false, 'OBD_COLUMNS 에 adapt 컬럼 없음');
  const trip = q.decodeF11QrPage(VECTOR_C_QR).trips[0];
  const payload = q.buildObdPayloadFromTrip(trip);
  assert.equal(payload.qr_version, 2);
  assert.equal(Object.keys(payload).some((k) => /_adapt_/.test(k)), false, 'payload 최상위에 adapt 키 없음');
  for (const k of Object.keys(q.r4ExtToObdCols(trip))) assert.ok(q.OBD_COLUMNS.includes(k), `R4 컬럼 ${k} 는 OBD_COLUMNS 소속`);
  const raw = JSON.parse(payload.raw_json);
  assert.equal(raw.clutch_a_adapt_mbar, -214);
  assert.equal(raw.clutch_e_adapt_mbar, 192);
  assert.equal(raw.clutch_a_adapt_ms, -8);
  assert.equal(raw.clutch_e_adapt_ms, 21);
  // 컬럼 수·순서 불변 (마지막 trip_fuel_l, 그 앞 vtg_wear)
  assert.equal(q.OBD_COLUMNS[72], 'trip_fuel_l');
  assert.equal(q.OBD_COLUMNS[71], 'vtg_wear');
});

/* -------------------------------------------------------------------------- */
/* 8. R4 진단 스냅샷 — `8HP 적응값 (mbar / ms)` 표시                              */
/* -------------------------------------------------------------------------- */
function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `app.js 에서 function ${name} 을 찾지 못했다`);
  const end = src.indexOf('\n}', start);
  assert.ok(end > start, `function ${name} 의 끝을 찾지 못했다`);
  return src.slice(start, end + 2);
}

function createR4Harness() {
  const els = {
    r4SnapshotBody: { innerHTML: '' },
    r4SnapshotSub: { textContent: '대기 중' }
  };
  const sandbox = {
    console,
    $: (id) => {
      if (id === 'r4MoreToggle') {
        if (!els.r4SnapshotBody.innerHTML.includes('id="r4MoreToggle"')) return null;
        return { addEventListener: () => {} };
      }
      return els[id] || null;
    },
    state: { obdScans: [], qrTrips: [], r4AuxExpanded: false },
    formatNumber,
    formatKstTimestamp_,
    r4ExtToObdCols
  };
  vm.createContext(sandbox);
  const code = [
    extractFn(APP_JS, 'esc'),
    extractFn(APP_JS, 'hasVal_'),
    extractFn(APP_JS, 'injClass_'),
    extractFn(APP_JS, 'fmtTripFuelL_'),
    extractFn(APP_JS, 'scanRawObj_'),
    extractFn(APP_JS, 'r4HasFields_'),
    extractFn(APP_JS, 'clutchAdaptVal_'),
    extractFn(APP_JS, 'clutchAdaptText_'),
    extractFn(APP_JS, 'mergeScanRawFallback_'),
    extractFn(APP_JS, 'hasR4Data_'),
    extractFn(APP_JS, 'pickLatestR4Record_'),
    extractFn(APP_JS, 'r4DiagSpec_'),
    extractFn(APP_JS, 'r4DefaultShownKeys_'),
    extractFn(APP_JS, 'r4IsMetaKey_'),
    extractFn(APP_JS, 'r4DiagCanonicalKey_'),
    extractFn(APP_JS, 'r4DiagOrder_'),
    extractFn(APP_JS, 'r4FlattenDiag_'),
    extractFn(APP_JS, 'r4DiagValueText_'),
    extractFn(APP_JS, 'r4DiagRows_'),
    extractFn(APP_JS, 'moreToggleHtml_'),
    extractFn(APP_JS, 'renderR4SnapshotCard_'),
    'globalThis.__api = { r4DiagRows_, r4FlattenDiag_, renderR4SnapshotCard_, pickLatestR4Record_, r4HasFields_, clutchAdaptVal_, clutchAdaptText_, getState: () => state };'
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v31-r4]' });
  return { els, api: sandbox.__api, state: sandbox.state };
}

function adaptTableHtml(html) {
  const start = html.indexOf('r4-clutch-adapt');
  if (start < 0) return '';
  const end = html.indexOf('</div>', start);
  return html.slice(start, end);
}

function adaptRowCells(tableHtml, letter) {
  const re = new RegExp(`<td>Clutch ${letter}</td>\\s*<td>([^<]*)</td>\\s*<td>([^<]*)</td>`);
  const m = re.exec(tableHtml);
  return m ? [m[1], m[2]] : null;
}

test('V31-9. R4 스냅샷 — bit21 적응값 있으면 `8HP 적응값 (mbar / ms)` 표 (Clutch A~E × mbar / ms, 음수 포함·0 유지)', () => {
  const trip = q.decodeF11QrPage(VECTOR_C_QR).trips[0];
  const h = createR4Harness();
  // (a) QR 회수함 경로 — payload 전체(배열·개별 키)가 그대로 들어온다
  h.state.qrTrips = [{ tx_id: trip.tx_id, received_at: '2026-12-30T12:00:00Z', payload: trip }];
  h.api.renderR4SnapshotCard_();
  const html = h.els.r4SnapshotBody.innerHTML;
  assert.ok(html.includes('r4-clutch-adapt'), '적응값 표 렌더');
  const tbl = adaptTableHtml(html);
  assert.ok(tbl.includes('8HP 적응값 (mbar / ms)'), '표 제목 정확히');
  assert.deepEqual(adaptRowCells(tbl, 'A'), ['-214', '-8']);
  assert.deepEqual(adaptRowCells(tbl, 'B'), ['45', '14']);
  assert.deepEqual(adaptRowCells(tbl, 'C'), ['0', '0']);
  assert.deepEqual(adaptRowCells(tbl, 'D'), ['-12', '-1']);
  assert.deepEqual(adaptRowCells(tbl, 'E'), ['192', '21']);
  assert.ok(!EMOJI_RE.test(html), '이모지 0');
  // 적응값만 있는 레코드(기존 클러치 표 없음) → 기존 클러치 표 없이 적응값 표만
  assert.equal(html.includes('>충진압력 (mbar)<'), false, 'bit16 클러치 표 없음');
  // 펼침 진단 목록에 적응값 키·라벨이 중복으로 새지 않는다
  const labels = h.api.r4DiagRows_(h.api.pickLatestR4Record_().rec).map(([l]) => l);
  assert.equal(labels.includes('8HP 적응값 A 압력'), false, '펼침 중복 없음');
  assert.equal(labels.some((l) => /adapt/.test(l)), false, '펼침에 adapt 키 없음');
});

test('V31-10. R4 스냅샷 — 28열 raw_json 행 경로에서도 표시 · 값 없으면 숨김(기존 무변경)', () => {
  const trip = q.decodeF11QrPage(VECTOR_C_QR).trips[0];
  const h = createR4Harness();
  // (b) 로컬 OBD 행(28열 시트처럼 raw_json 안에만 적응값) — buildObdPayloadFromTrip 의 raw_json 사용
  const payload = q.buildObdPayloadFromTrip(trip);
  h.state.obdScans = [{ tx_id: trip.tx_id, scanned_at: trip.scanned_at, raw_json: payload.raw_json }];
  h.api.renderR4SnapshotCard_();
  let tbl = adaptTableHtml(h.els.r4SnapshotBody.innerHTML);
  assert.ok(tbl.includes('8HP 적응값 (mbar / ms)'), 'raw_json 경로에서도 표시');
  assert.deepEqual(adaptRowCells(tbl, 'A'), ['-214', '-8']);
  assert.deepEqual(adaptRowCells(tbl, 'E'), ['192', '21']);

  // (c) 적응값이 없는 v2 레코드 → 표 숨김 (기존 8HP 클러치 표는 그대로)
  const v0 = q.decodeF11QrPage(v2Vectors[0].qr).trips[0];
  const h2 = createR4Harness();
  h2.state.obdScans = [{ tx_id: v0.tx_id, scanned_at: v0.scanned_at, raw_json: JSON.stringify(v0) }];
  h2.api.renderR4SnapshotCard_();
  const html2 = h2.els.r4SnapshotBody.innerHTML;
  assert.equal(html2.includes('r4-clutch-adapt'), false, '적응값 없으면 숨김');
  assert.equal(html2.includes('8HP 적응값'), false);
  assert.ok(html2.includes('8HP 클러치') && html2.includes('Clutch A'), '기존 클러치 표 유지');

  // (d) 적응값 키만 있어도 R4 데이터로 인식
  assert.equal(h.api.r4HasFields_({ clutch_a_adapt_mbar: -5 }), true);
  assert.equal(h.api.r4HasFields_({ clutch_adapt_ms: [1, 2, 3, 4, 5] }), true);
  assert.equal(h.api.r4HasFields_({ tx_id: 'x' }), false);
  // 값 형식: 정수 그대로, 없으면 '-'
  assert.equal(h.api.clutchAdaptText_(-214), '-214');
  assert.equal(h.api.clutchAdaptText_(0), '0');
  assert.equal(h.api.clutchAdaptText_(null), '-');
});

/* -------------------------------------------------------------------------- */
/* 9. 버전 범프 v31 · CSS                                                       */
/* -------------------------------------------------------------------------- */
test('V31-11. v31 버전 범프 일관성 — sw.js · index.html · APP_VERSION · package.json · README (v31 이상, 파일 간 버전 동일) · bit21 계약 유지', () => {
  // v32+: 릴리스마다 버전이 올라가므로 v31 이상인지 + 파일 간 버전이 모두 같은지만 확인한다(현재 버전 고정은 최신 릴리스 테스트가 한다)
  const cache = SW_JS.match(/const CACHE_NAME = 'f11-carlog-v(\d+)';/);
  assert.ok(cache, 'sw.js CACHE_NAME 형식');
  const ver = Number(cache[1]);
  assert.ok(ver >= 31, `버전이 v31 이상이어야 한다: v${ver}`);
  assert.ok(!SW_JS.includes(`f11-carlog-v${ver - 1}`));
  assert.equal((INDEX_HTML.match(new RegExp(`\\?v=${ver}`, 'g')) || []).length, 4, `index.html ?v=${ver} 는 4곳`);
  assert.ok(!INDEX_HTML.includes(`?v=${ver - 1}`));
  assert.ok(APP_JS.includes(`const APP_VERSION = 'v${ver}';`));
  assert.ok(APP_JS.includes(`./sw.js?v=${ver}`));
  assert.ok(!APP_JS.includes(`./sw.js?v=${ver - 1}`));
  assert.equal(PKG.version, `${ver}.0.0`);
  assert.ok(PKG.scripts.test.includes('tests/test_v31.mjs'));
  assert.ok(README.includes('**v31**'));
  assert.ok(README.includes(`**v${ver}**`));
  assert.ok(README.includes('0xFFC00000'));
  assert.ok(CSS.includes('.clutch-adapt-table'));
});

test('V31-12. 무관 영역 무변경 — gas/Code.gs 73열 계약·F11QR_FUEL_TANK_L 70·탱크 67·qr-scanner 계약', () => {
  const qr = read('js/qr-codec.js');
  const cfg = read('js/config.js');
  const scanner = read('js/qr-scanner.js');
  assert.ok(qr.includes('F11QR_FUEL_TANK_L = 70'));
  assert.ok(cfg.includes('tankCapacityL: 67'));
  assert.ok(scanner.includes('pinDeviceId'));
  assert.ok(qr.includes('F11QR_EXT_RESERVED_MASK = 0xFFC00000'));
  assert.ok(qr.includes('F11QR_EXT_ADAPT_BIT = 21'));
  assert.ok(fs.existsSync(path.join(ROOT, 'gas/Code.gs')));
});
