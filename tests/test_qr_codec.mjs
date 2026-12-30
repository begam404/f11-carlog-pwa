/**
 * F11QR v1 (iDrive QR 주행요약 회수) — Node.js ESM 단위 테스트
 *
 * 실행: `node --test tests/test_qr_codec.mjs`  (또는 `npm test`)
 * 구성:
 *   A. Base45 / CRC32 / varint / ZigZag 기본 벡터
 *   B. tests/qr_vectors.json 결정론적 벡터 2건 라운드트립 + V14-M 용량
 *   C. 결측(null) / 0 / 음수 / nbt_boot_+빈 scanned_at / dpf_valid·has_batt_cnt / tx_id 3종
 *   D. gas/Code.gs `normalizeObdPayload_` + 44열 HEADERS · 라이브 28열 계약 검증 (vm 로드)
 *   E. 거부 케이스 (CRC 변조, 버전, frame_flags, reserved, bitmap, flags, tx_type, trailing,
 *      overlong/미종료 varint, tx_id 인젝션 `-bad-id`·`..`·`-1+1`·`=SUM(...)`, 물리 범위)
 *   F. 다중 페이지 배치 + QrTripCollector (역순·중복·누락·배치 전환 병합)
 *   G. api.js 모의 테스트 (UNAUTHORIZED fatal, 네트워크 타임아웃, 빈 ACK/다른 tx_id ACK,
 *      재시도 → UPLOADED/DUPLICATE, 실패·대기 자동 스킵과 includeFailed 재전송)
 *   H. 기존 tests/verify.html 16건 회귀 (tests/verify_cases.js 공유)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as q from '../js/qr-codec.js';
import { QrTripCollector, QrCameraScanner, isBarcodeDetectorSupported, decodeQrFromImageData, buildQrGalleryAttempts, decodeQrFromImageFile, QR_CAMERA_CONSTRAINTS, QR_CAMERA_FALLBACK_CONSTRAINTS, QR_CAMERA_ATTEMPTS, QR_VIDEO_READY_TIMEOUT_MS, prepareVideoElement, isVideoPlayable, describeVideoState, formatVideoDiagnostic, waitForVideoReady, QR_CAMERA_STORAGE_KEY, QR_CAMERA_LABEL_STORAGE_KEY, QR_BLACK_FRAME_CHECK_MS, QR_BLACK_FRAME_MAX_LUMA, QR_BLACK_FRAME_AVG_LUMA, deviceCameraConstraints, isRearCameraLabel, shortCameraLabel, orderCameraCandidates, sampleVideoLuma, isBlackFrameSample, isBlackFrame } from '../js/qr-scanner.js';
import jsQR from '../js/vendor/jsqr.js';
import {
  addOutboxItem,
  listOutbox,
  removeOutboxItem,
  clearAllLocalData,
  upsertQrTrip,
  listQrTrips,
  getQrTrip,
  updateQrTripStatus
} from '../js/storage.js';
import { callGas, flushOutbox, retryOutboxItem, enqueueAction, enqueueMany, mergeOutboxIntoSnapshot } from '../js/api.js';
import { registerVerifyCases } from './verify_cases.js';
import { formatKstTimestamp_, detectMaxOdometer } from '../js/calc.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const vectorsDoc = JSON.parse(fs.readFileSync(path.join(__dirname, 'qr_vectors.json'), 'utf8'));
const v2Vectors = JSON.parse(fs.readFileSync(path.join(__dirname, 'f11qr_v2_vectors.json'), 'utf8'));
const V1 = vectorsDoc.vectors[0];
const V2 = vectorsDoc.vectors[1];

/* -------------------------------------------------------------------------- */
/* Test helpers                                                                */
/* -------------------------------------------------------------------------- */
function throwsCode(fn, code) {
  let caught = null;
  try { fn(); } catch (e) { caught = e; }
  assert.ok(caught, `expected throw (${code}) but returned normally`);
  assert.equal(caught.code, code, `expected code ${code}, got ${caught.code || caught.name}: ${caught.message}`);
  return caught;
}
function u8ToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
function hexToU8(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

const EMPTY_TRIP = {
  tx_id: '', scanned_at: '', source: 'nbt_most2_trip', adapter: 'HU_NBT MOST2 + CDS', odometer_km: null,
  samples: 0, trip_km: 0, trip_min: 0, cold_start: 0, dpf_regen_interrupted: 0, dpf_valid: 0, has_batt_cnt: 0,
  avg_batt_v: null, ambient_temp_c: null, fuel_l: null, fuel_pct: null, range_km: null, battery_soc_pct: null,
  avg_cons_l100: null, battery_v: null, min_batt_v: null, coolant_c: null, oil_c: null, intake_c: null, atf_c: null,
  max_boost_bar: null, last_boost_bar: null, boost_bar: null, start_clt_c: null, warmup_to_75c_s: null,
  max_clt_c: null, max_eoil_c: null, max_atf_c: null, max_egt_c: null, diffp_idle_hpa: null, diffp_load_hpa: null,
  dpf_soot_g: null, dpf_soot: null, dpf_ash_g: null, dpf_dist_since_km: null, dpf_avg_regen_km: null,
  dtc_codes: '', raw_json: '', memo: ''
};
function mkTrip(overrides = {}) {
  const t = { ...EMPTY_TRIP, ...overrides };
  // 결정론적 파생 필드 (설계서 §3)
  const fuelPct = t.fuel_l === null ? null : Math.round(Math.max(0, Math.min(100, (t.fuel_l / 70) * 100)) * 10) / 10;
  const boost = t.max_boost_bar !== null ? t.max_boost_bar : (t.last_boost_bar !== null ? t.last_boost_bar : null);
  const avgBatt = t.has_batt_cnt === 1 ? t.battery_v : null;
  const rawJson = JSON.stringify({
    samples: t.samples,
    trip_km: t.trip_km,
    trip_min: t.trip_min,
    avg_cons_l100: t.avg_cons_l100,
    cold_start: t.cold_start,
    dpf_ash_g: t.dpf_ash_g,
    dpf_since_km: t.dpf_dist_since_km,
    dpf_avg_km: t.dpf_avg_regen_km,
    max_egt_c: t.max_egt_c
  });
  const memo = t.dpf_valid === 1
    ? `trip ${t.trip_km}km ${t.trip_min}m, samples ${t.samples}, ash ${t.dpf_ash_g === null ? '-' : t.dpf_ash_g.toFixed(1)}g, since ${t.dpf_dist_since_km === null ? '-' : t.dpf_dist_since_km}/${t.dpf_avg_regen_km === null ? '-' : t.dpf_avg_regen_km}km`
    : `trip ${t.trip_km}km ${t.trip_min}m, samples ${t.samples}`;
  return { ...t, fuel_pct: fuelPct, avg_batt_v: avgBatt, boost_bar: boost, dpf_soot: t.dpf_soot_g, raw_json: rawJson, memo };
}
function roundtrip(trip, opts = { batchId: 0xABCDEF01 }) {
  const frame = q.encodeF11QrPage([trip], opts);
  const text = q.buildF11QrText(frame);
  const decoded = q.decodeF11QrPage(text);
  return { frame, text, decoded, trip: decoded.trips[0] };
}

/* -------------------------------------------------------------------------- */
/* A. Primitives                                                               */
/* -------------------------------------------------------------------------- */
test('A1. Base45 — RFC 9285 벡터 및 라운드트립', () => {
  assert.equal(q.base45Encode(Uint8Array.from([0x41, 0x42])), 'BB8'); // RFC 9285 Appendix A 예시
  assert.deepEqual(Array.from(q.base45Decode('BB8')), [0x41, 0x42]);
  assert.equal(q.base45Encode(Uint8Array.from([])), '');
  assert.deepEqual(Array.from(q.base45Decode('')), []);
  for (const len of [0, 1, 2, 3, 4, 5, 17, 64, 348]) {
    const bytes = Uint8Array.from({ length: len }, (_, i) => (i * 37 + 11) & 0xFF);
    const enc = q.base45Encode(bytes);
    assert.equal(enc.length, q.base45LengthForBytes(len), `length for ${len}B`);
    assert.deepEqual(Array.from(q.base45Decode(enc)), Array.from(bytes), `roundtrip ${len}B`);
    // Base45 출력은 모두 QR Alphanumeric 문자셋
    assert.match(enc, /^[0-9A-Z $%*+\-./:]*$/);
  }
  // 길이 % 3 === 1, 허용 문자 외, 그룹 오버플로 거부
  throwsCode(() => q.base45Decode('A'), 'BAD_BASE45');
  throwsCode(() => q.base45Decode('abc'), 'BAD_BASE45'); // 소문자 비허용
  throwsCode(() => q.base45Decode('A_A'), 'BAD_BASE45');
  throwsCode(() => q.base45Decode(':::'), 'BAD_BASE45'); // 44+44*45+44*2025 = 91244 > 65535
  throwsCode(() => q.base45Decode('::'), 'BAD_BASE45'); // 44+44*45 = 2024 > 255
});

test('A2. CRC32 — IEEE 0xEDB88320 표준 벡터', () => {
  assert.equal(q.crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
  assert.equal(q.crc32(new Uint8Array(0)), 0x00000000);
  assert.equal(q.crc32(Uint8Array.from({ length: 32 }, () => 0xFF)) >>> 0, q.crc32(Uint8Array.from({ length: 32 }, () => 0xFF)) >>> 0);
});

test('A3. uvarint / svarint — BigInt 정확도, overlong·미종료·상한 초과 거부', () => {
  for (const v of [0, 1, 127, 128, 300, 16383, 16384, 0xFFFFFFFF, Number.MAX_SAFE_INTEGER]) {
    const enc = q.encodeUvarint(v);
    const dec = q.decodeUvarint(enc, 0);
    assert.equal(dec.value, v);
    assert.equal(dec.next, enc.length);
  }
  for (const v of [0, 1, -1, -2, 63, -64, -65, 2147483647, -2147483648]) {
    const enc = q.encodeSvarint(v);
    assert.ok(enc.length <= 5, `svarint ${v} <= 5B`);
    const dec = q.decodeSvarint(enc, 0);
    assert.equal(dec.value, v);
  }
  // ZigZag 공식 확인: -1→1, 1→2, -2→3
  assert.deepEqual(Array.from(q.encodeSvarint(-1)), [0x01]);
  assert.deepEqual(Array.from(q.encodeSvarint(1)), [0x02]);
  assert.deepEqual(Array.from(q.encodeSvarint(-2)), [0x03]);
  // 미종료 varint
  throwsCode(() => q.decodeUvarint(Uint8Array.from([0x80]), 0), 'BAD_VARINT');
  throwsCode(() => q.decodeUvarint(Uint8Array.from([0x80, 0x80]), 0), 'BAD_VARINT');
  // overlong (비정규): [0x81, 0x00] = 1, [0x80, 0x00] = 0
  throwsCode(() => q.decodeUvarint(Uint8Array.from([0x81, 0x00]), 0), 'BAD_VARINT');
  throwsCode(() => q.decodeUvarint(Uint8Array.from([0x80, 0x00]), 0), 'BAD_VARINT');
  throwsCode(() => q.decodeUvarint(Uint8Array.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x01]), 0, 5), 'BAD_VARINT'); // maxBytes 초과
  // 과대 값 (2^63) 거부
  throwsCode(() => q.decodeUvarint(Uint8Array.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]), 0), 'BAD_VARINT');
  throwsCode(() => q.encodeSvarint(2147483648), 'BAD_VARINT');
  throwsCode(() => q.encodeUvarint(-1), 'BAD_VARINT');
});

/* -------------------------------------------------------------------------- */
/* B. Deterministic vectors                                                    */
/* -------------------------------------------------------------------------- */
test('B1. tests/qr_vectors.json — 벡터 2건 원본 trip → QR 문자열/프레임 길이 결정론 일치', () => {
  assert.equal(vectorsDoc.scheme, 'F11QR v1');
  assert.equal(vectorsDoc.vectors.length, 2);
  assert.deepEqual(vectorsDoc.v14m_budget, {
    qr_version: '14-M (73x73)',
    alphanumeric_capacity: 528,
    prefix_chars: 6,
    max_base45_chars: 522,
    max_frame_bytes: 348,
    overhead_bytes: 16,
    max_payload_bytes: 332,
    max_trips_per_page: 16
  });
  for (const v of vectorsDoc.vectors) {
    const frame = q.encodeF11QrPage([v.original_trip], { batchId: v.batch_id, pageIndex: v.page_index, pageCount: v.page_count });
    assert.equal(frame.length, v.frame_bytes, `${v.id} frame_bytes`);
    assert.equal(u8ToHex(frame), v.frame_hex, `${v.id} frame_hex`);
    assert.equal(q.buildF11QrText(frame), v.qr_text, `${v.id} qr_text`);
    assert.equal(v.qr_text.length - 'F11:1:'.length, v.base45_chars, `${v.id} base45_chars`);
    assert.equal(q.encodeTripRecord(v.original_trip).length, v.record_bytes, `${v.id} record_bytes`);
    // QR Alphanumeric 528자 예산 이내
    assert.ok(v.qr_text.length <= q.F11QR_V14M.alphanumericCapacity, `${v.id} fits V14-M alphanumeric capacity`);

    const dec = q.decodeF11QrPage(v.qr_text);
    assert.equal(dec.version, 1);
    assert.equal(dec.frameFlags, 0);
    assert.equal(dec.batchId, v.batch_id);
    assert.equal(dec.pageIndex, 0);
    assert.equal(dec.pageCount, 1);
    assert.equal(dec.tripCount, 1);
    assert.equal(dec.frameBytes, v.frame_bytes);
    assert.equal(dec.payloadBytes, v.payload_bytes);
    assert.equal(dec.base45Chars, v.base45_chars);
    assert.deepEqual(dec.trips[0], v.decoded_trip, `${v.id} decoded_trip`);
    assert.deepEqual(dec.trips[0], v.original_trip, `${v.id} original_trip 무손실`);

    // V14-M 수용 건수 일치
    const cap = q.qrCapacityReport(v.record_bytes);
    assert.equal(cap.alphanumericCapacity, 528);
    assert.equal(cap.maxBase45Chars, 522);
    assert.equal(cap.maxFrameBytes, 348);
    assert.equal(cap.maxPayloadBytes, 332);
    assert.equal(cap.fitsSingleRecord, true);
    assert.equal(cap.tripsPerPage, v.v14m.trips_per_page_for_record);
  }
  // 벡터 1: UTC tx_id → UTC epoch (2026-12-25 08:30:15 UTC = 1798187415) — +9h 변형 금지
  const utcEpoch = q.parseUtcTxStamp('20261225_083015');
  assert.equal(utcEpoch, Date.UTC(2026, 11, 25, 8, 30, 15) / 1000);
  assert.equal(utcEpoch, 1798187415);
  assert.equal(q.epochSecToUtcTxStamp(utcEpoch), '20261225_083015');
  assert.equal(q.epochSecToUtcIsoZ(utcEpoch), '2026-12-25T08:30:15Z');
  assert.equal(q.F11QR_KST_OFFSET_SEC, undefined, 'KST 오프셋 상수 제거 (UTC 계약)');
  // 벡터 1 UTC/ISO-Z 계약 필드
  assert.equal(V1.tx_type, 0);
  assert.equal(V1.tx_epoch_s, utcEpoch);
  assert.equal(V1.scanned_epoch_s, utcEpoch);
  assert.equal(V1.scanned_delta_s, 0);
  assert.equal(V1.original_trip.tx_id, 'nbt_20261225_083015_4123');
  assert.equal(V1.original_trip.scanned_at, '2026-12-25T08:30:15Z');
  assert.equal(V1.decoded_trip.scanned_at, '2026-12-25T08:30:15Z');
  // 벡터 1의 decoded raw_json/memo 결정론
  assert.equal(V1.decoded_trip.raw_json, '{"samples":1840,"trip_km":27,"trip_min":34,"avg_cons_l100":6.8,"cold_start":1,"dpf_ash_g":7.4,"dpf_since_km":186,"dpf_avg_km":412,"max_egt_c":512}');
  assert.equal(V1.decoded_trip.memo, 'trip 27km 34m, samples 1840, ash 7.4g, since 186/412km');
  // 벡터 2: nbt_boot_ + 빈 scanned_at + 음수 + 결측
  assert.equal(V2.decoded_trip.scanned_at, '');
  assert.equal(V2.decoded_trip.memo, 'trip 2km 3m, samples 12');
  assert.equal(V2.decoded_trip.ambient_temp_c, -12.5);
  assert.equal(V2.decoded_trip.diffp_idle_hpa, -3.5);
  assert.equal(V2.decoded_trip.last_boost_bar, -0.15);
  assert.equal(V2.decoded_trip.boost_bar, -0.15);
  assert.equal(V2.decoded_trip.dpf_soot_g, 0); // null 과 0 구분
  assert.equal(V2.decoded_trip.dpf_soot, 0);
  assert.equal(V2.decoded_trip.avg_batt_v, null); // has_batt_cnt=0
  assert.equal(V2.decoded_trip.fuel_pct, 26.4);
  assert.equal(V2.decoded_trip.odometer_km, null);
});

/* -------------------------------------------------------------------------- */
/* C. Edge cases                                                               */
/* -------------------------------------------------------------------------- */
test('C1. 전체 결측(null) — presence bitmap 0, 모든 선택 필드 null 보존', () => {
  const trip = mkTrip({ tx_id: 'nbt_boot_7_9', scanned_at: '' });
  const { frame, trip: out } = roundtrip(trip);
  assert.deepEqual(out, trip);
  assert.equal(out.ambient_temp_c, null);
  assert.equal(out.fuel_l, null);
  assert.equal(out.fuel_pct, null);
  assert.equal(out.boost_bar, null);
  assert.equal(out.avg_batt_v, null);
  assert.equal(out.dpf_soot, null);
  assert.equal(out.raw_json, '{"samples":0,"trip_km":0,"trip_min":0,"avg_cons_l100":null,"cold_start":0,"dpf_ash_g":null,"dpf_since_km":null,"dpf_avg_km":null,"max_egt_c":null}');
  // 레이아웃 확인: nbt_boot_7_9 → [tx_type=1][pid=7][tail=9][samples=0][trip_km=0][trip_min=0][flags=0][bitmap=0 LE x4]
  const payload = frame.subarray(12, frame.length - 4);
  assert.deepEqual(Array.from(payload), [1, 7, 9, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(payload.length, 11);
  assert.equal(frame.length, 12 + 11 + 4);
});

test('C2. 0 값은 결측이 아니다 — oil_c 0, boost 0, dpf_soot 0, ambient 0, fuel_l 0, SOC 0', () => {
  const trip = mkTrip({
    tx_id: 'nbt_20260101_000000_1', scanned_at: '2026-01-01T00:00:00Z',
    oil_c: 0, max_boost_bar: 0, last_boost_bar: -0.15, dpf_soot_g: 0, ambient_temp_c: 0, fuel_l: 0, battery_soc_pct: 0,
    coolant_c: 0, range_km: 0, diffp_load_hpa: 0, warmup_to_75c_s: 0
  });
  const { trip: out } = roundtrip(trip);
  assert.deepEqual(out, trip);
  for (const k of ['oil_c', 'max_boost_bar', 'dpf_soot_g', 'dpf_soot', 'ambient_temp_c', 'fuel_l', 'fuel_pct', 'battery_soc_pct', 'coolant_c', 'range_km', 'diffp_load_hpa', 'warmup_to_75c_s', 'boost_bar']) {
    assert.strictEqual(out[k], 0, `${k} should be 0`);
  }
  assert.equal(out.last_boost_bar, -0.15);
  assert.equal(out.fuel_pct, 0);
  assert.equal(out.dpf_ash_g, null);
});

test('C3. 음수 svarint (외기온 -12.5°C, 차압 -3.5 hPa, 부스트 -0.15 bar, 유온 -5.5°C)', () => {
  const trip = mkTrip({
    tx_id: 'nbt_20261226_000100_88', scanned_at: '2026-12-26T00:01:00Z',
    ambient_temp_c: -12.5, diffp_idle_hpa: -3.5, diffp_load_hpa: -15.5, max_boost_bar: -0.15, last_boost_bar: -0.15,
    oil_c: -5.5, intake_c: -18, coolant_c: -20, max_clt_c: 105, max_eoil_c: 112.5, max_atf_c: 95, max_egt_c: 640,
    start_clt_c: -8, warmup_to_75c_s: 0
  });
  const { trip: out } = roundtrip(trip);
  assert.deepEqual(out, trip);
  assert.equal(out.ambient_temp_c, -12.5);
  assert.equal(out.diffp_idle_hpa, -3.5);
  assert.equal(out.max_boost_bar, -0.15);
  assert.equal(out.boost_bar, -0.15);
});

test('C4. nbt_boot_ + 빈 scanned_at — 결측 보존, timestamp 별칭 미생성, odometer_km null', () => {
  const trip = mkTrip({
    tx_id: 'nbt_boot_4521_123', scanned_at: '',
    samples: 12, trip_km: 2, trip_min: 3, dpf_regen_interrupted: 1, cold_start: 1,
    battery_v: 11.9, has_batt_cnt: 0, fuel_l: 18.5, last_boost_bar: -0.15, dpf_soot_g: 0, ambient_temp_c: -12.5, diffp_idle_hpa: -3.5
  });
  const { trip: out } = roundtrip(trip);
  assert.deepEqual(out, trip);
  assert.equal(out.scanned_at, '');
  assert.equal(out.tx_id, 'nbt_boot_4521_123');

  const payload = q.buildObdPayloadFromTrip(out);
  assert.equal(payload.scanned_at, '');
  assert.equal('timestamp' in payload, false, '빈 scanned_at 이면 timestamp 별칭을 절대 채우지 않는다');
  assert.equal(payload.odometer_km, null);
  assert.equal(payload.dpf_regen_interrupted, 1); // 0/1 보존 (false 강제 변환 금지)
  assert.equal(payload.dpf_valid, 0);
  assert.equal(payload.has_batt_cnt, 0);
  assert.equal(payload.avg_batt_v, null);
  assert.equal(payload.source, 'nbt_most2_trip');
  assert.equal(payload.adapter, 'HU_NBT MOST2 + CDS');
  assert.equal(payload.dtc_codes, '');
  // 라이브 28열 정규화를 거쳐도 scanned_at "" 는 timestamp 로 채워지지 않는다 (진또리 교차검증)
  const gas = loadGasCode();
  const norm = gas.normalizeObdPayload_(payload);
  assert.equal('timestamp' in norm, false);
  assert.equal(norm.scanned_at, '');
  assert.equal(norm.dpf_regen_interrupted, 'TRUE');
  assert.equal('dtc_codes' in norm, true);
  assert.equal(norm.dtc_stored, undefined); // '' 는 isBlankVal_ 이므로 별칭 채움 없음
});

test('C5. dpf_valid 0/1 · has_batt_cnt 0/1 · cold_start · dpf_regen_interrupted 왕복 보존 + memo', () => {
  for (const dpfValid of [0, 1]) {
    for (const hasBatt of [0, 1]) {
      for (const regen of [0, 1]) {
        const coldStart = (dpfValid + hasBatt + regen) % 2;
        const trip = mkTrip({
          tx_id: `nbt_boot_${4500 + dpfValid * 10 + hasBatt}_${100 + regen}`,
          scanned_at: '2026-12-26T07:00:00Z',
          samples: 100, trip_km: 5, trip_min: 8, cold_start: coldStart,
          dpf_valid: dpfValid, has_batt_cnt: hasBatt, dpf_regen_interrupted: regen,
          battery_v: 12.31, avg_batt_v: hasBatt === 1 ? 12.31 : null,
          dpf_ash_g: dpfValid === 1 ? 9.8 : null, dpf_dist_since_km: dpfValid === 1 ? 120 : null, dpf_avg_regen_km: dpfValid === 1 ? 400 : null
        });
        const { trip: out } = roundtrip(trip);
        assert.equal(out.cold_start, coldStart);
        assert.equal(out.tx_id, trip.tx_id);
        assert.equal(out.dpf_valid, dpfValid);
        assert.equal(out.has_batt_cnt, hasBatt);
        assert.equal(out.dpf_regen_interrupted, regen);
        if (dpfValid === 1) {
          assert.equal(out.memo, 'trip 5km 8m, samples 100, ash 9.8g, since 120/400km');
          assert.equal(out.dpf_ash_g, 9.8);
        } else {
          assert.equal(out.memo, 'trip 5km 8m, samples 100');
          assert.equal(out.dpf_ash_g, null);
        }
        assert.equal(out.avg_batt_v, hasBatt === 1 ? 12.31 : null);
        assert.equal(out.battery_v, 12.31); // has_batt_cnt=0 이어도 battery_v 자체는 보존
      }
    }
  }
  // dpf_valid=1 이지만 ash/since/avg 가 null 이어도 null-safe memo
  const nullAsh = mkTrip({ tx_id: 'nbt_boot_99_1', scanned_at: '', samples: 3, trip_km: 1, trip_min: 1, dpf_valid: 1 });
  assert.equal(roundtrip(nullAsh).trip.memo, 'trip 1km 1m, samples 3, ash -g, since -/-km');
});

// 공용 F11QR v1/v2 와이어 계약(F11QR_V1.md / V2.md): 복원 파생 fuel_pct = clamp((fuel_l / 70) * 100, 0, 100) 소수 1자리 (공칭 70L).
// 앱 레이어 탱크 기본값(VEHICLE_DEFAULTS.tankCapacityL = 67, 실측 만충 기준)과는 분리되어 있다 — QR 계약은 70L 유지 (v22 검수 P1 원복).
test('C6. fuel_pct = clamp((fuel_l / 70) * 100, 0, 100) 소수 1자리 복원', () => {
  assert.equal(q.F11QR_FUEL_TANK_L, 70);
  const cases = [
    [42.5, 60.7],
    [41.2, 58.9],
    [18.5, 26.4],
    [70, 100],
    [100, 100],
    [0, 0],
    [0.1, 0.1]
  ];
  for (const [fuelL, expected] of cases) {
    const trip = mkTrip({ tx_id: 'nbt_boot_11_1', scanned_at: '', fuel_l: fuelL });
    const { trip: out } = roundtrip(trip);
    assert.equal(out.fuel_l, fuelL);
    assert.equal(out.fuel_pct, expected, `fuel_l ${fuelL}`);
  }
});

test('C7. boost_bar 우선순위 (max_boost_bar ?? last_boost_bar ?? null) / dpf_soot 파생', () => {
  const onlyLast = roundtrip(mkTrip({ tx_id: 'nbt_boot_12_1', last_boost_bar: -0.15, dpf_soot_g: 3.21 })).trip;
  assert.equal(onlyLast.max_boost_bar, null);
  assert.equal(onlyLast.boost_bar, -0.15);
  assert.equal(onlyLast.dpf_soot, 3.21);
  const both = roundtrip(mkTrip({ tx_id: 'nbt_boot_12_2', max_boost_bar: 1.85, last_boost_bar: 0.02 })).trip;
  assert.equal(both.boost_bar, 1.85);
  assert.equal(both.max_boost_bar, 1.85);
  assert.equal(both.last_boost_bar, 0.02);
  const none = roundtrip(mkTrip({ tx_id: 'nbt_boot_12_3' })).trip;
  assert.equal(none.boost_bar, null);
});

test('C8. tx_id 3종 복원 — nbt_/nbt_boot_/fallback UTF-8, UTC·PID·tail', () => {
  // type 0 (UTC 벽시계 — gmtime_r)
  const t0 = roundtrip(mkTrip({ tx_id: 'nbt_20261225_083015_4123', scanned_at: '2026-12-25T08:30:00Z' })).trip;
  assert.equal(t0.tx_id, 'nbt_20261225_083015_4123');
  assert.equal(t0.scanned_at, '2026-12-25T08:30:00Z');
  // 자정 경계 UTC 그대로 (KST +9h 변환 없음)
  const midnight = roundtrip(mkTrip({ tx_id: 'nbt_20261226_000000_1', scanned_at: '2026-12-26T00:00:00Z' })).trip;
  assert.equal(midnight.tx_id, 'nbt_20261226_000000_1');
  assert.equal(midnight.scanned_at, '2026-12-26T00:00:00Z');
  assert.equal(q.parseUtcTxStamp('20261226_000000'), Date.UTC(2026, 11, 26, 0, 0, 0) / 1000);
  // type 1
  const t1 = roundtrip(mkTrip({ tx_id: 'nbt_boot_4521_999999', scanned_at: '' })).trip;
  assert.equal(t1.tx_id, 'nbt_boot_4521_999999');
  // type 2 fallback (정규 포맷 아님, 길이 4..47, 손실 없음)
  for (const fb of ['nbt_qr_trip_0001', 'trip.2026-12-25_a', 'ABC123', 'nbt_20261225_083015_0123']) {
    const tf = roundtrip(mkTrip({ tx_id: fb, scanned_at: '2026-12-25T08:30:00Z' })).trip;
    assert.equal(tf.tx_id, fb, `fallback ${fb}`);
    assert.equal(tf.scanned_at, '2026-12-25T08:30:00Z', `fallback scanned_at ${fb}`);
  }
  assert.equal(q.classifyTxId('nbt_20261225_083015_4123').txType, 0);
  assert.equal(q.classifyTxId('nbt_boot_4521_999999').txType, 1);
  assert.equal(q.classifyTxId('nbt_qr_trip_0001').txType, 2);
  assert.equal(q.classifyTxId('nbt_20261225_083015_0123').txType, 2); // 선행 0 pid → 손실 없는 fallback
});

test('C9. warmup_to_75c_s 음수는 bit14=0(결측), scanned_at 초 포함·오프셋 ISO 파싱(UTC 기준)', () => {
  const trip = mkTrip({ tx_id: 'nbt_boot_13_1', scanned_at: '', warmup_to_75c_s: -5 });
  const out = roundtrip(trip).trip;
  assert.equal(out.warmup_to_75c_s, null);

  // 타임존 없는 나이브 스탬프는 UTC 로 해석 → UTC ISO Z 로 복원
  const withSec = roundtrip(mkTrip({ tx_id: 'nbt_boot_13_2', scanned_at: '2026-12-25 08:30:45' })).trip;
  assert.equal(withSec.scanned_at, '2026-12-25T08:30:45Z');
  // ISO +09:00 은 UTC 로 환산 (08:30+09:00 = 전날 23:30Z)
  const iso = roundtrip(mkTrip({ tx_id: 'nbt_boot_13_3', scanned_at: '2026-12-25T08:30:00+09:00' })).trip;
  assert.equal(iso.scanned_at, '2026-12-24T23:30:00Z');
  // +00:00 오프셋도 UTC
  const utcOff = roundtrip(mkTrip({ tx_id: 'nbt_boot_13_5', scanned_at: '2026-12-25T08:30:00+00:00' })).trip;
  assert.equal(utcOff.scanned_at, '2026-12-25T08:30:00Z');
  // Z 표기 그대로 UTC ISO Z
  const zulu = roundtrip(mkTrip({ tx_id: 'nbt_boot_13_4', scanned_at: '2026-12-24T23:30:00Z' })).trip;
  assert.equal(zulu.scanned_at, '2026-12-24T23:30:00Z');
});

test('C10. UTC/ISO-Z 계약 — nbt_20261225_083015_412 왕복(+9h 변형 없음), bit25 delta=0, scanned_at ISO Z 복원', () => {
  // tx_id → UTC epoch (KST 가정이면 -9h, 디코딩에서 +9h → 20261225_173015 로 변형되던 지점)
  const want = Date.UTC(2026, 11, 25, 8, 30, 15) / 1000;
  assert.equal(q.parseUtcTxStamp('20261225_083015'), want);
  assert.equal(q.epochSecToUtcTxStamp(want), '20261225_083015');
  assert.equal(q.epochSecToUtcIsoZ(want), '2026-12-25T08:30:15Z');

  // parseScannedAtToEpoch: ISO Z · +00:00 · 오프셋 · 나이브(UTC 해석)
  assert.equal(q.parseScannedAtToEpoch('2026-12-25T08:30:15Z'), want);
  assert.equal(q.parseScannedAtToEpoch('2026-12-25T08:30:15+00:00'), want);
  assert.equal(q.parseScannedAtToEpoch('2026-12-25T17:30:15+09:00'), want);
  assert.equal(q.parseScannedAtToEpoch('2026-12-25T17:30:15+0900'), want);
  assert.equal(q.parseScannedAtToEpoch('2026-12-25 08:30:15'), want);
  assert.equal(q.parseScannedAtToEpoch('2026-12-25 08:30'), Date.UTC(2026, 11, 25, 8, 30, 0) / 1000);
  assert.equal(q.parseScannedAtToEpoch(''), null);
  assert.equal(q.parseScannedAtEpochS, q.parseScannedAtToEpoch);
  throwsCode(() => q.parseScannedAtToEpoch('2026-13-01T00:00:00Z'), 'BAD_SCANNED_AT');
  throwsCode(() => q.parseScannedAtToEpoch('not-a-date'), 'BAD_SCANNED_AT');

  const trip = mkTrip({
    tx_id: 'nbt_20261225_083015_412', scanned_at: '2026-12-25T08:30:15Z',
    samples: 5, trip_km: 1, trip_min: 1
  });
  const { frame, trip: out } = roundtrip(trip);
  // 절대 +9시간 변형(20261225_173015)이 아니며 scanned_at 은 UTC ISO Z 그대로 복원
  assert.equal(out.tx_id, 'nbt_20261225_083015_412');
  assert.notEqual(out.tx_id, 'nbt_20261225_173015_412');
  assert.equal(out.scanned_at, '2026-12-25T08:30:15Z');

  // 레코드 내부: tx_epoch_s = UTC 초, bitmap bit25=1, delta = scanned_epoch - tx_epoch = 0 (svarint 1B 0x00)
  const rec = q.encodeTripRecord(trip);
  let pos = 1; // tx_type
  const txEpochField = q.decodeUvarint(rec, pos); pos = txEpochField.next;
  assert.equal(txEpochField.value, want);
  pos = q.decodeUvarint(rec, pos).next; // pid
  pos = q.decodeUvarint(rec, pos).next; // samples
  pos = q.decodeUvarint(rec, pos).next; // trip_km
  pos = q.decodeUvarint(rec, pos).next; // trip_min
  pos += 1; // flags
  const bitmap = (rec[pos] | (rec[pos + 1] << 8) | (rec[pos + 2] << 16) | (rec[pos + 3] << 24)) >>> 0;
  assert.equal((bitmap >>> 25) & 1, 1, 'bit25 scanned_at presence');
  assert.equal(q.decodeSvarint(rec, pos + 4).value, 0, 'scanned_at - tx_epoch delta = 0');
  assert.equal(rec[rec.length - 1], 0x00, 'delta svarint(0) = 0x00');
  assert.equal(frame.length - 4 - 12, rec.length);

  // scanned_epoch_s === 0 은 bit25=1 이어도 "" 결측 보존
  const zeroScanned = q.buildF11QrFrameRaw({
    payload: Uint8Array.from([1, 1, 2, 0, 0, 0, 0, 0, 0, 0, 2, 0])
  });
  const zeroTrip = q.decodeF11QrPage(zeroScanned).trips[0];
  assert.equal(zeroTrip.tx_id, 'nbt_boot_1_2');
  assert.equal(zeroTrip.scanned_at, '');

  // 나이브(UTC 해석) 스탬프도 저장 후 UTC ISO Z 로 정규화 복원
  const naiveTrip = roundtrip(mkTrip({
    tx_id: 'nbt_20261225_083015_412', scanned_at: '2026-12-25 08:30:15',
    samples: 5, trip_km: 1, trip_min: 1
  })).trip;
  assert.equal(naiveTrip.tx_id, 'nbt_20261225_083015_412');
  assert.equal(naiveTrip.scanned_at, '2026-12-25T08:30:15Z');
});

/* -------------------------------------------------------------------------- */
/* D. gas/Code.gs 44열 + 라이브 28열 교차 검증                                   */
/* -------------------------------------------------------------------------- */
function loadGasCode() {
  const code = fs.readFileSync(path.join(__dirname, '..', 'gas', 'Code.gs'), 'utf8');
  const ctx = vm.createContext({});
  vm.runInContext(`${code}\n;globalThis.__GAS_TEST__ = { HEADERS, normalizeObdPayload_ };`, ctx, { filename: 'gas/Code.gs' });
  return ctx.__GAS_TEST__;
}

const LIVE_28_COLUMNS = [
  'tx_id', 'scanned_at', 'source', 'odometer_km', 'battery_v', 'coolant_c', 'oil_c', 'intake_c', 'fuel_pct', 'boost_bar',
  'atf_c', 'dpf_soot', 'dtc_codes', 'raw_json', 'memo', 'fuel_l', 'range_km', 'battery_soc_pct', 'ambient_temp_c',
  'start_clt_c', 'warmup_to_75c_s', 'min_batt_v', 'max_clt_c', 'max_eoil_c', 'max_atf_c', 'diffp_idle_hpa',
  'diffp_load_hpa', 'dpf_regen_interrupted'
];

test('D1. gas/Code.gs 73열 HEADERS 전 필드가 QR 복원 trip 의미와 일치 (normalizeObdPayload_ 경유)', () => {
  const gas = loadGasCode();
  assert.equal(gas.HEADERS['OBD스캔'].length, 73);
  for (const v of [V1, V2]) {
    const trip = q.decodeF11QrPage(v.qr_text).trips[0];
    const payload = q.buildObdPayloadFromTrip(trip);
    const norm = gas.normalizeObdPayload_(payload);

    const expectedByColumn = {
      scan_id: '',
      tx_id: trip.tx_id,
      timestamp: trip.scanned_at || '', // 빈 scanned_at 이면 ''
      odometer_km: '', // null 유지 (currentOdometerKm 금지)
      adapter: 'HU_NBT MOST2 + CDS',
      vin: '',
      rpm: '',
      coolant_c: trip.coolant_c,
      iat_c: trip.intake_c,
      boost_bar: trip.boost_bar,
      egt_pre_dpf_c: trip.max_egt_c,
      battery_v: trip.battery_v,
      module_v: '',
      fuel_level_pct: trip.fuel_pct,
      accel_pct: '',
      egs_oil_c: trip.atf_c,
      vtg_front_nm: '',
      vtg_target_nm: '',
      engine_oil_c: trip.oil_c,
      post_ic_c: '',
      dpf_soot_g: trip.dpf_soot_g,
      dpf_ash_g: trip.dpf_ash_g,
      dpf_diff_bar: '',
      dpf_regen_active: '',
      dpf_dist_since_km: trip.dpf_dist_since_km,
      dpf_avg_regen_km: trip.dpf_avg_regen_km,
      fuel_l: trip.fuel_l,
      range_km: trip.range_km,
      battery_soc_pct: trip.battery_soc_pct,
      ambient_temp_c: trip.ambient_temp_c,
      start_clt_c: trip.start_clt_c,
      warmup_to_75c_s: trip.warmup_to_75c_s,
      min_batt_v: trip.min_batt_v,
      max_clt_c: trip.max_clt_c,
      max_eoil_c: trip.max_eoil_c,
      max_atf_c: trip.max_atf_c,
      diffp_idle_hpa: trip.diffp_idle_hpa,
      diffp_load_hpa: trip.diffp_load_hpa,
      dpf_regen_interrupted: trip.dpf_regen_interrupted ? 'TRUE' : 'FALSE',
      dtc_stored: trip.dtc_codes,
      dtc_pending: '',
      raw_json: trip.raw_json,
      memo: trip.memo,
      source: 'nbt_most2_trip',
      qr_version: 1
    };
    // NEXT6 R4 확장 28열 + trip_fuel_l — v1 trip·bit20 없는 v2 trip 은 모두 빈 값('')
    for (const col of [
      'inj_c1_mg', 'inj_c2_mg', 'inj_c3_mg', 'inj_c4_mg', 'inj_max_dev_mg', 'oil_level_mm', 'max_fuel_temp_c',
      'rail_max_dev_bar', 'boost_max_dev_bar', 'idle_maf_kgh', 'ibs_v', 'ibs_current_a', 'batt_temp_c', 'alt_max_a', 'egr_pct',
      'clutch_a_fill_mbar', 'clutch_b_fill_mbar', 'clutch_c_fill_mbar', 'clutch_d_fill_mbar', 'clutch_e_fill_mbar',
      'clutch_a_fast_ms', 'clutch_b_fast_ms', 'clutch_c_fast_ms', 'clutch_d_fast_ms', 'clutch_e_fast_ms',
      'vtg_oil_age', 'vtg_wear', 'trip_fuel_l'
    ]) expectedByColumn[col] = '';

    for (const col of gas.HEADERS['OBD스캔']) {
      assert.ok(col in expectedByColumn, `expected mapping missing for column ${col}`);
      const gotRaw = norm[col];
      const got = gotRaw === undefined || gotRaw === null ? '' : gotRaw;
      const expRaw = expectedByColumn[col];
      const exp = expRaw === undefined || expRaw === null ? '' : expRaw;
      assert.deepEqual(got, exp, `${v.id} column ${col}`);
    }
    // 빈 scanned_at 케이스는 timestamp 별칭이 만들어지지 않음
    if (trip.scanned_at === '') {
      assert.equal('timestamp' in norm, false);
    } else {
      assert.equal(norm.timestamp, trip.scanned_at);
    }
    // 73열 objectToRow_ 형태 (null → '') 변환도 확인
    const row = gas.HEADERS['OBD스캔'].map((c) => (norm[c] === null || norm[c] === undefined ? '' : norm[c]));
    assert.equal(row.length, 73);
  }
});

test('D2. 라이브 28열 표준 키(SHEET_SCHEMA.md) 우선 + 별칭 역방향 보충 일치', () => {
  const gas = loadGasCode();
  for (const v of [V1, V2]) {
    const trip = q.decodeF11QrPage(v.qr_text).trips[0];
    const payload = q.buildObdPayloadFromTrip(trip);
    // 28열 표준 키가 payload 에 모두 존재
    for (const col of LIVE_28_COLUMNS) assert.ok(col in payload, `${v.id} payload missing canonical 28-col key ${col}`);
    // 28열 표준 키가 비어있지 않으면 별칭 보충은 일어나지 않는다 (표준 키 우선)
    assert.equal(payload.fuel_pct, trip.fuel_pct);
    assert.equal(payload.dpf_soot, trip.dpf_soot_g);
    assert.equal(payload.dtc_codes, '');
    const norm = gas.normalizeObdPayload_(payload);
    assert.equal(norm.tx_id, trip.tx_id);
    assert.equal(norm.scanned_at, trip.scanned_at);
    assert.equal(norm.source, 'nbt_most2_trip');
    assert.equal(norm.odometer_km, null);
    assert.equal(norm.battery_v, trip.battery_v);
    assert.equal(norm.coolant_c, trip.coolant_c);
    assert.equal(norm.oil_c, trip.oil_c);
    assert.equal(norm.intake_c, trip.intake_c);
    assert.equal(norm.fuel_pct, trip.fuel_pct);
    assert.equal(norm.boost_bar, trip.boost_bar);
    assert.equal(norm.atf_c, trip.atf_c);
    assert.equal(norm.dpf_soot, trip.dpf_soot_g);
    assert.equal(norm.dtc_codes, '');
    assert.equal(norm.raw_json, trip.raw_json);
    assert.equal(norm.memo, trip.memo);
    assert.equal(norm.fuel_l, trip.fuel_l);
    assert.equal(norm.range_km, trip.range_km);
    assert.equal(norm.battery_soc_pct, trip.battery_soc_pct);
    assert.equal(norm.ambient_temp_c, trip.ambient_temp_c);
    assert.equal(norm.start_clt_c, trip.start_clt_c);
    assert.equal(norm.warmup_to_75c_s, trip.warmup_to_75c_s);
    assert.equal(norm.min_batt_v, trip.min_batt_v);
    assert.equal(norm.max_clt_c, trip.max_clt_c);
    assert.equal(norm.max_eoil_c, trip.max_eoil_c);
    assert.equal(norm.max_atf_c, trip.max_atf_c);
    assert.equal(norm.diffp_idle_hpa, trip.diffp_idle_hpa);
    assert.equal(norm.diffp_load_hpa, trip.diffp_load_hpa);
    assert.equal(norm.dpf_regen_interrupted, trip.dpf_regen_interrupted ? 'TRUE' : 'FALSE');
    // 별칭 역방향 보충 (표준 키가 비었을 때만): oil_c→engine_oil_c, intake_c→iat_c, atf_c→egs_oil_c, fuel_pct→fuel_level_pct, dpf_soot→dpf_soot_g
    if (trip.oil_c !== null) assert.equal(norm.engine_oil_c, trip.oil_c);
    if (trip.intake_c !== null) assert.equal(norm.iat_c, trip.intake_c);
    if (trip.atf_c !== null) assert.equal(norm.egs_oil_c, trip.atf_c);
    if (trip.fuel_pct !== null) assert.equal(norm.fuel_level_pct, trip.fuel_pct);
    if (trip.dpf_soot_g !== null) assert.equal(norm.dpf_soot_g, trip.dpf_soot_g);
  }
  // dpf_regen_interrupted 0/1 → 'FALSE'/'TRUE', boolean 도 동일
  const gas2 = loadGasCode();
  assert.equal(gas2.normalizeObdPayload_({ dpf_regen_interrupted: 1 }).dpf_regen_interrupted, 'TRUE');
  assert.equal(gas2.normalizeObdPayload_({ dpf_regen_interrupted: 0 }).dpf_regen_interrupted, 'FALSE');
  assert.equal(gas2.normalizeObdPayload_({ dpf_regen_interrupted: null }).dpf_regen_interrupted, null);
  assert.equal('dpf_regen_interrupted' in gas2.normalizeObdPayload_({ dpf_regen_interrupted: null }), true);
  // 누락(null/undefined)은 false 로 강제 변환되지 않는다
  assert.equal('dpf_regen_interrupted' in gas2.normalizeObdPayload_({}), false);
});

/* -------------------------------------------------------------------------- */
/* E. Rejections                                                               */
/* -------------------------------------------------------------------------- */
test('E1. CRC32 변조 · 너무 짧은 프레임 · 잘못된 텍스트 접두/버전', () => {
  const frame = q.encodeF11QrPage([V1.original_trip], { batchId: 1 });
  // payload/헤더 아무 곳이나 1비트 변조
  for (const idx of [0, 3, 7, 12, frame.length - 5, frame.length - 1]) {
    const bad = Uint8Array.from(frame);
    bad[idx] ^= 0x01;
    throwsCode(() => q.decodeF11QrPage(bad), 'BAD_CRC');
  }
  throwsCode(() => q.decodeF11QrPage(new Uint8Array(15)), 'TOO_SHORT');
  throwsCode(() => q.decodeF11QrPage('hello'), 'NOT_F11QR');
  // v20: F11:2: 접두는 지원 — v1 프레임과 섞으면 접두/버전 불일치로 거부, v3 이상은 미지원
  throwsCode(() => q.decodeF11QrPage('F11:2:' + q.base45Encode(frame)), 'PREFIX_VERSION_MISMATCH');
  throwsCode(() => q.decodeF11QrPage('F11:3:' + q.base45Encode(frame)), 'UNSUPPORTED_VERSION');
  throwsCode(() => q.decodeF11QrPage('F11:1:abc!'), 'BAD_BASE45');
  throwsCode(() => q.decodeF11QrPage('F11:1:'), 'BAD_BASE45');
  // QR 텍스트 앞뒤 공백은 trim 하지 않는다 (Base45 의 공백은 유효 문자)
  throwsCode(() => q.decodeF11QrPage(' ' + q.buildF11QrText(frame)), 'NOT_F11QR');
});

test('E2. 헤더 검증 — magic/version/frame_flags(bit0, bit1..7)/reserved', () => {
  const payload = q.encodeTripRecord(V1.original_trip);
  // magic
  throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ magic: [0x46, 0x32], payload })), 'BAD_MAGIC');
  // version — v1/v2 만 지원, v3 이상은 미지원
  throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ version: 3, payload })), 'UNSUPPORTED_VERSION');
  // frame_flags bit0 = 1 (압축 예비 — v1 미지원)
  throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ frameFlags: 0x01, payload })), 'UNSUPPORTED_FRAME_FLAGS');
  // frame_flags bit1..7 비-0 거부
  for (const bit of [2, 4, 8, 16, 32, 64, 128]) {
    throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ frameFlags: bit, payload })), 'RESERVED_NONZERO');
  }
  throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ frameFlags: 0x03, payload })), 'UNSUPPORTED_FRAME_FLAGS');
  // reserved 바이트 비-0
  throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ reserved: 1, payload })), 'RESERVED_NONZERO');
  // page_idx >= page_cnt, page_cnt 0/65, trip_cnt 0/17
  throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ pageIndex: 2, pageCount: 2, payload })), 'BAD_PAGE_IDX');
  throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ pageCount: 0, payload })), 'BAD_PAGE_CNT');
  throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ pageCount: 65, payload })), 'BAD_PAGE_CNT');
  throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ tripCount: 0, payload })), 'BAD_TRIP_CNT');
  throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ tripCount: 17, payload })), 'BAD_TRIP_CNT');
  // 잔여 바이트
  const trailing = Uint8Array.from([...payload, 0x00]);
  throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ payload: trailing })), 'TRAILING_BYTES');
  // 잘린 레코드 — 마지막 varint 가 잘리면 BAD_VARINT, 아니면 TRUNCATED (둘 다 거부)
  {
    let cutErr = null;
    try { q.decodeF11QrPage(q.buildF11QrFrameRaw({ payload: payload.subarray(0, payload.length - 3) })); } catch (e) { cutErr = e; }
    assert.ok(cutErr && ['TRUNCATED', 'BAD_VARINT'].includes(cutErr.code), `cut record code: ${cutErr && cutErr.code}`);
    throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ payload: payload.subarray(0, 2) })), 'BAD_VARINT');
  }
  // 정상 프레임은 통과
  assert.equal(q.decodeF11QrPage(q.buildF11QrFrameRaw({ payload })).tripCount, 1);
});

test('E3. 레코드 flags bit4..7 · presence bitmap bit26..31 · tx_type 미지원 거부', () => {
  const payload = q.encodeTripRecord(V1.original_trip);
  // [txType][txEpoch ...][pid ...][samples...][tripKm][tripMin][flags] — flags 오프셋을 찾기 위해 앞부분 길이 계산
  // type 0: 1 + len(uvarint(txEpoch)) + len(uvarint(pid)) + len(samples) + len(tripKm) + len(tripMin)
  const txEpoch = q.parseUtcTxStamp('20261225_083015');
  const flagsOffset = 1 + q.encodeUvarint(txEpoch).length + q.encodeUvarint(4123).length +
    q.encodeUvarint(1840).length + q.encodeUvarint(27).length + q.encodeUvarint(34).length;
  for (const badFlags of [0x10, 0x20, 0x40, 0x80, 0xF0]) {
    const mutated = Uint8Array.from(payload);
    mutated[flagsOffset] = badFlags;
    throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ payload: mutated })), 'RESERVED_NONZERO');
  }
  // presence bitmap bit26..31 (flags 다음 4B LE)
  for (const bit of [26, 27, 28, 29, 30, 31]) {
    const mutated = Uint8Array.from(payload);
    const bmOff = flagsOffset + 1;
    const val = (1 << bit) >>> 0;
    mutated[bmOff] |= val & 0xFF; mutated[bmOff + 1] |= (val >>> 8) & 0xFF;
    mutated[bmOff + 2] |= (val >>> 16) & 0xFF; mutated[bmOff + 3] |= (val >>> 24) & 0xFF;
    throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ payload: mutated })), 'RESERVED_BITMAP');
  }
  // tx_type 3
  const badType = Uint8Array.from(payload); badType[0] = 3;
  throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ payload: badType })), 'BAD_TX_TYPE');
  // tx_type 2 fallback 길이 0 / 48
  throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ payload: Uint8Array.from([2, 0]) })), 'BAD_TX_ID');
  throwsCode(() => q.decodeF11QrPage(q.buildF11QrFrameRaw({ payload: Uint8Array.from([2, 48, ...new Array(48).fill(0x41)]) })), 'BAD_TX_ID');
});

test('E4. varint overlong/미종료 — 레코드 내부(samples) 주입 거부', () => {
  // tx_type 1 (nbt_boot_1_2): [1, pid=1, tail=2, samples...]
  const base = Uint8Array.from([1, 1, 2]);
  // 정상 samples=5 이면 통과해야 비교 가능 (뒤에 더 붙이면 TRAILING 이지만 여기선 samples varint 오류 우선)
  throwsCode(() => q.decodeTripRecordBytes(Uint8Array.from([...base, 0x80])), 'BAD_VARINT'); // 미종료
  throwsCode(() => q.decodeTripRecordBytes(Uint8Array.from([...base, 0x85, 0x00])), 'BAD_VARINT'); // overlong samples
  throwsCode(() => q.decodeTripRecordBytes(Uint8Array.from([...base, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01])), 'BAD_VARINT');
  // 정상 samples=5 파싱 후 다음(trip_km) varint 가 미종료 → BAD_VARINT
  throwsCode(() => q.decodeTripRecordBytes(Uint8Array.from([...base, 0x05])), 'BAD_VARINT');
});

test('E5. tx_id 보안 — 인젝션 · 선두 -/. · .. · -1+1 · =SUM(...) · 날짜 무효 거부', () => {
  const badIds = [
    '=SUM(A1:A9)', '+SUM(1)', '@cmd', '\t=1', '\r=1', '-bad-id', '.hidden', 'a..b', '..', '-1+1',
    'nbt_20261340_250000_1', 'nbt_20260230_120000_1', 'nbt_20261225_256000_1', 'abc', 'a'.repeat(48), 'bad id', 'bad/id'
  ];
  for (const id of badIds) {
    assert.throws(() => q.validateTxId(id), (e) => e instanceof q.F11QrError, `tx_id should reject: ${JSON.stringify(id)}`);
  }
  throwsCode(() => q.validateTxId('=SUM(A1:A9)'), 'FORMULA_INJECTION');
  throwsCode(() => q.validateTxId('+SUM(1)'), 'FORMULA_INJECTION');
  throwsCode(() => q.validateTxId('-bad-id'), 'BAD_TX_ID');
  throwsCode(() => q.validateTxId('.hidden'), 'BAD_TX_ID');
  throwsCode(() => q.validateTxId('a..b'), 'BAD_TX_ID');
  throwsCode(() => q.validateTxId('-1+1'), 'BAD_TX_ID');
  // 정규식 3번째 분기(fallback)로는 유효한 일반 id (손실 없는 type 2)
  assert.doesNotThrow(() => q.validateTxId('nbt_qr_trip_0001'));
  // 인코딩 경로에서도 거부 (type 2 UTF-8 바이트로 우회 불가)
  for (const id of ['=SUM(1)', '-bad-id', 'a..b', '-1+1']) {
    assert.throws(() => q.encodeTripRecord(mkTrip({ tx_id: id })), q.F11QrError, `encode should reject ${id}`);
  }
  // 수식 인젝션 헬퍼: 숫자 문자열 규칙
  assert.equal(q.isFormulaInjectionString('=SUM(A1)'), true);
  assert.equal(q.isFormulaInjectionString('+1'), true);
  assert.equal(q.isFormulaInjectionString('-1+1'), true);
  assert.equal(q.isFormulaInjectionString('-1+1', { allowPureNegativeNumberString: true }), true); // -1+1 은 순수 음수 숫자가 아님
  assert.equal(q.isFormulaInjectionString('-12.5', { allowPureNegativeNumberString: true }), false);
  assert.equal(q.isFormulaInjectionString('-12.5'), true);
  assert.equal(q.isFormulaInjectionString('normal text'), false);
  assert.equal(q.isFormulaInjectionString('  =1'), true);
  assert.equal(q.isFormulaInjectionString('\t=1'), true);
  // assertSafeSheetPayload: 문자열 필드 인젝션 거부, 음수 숫자는 허용
  throwsCode(() => q.assertSafeSheetPayload({ memo: '=SUM(A1:A2)' }), 'FORMULA_INJECTION');
  throwsCode(() => q.assertSafeSheetPayload({ nested: { raw_json: '-1+1' } }), 'FORMULA_INJECTION');
  assert.doesNotThrow(() => q.assertSafeSheetPayload({ ambient_temp_c: -12.5, memo: 'trip 2km 3m' }));
  throwsCode(() => q.buildObdPayloadFromTrip({ ...V2.decoded_trip, memo: '=SUM(1)' }), 'FORMULA_INJECTION');
});

test('E6. 물리 범위 초과 거부 (인코딩·디코딩 양쪽)', () => {
  const mkBad = (k, v) => mkTrip({ tx_id: 'nbt_boot_50_1', [k]: v });
  const outOfRange = [
    ['ambient_temp_c', 1500], ['ambient_temp_c', -60], ['coolant_c', 1300], ['oil_c', 1200.1], ['max_egt_c', -51],
    ['battery_v', 30], ['min_batt_v', -1], ['fuel_l', 101], ['battery_soc_pct', 101], ['avg_cons_l100', 300],
    ['max_boost_bar', 7], ['last_boost_bar', -3], ['diffp_idle_hpa', 250], ['diffp_idle_hpa', -25],
    ['diffp_load_hpa', 700], ['diffp_load_hpa', -30], ['dpf_soot_g', 600], ['dpf_ash_g', -1],
    ['dpf_dist_since_km', 30000], ['dpf_avg_regen_km', 30000], ['range_km', 6000], ['warmup_to_75c_s', 90000],
    ['samples', 20000000], ['trip_km', 6000], ['trip_min', 3000]
  ];
  for (const [k, v] of outOfRange) {
    throwsCode(() => q.encodeTripRecord(mkBad(k, v)), 'OUT_OF_RANGE');
  }
  // 디코딩 경로: 유효 CRC 프레임이라도 범위 밖 값은 거부 (crafted frame)
  const trip = mkTrip({ tx_id: 'nbt_boot_51_1', ambient_temp_c: 20 });
  const goodPayload = q.encodeTripRecord(trip);
  // flags/bitmap/field 를 직접 구성: tx_type 1 [1, 51, 1] + samples 0 + tripKm 0 + tripMin 0 + flags 0 + bitmap bit0 + svarint(40000) + crc
  const rawWriter = [];
  rawWriter.push(1, 51, 1, 0, 0, 0, 0);
  rawWriter.push(1, 0, 0, 0); // bitmap bit0
  for (const b of q.encodeSvarint(40000)) rawWriter.push(b); // 4000.0°C
  const badFrame = q.buildF11QrFrameRaw({ payload: Uint8Array.from(rawWriter) });
  throwsCode(() => q.decodeF11QrPage(badFrame), 'OUT_OF_RANGE');
  // 문자열 숫자("-1+1")는 숫자 필드에서 거부
  throwsCode(() => q.encodeTripRecord({ ...trip, coolant_c: '-1+1' }), 'BAD_FIELD_TYPE');
  // 필수 정수 누락
  throwsCode(() => q.encodeTripRecord({ ...trip, samples: null }), 'BAD_FIELD');
  // 배치/페이지 인코더 입력 검증
  throwsCode(() => q.encodeF11QrPage([], {}), 'BAD_TRIP_CNT');
  throwsCode(() => q.encodeF11QrPage([trip], { pageIndex: 1, pageCount: 1 }), 'BAD_PAGE_IDX');
  throwsCode(() => q.encodeF11QrPage([trip], { pageCount: 65 }), 'BAD_PAGE_CNT');
  throwsCode(() => q.encodeF11QrPage([trip], { batchId: -1 }), 'BAD_BATCH_ID');
  throwsCode(() => q.encodeF11QrPage([trip], { frameFlags: 1 }), 'UNSUPPORTED_FRAME_FLAGS');
  throwsCode(() => q.encodeF11QrPage([trip], { frameFlags: 2 }), 'RESERVED_NONZERO');
  assert.equal(q.encodeF11QrPage([trip], { batchId: 0xFFFFFFFF }).length > 16, true);
});

/* -------------------------------------------------------------------------- */
/* F. Multi-page & Collector                                                   */
/* -------------------------------------------------------------------------- */
test('F1. encodeF11QrBatch — V14-M 예산 분할, 각 페이지 ≤ 332B payload & ≤ 16 trips, 전체 복원', () => {
  const trips = Array.from({ length: 23 }, (_, i) => ({
    ...V1.original_trip,
    tx_id: `nbt_20261225_083015_${4123 + i}`
  }));
  const batch = q.encodeF11QrBatch(trips, { batchId: 20261225 });
  assert.equal(batch.totalTrips, 23);
  assert.equal(batch.pageCount, batch.pages.length);
  assert.ok(batch.pageCount >= 2);
  assert.equal(batch.pages.reduce((s, p) => s + p.tripCount, 0), 23);
  for (const p of batch.pages) {
    assert.ok(p.payloadBytes <= q.F11QR_V14M.maxPayloadBytes, `page ${p.pageIndex} payload ${p.payloadBytes}`);
    assert.ok(p.frameBytes <= q.F11QR_V14M.maxFrameBytes, `page ${p.pageIndex} frame ${p.frameBytes}`);
    assert.ok(p.qrText.length <= q.F11QR_V14M.alphanumericCapacity, `page ${p.pageIndex} qr chars ${p.qrText.length}`);
    assert.ok(p.tripCount <= 16);
    assert.equal(p.pageCount, batch.pageCount);
    const dec = q.decodeF11QrPage(p.qrText);
    assert.equal(dec.pageIndex, p.pageIndex);
    assert.equal(dec.pageCount, batch.pageCount);
    assert.equal(dec.tripCount, p.tripCount);
    assert.equal(dec.batchId, 20261225);
  }
  const assembled = q.assembleF11QrBatch(batch.pages.map((p) => p.qrText));
  assert.equal(assembled.complete, true);
  assert.equal(assembled.trips.length, 23);
  assert.deepEqual(assembled.trips.map((t) => t.tx_id), trips.map((t) => t.tx_id));
  // 누락 페이지가 있으면 기본은 실패
  throwsCode(() => q.assembleF11QrBatch(batch.pages.slice(0, -1).map((p) => p.qrText)), 'PAGES_MISSING');
  assert.equal(q.assembleF11QrBatch(batch.pages.slice(0, -1).map((p) => p.qrText), { requireComplete: false }).trips.length, 23 - batch.pages.at(-1).tripCount);
  // 단일 레코드가 페이지 한도를 넘으면 TOO_LARGE
  const big = { ...V1.original_trip };
  throwsCode(() => q.encodeF11QrBatch([big], { maxPayloadBytes: 10 }), 'TOO_LARGE');
});

test('F2. QrTripCollector — 역순 수신, 중복, 누락 페이지, 콜백 스냅샷', () => {
  const trips = Array.from({ length: 13 }, (_, i) => ({
    ...V1.original_trip,
    tx_id: `nbt_20261225_083015_${5000 + i}`
  }));
  const batch = q.encodeF11QrBatch(trips, { batchId: 777 });
  assert.ok(batch.pageCount >= 3);
  const updates = [];
  const collector = new QrTripCollector({ onUpdate: (snap, res) => updates.push({ snap, res }) });

  // 역순으로 마지막 페이지부터 수신
  const rev = [...batch.pages].reverse();
  const first = collector.addPage(rev[0].qrText);
  assert.equal(first.accepted, true);
  assert.equal(first.outOfOrder, true);
  assert.equal(collector.receivedCount, 1);
  assert.equal(collector.totalPages, batch.pageCount);
  assert.equal(collector.isComplete, false);
  assert.deepEqual(collector.missingPages, [0, 1, 2].slice(0, batch.pageCount - 1).filter((i) => i !== rev[0].pageIndex));
  assert.equal(collector.totalTrips, rev[0].tripCount);

  // 중복 페이지
  const dup = collector.addPage(rev[0].qrText);
  assert.equal(dup.accepted, false);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.conflict, false);
  assert.equal(collector.receivedCount, 1);
  assert.equal(collector.totalTrips, rev[0].tripCount);

  // 나머지 페이지를 순서대로 채워 완료
  for (let i = 1; i < rev.length; i++) collector.addPage(rev[i].qrText);
  assert.equal(collector.isComplete, true);
  assert.equal(collector.receivedCount, batch.pageCount);
  assert.deepEqual(collector.missingPages, []);
  assert.equal(collector.totalTrips, 13);
  assert.equal(updates.at(-1).snap.complete, true);
  assert.equal(updates.at(-1).snap.totalTrips, 13);
  // tx_id 병합 (중복 tx_id 제거)
  const ids = collector.trips.map((t) => t.tx_id);
  assert.equal(new Set(ids).size, 13);

  // 페이지 1장 누락 상태 확인
  const c2 = new QrTripCollector();
  c2.addPage(batch.pages[0].qrText);
  c2.addPage(batch.pages[2].qrText);
  assert.equal(c2.receivedCount, 2);
  assert.deepEqual(c2.missingPages, [1]);
  assert.equal(c2.isComplete, false);
  // 무효 QR 은 F11QrError 로 전파
  throwsCode(() => c2.addPage('hello'), 'NOT_F11QR');
  throwsCode(() => c2.addPage('F11:1:!!!'), 'BAD_BASE45');
  assert.equal(c2.receivedCount, 2);
});

test('F3. 배치 전환 — 이전 배치 독립 페이지 주행을 tx_id 로 병합 보관 (유실 없음)', () => {
  const tripsA = Array.from({ length: 8 }, (_, i) => ({ ...V1.original_trip, tx_id: `nbt_20261225_083015_${6000 + i}` }));
  const batchA = q.encodeF11QrBatch(tripsA, { batchId: 100 });
  assert.ok(batchA.pageCount >= 2);
  const tripB = { ...V2.original_trip, tx_id: 'nbt_boot_4521_777' };
  const batchB = q.encodeF11QrBatch([tripB], { batchId: 200 });
  const collector = new QrTripCollector();
  // 배치 A 의 0페이지 + 1페이지 일부만 받고 배치 B 로 전환
  collector.addPage(batchA.pages[0].qrText);
  collector.addPage(batchB.pages[0].qrText);
  assert.equal(collector.batchId, 200);
  assert.equal(collector.isComplete, true); // 활성 배치 B 는 1/1 완료
  assert.equal(collector.totalPages, 1);
  const afterSwitch = collector.totalTrips;
  assert.equal(afterSwitch, batchA.pages[0].tripCount + 1);
  // 이어서 배치 A 의 나머지 페이지 수신 — 이전 배치 데이터 유지 + 병합
  for (let i = 1; i < batchA.pages.length; i++) collector.addPage(batchA.pages[i].qrText);
  assert.equal(collector.totalTrips, 8 + 1);
  assert.equal(collector.batchId, 100); // 활성 배치가 A 로 돌아와 진행 표시
  assert.equal(collector.isComplete, true);
  // 모든 배치 주행이 tx_id 로 보관
  const ids = new Set(collector.trips.map((t) => t.tx_id));
  assert.equal(ids.size, 9);
  assert.ok(ids.has('nbt_boot_4521_777'));
  assert.equal(collector.getBatchIdForTrip('nbt_boot_4521_777'), 200);
  // 같은 batchId 인데 page_cnt 가 다르면 BATCH_CONFLICT
  const conflicts = new QrTripCollector();
  conflicts.addPage(batchA.pages[0].qrText);
  const conflictTrip = { ...V1.original_trip, tx_id: 'nbt_boot_1_1' };
  const conflictBatch = q.encodeF11QrBatch([conflictTrip], { batchId: 100 });
  // batchA.pages[0] 이 이미 있으므로 pageCount 가 다른 frame 을 강제로 만들기 위해 encodeF11QrPage 로 pageCount=5
  const fake = q.buildF11QrText(q.encodeF11QrPage([conflictTrip], { batchId: 100, pageIndex: 0, pageCount: 5 }));
  throwsCode(() => conflicts.addPage(fake), 'BATCH_CONFLICT');
  assert.ok(conflictBatch.pageCount === 1);
});

/* -------------------------------------------------------------------------- */
/* G. storage.js v2 + api.js mock tests                                        */
/* -------------------------------------------------------------------------- */
const SETTINGS = { gasUrl: 'https://script.google.com/macros/s/mock/exec', apiToken: 'test-token' };
const realFetch = globalThis.fetch;
let fetchCalls = [];

function installFetch(handler) {
  fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    let body = null;
    try { body = JSON.parse(init.body); } catch { /* noop */ }
    fetchCalls.push({ url, body, init });
    return handler(body, init, fetchCalls.length);
  };
}
function restoreFetch() { globalThis.fetch = realFetch; }
function jsonRes(obj, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(obj), json: async () => obj };
}
function makeQrOutboxAndTrip(trip, overrides = {}) {
  const payload = q.buildObdPayloadFromTrip(trip);
  const outboxItem = {
    tx_id: trip.tx_id,
    action: 'append_obd',
    payload: { ...payload, tx_id: trip.tx_id },
    created_at: '2026-12-26T00:00:00.000Z',
    retries: 0,
    last_error: '',
    ...overrides
  };
  const qrRecord = {
    tx_id: trip.tx_id,
    batch_id: 123456789,
    received_at: '2026-12-26T00:00:00.000Z',
    status: 'QUEUED',
    last_error: '',
    retries: 0,
    payload: trip
  };
  return { payload, outboxItem, qrRecord };
}
/** 앱(app.js)의 onOutboxItemResult 와 동일한 상태 전이를 모의 */
async function mockOnItemResult(info) {
  if (!info || info.action !== 'append_obd') return;
  const cur = await getQrTrip(info.tx_id);
  if (!cur) return;
  if (info.ok) {
    await updateQrTripStatus(info.tx_id, info.deduped ? 'DUPLICATE' : 'UPLOADED', { last_error: '' });
  } else if (info.fatal) {
    await updateQrTripStatus(info.tx_id, 'FAILED', { last_error: info.error.message, retries: info.retries });
  } else {
    await updateQrTripStatus(info.tx_id, 'QUEUED', { last_error: info.error.message, retries: info.retries });
  }
}

test('G0. storage.js v2 qr_trips CRUD (memFallback 경로) — payload 불변', async () => {
  await clearAllLocalData();
  const rec = makeQrOutboxAndTrip(V1.original_trip).qrRecord;
  await upsertQrTrip(rec);
  const got = await getQrTrip(rec.tx_id);
  assert.deepEqual(got, rec);
  await upsertQrTrip({ ...rec, tx_id: 'nbt_boot_1_1', received_at: '2026-12-26T01:00:00.000Z' });
  const list = await listQrTrips();
  assert.equal(list.length, 2);
  assert.equal(list[0].tx_id, 'nbt_boot_1_1'); // received_at desc
  const updated = await updateQrTripStatus(rec.tx_id, 'FAILED', { last_error: 'x', retries: 2 });
  assert.equal(updated.status, 'FAILED');
  assert.equal(updated.last_error, 'x');
  assert.equal(updated.retries, 2);
  assert.deepEqual(updated.payload, V1.original_trip);
  await clearAllLocalData();
  assert.equal((await listQrTrips()).length, 0);
});

test('G1. UNAUTHORIZED(fatal) — 영구 삭제 금지 + failed 격리 + 루프 중단 + qr_trips FAILED + 재시도 UPLOADED', async () => {
  await clearAllLocalData();
  const trip = V1.original_trip;
  const { payload, outboxItem, qrRecord } = makeQrOutboxAndTrip(trip);
  await upsertQrTrip(qrRecord);
  await addOutboxItem(outboxItem);
  // 이미 failed 로 격리된 두 번째 항목 — fatal 시 루프가 중단되는지(1회 호출) 확인
  const item2 = { ...outboxItem, tx_id: 'nbt_20261225_083015_4124', payload: { ...payload, tx_id: 'nbt_20261225_083015_4124' }, status: 'failed', fatal: true };
  await addOutboxItem(item2);

  installFetch(() => jsonRes({ ok: false, code: 'UNAUTHORIZED', error: 'Invalid API token' }));
  const infos = [];
  const res = await flushOutbox(SETTINGS, null, { onItemResult: async (i) => { infos.push(i); await mockOnItemResult(i); } });
  assert.equal(fetchCalls.length, 1, 'fatal 후 자동 루프 중단');
  assert.equal(res.flushed, 0);
  assert.equal(res.failed, 1);
  assert.equal(res.uploaded, 0);
  assert.equal(res.deduped, 0);
  assert.equal(res.remaining, 2);
  assert.ok(res.errors[0].includes('Invalid API token'));

  // outbox 원본 보존 (status failed, fatal, last_error, payload 불변)
  const q = await listOutbox();
  const kept = q.find((x) => x.tx_id === trip.tx_id);
  assert.ok(kept, 'outbox item must be kept');
  assert.equal(kept.status, 'failed');
  assert.equal(kept.fatal, true);
  assert.ok(kept.last_error.includes('Invalid API token'));
  assert.deepEqual(kept.payload, outboxItem.payload);
  // qr_trips FAILED + payload 원본 보존
  const qr = await getQrTrip(trip.tx_id);
  assert.equal(qr.status, 'FAILED');
  assert.ok(qr.last_error.includes('Invalid API token'));
  assert.deepEqual(qr.payload, trip);
  assert.equal(infos.length, 1);
  assert.equal(infos[0].status, 'FAILED');
  assert.equal(infos[0].fatal, true);
  assert.equal(infos[0].deduped, false);

  // 일반 자동 flush 는 status:'failed' 항목을 건너뛴다 (호출 0)
  fetchCalls = [];
  const autoRes = await flushOutbox(SETTINGS, null, { onItemResult: mockOnItemResult });
  assert.equal(fetchCalls.length, 0);
  assert.equal(autoRes.flushed, 0);
  assert.equal(autoRes.remaining, 2);

  // 토큰 수정 후 includeFailed: true 로 재전송 → UPLOADED, outbox 에서만 제거
  installFetch((body) => jsonRes({ ok: true, deduped: false, tx_id: body.payload.tx_id, scan_id: 'obd_1', row: 2 }));
  const retryInfos = [];
  const retryRes = await flushOutbox(SETTINGS, null, {
    includeFailed: true,
    onItemResult: async (i) => { retryInfos.push(i); await mockOnItemResult(i); }
  });
  assert.equal(retryRes.flushed, 2);
  assert.equal(retryRes.uploaded, 2);
  assert.equal(retryRes.deduped, 0);
  assert.equal(retryRes.failed, 0);
  assert.equal(retryRes.remaining, 0);
  assert.deepEqual((await listOutbox()), []);
  assert.equal((await getQrTrip(trip.tx_id)).status, 'UPLOADED');
  assert.deepEqual((await getQrTrip(trip.tx_id)).payload, trip);
  assert.equal(retryInfos[0].status, 'UPLOADED');
  assert.equal(retryInfos[0].deduped, false);
  assert.equal(retryInfos[0].ok, true);
});

test('G2. 네트워크 오류/타임아웃 — outbox·qr_trips 원본 100% 보존, QUEUED 유지 → 재시도로 UPLOADED', async () => {
  await clearAllLocalData();
  const trip = V2.original_trip; // nbt_boot_ + 빈 scanned_at
  const { outboxItem, qrRecord } = makeQrOutboxAndTrip(trip);
  await upsertQrTrip(qrRecord);
  await addOutboxItem(outboxItem);

  // 1) fetch 즉시 network 실패 (TypeError)
  installFetch(() => { throw new TypeError('Failed to fetch'); });
  const infos1 = [];
  const res1 = await flushOutbox(SETTINGS, null, { onItemResult: async (i) => { infos1.push(i); await mockOnItemResult(i); } });
  assert.equal(res1.flushed, 0);
  assert.equal(res1.failed, 1);
  assert.equal(res1.remaining, 1);
  const kept = (await listOutbox())[0];
  assert.equal(kept.status, 'pending'); // failed 로 승격하지 않음 → 자동 재시도 유지
  assert.equal(kept.retries, 1);
  assert.ok(kept.last_error.length > 0);
  assert.deepEqual(kept.payload, outboxItem.payload); // 원본 불변
  const qr1 = await getQrTrip(trip.tx_id);
  assert.equal(qr1.status, 'QUEUED');
  assert.equal(qr1.retries, 1);
  assert.deepEqual(qr1.payload, trip);
  assert.equal(infos1[0].status, 'QUEUED');
  assert.equal(infos1[0].fatal, false);

  // 2) 타임아웃 (AbortError → callGas 가 network 로 변환)
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const e = new Error('The operation was aborted');
      e.name = 'AbortError';
      reject(e);
    });
  });
  await assert.rejects(
    () => callGas(SETTINGS, 'append_obd', { tx_id: trip.tx_id }, 25),
    (e) => e.kind === 'network' && e.message.includes('타임아웃')
  );
  assert.equal((await listOutbox()).length, 1);
  assert.deepEqual((await getQrTrip(trip.tx_id)).payload, trip);

  // 3) 복구 후 자동 flush (includeFailed 없이 pending 항목 재시도) → UPLOADED
  installFetch((body) => jsonRes({ ok: true, deduped: false, tx_id: body.payload.tx_id, scan_id: 'obd_2', row: 3 }));
  const res2 = await flushOutbox(SETTINGS, null, { onItemResult: mockOnItemResult });
  assert.equal(res2.flushed, 1);
  assert.equal(res2.uploaded, 1);
  assert.equal(res2.remaining, 0);
  assert.equal((await listOutbox()).length, 0);
  const qr2 = await getQrTrip(trip.tx_id);
  assert.equal(qr2.status, 'UPLOADED');
  assert.equal(qr2.retries, 1);
  assert.deepEqual(qr2.payload, trip);
});

test('G3. deduped ACK → outbox 제거 + qr_trips DUPLICATE (신규는 UPLOADED)', async () => {
  await clearAllLocalData();
  const tripA = V1.original_trip;
  const tripB = { ...V1.original_trip, tx_id: 'nbt_20261225_083015_4999' };
  const a = makeQrOutboxAndTrip(tripA);
  const b = makeQrOutboxAndTrip(tripB);
  await upsertQrTrip(a.qrRecord);
  await upsertQrTrip(b.qrRecord);
  await addOutboxItem(a.outboxItem);
  await addOutboxItem({ ...b.outboxItem, created_at: '2026-12-26T00:00:01.000Z' });

  installFetch((body) => {
    if (body.payload.tx_id === tripA.tx_id) return jsonRes({ ok: true, deduped: true, tx_id: tripA.tx_id, scan_id: tripA.tx_id });
    return jsonRes({ ok: true, deduped: false, tx_id: tripB.tx_id, scan_id: 'obd_x', row: 9 });
  });
  const infos = [];
  const res = await flushOutbox(SETTINGS, null, { onItemResult: async (i) => { infos.push(i); await mockOnItemResult(i); } });
  assert.equal(res.flushed, 2);
  assert.equal(res.deduped, 1);
  assert.equal(res.uploaded, 1);
  assert.equal(res.failed, 0);
  assert.equal(res.remaining, 0);
  assert.deepEqual((await listOutbox()), []);
  assert.equal((await getQrTrip(tripA.tx_id)).status, 'DUPLICATE');
  assert.equal((await getQrTrip(tripB.tx_id)).status, 'UPLOADED');
  assert.deepEqual(infos.map((i) => i.status), ['DUPLICATE', 'UPLOADED']);
  assert.equal(infos[0].deduped, true);
  assert.equal(infos[1].deduped, false);
});

test('G4. 빈 ACK({}) · 다른 tx_id ACK · ok:false ACK — 성공으로 오인해 큐에서 제거하지 않는다', async () => {
  await clearAllLocalData();
  const trip = V1.original_trip;
  const { outboxItem, qrRecord } = makeQrOutboxAndTrip(trip);
  await upsertQrTrip(qrRecord);
  await addOutboxItem(outboxItem);

  // 1) 빈 ACK ({} — ok 없음)
  installFetch(() => jsonRes({}));
  let infos = [];
  let res = await flushOutbox(SETTINGS, null, { onItemResult: async (i) => { infos.push(i); await mockOnItemResult(i); } });
  assert.equal(res.flushed, 0);
  assert.equal(res.failed, 1);
  assert.equal(res.remaining, 1);
  assert.equal((await listOutbox()).length, 1);
  let kept = (await listOutbox())[0];
  assert.equal(kept.status, 'failed');
  assert.equal(kept.fatal, true);
  assert.ok(kept.last_error.includes('ACK 없음'));
  assert.deepEqual(kept.payload, outboxItem.payload);
  assert.equal((await getQrTrip(trip.tx_id)).status, 'FAILED');
  assert.equal(infos[0].status, 'FAILED');
  assert.equal(infos[0].fatal, true);

  // 2) 다른 tx_id ACK (ok:true, tx_id 불일치)
  installFetch(() => jsonRes({ ok: true, deduped: false, tx_id: 'nbt_20261225_083015_0001', scan_id: 'obd_z' }));
  infos = [];
  res = await flushOutbox(SETTINGS, null, { includeFailed: true, onItemResult: async (i) => { infos.push(i); await mockOnItemResult(i); } });
  assert.equal(res.flushed, 0);
  assert.equal(res.failed, 1);
  assert.equal(res.remaining, 1);
  assert.equal((await listOutbox()).length, 1);
  kept = (await listOutbox())[0];
  assert.equal(kept.status, 'failed');
  assert.ok(kept.last_error.includes('ACK tx_id 불일치'));
  assert.deepEqual(kept.payload, outboxItem.payload);
  const qr = await getQrTrip(trip.tx_id);
  assert.equal(qr.status, 'FAILED');
  assert.ok(qr.last_error.includes('ACK tx_id 불일치'));
  assert.deepEqual(qr.payload, trip);
  assert.equal(infos[0].status, 'FAILED');

  // 3) ok:false 응답 (callGas 가 fatal 로 변환) — 여전히 보존
  installFetch(() => jsonRes({ ok: false, code: 'BAD_REQUEST', error: 'bad payload' }));
  infos = [];
  res = await flushOutbox(SETTINGS, null, { includeFailed: true, onItemResult: async (i) => { infos.push(i); await mockOnItemResult(i); } });
  assert.equal(res.flushed, 0);
  assert.equal(res.failed, 1);
  assert.equal((await listOutbox()).length, 1);
  assert.equal((await getQrTrip(trip.tx_id)).status, 'FAILED');
  assert.ok(infos[0].error.message.includes('bad payload'));

  // 4) 단건 재시도 함수 — 성공 시에만 제거
  installFetch((body) => jsonRes({ ok: true, deduped: false, tx_id: body.payload.tx_id, scan_id: 'obd_q', row: 12 }));
  const rInfo = [];
  const retry = await retryOutboxItem(SETTINGS, trip.tx_id, { onItemResult: async (i) => { rInfo.push(i); await mockOnItemResult(i); } });
  assert.equal(retry.found, true);
  assert.equal(retry.ok, true);
  assert.equal(retry.status, 'UPLOADED');
  assert.equal(retry.remaining, 0);
  assert.deepEqual((await listOutbox()), []);
  assert.equal((await getQrTrip(trip.tx_id)).status, 'UPLOADED');
  assert.equal(rInfo[0].status, 'UPLOADED');
  // 없는 항목 재시도
  const missing = await retryOutboxItem(SETTINGS, trip.tx_id);
  assert.equal(missing.found, false);
});

test('G5. enqueueAction — synced/uploaded/deduped/failed 반환값 및 오프라인 큐', async () => {
  await clearAllLocalData();
  installFetch((body) => jsonRes({ ok: true, deduped: false, tx_id: body.payload.tx_id }));
  const res = await enqueueAction(SETTINGS, 'append_obd', { tx_id: 'nbt_boot_88_1', memo: 'x' }, 'nbt_boot_88_1');
  assert.equal(res.queued, true);
  assert.equal(res.synced, true);
  assert.equal(res.uploaded, 1);
  assert.equal(res.deduped, 0);
  assert.equal(res.failed, 0);
  assert.equal((await listOutbox()).length, 0);

  // GAS 미설정 → 큐에 보관
  const off = await enqueueAction({ gasUrl: '', apiToken: '' }, 'append_obd', { tx_id: 'nbt_boot_88_2' }, 'nbt_boot_88_2');
  assert.equal(off.synced, false);
  assert.equal(off.remaining, 1);
  assert.equal((await listOutbox()).length, 1);
  await clearAllLocalData();
});

test('G6. 빈 outbox 항목 제거 API · removeOutboxItem', async () => {
  await clearAllLocalData();
  await addOutboxItem({ tx_id: 'x1', action: 'append_obd', payload: {} });
  await removeOutboxItem('x1');
  assert.equal((await listOutbox()).length, 0);
});

/* -------------------------------------------------------------------------- */
/* H. Legacy 16 regression (shared with tests/verify.html)                     */
/* -------------------------------------------------------------------------- */
registerVerifyCases({
  test: (name, fn) => test(`H.regression: ${name}`, fn),
  eq: (actual, expected, msg = '') => assert.strictEqual(actual, expected, msg),
  approx: (actual, expected, tol = 0.05, msg = '') => {
    assert.ok(actual !== null && actual !== undefined && Math.abs(actual - expected) <= tol, `${msg} expected ~${expected}, got ${actual}`);
  }
});

/* -------------------------------------------------------------------------- */
/* I. jsQR vendor smoke                                                        */
/* -------------------------------------------------------------------------- */
test('I1. js/vendor/jsqr.js — 로컬 ESM 번들 로드, Apache-2.0 헤더, 외부 CDN 참조 없음', () => {
  assert.equal(typeof jsQR, 'function');
  const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'vendor', 'jsqr.js'), 'utf8');
  assert.ok(src.includes('Apache-2.0'), 'Apache-2.0 라이선스 명시');
  assert.ok(src.includes('cozmo/jsQR'), '원본 저장소 명시');
  assert.ok(!/cdn\.jsdelivr|unpkg\.com|cdnjs\./.test(src.slice(0, 800)), 'runtime CDN 참조 없음');
  const license = fs.readFileSync(path.join(__dirname, '..', 'js', 'vendor', 'jsqr.LICENSE.txt'), 'utf8');
  assert.ok(license.includes('Apache License'));
  // Node 에서는 DOM 이 없으므로 BarcodeDetector 지원은 false
  return isBarcodeDetectorSupported().then((ok) => assert.equal(ok, false));
});

/* -------------------------------------------------------------------------- */
/* J. KST 표시 시각 헬퍼 formatKstTimestamp_ (v11) — UTC Z → Asia/Seoul, 나이브 무시프트 */
/* -------------------------------------------------------------------------- */
test('J1. formatKstTimestamp_ — UTC ISO 8601 Z 는 Asia/Seoul(+9h) 벽시계로 변환', () => {
  assert.equal(formatKstTimestamp_('2026-12-26T00:14:39Z'), '2026-12-26 09:14');
  assert.equal(formatKstTimestamp_('2026-12-26T00:57:22Z'), '2026-12-26 09:57');
  assert.equal(formatKstTimestamp_('2026-12-25T09:44:40Z'), '2026-12-25 18:44');
  assert.equal(formatKstTimestamp_('2026-12-25T11:39:32.964Z'), '2026-12-25 20:39');
  // 날짜·자리수 경계: UTC 15:30 → KST 다음 날 00:30 (h24 '24:30' 금지)
  assert.equal(formatKstTimestamp_('2026-12-25T15:30:00Z'), '2026-12-26 00:30');
  assert.equal(formatKstTimestamp_('2026-12-25T23:59:59+00:00'), '2026-12-26 08:59');
  assert.equal(formatKstTimestamp_('2026-12-26T09:14:00+09:00'), '2026-12-26 09:14');
  assert.equal(formatKstTimestamp_('2026-12-26T09:14:00+0900'), '2026-12-26 09:14');
});

test('J2. formatKstTimestamp_ — 타임존 없는 스탬프는 +9h 이동 없이 자리수만 정규화', () => {
  assert.equal(formatKstTimestamp_('2026-12-26 9:14'), '2026-12-26 09:14');
  assert.equal(formatKstTimestamp_('2026-12-26T09:14'), '2026-12-26 09:14');
  assert.equal(formatKstTimestamp_('2026-12-26 09:14:39'), '2026-12-26 09:14');
  assert.equal(formatKstTimestamp_(' 2026-12-25 18:44 '), '2026-12-25 18:44');
});

test('J3. formatKstTimestamp_ — 결측/null/undefined/공백은 "시각 미기록" (new Date("") 금지)', () => {
  assert.equal(formatKstTimestamp_(''), '시각 미기록');
  assert.equal(formatKstTimestamp_('   '), '시각 미기록');
  assert.equal(formatKstTimestamp_(null), '시각 미기록');
  assert.equal(formatKstTimestamp_(undefined), '시각 미기록');
  assert.equal(formatKstTimestamp_('not-a-date'), 'not-a-date');
});

/* -------------------------------------------------------------------------- */
/* K. 사진첩(갤러리) 이미지 QR 해독 (v16) — 실제 QR PNG 픽스처                      */
/* -------------------------------------------------------------------------- */
const GALLERY_FIX_PURE = path.join(__dirname, 'fixtures', 'qr_f11qr_v1_p1.png');
const GALLERY_FIX_PHOTO = path.join(__dirname, 'fixtures', 'qr_f11qr_v1_p1_photo.png');

/** 외부 의존성 없이 8-bit RGB/RGBA 비인터레이스 PNG → RGBA ImageData 로 읽는다. */
function readPngRgba(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
  let off = 8;
  let width = 0; let height = 0; let bitDepth = 0; let colorType = 0; let interlace = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  assert.equal(bitDepth, 8, '8-bit PNG only');
  assert.equal(interlace, 0, 'non-interlaced PNG only');
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
  assert.ok(channels, `unsupported color type ${colorType}`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = new Uint8ClampedArray(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    for (let x = 0; x < stride; x++) {
      const rv = raw[p + x];
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v;
      if (filter === 0) v = rv;
      else if (filter === 1) v = rv + a;
      else if (filter === 2) v = rv + b;
      else if (filter === 3) v = rv + ((a + b) >> 1);
      else if (filter === 4) {
        const pa = Math.abs(b - c); const pb = Math.abs(a - c); const pc = Math.abs(a + b - 2 * c);
        v = rv + ((pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c));
      } else throw new Error(`bad PNG filter ${filter}`);
      cur[x] = v & 0xff;
    }
    p += stride;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (channels === 4) { out[o] = cur[x * 4]; out[o + 1] = cur[x * 4 + 1]; out[o + 2] = cur[x * 4 + 2]; out[o + 3] = cur[x * 4 + 3]; }
      else if (channels === 3) { out[o] = cur[x * 3]; out[o + 1] = cur[x * 3 + 1]; out[o + 2] = cur[x * 3 + 2]; out[o + 3] = 255; }
      else { out[o] = cur[x]; out[o + 1] = cur[x]; out[o + 2] = cur[x]; out[o + 3] = 255; }
    }
    const swap = prev; prev = cur; cur = swap;
  }
  return { width, height, data: out };
}

test('K1. decodeQrFromImageData — 실제 QR PNG 픽스처(F11QR v1 배치 1 p1)를 그대로 해독 → 원문 일치', () => {
  const img = readPngRgba(GALLERY_FIX_PURE);
  assert.equal(img.width, img.height);
  assert.equal(decodeQrFromImageData(img), V1.qr_text);
  assert.equal(decodeQrFromImageData(null), null);
  assert.equal(decodeQrFromImageData({}), null);
});

test('K2. decodeQrFromImageData — 카메라와 같은 수집기(QrTripCollector)로 바로 수신 → 페이지 완료·주행 1건', () => {
  const img = readPngRgba(GALLERY_FIX_PHOTO);
  assert.ok(img.width > 1000 && img.height > 1000, 'photo fixture is large (crop/shrink 대상)');
  // 픽스처는 화면 사진처럼 QR 이 가운데 작게(220px) 들어 있다 — 크롭·확대는 브라우저 canvas 테스트(Playwright)에서 검증
  const collector = new QrTripCollector();
  const res = collector.addPage(V1.qr_text);
  assert.equal(res.accepted, true);
  assert.equal(res.complete, true);
  assert.equal(collector.trips.length, 1);
  assert.equal(collector.trips[0].tx_id, V1.decoded_trip.tx_id);
});

test('K3. buildQrGalleryAttempts — 전체 축소 1600/1024/640 + 중앙 크롭 60%/30%, 중복 제거', () => {
  // 큰 사진 1500×2100
  const big = buildQrGalleryAttempts(1500, 2100);
  const full = big.filter((a) => a.sx === 0 && a.sy === 0 && a.sw === 1500 && a.sh === 2100);
  assert.equal(full.length, 3, '전체 이미지 축소 시도 3단계');
  assert.equal(Math.max(full[0].tw, full[0].th), 1600);
  assert.equal(Math.max(full[1].tw, full[1].th), 1024);
  assert.equal(Math.max(full[2].tw, full[2].th), 640);
  assert.ok(Math.abs(full[0].tw / full[0].th - 1500 / 2100) < 0.01, '가로세로 비 유지');
  // 중앙 크롭: 짧은 변 1500 의 60% = 900, 30% = 450 — 정사각·중앙 정렬·최대 1024 확대
  const crops = big.filter((a) => a.sw === a.sh);
  assert.equal(crops.length, 2);
  assert.deepEqual([crops[0].sw, crops[0].sx, crops[0].sy, crops[0].tw], [900, 300, 600, 1024]);
  assert.deepEqual([crops[1].sw, crops[1].sx, crops[1].sy, crops[1].tw, crops[1].th], [450, 525, 825, 900, 900]);
  // 중복 없음
  const keys = new Set(big.map((a) => JSON.stringify(a)));
  assert.equal(keys.size, big.length);
  // 작은 이미지: 축소 시도는 중복 제거되어 1개만(축소 안 함), 크롭은 최대 2배까지만 확대
  const small = buildQrGalleryAttempts(400, 300);
  assert.equal(small.filter((a) => a.sx === 0 && a.sy === 0).length, 1);
  assert.deepEqual(small.filter((a) => a.sx === 0 && a.sy === 0).map((a) => [a.tw, a.th]), [[400, 300]]);
  assert.deepEqual(small.filter((a) => a.sw === a.sh).map((a) => [a.sw, a.tw]), [[180, 360], [90, 180]]);
  // 파일이 없으면 null (DOM 없는 Node 에서도 안전)
  return decodeQrFromImageFile(null).then((r) => assert.equal(r, null));
});

/* -------------------------------------------------------------------------- */
/* L. 카메라 검은 화면 수정 (v17) — 제약 폴백·즉시 play·정직한 진단                */
/* -------------------------------------------------------------------------- */
class FakeTrack {
  constructor() { this.readyState = 'live'; this.stopped = false; this.listeners = {}; }
  stop() { this.stopped = true; this.readyState = 'ended'; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
}
class FakeStream {
  constructor() { this.track = new FakeTrack(); }
  getTracks() { return [this.track]; }
  getVideoTracks() { return [this.track]; }
}
class FakeVideo extends EventTarget {
  constructor() {
    super();
    this.readyState = 0;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.paused = true;
    this.muted = false;
    this.defaultMuted = false;
    this.playsInline = false;
    this.autoplay = false;
    this.attrs = {};
    this.srcObject = null;
    this.playCalls = 0;
    this.playError = null;
    this.onPlay = null;
  }
  setAttribute(k, v) { this.attrs[k] = v; }
  play() {
    this.playCalls++;
    if (this.playError) return Promise.reject(this.playError);
    if (this.onPlay) this.onPlay();
    else this.paused = false;
    return Promise.resolve();
  }
  pause() { this.paused = true; }
}

/** Node 20 전역 navigator 를 모의 getUserMedia 로 바꿔 실행하고 반드시 원래대로 돌린다. */
async function withMockGetUserMedia(gum, fn) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: gum } } });
  try { return await fn(); }
  finally {
    if (prev) Object.defineProperty(globalThis, 'navigator', prev);
    else { try { delete globalThis.navigator; } catch { /* noop */ } }
  }
}

test('L1. v17 카메라 제약 — 1차 1280×720 ideal + 단순 폴백 2단계(순서 고정·동결)', () => {
  assert.equal(QR_CAMERA_ATTEMPTS.length, 3);
  assert.equal(QR_CAMERA_ATTEMPTS[0], QR_CAMERA_CONSTRAINTS);
  assert.deepEqual(QR_CAMERA_ATTEMPTS[1], { video: { facingMode: { ideal: 'environment' } }, audio: false });
  assert.deepEqual(QR_CAMERA_ATTEMPTS[2], { video: true, audio: false });
  assert.equal(QR_CAMERA_CONSTRAINTS.video.width.ideal, 1280);
  assert.equal(QR_CAMERA_CONSTRAINTS.video.height.ideal, 720);
  assert.ok(Object.isFrozen(QR_CAMERA_FALLBACK_CONSTRAINTS) && Object.isFrozen(QR_CAMERA_FALLBACK_CONSTRAINTS[0].video));
  assert.equal(QR_VIDEO_READY_TIMEOUT_MS, 2500);
});

test('L2. prepareVideoElement — srcObject 전에 muted/defaultMuted/playsInline/autoplay + 속성 4종', () => {
  const v = new FakeVideo();
  prepareVideoElement(v);
  assert.equal(v.muted, true);
  assert.equal(v.defaultMuted, true);
  assert.equal(v.playsInline, true);
  assert.equal(v.autoplay, true);
  for (const a of ['playsinline', 'webkit-playsinline', 'muted', 'autoplay']) assert.ok(a in v.attrs, a);
  assert.equal(isVideoPlayable(v), false, '프레임 0×0 이면 재생 아님');
});

test('L3. QrCameraScanner.start — 1·2차 0×0 정지 → 스트림 정리 후 3차(video:true)에서 재생 성공', async () => {
  const calls = [];
  const streams = [new FakeStream(), new FakeStream(), new FakeStream()];
  let streamIndex = 0;
  const video = new FakeVideo();
  const order = [];
  const origSetAttr = video.setAttribute.bind(video);
  video.setAttribute = (k, val) => { order.push(`attr:${k}`); origSetAttr(k, val); };
  let src = null;
  Object.defineProperty(video, 'srcObject', {
    get: () => src,
    set: (s) => { order.push('srcObject'); src = s; },
    configurable: true
  });
  video.onPlay = () => {
    video.paused = false;
    if (video.srcObject === streams[2]) {
      setTimeout(() => {
        video.readyState = 4; video.videoWidth = 640; video.videoHeight = 480;
        video.dispatchEvent(new Event('loadeddata'));
      }, 5);
    }
  };
  const statuses = [];
  const scanner = new QrCameraScanner({
    video, readyTimeoutMs: 30, intervalMs: 1000,
    onStatus: (s) => statuses.push(s.phase)
  });
  await withMockGetUserMedia(async (c) => { calls.push(c); return streams[streamIndex++]; }, async () => {
    await scanner.start();
    try {
      assert.equal(calls.length, 3);
      assert.deepEqual(calls[0], QR_CAMERA_CONSTRAINTS);
      assert.deepEqual(calls[1], QR_CAMERA_FALLBACK_CONSTRAINTS[0]);
      assert.deepEqual(calls[2], QR_CAMERA_FALLBACK_CONSTRAINTS[1]);
      assert.equal(streams[0].track.stopped, true, '1차 실패 스트림 정리');
      assert.equal(streams[1].track.stopped, true, '2차 실패 스트림 정리');
      assert.equal(streams[2].track.stopped, false, '3차 성공 스트림은 유지');
      assert.equal(video.srcObject, streams[2]);
      assert.equal(scanner.isRunning, true);
      const srcIdx = order.indexOf('srcObject');
      assert.ok(srcIdx > 0, 'srcObject 대입 기록');
      for (const a of ['muted', 'playsinline', 'webkit-playsinline', 'autoplay']) {
        const idx = order.indexOf(`attr:${a}`);
        assert.ok(idx >= 0 && idx < srcIdx, `${a} 속성이 srcObject 보다 먼저`);
      }
      assert.equal(statuses.filter((s) => s === 'retrying').length, 2);
      assert.equal(statuses[statuses.length - 1], 'playing');
    } finally { scanner.stop(); }
  });
});

test('L4. QrCameraScanner.start — 3차까지 0×0·일시정지면 조용한 검은 화면 대신 VIDEO_NO_FRAMES + 진단 값', async () => {
  const streams = [new FakeStream(), new FakeStream(), new FakeStream()];
  let streamIndex = 0;
  const calls = [];
  const video = new FakeVideo();
  video.playError = Object.assign(new Error('play() blocked'), { name: 'NotAllowedError' });
  const scanner = new QrCameraScanner({ video, readyTimeoutMs: 20 });
  await withMockGetUserMedia(async (c) => { calls.push(c); return streams[streamIndex++]; }, async () => {
    await assert.rejects(() => scanner.start(), (err) => {
      assert.equal(err.code, 'VIDEO_NO_FRAMES');
      assert.equal(err.diagnostic.readyState, 0);
      assert.equal(err.diagnostic.videoWidth, 0);
      assert.equal(err.diagnostic.videoHeight, 0);
      assert.equal(err.diagnostic.paused, true);
      assert.equal(err.diagnostic.trackReadyState, 'live');
      assert.equal(err.diagnostic.errName, 'NotAllowedError');
      assert.match(err.message, /0×0/);
      assert.match(err.message, /readyState=0/);
      return true;
    });
    assert.equal(calls.length, 3);
    for (const s of streams) assert.equal(s.track.stopped, true, '모든 실패 스트림 정리');
    assert.equal(scanner.isRunning, false);
    assert.equal(video.srcObject, null);
  });
});

test('L5. waitForVideoReady·formatVideoDiagnostic — play() 거부를 삼키지 않고 errName 으로 남긴다', async () => {
  const v = new FakeVideo();
  v.playError = Object.assign(new Error('blocked'), { name: 'NotAllowedError' });
  const res = await waitForVideoReady(v, { timeoutMs: 25 });
  assert.equal(res.ok, false);
  assert.equal(res.errName, 'NotAllowedError');
  assert.equal(res.playError.name, 'NotAllowedError');
  assert.ok(v.playCalls >= 1, '즉시 play() 호출');
  assert.equal(formatVideoDiagnostic(res), '0×0, readyState=0, paused=true, track.readyState=none, err=NotAllowedError');
  assert.equal(
    formatVideoDiagnostic({ videoWidth: 1280, videoHeight: 720, readyState: 4, paused: false, trackReadyState: 'live' }),
    '1280×720, readyState=4, paused=false, track.readyState=live'
  );
  const d = describeVideoState(v, v.playError);
  assert.deepEqual([d.readyState, d.videoWidth, d.videoHeight, d.paused, d.trackReadyState, d.errName], [0, 0, 0, true, 'none', 'NotAllowedError']);
});

test('L6. waitForVideoReady — play() 즉시 호출 후 loadedmetadata 때 재시도해 재생 확인(ok:true)', async () => {
  const v = new FakeVideo();
  let plays = 0;
  v.play = () => {
    plays++;
    if (plays >= 2) { v.paused = false; v.readyState = 4; v.videoWidth = 1280; v.videoHeight = 720; }
    return Promise.resolve();
  };
  setTimeout(() => v.dispatchEvent(new Event('loadedmetadata')), 10);
  const res = await waitForVideoReady(v, { timeoutMs: 1000 });
  assert.equal(res.ok, true);
  assert.ok(plays >= 2, '메타데이터 이벤트에서 play() 재시도');
  assert.equal(res.videoWidth, 1280);
  assert.equal(res.videoHeight, 720);
  assert.equal(res.paused, false);
  assert.equal(res.readyState, 4);
});

/* -------------------------------------------------------------------------- */
/* M. v19 렌즈 저장·검은 화면 자동 우회·수동 렌즈 전환                                  */
/* -------------------------------------------------------------------------- */
class LensTrack extends FakeTrack {
  constructor(deviceId) { super(); this.deviceId = deviceId; }
  getSettings() { return { deviceId: this.deviceId }; }
}
class LensStream {
  constructor(deviceId) { this.deviceId = deviceId; this.track = new LensTrack(deviceId); }
  getTracks() { return [this.track]; }
  getVideoTracks() { return [this.track]; }
}
class EmptyStream {
  constructor() { this.track = new FakeTrack(); }
  getTracks() { return [this.track]; }
  getVideoTracks() { return [this.track]; }
}

function makeFakeStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); }
  };
}

const LENS_DEVICES = [
  { kind: 'videoinput', deviceId: 'cam-front', label: 'Camera 1, Facing front, Orientation 270' },
  { kind: 'videoinput', deviceId: 'cam-ultra', label: 'Camera 0, Facing back, Orientation 90' },
  { kind: 'videoinput', deviceId: 'cam-wide', label: 'Camera 2, Facing back, Orientation 90' },
  { kind: 'videoinput', deviceId: 'cam-tele', label: 'Camera 3, Facing back, Orientation 90' },
  { kind: 'audioinput', deviceId: 'mic-1', label: 'Microphone' }
];

function exactDeviceIdOf_(constraints) {
  return constraints && constraints.video && constraints.video.deviceId && constraints.video.deviceId.exact;
}

/**
 * 렌즈별 가짜 카메라 하네스.
 * - cameraFor(constraints) → { deviceId } | 'empty'(0×0 프레임 없음) | Error(throw)
 * - blackLenses 에 든 deviceId 는 검은 프레임 표본(maxLuma 0 / avgLuma 0)
 */
function makeLensHarness({ cameraFor, blackLenses = new Set(), devices = LENS_DEVICES } = {}) {
  const video = new FakeVideo();
  video.onPlay = () => {
    video.paused = false;
    if (video.srcObject && video.srcObject.deviceId) {
      setTimeout(() => {
        if (video.srcObject && video.srcObject.deviceId) {
          video.readyState = 4;
          video.videoWidth = 640;
          video.videoHeight = 480;
          video.dispatchEvent(new Event('loadeddata'));
        }
      }, 5);
    }
  };
  const calls = [];
  const statuses = [];
  const gum = async (constraints) => {
    calls.push(constraints);
    const res = cameraFor(constraints, calls.length);
    if (res instanceof Error) throw res;
    if (res === 'empty') return new EmptyStream();
    return new LensStream(res.deviceId);
  };
  const enumerateDevicesFn = async () => devices;
  const blackFrameSampler = (v) => {
    const id = v && v.srcObject && v.srcObject.deviceId;
    return blackLenses.has(id) ? { maxLuma: 0, avgLuma: 0 } : { maxLuma: 210, avgLuma: 120 };
  };
  return { video, calls, statuses, gum, enumerateDevicesFn, blackFrameSampler };
}

test('M1. v19 렌즈 라벨 분류·짧은 이름·후면 우선 정렬·검은 화면 경계값', () => {
  assert.equal(QR_CAMERA_STORAGE_KEY, 'f11_qr_camera_device_id');
  assert.equal(QR_CAMERA_LABEL_STORAGE_KEY, 'f11_qr_camera_label');
  assert.equal(QR_BLACK_FRAME_CHECK_MS, 350);
  assert.equal(QR_BLACK_FRAME_MAX_LUMA, 8);
  assert.equal(QR_BLACK_FRAME_AVG_LUMA, 3);
  assert.equal(isRearCameraLabel('Camera 0, Facing back, Orientation 90'), true);
  assert.equal(isRearCameraLabel('Camera 1, Facing front, Orientation 270'), false);
  assert.equal(isRearCameraLabel('후면 카메라'), true);
  assert.equal(isRearCameraLabel('전면 카메라'), false);
  assert.equal(isRearCameraLabel('back camera 2'), true);
  assert.equal(isRearCameraLabel('USB Camera'), true, '전면 표기가 없으면 후면 후보');
  assert.equal(shortCameraLabel('Camera 2, Facing back, Orientation 90'), '후면 2');
  assert.equal(shortCameraLabel('Camera 1, Facing front, Orientation 270'), '전면 1');
  assert.equal(shortCameraLabel('후면 카메라'), '후면');
  assert.equal(shortCameraLabel('', 2), '렌즈 3');
  assert.equal(shortCameraLabel('fake_device_0'), 'fake_device_0');
  const ordered = orderCameraCandidates(LENS_DEVICES);
  assert.deepEqual(ordered.map((c) => c.deviceId), ['cam-ultra', 'cam-wide', 'cam-tele', 'cam-front'], '후면 후보 우선 → 전면');
  assert.equal(ordered[0].shortLabel, '후면 0');
  assert.equal(ordered[0].rear, true);
  assert.equal(ordered[3].rear, false);
  const filtered = orderCameraCandidates([
    { kind: 'videoinput', deviceId: '', label: 'Camera 0, Facing back' },
    { kind: 'videoinput', deviceId: 'a', label: 'back camera' },
    { kind: 'videoinput', deviceId: 'a', label: 'back camera' },
    { kind: 'audioinput', deviceId: 'mic', label: 'Mic' }
  ]);
  assert.deepEqual(filtered.map((c) => c.deviceId), ['a'], '빈 deviceId·중복·audioinput 제외');
  assert.equal(isBlackFrameSample({ maxLuma: 7.9, avgLuma: 2.9 }), true);
  assert.equal(isBlackFrameSample({ maxLuma: 8, avgLuma: 0 }), false);
  assert.equal(isBlackFrameSample({ maxLuma: 0, avgLuma: 3 }), false);
  assert.equal(isBlackFrameSample(null), false);
  assert.deepEqual(deviceCameraConstraints('abc'), { video: { deviceId: { exact: 'abc' } }, audio: false });
  assert.equal(deviceCameraConstraints('abc').audio, false);
});

test('M1b. isBlackFrame — 검은 표본이 ~delayMs 간격 2회 연속일 때만 true, 첫 표본이 밝으면 지연 없이 false', async () => {
  let calls = 0;
  const t0 = Date.now();
  const bright = await isBlackFrame({}, { delayMs: 80, sampler: () => { calls++; return { maxLuma: 120, avgLuma: 80 }; } });
  assert.equal(bright, false);
  assert.equal(calls, 1, '밝으면 한 번만 표본');
  assert.ok(Date.now() - t0 < 60, '밝으면 지연 없음');
  calls = 0;
  const black = await isBlackFrame({}, { delayMs: 25, sampler: () => { calls++; return { maxLuma: 1, avgLuma: 0.5 }; } });
  assert.equal(black, true);
  assert.equal(calls, 2, '검으면 delayMs 뒤 두 번째 표본');
  let n = 0;
  const flicker = await isBlackFrame({}, { delayMs: 5, sampler: () => (++n === 1 ? { maxLuma: 0, avgLuma: 0 } : { maxLuma: 60, avgLuma: 40 }) });
  assert.equal(flicker, false, '첫 표본만 검고 다음이 밝으면 살아 있는 렌즈');
  assert.equal(await isBlackFrame({}, { delayMs: 5, sampler: () => null }), false, '표본을 못 얻으면 검은 화면으로 단정하지 않음');
  assert.equal(sampleVideoLuma(null), null);
});

test('M2. v19 저장된 deviceId 를 start() 에서 가장 먼저 시도하고 성공 시 렌즈 라벨·인덱스를 상태로 알린다', async () => {
  const storage = makeFakeStorage({
    [QR_CAMERA_STORAGE_KEY]: 'cam-tele',
    [QR_CAMERA_LABEL_STORAGE_KEY]: 'Camera 3, Facing back, Orientation 90'
  });
  const h = makeLensHarness({ cameraFor: (c) => ({ deviceId: exactDeviceIdOf_(c) || 'cam-ultra' }) });
  const scanner = new QrCameraScanner({
    video: h.video, readyTimeoutMs: 30, intervalMs: 1000,
    storage, blackFrameCheckMs: 5, blackFrameSampler: h.blackFrameSampler,
    enumerateDevicesFn: h.enumerateDevicesFn,
    onStatus: (s) => h.statuses.push(s)
  });
  await withMockGetUserMedia(h.gum, async () => {
    await scanner.start();
    try {
      assert.equal(h.calls.length, 1, '저장된 렌즈 하나만 시도');
      assert.deepEqual(h.calls[0], deviceCameraConstraints('cam-tele'));
      assert.equal(scanner.activeDeviceId, 'cam-tele');
      assert.equal(storage.getItem(QR_CAMERA_STORAGE_KEY), 'cam-tele');
      assert.equal(storage.getItem(QR_CAMERA_LABEL_STORAGE_KEY), 'Camera 3, Facing back, Orientation 90');
      assert.equal(h.statuses.filter((s) => s.phase === 'cameras').length, 1, '카메라 목록 1회 통지');
      const playing = h.statuses.filter((s) => s.phase === 'playing').pop();
      assert.ok(playing, 'playing 상태 통지');
      assert.equal(playing.deviceId, 'cam-tele');
      assert.equal(playing.shortLabel, '후면 3');
      assert.equal(playing.cameraIndex, 2, '후면 우선 정렬 [ultra, wide, tele, front] 의 3번째');
      assert.equal(playing.cameraCount, 4);
      assert.equal(scanner.getCameras().length, 4);
    } finally { scanner.stop(); }
  });
});

test('M3. v19 검은 화면 렌즈(깨진 기본 후면 카메라)는 2회 표본으로 판정해 다음 후면 deviceId 로 자동 전환·저장', async () => {
  const storage = makeFakeStorage();
  const h = makeLensHarness({
    cameraFor: (c) => ({ deviceId: exactDeviceIdOf_(c) || 'cam-ultra' }), // 제네릭 기본 카메라 = 깨진 광각
    blackLenses: new Set(['cam-ultra'])
  });
  const scanner = new QrCameraScanner({
    video: h.video, readyTimeoutMs: 30, intervalMs: 1000,
    storage, blackFrameCheckMs: 5, blackFrameSampler: h.blackFrameSampler,
    enumerateDevicesFn: h.enumerateDevicesFn,
    onStatus: (s) => h.statuses.push(s)
  });
  await withMockGetUserMedia(h.gum, async () => {
    await scanner.start();
    try {
      assert.equal(h.calls.length, 2, '제네릭 1회(깨진 기본 카메라) → 다음 후면 렌즈 1회');
      assert.deepEqual(h.calls[0], QR_CAMERA_CONSTRAINTS, '1차는 v17 제네릭 제약');
      assert.equal(exactDeviceIdOf_(h.calls[0]), undefined);
      assert.equal(exactDeviceIdOf_(h.calls[1]), 'cam-wide', '깨진 cam-ultra 는 건너뛰고 다음 후면 cam-wide');
      assert.deepEqual(h.calls[1], { video: { deviceId: { exact: 'cam-wide' } }, audio: false });
      assert.equal(scanner.activeDeviceId, 'cam-wide');
      assert.equal(storage.getItem(QR_CAMERA_STORAGE_KEY), 'cam-wide');
      assert.equal(storage.getItem(QR_CAMERA_LABEL_STORAGE_KEY), 'Camera 2, Facing back, Orientation 90');
      const blackRetry = h.statuses.find((s) => s.phase === 'retrying' && s.reason === 'black-frame');
      assert.ok(blackRetry, '검은 화면 자동 전환 상태 통지');
      assert.equal(blackRetry.diagnostic.blackFrame, true);
      assert.equal(blackRetry.deviceId, 'cam-ultra');
      const playing = h.statuses.filter((s) => s.phase === 'playing').pop();
      assert.equal(playing.deviceId, 'cam-wide');
      assert.equal(playing.shortLabel, '후면 2');
    } finally { scanner.stop(); }
  });
});

test('M4. v19 0×0 으로 멈춘 저장 렌즈 → 다른 후면 deviceId 로 자동 전진(검은 렌즈도 건너뜀)', async () => {
  const storage = makeFakeStorage({ [QR_CAMERA_STORAGE_KEY]: 'cam-saved' });
  const devices = [
    ...LENS_DEVICES,
    { kind: 'videoinput', deviceId: 'cam-saved', label: 'Camera 4, Facing back, Orientation 90' }
  ];
  const h = makeLensHarness({
    devices,
    blackLenses: new Set(['cam-ultra']),
    cameraFor: (c) => {
      const id = exactDeviceIdOf_(c);
      if (!id) return 'empty';                 // 제네릭 제약은 0×0
      if (id === 'cam-saved') return 'empty';  // 저장 렌즈도 0×0 으로 멈춤
      return { deviceId: id };
    }
  });
  const scanner = new QrCameraScanner({
    video: h.video, readyTimeoutMs: 20, intervalMs: 1000,
    storage, blackFrameCheckMs: 5, blackFrameSampler: h.blackFrameSampler,
    enumerateDevicesFn: h.enumerateDevicesFn,
    onStatus: (s) => h.statuses.push(s)
  });
  await withMockGetUserMedia(h.gum, async () => {
    await scanner.start();
    try {
      assert.deepEqual(h.calls.map(exactDeviceIdOf_), ['cam-saved', 'cam-ultra', 'cam-wide']);
      assert.equal(scanner.activeDeviceId, 'cam-wide');
      assert.equal(storage.getItem(QR_CAMERA_STORAGE_KEY), 'cam-wide', '실제로 영상이 나온 렌즈로 저장 갱신');
      const retries = h.statuses.filter((s) => s.phase === 'retrying').map((s) => s.reason);
      assert.ok(retries.includes('no-frames'), '0×0 재시도 통지');
      assert.ok(retries.includes('black-frame'), '검은 렌즈 재시도 통지');
    } finally { scanner.stop(); }
  });
});

test('M5. v19 switchCamera() — 다음 videoinput 으로 순환 전환하고 성공한 렌즈를 localStorage 에 저장', async () => {
  const storage = makeFakeStorage({ [QR_CAMERA_STORAGE_KEY]: 'cam-wide' });
  const h = makeLensHarness({ cameraFor: (c) => ({ deviceId: exactDeviceIdOf_(c) || 'cam-wide' }) });
  const scanner = new QrCameraScanner({
    video: h.video, readyTimeoutMs: 30, intervalMs: 1000,
    storage, blackFrameCheckMs: 5, blackFrameSampler: h.blackFrameSampler,
    enumerateDevicesFn: h.enumerateDevicesFn,
    onStatus: (s) => h.statuses.push(s)
  });
  await withMockGetUserMedia(h.gum, async () => {
    await scanner.start();
    try {
      assert.equal(scanner.activeDeviceId, 'cam-wide');
      // 후면 우선 정렬: [cam-ultra, cam-wide, cam-tele, cam-front] → 다음은 cam-tele
      let info = await scanner.switchCamera();
      assert.equal(info.deviceId, 'cam-tele');
      assert.equal(info.cameraIndex, 2);
      assert.equal(info.shortLabel, '후면 3');
      assert.equal(storage.getItem(QR_CAMERA_STORAGE_KEY), 'cam-tele');
      assert.equal(storage.getItem(QR_CAMERA_LABEL_STORAGE_KEY), 'Camera 3, Facing back, Orientation 90');
      assert.deepEqual(h.calls[h.calls.length - 1], deviceCameraConstraints('cam-tele'));
      // cam-tele → cam-front → cam-ultra → cam-wide 순환
      info = await scanner.switchCamera();
      assert.equal(info.deviceId, 'cam-front');
      assert.equal(storage.getItem(QR_CAMERA_STORAGE_KEY), 'cam-front');
      info = await scanner.switchCamera();
      assert.equal(info.deviceId, 'cam-ultra');
      info = await scanner.switchCamera();
      assert.equal(info.deviceId, 'cam-wide');
      assert.equal(storage.getItem(QR_CAMERA_STORAGE_KEY), 'cam-wide');
      assert.equal(scanner.isRunning, true);
      // selectCamera(deviceId) — 지정 렌즈로 바로 전환
      info = await scanner.selectCamera('cam-tele');
      assert.equal(info.deviceId, 'cam-tele');
      assert.equal(storage.getItem(QR_CAMERA_STORAGE_KEY), 'cam-tele');
    } finally { scanner.stop(); }
  });
});

test('M6. v27 switchCamera() 로 깨진 렌즈(검은 화면)를 직접 고르면 자동 우회 없이 LENS_BLACK_FRAME 오류(렌즈 정보 포함)', async () => {
  const storage = makeFakeStorage({ [QR_CAMERA_STORAGE_KEY]: 'cam-front' });
  const h = makeLensHarness({
    cameraFor: (c) => ({ deviceId: exactDeviceIdOf_(c) || 'cam-wide' }),
    blackLenses: new Set(['cam-ultra'])
  });
  const scanner = new QrCameraScanner({
    video: h.video, readyTimeoutMs: 30, intervalMs: 1000,
    storage, blackFrameCheckMs: 5, blackFrameSampler: h.blackFrameSampler,
    enumerateDevicesFn: h.enumerateDevicesFn,
    onStatus: (s) => h.statuses.push(s)
  });
  await withMockGetUserMedia(h.gum, async () => {
    await scanner.start();
    try {
      assert.equal(scanner.activeDeviceId, 'cam-front');
      const before = h.calls.length;
      // cam-front(마지막) 다음은 cam-ultra(검은 렌즈) — 수동 선택이므로 cam-wide 로 자동 점프하지 않는다
      await assert.rejects(() => scanner.switchCamera(), (err) => {
        assert.equal(err.code, 'LENS_BLACK_FRAME');
        assert.equal(err.deviceId, 'cam-ultra');
        assert.equal(err.lensShortLabel, '후면 0');
        assert.equal(err.pinned, true);
        assert.equal(err.diagnostic.blackFrame, true);
        return true;
      });
      assert.deepEqual(h.calls.map(exactDeviceIdOf_).slice(before), ['cam-ultra'], '고른 렌즈만 시도 — 자동 점프 0회');
      assert.equal(scanner.isRunning, false);
      assert.equal(storage.getItem(QR_CAMERA_STORAGE_KEY), 'cam-front', '다른 렌즈의 저장값은 유지');
      assert.equal(h.statuses.some((s) => s.phase === 'retrying' && s.reason === 'black-frame'), false, '검은 화면 자동 전환 상태 없음');
      assert.ok(h.statuses.some((s) => s.phase === 'requesting' && s.pinned === true), '수동 고정 시도 표시');
    } finally { scanner.stop(); }
  });
});

/* -------------------------------------------------------------------------- */
/* N. v20 — F11QR v2 (NEXT6 R4) · odometer_km 계약 · outbox merge · 72열 스키마  */
/* -------------------------------------------------------------------------- */
function mkR4Trip(overrides = {}) {
  return {
    ...V1.original_trip,
    tx_id: 'nbt_20261228_083015_601',
    scanned_at: '2026-12-28T09:12:45Z',
    qr_version: 2,
    inj_c1_mg: 0.42, inj_c2_mg: -0.38, inj_c3_mg: 1.18, inj_c4_mg: -1.22, inj_max_dev_mg: 2.4,
    oil_level_mm: 64.2,
    max_fuel_temp_c: 46, rail_max_dev_bar: 18, boost_max_dev_bar: 0.14, idle_maf_kgh: 38.6,
    ibs_v: 14.28, ibs_current_a: 12.4, batt_temp_c: 18, alt_max_a: 94, egr_pct: 28.4,
    clutch_fill_mbar: [120, 95, 140, 80, 110],
    clutch_fast_ms: [24, 18, 32, 16, 22],
    vtg_oil_age: 48200, vtg_wear: 315,
    dtc_codes: '12-4A2B00-2F,18-5C1102-08',
    odometer_km: 179550,
    ...overrides
  };
}
const R4_EXT_KEY_RE = /^(qr_version|inj_.*|oil_level_mm|max_fuel_temp_c|rail_max_dev_bar|boost_max_dev_bar|idle_maf_kgh|ibs_.*|batt_temp_c|alt_max_a|egr_pct|clutch_.*|vtg_.*)$/;

test('N1. F11QR v2 벡터 4종 + v1 하위호환 벡터 — 기대값 전 필드 일치', () => {
  assert.equal(v2Vectors.length, 5);
  for (const vec of v2Vectors) {
    const page = q.decodeF11QrPage(vec.qr);
    const exp = vec.expected;
    assert.equal(page.version, exp.version, `${vec.name} version`);
    assert.equal(page.batchId, exp.batch_id, `${vec.name} batch_id`);
    assert.equal(page.pageIndex, exp.page_idx);
    assert.equal(page.pageCount, exp.page_cnt);
    assert.equal(page.tripCount, exp.trip_cnt);
    assert.equal(page.trips.length, exp.trips.length);
    for (let i = 0; i < exp.trips.length; i++) {
      const got = page.trips[i];
      const want = exp.trips[i];
      for (const [k, ev] of Object.entries(want)) {
        if (exp.version === 1 && R4_EXT_KEY_RE.test(k)) continue; // v1 은 기존 키 구성 그대로 (100% 하위호환)
        assert.deepEqual(got[k], ev, `${vec.name} trip[${i}].${k}`);
      }
      if (exp.version === 1) {
        assert.equal(got.qr_version, undefined, 'v1 trip 에는 qr_version 키를 새로 붙이지 않는다');
        assert.equal(got.odometer_km, null);
      }
    }
  }
});

test('N2. F11QR v2 인코딩 라운드트립 — R4 확장 필드·DTC·클러치·odometer_km 보존', () => {
  const trip = mkR4Trip();
  const frame = q.encodeF11QrPage([trip], { batchId: 610839776, version: 2 });
  assert.equal(frame[2], 2);
  const text = q.buildF11QrText(frame, 2);
  assert.ok(text.startsWith('F11:2:'));
  const page = q.decodeF11QrPage(text);
  assert.equal(page.version, 2);
  assert.equal(page.trips.length, 1);
  const t = page.trips[0];
  assert.equal(t.qr_version, 2);
  assert.equal(t.tx_id, trip.tx_id);
  assert.equal(t.odometer_km, 179550);
  assert.equal(t.inj_c1_mg, 0.42);
  assert.equal(t.inj_c2_mg, -0.38);
  assert.equal(t.inj_max_dev_mg, 2.4);
  assert.equal(t.oil_level_mm, 64.2);
  assert.equal(t.ibs_v, 14.28);
  assert.equal(t.ibs_current_a, 12.4);
  assert.equal(t.batt_temp_c, 18);
  assert.equal(t.alt_max_a, 94);
  assert.equal(t.egr_pct, 28.4);
  assert.deepEqual(t.clutch_fill_mbar, [120, 95, 140, 80, 110]);
  assert.deepEqual(t.clutch_fast_ms, [24, 18, 32, 16, 22]);
  assert.equal(t.vtg_oil_age, 48200);
  assert.equal(t.vtg_wear, 315);
  assert.equal(t.dtc_codes, '12-4A2B00-2F,18-5C1102-08');
  // 배치 인코딩(v2)도 같은 접두·버전
  const batch = q.encodeF11QrBatch([trip], { batchId: 5, version: 2 });
  assert.ok(batch.pages[0].qrText.startsWith('F11:2:'));
  assert.equal(q.assembleF11QrBatch(batch.pages.map((p) => p.qrText)).trips[0].odometer_km, 179550);
});

test('N3. odometer_km 계약 — 양수만 Math.round 보존, null/0/음수/비숫자 null', () => {
  assert.equal(q.normalizeOdometerKm(179550.4), 179550);
  assert.equal(q.normalizeOdometerKm('179550.6'), 179551);
  assert.equal(q.normalizeOdometerKm(1), 1);
  assert.equal(q.normalizeOdometerKm(0), null);
  assert.equal(q.normalizeOdometerKm(-5), null);
  assert.equal(q.normalizeOdometerKm(null), null);
  assert.equal(q.normalizeOdometerKm(''), null);
  assert.equal(q.normalizeOdometerKm('abc'), null);
  assert.equal(q.normalizeOdometerKm(NaN), null);
  assert.equal(q.normalizeOdometerKm(0.4), null); // 반올림 0
  // 계약 경계 1 .. 2,000,000 km (안티그래비티 와이어 계약 2026-12-28 09:10)
  assert.equal(q.F11QR_MAX_ODOMETER_KM, 2000000);
  assert.equal(q.normalizeOdometerKm(2000000), 2000000);
  assert.equal(q.normalizeOdometerKm(2000001), null);
  assert.equal(q.normalizeOdometerKm(1999999.6), 2000000);
  // v2 디코딩: bit19=0 → null
  const noOdo = { ...V1.original_trip, tx_id: 'nbt_20261228_083015_601', qr_version: 2, odometer_km: null };
  const p0 = q.decodeF11QrPage(q.buildF11QrText(q.encodeF11QrPage([noOdo], { version: 2 }), 2));
  assert.equal(p0.trips[0].odometer_km, null);
  // v1 인코더는 odometer_km 를 싣지 않고 디코딩도 null (하위호환)
  const tripV1 = { ...V1.original_trip, odometer_km: 179550 };
  const p1 = q.decodeF11QrPage(q.buildF11QrText(q.encodeF11QrPage([tripV1])));
  assert.equal(p1.version, 1);
  assert.equal(p1.trips[0].odometer_km, null);
  // payload: v2 trip → odometer_km 179550 · v1 → null
  const t2 = mkR4Trip({ odometer_km: 179550.4 });
  const page2 = q.decodeF11QrPage(q.buildF11QrText(q.encodeF11QrPage([t2], { version: 2 }), 2));
  const payload = q.buildObdPayloadFromTrip(page2.trips[0]);
  assert.equal(payload.odometer_km, 179550);
  assert.equal(payload.adapter, 'HU_NBT F11QR v2');
  assert.equal(payload.qr_version, 2);
  assert.equal(payload.inj_c1_mg, 0.42);
  assert.equal(payload.clutch_c_fill_mbar, 140);
  assert.equal(payload.clutch_e_fast_ms, 22);
  assert.equal(payload.vtg_wear, 315);
  assert.equal(payload.dtc_codes, '12-4A2B00-2F,18-5C1102-08');
  const v1payload = q.buildObdPayloadFromTrip(q.decodeF11QrPage(V1.qr_text).trips[0]);
  assert.equal(v1payload.odometer_km, null);
  assert.equal(v1payload.qr_version, 1);
  assert.equal(v1payload.inj_c1_mg, '');
  // detectMaxOdometer — odometer_km 가 있는 스캔 행에서 총 주행거리 계산
  assert.equal(detectMaxOdometer([], [{ odometer_km: payload.odometer_km }], 100000), 179550);
  assert.equal(detectMaxOdometer([], [{ odometer_km: null }], 100000), 100000);
});

test('N4. F11QR v2 거부 — 접두/버전 불일치 · 예약 ext_bitmap(bit22+, v31) · 범위 초과 · DTC/클러치 길이', () => {
  const trip = mkR4Trip();
  const text = q.buildF11QrText(q.encodeF11QrPage([trip], { version: 2 }), 2);
  throwsCode(() => q.decodeF11QrPage('F11:1:' + text.slice('F11:2:'.length)), 'PREFIX_VERSION_MISMATCH');
  throwsCode(() => q.decodeF11QrPage(q.buildF11QrText(q.encodeF11QrPage([trip]), 2)), 'PREFIX_VERSION_MISMATCH');
  // 최소 v2 레코드: tx_type1(nbt_boot_1_2) + samples1/trip_km0/trip_min1 + flags0 + bitmap0 + ext_bitmap(u32 LE) + ext
  const recBase = (extBitmap, extBytes = []) => Uint8Array.from([
    1, 1, 2,
    1, 0, 1,
    0,
    0, 0, 0, 0,
    extBitmap & 0xFF, (extBitmap >>> 8) & 0xFF, (extBitmap >>> 16) & 0xFF, (extBitmap >>> 24) & 0xFF,
    ...extBytes
  ]);
  const decRaw = (payload) => q.decodeF11QrPage(q.buildF11QrFrameRaw({ version: 2, payload }));
  // v31: bit21 은 8HP 적응값 사용 비트 — 예약 비트는 bit22..31
  throwsCode(() => decRaw(recBase(1 << 22)), 'RESERVED_EXT_BITMAP');
  throwsCode(() => decRaw(recBase(1 << 31)), 'RESERVED_EXT_BITMAP');
  throwsCode(() => decRaw(recBase(1 << 15, [0])), 'BAD_FIELD'); // DTC 0개
  throwsCode(() => decRaw(recBase(1 << 16, [...q.encodeUvarint(20001), 0, 0, 0, 0, 0, 0, 0, 0, 0])), 'OUT_OF_RANGE'); // fill 상한 초과
  throwsCode(() => decRaw(recBase(1 << 19, [...q.encodeUvarint(2000001)])), 'OUT_OF_RANGE'); // odometer 상한 초과
  // bit19=1 & 0 → null / 179550 → 179550 / 경계 2,000,000 → 2,000,000
  assert.equal(decRaw(recBase(1 << 19, [0])).trips[0].odometer_km, null);
  assert.equal(decRaw(recBase(1 << 19, [...q.encodeUvarint(179550)])).trips[0].odometer_km, 179550);
  assert.equal(decRaw(recBase(1 << 19, [...q.encodeUvarint(2000000)])).trips[0].odometer_km, 2000000);
  // 인코딩 측 범위·형식 거부
  throwsCode(() => q.encodeTripRecord(mkR4Trip({ egr_pct: 101 }), 2), 'OUT_OF_RANGE');
  throwsCode(() => q.encodeTripRecord(mkR4Trip({ dtc_codes: 'ZZ' }), 2), 'BAD_FIELD');
  throwsCode(() => q.encodeTripRecord(mkR4Trip({ odometer_km: 2000001 }), 2), 'OUT_OF_RANGE');
  // ext_bitmap 0 인 v2 레코드는 통과하고 확장 필드는 모두 null
  const zero = decRaw(recBase(0)).trips[0];
  assert.equal(zero.qr_version, 2);
  assert.equal(zero.inj_c1_mg, null);
  assert.equal(zero.odometer_km, null);
  assert.equal(zero.dtc_codes, '');
});

test('N5. r4ExtToObdCols — 배열/평면 키 평탄화 및 빈 값 처리', () => {
  const cols = q.r4ExtToObdCols({ qr_version: 2, clutch_fill_mbar: [1, 2, 3, 4, 5], clutch_fast_ms: [6, 7, 8, 9, 10], inj_c1_mg: 0.5, vtg_wear: 315 });
  assert.equal(cols.qr_version, 2);
  assert.equal(cols.inj_c1_mg, 0.5);
  assert.equal(cols.clutch_c_fill_mbar, 3);
  assert.equal(cols.clutch_d_fast_ms, 9);
  assert.equal(cols.vtg_wear, 315);
  assert.equal(cols.ibs_v, '');
  const flat = q.r4ExtToObdCols({ clutch_a_fill_mbar: 11, clutch_b_fast_ms: 22 });
  assert.equal(flat.clutch_a_fill_mbar, 11);
  assert.equal(flat.clutch_b_fast_ms, 22);
  assert.equal(flat.clutch_a_fast_ms, '');
});

test('N6. mergeOutboxIntoSnapshot — 서버 스냅샷에 오프라인/격리 outbox 변이 보존', () => {
  const server = {
    records: [{ id: 'r1', tx_id: 't1', title: '기존', amount: 100, odometer_km: 100000, deleted_at: '' }],
    cycles: [{ part_code: 'ENG_OIL', name: '엔진오일', last_km: 100000 }],
    recalls: [{ recall_id: 'RC-1', status: '미완료' }],
    obdScans: [{ tx_id: 's1', odometer_km: 100000 }],
    meta: { serverTime: '2026-12-28T00:00:00Z' }
  };
  const outbox = [
    { tx_id: 'qr1', action: 'append_obd', created_at: '2026-12-28T00:00:01Z', status: 'pending', payload: { tx_id: 'qr1', odometer_km: 179550 } },
    { tx_id: 'qr1dup', action: 'append_obd', created_at: '2026-12-28T00:00:02Z', payload: { tx_id: 's1', odometer_km: 1 } },
    { tx_id: 't2', action: 'append_record', created_at: '2026-12-28T00:00:03Z', payload: { id: 'r2', tx_id: 't2', title: '신규 주유', amount: 80000, odometer_km: 179600 } },
    { tx_id: 'u1', action: 'update_record', created_at: '2026-12-28T00:00:04Z', payload: { id: 'r1', tx_id: 't1', title: '수정', amount: 150, odometer_km: 100000, deleted_at: '' } },
    { tx_id: 'd1', action: 'delete_record', created_at: '2026-12-28T00:00:05Z', payload: { id: 'r2', deleted_at: '2026-12-28T00:00:05Z' } },
    { tx_id: 'c1', action: 'check_maintenance', created_at: '2026-12-28T00:00:06Z', payload: { record: { id: 'r3', tx_id: 't3', title: '엔진오일', odometer_km: 179700 }, part_code: 'ENG_OIL' } },
    { tx_id: 'cy1', action: 'upsert_cycle', created_at: '2026-12-28T00:00:07Z', payload: { part_code: 'ENG_OIL', last_km: 179700 } },
    { tx_id: 'rc1', action: 'update_recall', created_at: '2026-12-28T00:00:08Z', payload: { recall_id: 'RC-1', status: '완료' } },
    { tx_id: 'bi1', action: 'bulk_import', created_at: '2026-12-28T00:00:09Z', payload: { records: [{ id: 'r9', tx_id: 't9', title: '가져오기' }], cycles: [], recalls: [] } },
    { tx_id: 'x', action: 'unknown_action', payload: {} }
  ];
  const merged = mergeOutboxIntoSnapshot(server, outbox);
  assert.equal(server.obdScans.length, 1, '원본 snapshot 배열 불변');
  assert.deepEqual(merged.obdScans.map((s) => s.tx_id).sort(), ['qr1', 's1']);
  assert.equal(merged.obdScans.find((s) => s.tx_id === 'qr1').odometer_km, 179550);
  assert.equal(merged.records.find((r) => r.id === 'r1').title, '수정');
  assert.equal(merged.records.find((r) => r.id === 'r1').odometer_km, 100000, 'merge 는 payload 에 없는 서버 필드를 보존');
  assert.equal(merged.records.find((r) => r.id === 'r2').deleted_at, '2026-12-28T00:00:05Z', 'append 후 delete 순서 적용');
  assert.ok(merged.records.some((r) => r.id === 'r3'));
  assert.ok(merged.records.some((r) => r.id === 'r9'));
  assert.equal(merged.cycles.find((c) => c.part_code === 'ENG_OIL').last_km, 179700);
  assert.equal(merged.cycles.find((c) => c.part_code === 'ENG_OIL').name, '엔진오일');
  assert.equal(merged.recalls.find((r) => r.recall_id === 'RC-1').status, '완료');
  // pullAll 이 서버 스냅샷 + outbox 를 합쳐 저장하는지 확인
});

test('N7. enqueueMany — created_at 1ms 순차 FIFO · 오프라인 보존 · 빈 목록 · 1회 flush', async () => {
  await clearAllLocalData();
  installFetch((body) => jsonRes({ ok: true, deduped: false, tx_id: body.payload.tx_id }));
  try {
    const res = await enqueueMany(SETTINGS, [
      { action: 'append_obd', payload: { tx_id: 'nbt_boot_7_1', memo: 'a' }, txId: 'nbt_boot_7_1' },
      { action: 'append_obd', payload: { tx_id: 'nbt_boot_7_2', memo: 'b' }, txId: 'nbt_boot_7_2' },
      { action: 'append_obd', payload: { tx_id: 'nbt_boot_7_3', memo: 'c' }, txId: 'nbt_boot_7_3' }
    ]);
    assert.equal(res.queued, true);
    assert.equal(res.synced, true);
    assert.equal(res.uploaded, 3);
    assert.equal(res.failed, 0);
    assert.equal(fetchCalls.length, 3);
    assert.deepEqual(fetchCalls.map((c) => c.body.payload.tx_id), ['nbt_boot_7_1', 'nbt_boot_7_2', 'nbt_boot_7_3']);
    assert.equal((await listOutbox()).length, 0);
    // 오프라인/미설정 — 큐에 순서대로 남는다
    const off = await enqueueMany({ gasUrl: '', apiToken: '' }, [
      { action: 'append_obd', payload: { tx_id: 'a1' }, txId: 'a1' },
      { action: 'append_obd', payload: { tx_id: 'a2' }, txId: 'a2' }
    ]);
    assert.equal(off.synced, false);
    assert.equal(off.remaining, 2);
    const q2 = await listOutbox();
    assert.deepEqual(q2.map((x) => x.tx_id), ['a1', 'a2']);
    assert.ok(q2[0].created_at < q2[1].created_at, 'created_at 1ms 순차 → FIFO 보장');
    // 빈 목록
    await clearAllLocalData();
    const empty = await enqueueMany(SETTINGS, []);
    assert.equal(empty.synced, true);
  } finally {
    restoreFetch();
  }
});

test('N8. OBD_COLUMNS(73) == gas HEADERS["OBD스캔"] · v2 trip 73열 payload 매칭', () => {
  const gas = loadGasCode();
  assert.deepEqual([...gas.HEADERS['OBD스캔']], [...q.OBD_COLUMNS]);
  assert.equal(q.OBD_COLUMNS.length, 73);
  const trip = mkR4Trip();
  const page = q.decodeF11QrPage(q.buildF11QrText(q.encodeF11QrPage([trip], { version: 2 }), 2));
  const payload = q.buildObdPayloadFromTrip(page.trips[0]);
  const norm = gas.normalizeObdPayload_(payload);
  assert.equal(norm.qr_version, 2);
  assert.equal(norm.odometer_km, 179550);
  assert.equal(norm.inj_c1_mg, 0.42);
  assert.equal(norm.oil_level_mm, 64.2);
  assert.equal(norm.ibs_v, 14.28);
  assert.equal(norm.clutch_a_fill_mbar, 120);
  assert.equal(norm.clutch_e_fast_ms, 22);
  assert.equal(norm.vtg_oil_age, 48200);
  assert.equal(norm.vtg_wear, 315);
  assert.equal(norm.dtc_stored, '12-4A2B00-2F,18-5C1102-08');
  assert.equal(norm.adapter, 'HU_NBT F11QR v2');
  // NEXT6 R4 확장 28열 + trip_fuel_l(qr_version~trip_fuel_l)은 normalize 결과에 키가 모두 존재
  for (const col of q.OBD_COLUMNS.slice(44)) assert.ok(col in norm, `normalize 결과에 ${col} 누락`);
});
