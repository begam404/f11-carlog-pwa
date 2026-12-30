/**
 * F11QR v1/v2 — iDrive QR 주행요약 codec (zero-dependency ES module, runs in browser & Node.js)
 *   v1 (`F11:1:`) 100% 하위호환. v2 (`F11:2:`, NEXT6 R4)는 레코드 끝에 ext_bitmap u32 LE(bit0..21) + 확장 필드,
 *   bit19 = odometer_km (uvarint ×1 km, 유효 1..2,000,000 km — 2026-12-28 와이어 계약),
 *   bit20 = trip_fuel_l (uvarint ×100 L, 유효 raw 1..20000 = 0.01..200.00 L — v24 NEXT6 R4 FUEL 계약),
 *   bit21 = 8HP 클러치 적응값 (10 × ZigZag svarint, scale 1 — v31 NEXT6 R5 계약:
 *           clutch_a..e_adapt_mbar -1000..+1000 mbar → clutch_a..e_adapt_ms -200..+200 ms, 예약 마스크 0xFFC00000).
 *
 * 와이어 규격 (현무 님 확정 설계서 #87024 — 바이트 단위 고정)
 * ---------------------------------------------------------------------------
 * QR 텍스트      : `F11:1:<BASE45>`  (RFC 9285 Base45, QR Alphanumeric charset `0-9A-Z $%*+-./:`)
 * 바이너리 프레임 : 12B 고정 헤더 + 독립 페이지 payload + 4B IEEE CRC32
 * 모든 다바이트 정수는 **Little-Endian**, 모든 varint 는 LEB128.
 *
 * 12B 헤더
 *   0..1  magic       = 0x46, 0x31 ("F1")
 *   2     version     = 0x01 (v1)
 *   3     frame_flags : bit0 = 압축(raw DEFLATE 예비, v1 디코더는 bit0=1 거부),
 *                       bit1..7 = 반드시 0 (비-0이면 거부)
 *   4..7  batch_id    : uint32 LE — iDrive QR 화면 진입 시점 스냅샷 배치 ID
 *   8     page_idx    : uint8, 0 .. page_cnt-1
 *   9     page_cnt    : uint8, 1 .. 64 (각 페이지 독립 복원 가능)
 *   10    trip_cnt    : uint8, 1 .. 16
 *   11    reserved    : 0x00 (비-0이면 거부)
 *
 * payload (12 .. 12+N-1) : trip_cnt 개의 주행 레코드 연속 배치
 * crc32   (12+N .. 12+N+3): uint32 LE — 프레임 오프셋 0 .. 12+N-1 에 대한 IEEE CRC-32 (poly 0xEDB88320)
 *
 * 주행 레코드
 *   tx_id
 *     tx_type uint8
 *       0: `nbt_YYYYMMDD_HHMMSS_<pid>`   -> tx_epoch_s (uvarint, UTC 초) + pid (uvarint)
 *          ※ YYYYMMDD_HHMMSS 는 **UTC** 벽시계다 (C 인코더 `f11_panel.h` 의 `gmtime_r`, 통합 명세 F11QR_V1.md).
 *            tx_epoch_s = UTC 벽시계를 그대로 epoch 초로 읽은 값 (+9h 변환 금지).
 *            (예: 2026-12-25T08:30:15Z = 1798187415)
 *       1: `nbt_boot_<pid>_<tail>`       -> pid (uvarint) + tail (uvarint, 0..999999)
 *       2: 임의 UTF-8 fallback           -> len (uvarint, 1..47) + len bytes
 *   samples (uvarint), trip_km (uvarint), trip_min (uvarint)
 *   flags uint8: bit0 cold_start | bit1 dpf_regen_interrupted | bit2 dpf_valid | bit3 has_batt_cnt,
 *                bit4..7 = 0 (비-0이면 거부)
 *   bitmap uint32 LE: bit0..25 만 사용, bit26..31 = 0 (비-0이면 거부), 비트가 1인 필드만 오름차순 직렬화
 *     0 ambient_temp_c ×10 svarint    1 fuel_l ×10 uvarint        2 range_km ×1 uvarint
 *     3 battery_soc_pct ×1 uvarint    4 avg_cons_l100 ×10 uvarint 5 battery_v ×100 uvarint
 *     6 min_batt_v ×100 uvarint       7 coolant_c ×1 svarint      8 oil_c ×10 svarint
 *     9 intake_c ×1 svarint          10 atf_c ×1 svarint         11 max_boost_bar ×100 svarint
 *    12 last_boost_bar ×100 svarint  13 start_clt_c ×1 svarint   14 warmup_to_75c_s ×1 uvarint (>=0 만)
 *    15 max_clt_c ×1 svarint         16 max_eoil_c ×10 svarint   17 max_atf_c ×1 svarint
 *    18 max_egt_c ×1 svarint         19 diffp_idle_hpa ×10 svarint (-20..200)
 *    20 diffp_load_hpa ×10 svarint (-20..600)                    21 dpf_soot_g ×100 uvarint
 *    22 dpf_ash_g ×100 uvarint       23 dpf_dist_since_km ×1 uvarint
 *    24 dpf_avg_regen_km ×1 uvarint
 *    25 scanned_at (UTC 초): tx_type=0 이면 svarint(scanned_epoch - tx_epoch), 아니면 uvarint(scanned_epoch)
 *       bit25=0 이거나 scanned_epoch === 0 이면 scanned_at = "" (결측 보존 — 현재 시각으로 덮어쓰지 않는다)
 *       복원 문자열은 **UTC ISO 8601 `Z`** (`YYYY-MM-DDTHH:mm:ssZ`, 밀리초 없음) — 예: `2026-12-25T08:30:15Z`
 *
 * 결정론적 복원
 *   source = 'nbt_most2_trip', adapter = 'HU_NBT MOST2 + CDS', odometer_km = null, dtc_codes = ""
 *   fuel_pct = clamp((fuel_l / 70) * 100, 0, 100) 소수 1자리, avg_batt_v = has_batt_cnt ? battery_v : null
 *   boost_bar = max_boost_bar(있으면) ?? last_boost_bar ?? null
 *   dpf_soot = dpf_soot_g, raw_json / memo 는 아래 buildDecodedTrip 참고
 *
 * QR V14-M (73×73) 알파벳숫자 용량 = 528자 (ISO/IEC 18004:2015 Table 7)
 *   `F11:1:` 접두 6자 제외 → Base45 최대 522자 → 프레임 최대 348B → 16B 오버헤드 제외 실효 payload 332B.
 *   (plan.md 초안의 "739" 는 V14-M 알파벳숫자 실측 용량 528자와 불일치하여 528자 기준으로 구현·검증했다.)
 *   ※ 용량 계산상 페이지당 15건(짧은 레코드 기준)은 이론치 — 실제 C 인코더 page cap = 6 (15건은 이론치).
 */

export const F11QR_SCHEME = 'F11';
export const F11QR_VERSION = 1;
export const F11QR_VERSION_V2 = 2;
export const F11QR_TEXT_PREFIX = 'F11:1:';
export const F11QR_TEXT_PREFIX_V2 = 'F11:2:';
export const F11QR_TEXT_PREFIXES = Object.freeze([F11QR_TEXT_PREFIX, F11QR_TEXT_PREFIX_V2]);
export const F11QR_MAGIC = Object.freeze([0x46, 0x31]);
export const F11QR_HEADER_BYTES = 12;
export const F11QR_CRC_BYTES = 4;
export const F11QR_OVERHEAD_BYTES = F11QR_HEADER_BYTES + F11QR_CRC_BYTES;
export const F11QR_MAX_PAGE_CNT = 64;
export const F11QR_MAX_TRIP_CNT = 16;
export const F11QR_MAX_BATCH_ID = 0xFFFFFFFF;
export const F11QR_BITMAP_RESERVED_MASK = 0xFC000000; // bits 26..31
export const F11QR_FLAGS_RESERVED_MASK = 0xF0; // bits 4..7
export const F11QR_MAX_EPOCH_SEC = 4102444800; // 2100-01-01T00:00:00Z
export const F11QR_FUEL_TANK_L = 70;

/** 현무 님 확정 tx_id 정규식 (보안 강화: 별도 선두 '-'·'.' 및 '..' 거부는 validateTxId 참조) */
export const F11QR_TX_ID_RE = /^(nbt_\d{8}_\d{6}_\d{1,7}|nbt_boot_\d{1,7}_\d{1,6}|[A-Za-z0-9_.-]{4,47})$/;
export const F11QR_PURE_NEGATIVE_NUMBER_RE = /^-(?:0|[1-9]\d*)(?:\.\d+)?$/;

/** V14-M(73×73) 알파벳숫자 528자 기준 예산. ※ C 인코더 page cap = 6 (15건은 이론치). */
export const F11QR_V14M = Object.freeze({
  version: 14,
  ecc: 'M',
  alphanumericCapacity: 528,
  prefixChars: F11QR_TEXT_PREFIX.length, // 6
  maxBase45Chars: 528 - F11QR_TEXT_PREFIX.length, // 522
  maxFrameBytes: 348,
  overheadBytes: F11QR_OVERHEAD_BYTES, // 16
  maxPayloadBytes: 348 - F11QR_OVERHEAD_BYTES // 332
});

export const F11QR_STATUS = Object.freeze({
  RECEIVED: 'RECEIVED',
  QUEUED: 'QUEUED',
  UPLOADED: 'UPLOADED',
  DUPLICATE: 'DUPLICATE',
  FAILED: 'FAILED'
});

/** OBD스캔 73열 템플릿(gas/Code.gs HEADERS['OBD스캔'])과 동일한 컬럼 순서 — 44열 v1 + 28열 NEXT6 R4 (v20) + trip_fuel_l (v24) */
export const OBD_COLUMNS = [
  'scan_id', 'tx_id', 'timestamp', 'odometer_km', 'adapter', 'vin',
  'rpm', 'coolant_c', 'iat_c', 'boost_bar', 'egt_pre_dpf_c', 'battery_v',
  'module_v', 'fuel_level_pct', 'accel_pct', 'egs_oil_c', 'vtg_front_nm',
  'vtg_target_nm', 'engine_oil_c', 'post_ic_c', 'dpf_soot_g', 'dpf_ash_g',
  'dpf_diff_bar', 'dpf_regen_active', 'dpf_dist_since_km', 'dpf_avg_regen_km',
  'fuel_l', 'range_km', 'battery_soc_pct', 'ambient_temp_c', 'start_clt_c',
  'warmup_to_75c_s', 'min_batt_v', 'max_clt_c', 'max_eoil_c', 'max_atf_c',
  'diffp_idle_hpa', 'diffp_load_hpa', 'dpf_regen_interrupted',
  'dtc_stored', 'dtc_pending', 'raw_json', 'memo', 'source',
  'qr_version', 'inj_c1_mg', 'inj_c2_mg', 'inj_c3_mg', 'inj_c4_mg',
  'inj_max_dev_mg', 'oil_level_mm', 'max_fuel_temp_c', 'rail_max_dev_bar',
  'boost_max_dev_bar', 'idle_maf_kgh', 'ibs_v', 'ibs_current_a', 'batt_temp_c',
  'alt_max_a', 'egr_pct',
  'clutch_a_fill_mbar', 'clutch_b_fill_mbar', 'clutch_c_fill_mbar', 'clutch_d_fill_mbar', 'clutch_e_fill_mbar',
  'clutch_a_fast_ms', 'clutch_b_fast_ms', 'clutch_c_fast_ms', 'clutch_d_fast_ms', 'clutch_e_fast_ms',
  'vtg_oil_age', 'vtg_wear', 'trip_fuel_l'
];

export function isF11QrText(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  return F11QR_TEXT_PREFIXES.some((p) => trimmed.startsWith(p));
}

export class F11QrError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'F11QrError';
    this.code = code;
  }
}

function qrErr(code, message) {
  return new F11QrError(code, message);
}

/* -------------------------------------------------------------------------- */
/* 물리 범위 (현무 님 설계서 §5 — 문자열 숫자도 금지, Number.isFinite 만 허용)   */
/* -------------------------------------------------------------------------- */
export const F11QR_RANGE = Object.freeze({
  temperature: [-50, 1200],
  voltage: [0, 25],
  fuelL: [0, 100], // 연료(L)
  fuelPct: [0, 100],
  soc: [0, 100],
  boostBar: [-2, 6],
  diffpIdle: [-20, 200],
  diffpLoad: [-20, 600],
  dpfMass: [0, 500],
  rangeKm: [0, 5000],
  consL100: [0, 200],
  dpfKm: [0, 20000],
  samples: [0, 10000000],
  tripKm: [0, 5000],
  tripMin: [0, 2880],
  warmupS: [0, 86400],
  pid: [0, 9999999],
  tail: [0, 999999]
});

const FIELD_SPECS = Object.freeze([
  { bit: 0, key: 'ambient_temp_c', scale: 10, signed: true, range: F11QR_RANGE.temperature },
  { bit: 1, key: 'fuel_l', scale: 10, signed: false, range: F11QR_RANGE.fuelL },
  { bit: 2, key: 'range_km', scale: 1, signed: false, range: F11QR_RANGE.rangeKm },
  { bit: 3, key: 'battery_soc_pct', scale: 1, signed: false, range: F11QR_RANGE.soc },
  { bit: 4, key: 'avg_cons_l100', scale: 10, signed: false, range: F11QR_RANGE.consL100 },
  { bit: 5, key: 'battery_v', scale: 100, signed: false, range: F11QR_RANGE.voltage },
  { bit: 6, key: 'min_batt_v', scale: 100, signed: false, range: F11QR_RANGE.voltage },
  { bit: 7, key: 'coolant_c', scale: 1, signed: true, range: F11QR_RANGE.temperature },
  { bit: 8, key: 'oil_c', scale: 10, signed: true, range: F11QR_RANGE.temperature },
  { bit: 9, key: 'intake_c', scale: 1, signed: true, range: F11QR_RANGE.temperature },
  { bit: 10, key: 'atf_c', scale: 1, signed: true, range: F11QR_RANGE.temperature },
  { bit: 11, key: 'max_boost_bar', scale: 100, signed: true, range: F11QR_RANGE.boostBar },
  { bit: 12, key: 'last_boost_bar', scale: 100, signed: true, range: F11QR_RANGE.boostBar },
  { bit: 13, key: 'start_clt_c', scale: 1, signed: true, range: F11QR_RANGE.temperature },
  { bit: 14, key: 'warmup_to_75c_s', scale: 1, signed: false, range: F11QR_RANGE.warmupS, absentIfNegative: true },
  { bit: 15, key: 'max_clt_c', scale: 1, signed: true, range: F11QR_RANGE.temperature },
  { bit: 16, key: 'max_eoil_c', scale: 10, signed: true, range: F11QR_RANGE.temperature },
  { bit: 17, key: 'max_atf_c', scale: 1, signed: true, range: F11QR_RANGE.temperature },
  { bit: 18, key: 'max_egt_c', scale: 1, signed: true, range: F11QR_RANGE.temperature },
  { bit: 19, key: 'diffp_idle_hpa', scale: 10, signed: true, range: F11QR_RANGE.diffpIdle },
  { bit: 20, key: 'diffp_load_hpa', scale: 10, signed: true, range: F11QR_RANGE.diffpLoad },
  { bit: 21, key: 'dpf_soot_g', scale: 100, signed: false, range: F11QR_RANGE.dpfMass },
  { bit: 22, key: 'dpf_ash_g', scale: 100, signed: false, range: F11QR_RANGE.dpfMass },
  { bit: 23, key: 'dpf_dist_since_km', scale: 1, signed: false, range: F11QR_RANGE.dpfKm },
  { bit: 24, key: 'dpf_avg_regen_km', scale: 1, signed: false, range: F11QR_RANGE.dpfKm }
]);

const SCANNED_BIT = 25;

/* -------------------------------------------------------------------------- */
/* F11QR v2 — NEXT6 R4 확장 필드 (ext_bitmap u32 LE, bit0..21 / bit22..31 = 0)   */
/*   비트 오름차순 직렬화: 0..14 스칼라 → 15 DTC 블록 → 16 8HP 클러치 블록 →      */
/*   17 vtg_oil_age → 18 vtg_wear → 19 odometer_km → 20 trip_fuel_l → 21 8HP 적응값 */
/*   bit19 odometer_km (v20 계약): 양수(>0)만 유효, 0·결측은 null                */
/*   bit20 trip_fuel_l (v24 계약): uvarint ×100(0.01 L), 유효 raw 1..20000       */
/*   (0.01..200.00 L), raw 0·결측은 null, 범위 밖은 거부                          */
/*   bit21 8HP 클러치 적응값 (v31 NEXT6 R5 계약): 10 × ZigZag svarint (scale 1)   */
/*     clutch_a..e_adapt_mbar (-1000..+1000 mbar) → clutch_a..e_adapt_ms (-200..+200 ms) */
/*     인코더: 10키 중 하나라도 유효하고 범위 밖 키가 없으면 bit21=1(없는 칸 0),   */
/*     전부 없거나 범위 밖 키가 하나라도 있으면 bit21=0 (clamp 금지)              */
/*     디코더: bit21=1 이면 10개 ZigZag svarint 읽고 범위 초과 시 거부             */
/* -------------------------------------------------------------------------- */
export const F11QR_EXT_RESERVED_MASK = 0xFFC00000; // bits 22..31
export const F11QR_EXT_DTC_BIT = 15;
export const F11QR_EXT_CLUTCH_BIT = 16;
export const F11QR_EXT_ODOMETER_BIT = 19;
export const F11QR_EXT_TRIP_FUEL_BIT = 20;
export const F11QR_EXT_ADAPT_BIT = 21;
export const F11QR_MAX_ODOMETER_KM = 2000000;
export const F11QR_MAX_TRIP_FUEL_L = 200;
export const F11QR_TRIP_FUEL_SCALE = 100; // uvarint ×100 → 0.01 L 단위
export const F11QR_MAX_TRIP_FUEL_RAW = F11QR_MAX_TRIP_FUEL_L * F11QR_TRIP_FUEL_SCALE; // 20000
export const F11QR_MAX_CLUTCH_ADAPT_MBAR = 1000; // bit21 적응 압력 -1000..+1000 mbar
export const F11QR_MAX_CLUTCH_ADAPT_MS = 200; // bit21 적응 시간 -200..+200 ms
export const F11QR_CLUTCH_ADAPT_KINDS = Object.freeze(['mbar', 'ms']);
export const F11QR_EXT_FIELD_SPECS = Object.freeze([
  { bit: 0, key: 'inj_c1_mg', scale: 100, signed: true, range: [-20, 20] },
  { bit: 1, key: 'inj_c2_mg', scale: 100, signed: true, range: [-20, 20] },
  { bit: 2, key: 'inj_c3_mg', scale: 100, signed: true, range: [-20, 20] },
  { bit: 3, key: 'inj_c4_mg', scale: 100, signed: true, range: [-20, 20] },
  { bit: 4, key: 'inj_max_dev_mg', scale: 100, signed: false, range: [0, 40] },
  { bit: 5, key: 'oil_level_mm', scale: 10, signed: false, range: [0, 200] },
  { bit: 6, key: 'max_fuel_temp_c', scale: 1, signed: true, range: [-60, 150] },
  { bit: 7, key: 'rail_max_dev_bar', scale: 1, signed: false, range: [0, 2500] },
  { bit: 8, key: 'boost_max_dev_bar', scale: 100, signed: false, range: [0, 5] },
  { bit: 9, key: 'idle_maf_kgh', scale: 10, signed: false, range: [0, 2000] },
  { bit: 10, key: 'ibs_v', scale: 100, signed: false, range: [0, 25] },
  { bit: 11, key: 'ibs_current_a', scale: 10, signed: true, range: [-1000, 1000] },
  { bit: 12, key: 'batt_temp_c', scale: 1, signed: true, range: [-60, 120] },
  { bit: 13, key: 'alt_max_a', scale: 1, signed: false, range: [0, 400] },
  { bit: 14, key: 'egr_pct', scale: 10, signed: false, range: [0, 100] },
  { bit: 17, key: 'vtg_oil_age', scale: 1, signed: false, range: [0, 1000000000] },
  { bit: 18, key: 'vtg_wear', scale: 1, signed: false, range: [0, 1000000000] },
  { bit: 19, key: 'odometer_km', scale: 1, signed: false, range: [0, F11QR_MAX_ODOMETER_KM] },
  { bit: 20, key: 'trip_fuel_l', scale: F11QR_TRIP_FUEL_SCALE, signed: false, range: [0, F11QR_MAX_TRIP_FUEL_L] }
]);
const EXT_SPEC_BY_BIT = new Map(F11QR_EXT_FIELD_SPECS.map((s) => [s.bit, s]));
const CLUTCH_LETTERS = ['a', 'b', 'c', 'd', 'e'];

function emptyR4Ext() {
  return {
    inj_c1_mg: null,
    inj_c2_mg: null,
    inj_c3_mg: null,
    inj_c4_mg: null,
    inj_max_dev_mg: null,
    oil_level_mm: null,
    max_fuel_temp_c: null,
    rail_max_dev_bar: null,
    boost_max_dev_bar: null,
    idle_maf_kgh: null,
    ibs_v: null,
    ibs_current_a: null,
    batt_temp_c: null,
    alt_max_a: null,
    egr_pct: null,
    clutch_fill_mbar: null,
    clutch_fast_ms: null,
    clutch_adapt_mbar: null,
    clutch_adapt_ms: null,
    clutch_a_adapt_mbar: null,
    clutch_b_adapt_mbar: null,
    clutch_c_adapt_mbar: null,
    clutch_d_adapt_mbar: null,
    clutch_e_adapt_mbar: null,
    clutch_a_adapt_ms: null,
    clutch_b_adapt_ms: null,
    clutch_c_adapt_ms: null,
    clutch_d_adapt_ms: null,
    clutch_e_adapt_ms: null,
    vtg_oil_age: null,
    vtg_wear: null,
    trip_fuel_l: null
  };
}

function roundDecimal(v, digits) {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function decimalsForScale(scale) {
  if (scale === 100) return 2;
  if (scale === 10) return 1;
  return 0;
}

function hexByte(b) {
  return b.toString(16).toUpperCase().padStart(2, '0');
}

function readDtcBlock(reader) {
  const nDtc = reader.uvarint();
  if (nDtc < 1 || nDtc > 16) throw qrErr('BAD_FIELD', `DTC 블록 개수 범위 밖: ${nDtc}`);
  if (reader.remaining < nDtc * 5) throw qrErr('TRUNCATED', `DTC 블록이 예상보다 짧습니다 (${nDtc}건)`);
  const entries = [];
  for (let d = 0; d < nDtc; d++) {
    const ecu = reader.u8();
    const b1 = reader.u8();
    const b2 = reader.u8();
    const b3 = reader.u8();
    const status = reader.u8();
    entries.push(`${hexByte(ecu)}-${hexByte(b1)}${hexByte(b2)}${hexByte(b3)}-${hexByte(status)}`);
  }
  return entries.join(',');
}

function readClutchBlock(reader) {
  const fill = [];
  const fast = [];
  for (let i = 0; i < 5; i++) {
    const v = reader.uvarint(5);
    assertRange(v, [0, 20000], `clutch_fill_mbar[${i}]`);
    fill.push(v);
  }
  for (let i = 0; i < 5; i++) {
    const v = reader.uvarint(5);
    assertRange(v, [0, 5000], `clutch_fast_ms[${i}]`);
    fast.push(v);
  }
  return { fill_mbar: fill, fast_ms: fast };
}

function encodeDtcBlock(dtcCodes) {
  const raw = Array.isArray(dtcCodes) ? dtcCodes.join(',') : (typeof dtcCodes === 'string' ? dtcCodes : '');
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  if (parts.length > 16) throw qrErr('OUT_OF_RANGE', `DTC 개수 상한(16) 초과: ${parts.length}`);
  const w = new ByteWriter();
  w.uvarint(parts.length);
  for (const p of parts) {
    const m = /^([0-9A-Fa-f]{2})-([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})-([0-9A-Fa-f]{2})$/.exec(p);
    if (!m) throw qrErr('BAD_FIELD', `DTC 형식 불일치 (예: 12-4A2B00-2F): ${JSON.stringify(p)}`);
    w.u8(parseInt(m[1], 16)).u8(parseInt(m[2], 16)).u8(parseInt(m[3], 16)).u8(parseInt(m[4], 16)).u8(parseInt(m[5], 16));
  }
  return w.toUint8Array();
}

function encodeClutchBlock(trip) {
  const fills = Array.isArray(trip.clutch_fill_mbar) ? trip.clutch_fill_mbar : null;
  const fasts = Array.isArray(trip.clutch_fast_ms) ? trip.clutch_fast_ms : null;
  let any = false;
  const fillOut = [];
  const fastOut = [];
  for (let i = 0; i < 5; i++) {
    const fk = `clutch_${CLUTCH_LETTERS[i]}_fill_mbar`;
    let fv = trip[fk];
    if ((fv === undefined || fv === null || fv === '') && fills) fv = fills[i];
    if (fv === undefined || fv === null || fv === '') { fillOut.push(0); } else {
      any = true;
      const n = Math.round(readFiniteNumber(fv, fk));
      assertRange(n, [0, 20000], fk);
      fillOut.push(n);
    }
    const sk = `clutch_${CLUTCH_LETTERS[i]}_fast_ms`;
    let sv = trip[sk];
    if ((sv === undefined || sv === null || sv === '') && fasts) sv = fasts[i];
    if (sv === undefined || sv === null || sv === '') { fastOut.push(0); } else {
      any = true;
      const n = Math.round(readFiniteNumber(sv, sk));
      assertRange(n, [0, 5000], sk);
      fastOut.push(n);
    }
  }
  if (!any) return null;
  const w = new ByteWriter();
  for (const v of fillOut) w.uvarint(v);
  for (const v of fastOut) w.uvarint(v);
  return w.toUint8Array();
}

/* v31 bit21 — 8HP 클러치 적응값: 10 × ZigZag svarint (scale 1, 정수)              */
/*   mbar A→E (-1000..+1000) → ms A→E (-200..+200)                               */
/*   하나라도 유효하고 범위 밖 키가 없으면 블록 반환(없는 칸 0),                   */
/*   전부 없거나 범위 밖 키가 하나라도 있으면 null → bit21=0 (clamp 금지)          */
function decodeClutchAdaptBlock(reader) {
  const mbar = [];
  const ms = [];
  for (let i = 0; i < 5; i++) {
    const v = reader.svarint();
    assertRange(v, [-F11QR_MAX_CLUTCH_ADAPT_MBAR, F11QR_MAX_CLUTCH_ADAPT_MBAR], `clutch_${CLUTCH_LETTERS[i]}_adapt_mbar`);
    mbar.push(v);
  }
  for (let i = 0; i < 5; i++) {
    const v = reader.svarint();
    assertRange(v, [-F11QR_MAX_CLUTCH_ADAPT_MS, F11QR_MAX_CLUTCH_ADAPT_MS], `clutch_${CLUTCH_LETTERS[i]}_adapt_ms`);
    ms.push(v);
  }
  return { mbar, ms };
}

function encodeClutchAdaptBlock(trip) {
  const limits = { mbar: F11QR_MAX_CLUTCH_ADAPT_MBAR, ms: F11QR_MAX_CLUTCH_ADAPT_MS };
  const out = { mbar: [], ms: [] };
  let any = false;
  for (const kind of F11QR_CLUTCH_ADAPT_KINDS) {
    const arr = Array.isArray(trip[`clutch_adapt_${kind}`]) ? trip[`clutch_adapt_${kind}`] : null;
    for (let i = 0; i < 5; i++) {
      const key = `clutch_${CLUTCH_LETTERS[i]}_adapt_${kind}`;
      let raw = trip[key];
      if ((raw === undefined || raw === null || raw === '') && arr) raw = arr[i];
      if (raw === undefined || raw === null || raw === '') { out[kind].push(0); continue; }
      const n = readFiniteNumber(raw, key);
      if (n < -limits[kind] || n > limits[kind]) return null; // 범위 밖 키 하나라도 → bit21=0 (clamp 금지)
      any = true;
      out[kind].push(Math.round(n));
    }
  }
  if (!any) return null;
  const w = new ByteWriter();
  for (const v of out.mbar) w.svarint(v);
  for (const v of out.ms) w.svarint(v);
  return w.toUint8Array();
}

function encodeR4Ext(trip) {
  const body = new ByteWriter();
  let bitmap = 0;
  for (let bit = 0; bit <= F11QR_EXT_ADAPT_BIT; bit++) {
    if (bit === F11QR_EXT_DTC_BIT) {
      const dtc = encodeDtcBlock(trip.dtc_codes);
      if (dtc) { bitmap = (bitmap | (1 << bit)) >>> 0; body.raw(dtc); }
      continue;
    }
    if (bit === F11QR_EXT_CLUTCH_BIT) {
      const clutch = encodeClutchBlock(trip);
      if (clutch) { bitmap = (bitmap | (1 << bit)) >>> 0; body.raw(clutch); }
      continue;
    }
    if (bit === F11QR_EXT_ADAPT_BIT) {
      const adapt = encodeClutchAdaptBlock(trip);
      if (adapt) { bitmap = (bitmap | (1 << bit)) >>> 0; body.raw(adapt); }
      continue;
    }
    const spec = EXT_SPEC_BY_BIT.get(bit);
    if (!spec) continue;
    if (bit === F11QR_EXT_ODOMETER_BIT) {
      const rawOdo = trip.odometer_km;
      const km = normalizeOdometerKm(rawOdo);
      if (km === null) {
        // 유효 범위 1 .. 2,000,000 km — 결측/0 이하는 bit19=0, 상한 초과는 인코더 오류로 거부
        const n = typeof rawOdo === 'number' ? rawOdo : (typeof rawOdo === 'string' && rawOdo.trim() !== '' ? Number(rawOdo) : NaN);
        if (Number.isFinite(n) && n > F11QR_MAX_ODOMETER_KM) {
          throw qrErr('OUT_OF_RANGE', `odometer_km 범위 초과(최대 ${F11QR_MAX_ODOMETER_KM} km): ${n}`);
        }
        continue;
      }
      bitmap = (bitmap | (1 << bit)) >>> 0;
      body.uvarint(km);
      continue;
    }
    if (bit === F11QR_EXT_TRIP_FUEL_BIT) {
      // v24 계약: 유효 raw 1..20000 (0.01..200.00 L). 결측/0 이하는 bit20=0, 상한 초과는 인코더 오류로 거부
      const rawFuel = trip.trip_fuel_l;
      const liters = normalizeTripFuelL(rawFuel);
      if (liters === null) {
        const n = typeof rawFuel === 'number' ? rawFuel : (typeof rawFuel === 'string' && rawFuel.trim() !== '' ? Number(rawFuel) : NaN);
        if (Number.isFinite(n) && n > F11QR_MAX_TRIP_FUEL_L) {
          throw qrErr('OUT_OF_RANGE', `trip_fuel_l 범위 초과(최대 ${F11QR_MAX_TRIP_FUEL_L} L): ${n}`);
        }
        continue;
      }
      bitmap = (bitmap | (1 << bit)) >>> 0;
      body.uvarint(Math.round(liters * F11QR_TRIP_FUEL_SCALE));
      continue;
    }
    const v = readFiniteNumber(trip[spec.key], spec.key);
    if (v === null) continue;
    assertRange(v, spec.range, spec.key);
    const scaled = Math.round(v * spec.scale);
    if (spec.signed) {
      if (scaled < -2147483648 || scaled > 2147483647) throw qrErr('OUT_OF_RANGE', `${spec.key}: svarint 범위 초과`);
      body.svarint(scaled);
    } else {
      if (scaled < 0 || scaled > 0xFFFFFFFF) throw qrErr('OUT_OF_RANGE', `${spec.key}: uvarint 범위 초과`);
      body.uvarint(scaled);
    }
    bitmap = (bitmap | (1 << bit)) >>> 0;
  }
  return { bitmap: bitmap >>> 0, bytes: body.toUint8Array() };
}

/* -------------------------------------------------------------------------- */
/* IEEE CRC-32 (0xEDB88320)                                                    */
/* -------------------------------------------------------------------------- */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xFF];
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

/* -------------------------------------------------------------------------- */
/* RFC 9285 Base45                                                             */
/* -------------------------------------------------------------------------- */
export const BASE45_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
const BASE45_INDEX = (() => {
  const arr = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE45_ALPHABET.length; i++) arr[BASE45_ALPHABET.charCodeAt(i)] = i;
  return arr;
})();

export function base45Encode(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = Uint8Array.from(bytes || []);
  const out = [];
  let i = 0;
  for (; i + 1 < bytes.length; i += 2) {
    const x = (bytes[i] << 8) | bytes[i + 1];
    out.push(BASE45_ALPHABET[x % 45]);
    out.push(BASE45_ALPHABET[Math.floor(x / 45) % 45]);
    out.push(BASE45_ALPHABET[Math.floor(x / 2025)]);
  }
  if (i < bytes.length) {
    const x = bytes[i];
    out.push(BASE45_ALPHABET[x % 45]);
    out.push(BASE45_ALPHABET[Math.floor(x / 45)]);
  }
  return out.join('');
}

export function base45Decode(text) {
  if (typeof text !== 'string') throw qrErr('BAD_BASE45', 'Base45 문자열이 아닙니다');
  if (text.length === 0) return new Uint8Array(0);
  if (text.length % 3 === 1) throw qrErr('BAD_BASE45', 'Base45 길이 % 3 === 1 (잘못된 그룹)');
  const out = [];
  for (let i = 0; i < text.length; i += 3) {
    const remaining = text.length - i;
    const c = charVal(text, i);
    const d = charVal(text, i + 1);
    if (remaining >= 3) {
      const e = charVal(text, i + 2);
      const n = c + d * 45 + e * 2025;
      if (n > 0xFFFF) throw qrErr('BAD_BASE45', 'Base45 3-char 그룹이 16비트를 초과');
      out.push((n >>> 8) & 0xFF, n & 0xFF);
    } else {
      const n = c + d * 45;
      if (n > 0xFF) throw qrErr('BAD_BASE45', 'Base45 2-char 그룹이 8비트를 초과');
      out.push(n);
    }
  }
  return Uint8Array.from(out);
}

function charVal(text, i) {
  const code = text.charCodeAt(i);
  if (code >= 128) throw qrErr('BAD_BASE45', `Base45 허용 문자 아님 (code ${code})`);
  const v = BASE45_INDEX[code];
  if (v < 0) throw qrErr('BAD_BASE45', `Base45 허용 문자 아님: '${text[i]}'`);
  return v;
}

export function base45LengthForBytes(byteLength) {
  if (!Number.isInteger(byteLength) || byteLength < 0) throw qrErr('BAD_ARG', 'byteLength must be a non-negative integer');
  const pairs = Math.floor(byteLength / 2);
  return pairs * 3 + (byteLength % 2 === 1 ? 2 : 0);
}

/* -------------------------------------------------------------------------- */
/* varint (LEB128) + ZigZag svarint — BigInt 로 32비트 절삭 방지                  */
/* -------------------------------------------------------------------------- */
const UVARINT_MAX_BYTES_DEFAULT = 8;

export function encodeUvarint(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
    throw qrErr('BAD_VARINT', `uvarint 값이 0 이상의 안전한 정수가 아닙니다: ${value}`);
  }
  const bytes = [];
  let v = BigInt(value);
  do {
    let b = Number(v & 0x7Fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Uint8Array.from(bytes);
}

export function encodeSvarint(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < -2147483648 || value > 2147483647) {
    throw qrErr('BAD_VARINT', `svarint 값이 signed 32-bit 정수가 아닙니다: ${value}`);
  }
  const n = BigInt(value);
  // ZigZag: (n << 1) ^ (n >> 31) — BigInt 음수 우측시프트는 부호 확장이므로 32-bit JS와 동일 결과
  const zz = (n << 1n) ^ (n >> 31n);
  return encodeUvarint(Number(zz));
}

/**
 * LEB128 unsigned varint 디코더.
 * - 종료 비트 없는(미종료) varint, maxBytes 초과, 비정규(overlong: 다바이트인데 마지막 바이트 0) 거부.
 */
export function decodeUvarint(bytes, offset = 0, maxBytes = UVARINT_MAX_BYTES_DEFAULT) {
  let result = 0n;
  let shift = 0n;
  let i = offset;
  let count = 0;
  for (;;) {
    if (i >= bytes.length) throw qrErr('BAD_VARINT', '미종료 varint (버퍼 끝까지 계속 비트)');
    const b = bytes[i++];
    count++;
    if (count > maxBytes) throw qrErr('BAD_VARINT', `varint 바이트 길이 상한(${maxBytes}) 초과`);
    result |= BigInt(b & 0x7F) << shift;
    if ((b & 0x80) === 0) {
      if (count > 1 && b === 0) throw qrErr('BAD_VARINT', 'overlong varint (비정규 인코딩)');
      break;
    }
    shift += 7n;
    if (shift > 63n) throw qrErr('BAD_VARINT', 'varint 오버플로');
  }
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw qrErr('BAD_VARINT', 'varint 값이 안전한 정수 범위 초과');
  return { value: Number(result), next: i };
}

export function decodeSvarint(bytes, offset = 0) {
  const { value: zz, next } = decodeUvarint(bytes, offset, 5);
  const z = BigInt(zz);
  const n = (z & 1n) !== 0n ? -((z + 1n) >> 1n) : (z >> 1n);
  if (n < -2147483648n || n > 2147483647n) throw qrErr('BAD_VARINT', 'svarint 가 signed 32-bit 범위 초과');
  return { value: Number(n), next };
}

/* -------------------------------------------------------------------------- */
/* Byte writer / reader                                                        */
/* -------------------------------------------------------------------------- */
class ByteWriter {
  constructor() { this.bytes = []; }
  u8(v) { this.bytes.push(v & 0xFF); return this; }
  u32le(v) {
    if (!Number.isInteger(v) || v < 0 || v > 0xFFFFFFFF) throw qrErr('BAD_ARG', `u32 범위 초과: ${v}`);
    this.bytes.push(v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF);
    return this;
  }
  uvarint(v) { for (const b of encodeUvarint(v)) this.bytes.push(b); return this; }
  svarint(v) { for (const b of encodeSvarint(v)) this.bytes.push(b); return this; }
  raw(arr) { for (let i = 0; i < arr.length; i++) this.bytes.push(arr[i]); return this; }
  toUint8Array() { return Uint8Array.from(this.bytes); }
}

class ByteReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
  }
  get remaining() { return this.bytes.length - this.pos; }
  u8() {
    if (this.remaining < 1) throw qrErr('TRUNCATED', '레코드가 예상보다 짧습니다 (u8)');
    return this.bytes[this.pos++];
  }
  u32le() {
    if (this.remaining < 4) throw qrErr('TRUNCATED', '레코드가 예상보다 짧습니다 (u32)');
    const b = this.bytes;
    const p = this.pos;
    this.pos += 4;
    return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
  }
  uvarint(maxBytes = UVARINT_MAX_BYTES_DEFAULT) {
    const r = decodeUvarint(this.bytes, this.pos, maxBytes);
    this.pos = r.next;
    return r.value;
  }
  svarint() {
    const r = decodeSvarint(this.bytes, this.pos);
    this.pos = r.next;
    return r.value;
  }
  raw(n) {
    if (!Number.isInteger(n) || n < 0 || this.remaining < n) throw qrErr('TRUNCATED', '레코드가 예상보다 짧습니다 (bytes)');
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  eof() { return this.pos >= this.bytes.length; }
}

/* -------------------------------------------------------------------------- */
/* 문자열 보안 (수식 인젝션 방어)                                               */
/* -------------------------------------------------------------------------- */
const FORMULA_LEAD_CHARS = new Set(['=', '+', '-', '@']);

/**
 * Google Sheets 수식 인젝션 판별.
 * 선두 공백 제거 후 `=`, `+`, `-`, `@` 로 시작하거나 원시 선두가 `\t`·`\r` 이면 true.
 * `allowPureNegativeNumberString: true` 이면 순수 음수 숫자 문자열 (`-12`, `-0.5`, `-1.25`) 만 예외 허용.
 */
export function isFormulaInjectionString(value, { allowPureNegativeNumberString = false } = {}) {
  if (typeof value !== 'string' || value.length === 0) return false;
  const first = value[0];
  if (first === '\t' || first === '\r') return true;
  const trimmed = value.replace(/^[\s\u00A0]+/, '');
  if (!trimmed) return false;
  const c = trimmed[0];
  if (!FORMULA_LEAD_CHARS.has(c)) return false;
  if (allowPureNegativeNumberString && F11QR_PURE_NEGATIVE_NUMBER_RE.test(trimmed)) return false;
  return true;
}

export function assertSafeTextField(value, label = 'text') {
  if (typeof value !== 'string') throw qrErr('BAD_FIELD_TYPE', `${label}: 문자열이어야 합니다`);
  if (isFormulaInjectionString(value)) {
    throw qrErr('FORMULA_INJECTION', `${label}: 수식 인젝션 위험 문자열 거부 (${JSON.stringify(value.slice(0, 24))})`);
  }
  return value;
}

/** 업로드 payload 의 모든 문자열 필드(중첩 포함)에 대해 수식 인젝션을 검사한다. 숫자 음수는 정상 허용. */
export function assertSafeSheetPayload(payload, path = 'payload') {
  if (payload === null || payload === undefined) return;
  if (typeof payload === 'string') {
    assertSafeTextField(payload, path);
    return;
  }
  if (typeof payload !== 'object') return;
  if (Array.isArray(payload)) {
    payload.forEach((v, i) => assertSafeSheetPayload(v, `${path}[${i}]`));
    return;
  }
  for (const [k, v] of Object.entries(payload)) assertSafeSheetPayload(v, `${path}.${k}`);
}

/* -------------------------------------------------------------------------- */
/* tx_id 검증 / 분류 (UTC 타임스탬프 — C 인코더 gmtime_r)                        */
/* -------------------------------------------------------------------------- */
function pad2(n) { return String(n).padStart(2, '0'); }

/** 'YYYYMMDD_HHMMSS' (UTC 벽시계) -> UTC epoch seconds. 유효하지 않으면 null */
export function parseUtcTxStamp(stamp15) {
  if (typeof stamp15 !== 'string') return null;
  const m = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/.exec(stamp15);
  if (!m) return null;
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  const h = Number(m[4]); const mi = Number(m[5]); const s = Number(m[6]);
  const utcMs = Date.UTC(y, mo - 1, d, h, mi, s);
  const dt = new Date(utcMs);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d ||
      dt.getUTCHours() !== h || dt.getUTCMinutes() !== mi || dt.getUTCSeconds() !== s) return null;
  const epoch = Math.floor(utcMs / 1000);
  if (epoch < 0 || epoch > F11QR_MAX_EPOCH_SEC) return null;
  return epoch;
}

/** UTC epoch seconds -> Date (UTC 구성요소 조회용) */
export function epochSecToUtcDate(epochSec) {
  return new Date(epochSec * 1000);
}

/** UTC epoch seconds -> UTC 'YYYYMMDD_HHMMSS' */
export function epochSecToUtcTxStamp(epochSec) {
  const d = epochSecToUtcDate(epochSec);
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}_` +
    `${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}`;
}

/** UTC epoch seconds -> UTC ISO 8601 'YYYY-MM-DDTHH:mm:ssZ' (밀리초 없음) */
export function epochSecToUtcIsoZ(epochSec) {
  const d = epochSecToUtcDate(epochSec);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T` +
    `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}Z`;
}

/**
 * scanned_at 문자열 -> UTC epoch seconds.
 * - ISO 8601 (`Z` / `+00:00` / `±HH:MM` / `±HHMM` 오프셋) 은 그 오프셋대로 UTC 초로 환산
 * - 타임존이 없는 나이브 스탬프('YYYY-MM-DD HH:mm[:ss]' 또는 'YYYY-MM-DDTHH:mm[:ss]') 는 **UTC** 로 해석
 *   (F11QR v1 계약: 시각은 UTC / ISO Z — C 인코더 `gmtime_r`)
 */
export function parseScannedAtToEpoch(value) {
  if (typeof value !== 'string') throw qrErr('BAD_FIELD_TYPE', 'scanned_at: 문자열이어야 합니다');
  const s = value.trim();
  if (!s) return null;
  assertSafeTextField(s, 'scanned_at');
  const naive = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (naive) {
    const y = Number(naive[1]); const mo = Number(naive[2]); const d = Number(naive[3]);
    const h = Number(naive[4]); const mi = Number(naive[5]); const sec = naive[6] ? Number(naive[6]) : 0;
    const utcMs = Date.UTC(y, mo - 1, d, h, mi, sec);
    const dt = new Date(utcMs);
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d ||
        dt.getUTCHours() !== h || dt.getUTCMinutes() !== mi || dt.getUTCSeconds() !== sec) {
      throw qrErr('BAD_SCANNED_AT', `scanned_at 날짜가 유효하지 않습니다: ${s}`);
    }
    const epoch = Math.floor(utcMs / 1000);
    if (epoch < 0 || epoch > F11QR_MAX_EPOCH_SEC) throw qrErr('BAD_SCANNED_AT', `scanned_at 범위 밖: ${s}`);
    return epoch;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const ms = Date.parse(s);
    if (Number.isNaN(ms)) throw qrErr('BAD_SCANNED_AT', `scanned_at 파싱 실패: ${s}`);
    const epoch = Math.floor(ms / 1000);
    if (epoch < 0 || epoch > F11QR_MAX_EPOCH_SEC) throw qrErr('BAD_SCANNED_AT', `scanned_at 범위 밖: ${s}`);
    return epoch;
  }
  throw qrErr('BAD_SCANNED_AT', `scanned_at 형식 미지원: ${s}`);
}

/** plan.md 표기 이름 호환 별칭 (`parseScannedAtEpochS` = UTC epoch seconds) */
export const parseScannedAtEpochS = parseScannedAtToEpoch;

/**
 * tx_id 정규식 + 보안 검증.
 * - 수식 인젝션 선두 문자 거부 (문자열 필드)
 * - 선두 `-` / `.` 및 연속 `..` 무조건 거부
 * - `nbt_YYYYMMDD_HHMMSS_pid` 의 UTC 날짜 유효성 확인
 */
export function validateTxId(txId) {
  if (typeof txId !== 'string') throw qrErr('BAD_TX_ID', 'tx_id 는 문자열이어야 합니다');
  if (txId.startsWith('-') || txId.startsWith('.')) throw qrErr('BAD_TX_ID', `tx_id 선두 '-'/'.' 거부: ${JSON.stringify(txId)}`);
  if (txId.includes('..')) throw qrErr('BAD_TX_ID', `tx_id 연속 '..' 거부: ${JSON.stringify(txId)}`);
  if (isFormulaInjectionString(txId)) throw qrErr('FORMULA_INJECTION', `tx_id 수식 인젝션 위험: ${JSON.stringify(txId)}`);
  if (!F11QR_TX_ID_RE.test(txId)) throw qrErr('BAD_TX_ID', `tx_id 형식 불일치: ${JSON.stringify(txId)}`);
  const m = /^nbt_(\d{8})_(\d{6})_\d{1,7}$/.exec(txId);
  if (m) {
    if (parseUtcTxStamp(`${m[1]}_${m[2]}`) === null) {
      throw qrErr('BAD_TX_ID', `tx_id UTC 날짜/시각 무효: ${JSON.stringify(txId)}`);
    }
  }
  return true;
}

/** tx_id -> { txType, txEpoch?, pid?, tail?, utf8? } — 정규 포맷이 아니면 손실 없는 type 2(UTF-8) fallback */
export function classifyTxId(txId) {
  validateTxId(txId);
  let m = /^nbt_(\d{8})_(\d{6})_(\d{1,7})$/.exec(txId);
  if (m) {
    const epoch = parseUtcTxStamp(`${m[1]}_${m[2]}`);
    if (epoch === null) throw qrErr('BAD_TX_ID', `tx_id UTC 시각 무효: ${txId}`);
    const pid = Number(m[3]);
    if (pid > F11QR_RANGE.pid[1]) throw qrErr('BAD_TX_ID', `tx_id pid 범위 초과: ${txId}`);
    if (`nbt_${m[1]}_${m[2]}_${pid}` === txId) return { txType: 0, txEpoch: epoch, pid };
  }
  m = /^nbt_boot_(\d{1,7})_(\d{1,6})$/.exec(txId);
  if (m) {
    const pid = Number(m[1]);
    const tail = Number(m[2]);
    if (pid <= F11QR_RANGE.pid[1] && tail <= F11QR_RANGE.tail[1] && `nbt_boot_${pid}_${tail}` === txId) {
      return { txType: 1, pid, tail };
    }
  }
  const utf8 = new TextEncoder().encode(txId);
  if (utf8.length < 1 || utf8.length > 47) throw qrErr('BAD_TX_ID', `tx_id fallback UTF-8 길이(1..47) 초과: ${txId}`);
  return { txType: 2, utf8 };
}

/* -------------------------------------------------------------------------- */
/* 필드 값 헬퍼                                                                  */
/* -------------------------------------------------------------------------- */
function readFiniteNumber(value, key) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw qrErr('BAD_FIELD_TYPE', `${key}: 숫자(Number)만 허용됩니다: ${JSON.stringify(value)}`);
  }
  return value;
}

function assertRange(value, [min, max], key) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw qrErr('OUT_OF_RANGE', `${key}: ${value} 값이 물리 범위 ${min}..${max} 밖입니다`);
  }
  return value;
}

function requireUint(value, key, [min, max]) {
  const v = readFiniteNumber(value, key);
  if (v === null) throw qrErr('BAD_FIELD', `${key}: 필수 정수 필드가 비어 있습니다`);
  assertRange(v, [min, max], key);
  if (!Number.isInteger(v)) throw qrErr('BAD_FIELD', `${key}: 정수여야 합니다: ${v}`);
  return v;
}

function toFlag01(value, key, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  if (typeof value === 'string') {
    const s = value.trim().toUpperCase();
    if (s === 'TRUE' || s === '1') return 1;
    if (s === 'FALSE' || s === '0') return 0;
  }
  throw qrErr('BAD_FIELD_TYPE', `${key}: 0/1 플래그가 아닙니다: ${JSON.stringify(value)}`);
}

function flagOrNull(value, key) {
  if (value === undefined || value === null || value === '') return null;
  return toFlag01(value, key, 0);
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

/* -------------------------------------------------------------------------- */
/* 주행 레코드 인코딩 / 디코딩                                                   */
/* -------------------------------------------------------------------------- */
export function encodeTripRecord(trip, version = F11QR_VERSION) {
  if (version !== F11QR_VERSION && version !== F11QR_VERSION_V2) {
    throw qrErr('UNSUPPORTED_VERSION', `F11QR 인코딩 버전 ${version} 미지원 (v1/v2만 지원)`);
  }
  if (!trip || typeof trip !== 'object' || Array.isArray(trip)) throw qrErr('BAD_TRIP', 'trip 객체가 아닙니다');
  const w = new ByteWriter();
  const txInfo = classifyTxId(trip.tx_id);

  w.u8(txInfo.txType);
  if (txInfo.txType === 0) {
    w.uvarint(txInfo.txEpoch);
    w.uvarint(txInfo.pid);
  } else if (txInfo.txType === 1) {
    w.uvarint(txInfo.pid);
    w.uvarint(txInfo.tail);
  } else {
    w.uvarint(txInfo.utf8.length);
    w.raw(txInfo.utf8);
  }

  const samples = requireUint(trip.samples, 'samples', F11QR_RANGE.samples);
  const tripKm = requireUint(trip.trip_km, 'trip_km', F11QR_RANGE.tripKm);
  const tripMin = requireUint(trip.trip_min, 'trip_min', F11QR_RANGE.tripMin);
  w.uvarint(samples).uvarint(tripKm).uvarint(tripMin);

  const coldStart = toFlag01(trip.cold_start, 'cold_start', 0);
  const regenInt = toFlag01(trip.dpf_regen_interrupted, 'dpf_regen_interrupted', 0);
  const dpfValid = toFlag01(trip.dpf_valid, 'dpf_valid', 0);
  // has_batt_cnt 미지정 시 avg_batt_v 존재 여부로 추론 (명시되면 그 값을 최우선)
  const hasBattExplicit = trip.has_batt_cnt !== undefined && trip.has_batt_cnt !== null && trip.has_batt_cnt !== '';
  const hasBattCnt = hasBattExplicit
    ? toFlag01(trip.has_batt_cnt, 'has_batt_cnt', 0)
    : ((trip.avg_batt_v !== undefined && trip.avg_batt_v !== null && trip.avg_batt_v !== '') ? 1 : 0);
  const flags = coldStart | (regenInt << 1) | (dpfValid << 2) | (hasBattCnt << 3);
  w.u8(flags);

  const fieldWriter = new ByteWriter();
  let bitmap = 0;
  for (const spec of FIELD_SPECS) {
    const v = readFiniteNumber(trip[spec.key], spec.key);
    if (v === null) continue;
    if (spec.absentIfNegative && v < 0) continue; // warmup_to_75c_s: >= 0 일 때만 bit14=1
    assertRange(v, spec.range, spec.key);
    const scaled = Math.round(v * spec.scale);
    if (spec.signed) {
      if (scaled < -2147483648 || scaled > 2147483647) throw qrErr('OUT_OF_RANGE', `${spec.key}: svarint 범위 초과`);
      fieldWriter.svarint(scaled);
    } else {
      if (scaled < 0 || scaled > 0xFFFFFFFF) throw qrErr('OUT_OF_RANGE', `${spec.key}: uvarint 범위 초과`);
      fieldWriter.uvarint(scaled);
    }
    bitmap = (bitmap | (1 << spec.bit)) >>> 0;
  }

  // bit 25: scanned_at (UTC 초). 결측("") 또는 epoch 0 이면 비트 0 유지.
  const scannedRaw = trip.scanned_at;
  if (scannedRaw !== undefined && scannedRaw !== null && scannedRaw !== '') {
    if (typeof scannedRaw !== 'string') throw qrErr('BAD_FIELD_TYPE', 'scanned_at: 문자열이어야 합니다');
    const scannedEpoch = parseScannedAtToEpoch(scannedRaw);
    if (scannedEpoch === null) throw qrErr('BAD_SCANNED_AT', 'scanned_at 이 비었습니다');
    // 계약: scanned_epoch_s === 0 은 결측과 동일하게 취급 (디코더가 "" 로 복원)
    if (scannedEpoch > 0) {
      bitmap = (bitmap | (1 << SCANNED_BIT)) >>> 0;
      if (txInfo.txType === 0) {
        const delta = scannedEpoch - txInfo.txEpoch;
        if (delta < -2147483648 || delta > 2147483647) throw qrErr('OUT_OF_RANGE', 'scanned_at - tx_epoch delta 범위 초과');
        fieldWriter.svarint(delta);
      } else {
        fieldWriter.uvarint(scannedEpoch);
      }
    }
  }

  w.u32le(bitmap);
  w.raw(fieldWriter.toUint8Array());
  if (version === F11QR_VERSION_V2) {
    const extOut = encodeR4Ext(trip);
    w.u32le(extOut.bitmap);
    w.raw(extOut.bytes);
  }
  return w.toUint8Array();
}

/** 단일 주행 레코드 바이트를 디코딩 (테스트·검증용으로도 공개). */
export function decodeTripRecordBytes(input, version = F11QR_VERSION) {
  const bytes = input instanceof Uint8Array ? input : Uint8Array.from(input || []);
  const reader = new ByteReader(bytes);
  const trip = decodeTripRecord(reader, version);
  return { trip, bytesRead: reader.pos };
}

function decodeTripRecord(reader, version = F11QR_VERSION) {
  const txType = reader.u8();
  let txId = '';
  let txEpoch = null;
  if (txType === 0) {
    txEpoch = reader.uvarint(5);
    if (txEpoch > F11QR_MAX_EPOCH_SEC) throw qrErr('BAD_TX_ID', `tx_epoch_s 범위 밖: ${txEpoch}`);
    const pid = reader.uvarint(4);
    if (pid > F11QR_RANGE.pid[1]) throw qrErr('BAD_TX_ID', `pid 범위 밖: ${pid}`);
    txId = `nbt_${epochSecToUtcTxStamp(txEpoch)}_${pid}`;
  } else if (txType === 1) {
    const pid = reader.uvarint(4);
    const tail = reader.uvarint(4);
    if (pid > F11QR_RANGE.pid[1] || tail > F11QR_RANGE.tail[1]) throw qrErr('BAD_TX_ID', `nbt_boot pid/tail 범위 밖`);
    txId = `nbt_boot_${pid}_${tail}`;
  } else if (txType === 2) {
    const len = reader.uvarint(1);
    if (len < 1 || len > 47) throw qrErr('BAD_TX_ID', `tx_id fallback 길이 범위 밖: ${len}`);
    const raw = reader.raw(len);
    try {
      txId = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      throw qrErr('BAD_TX_ID', 'tx_id fallback UTF-8 디코딩 실패');
    }
  } else {
    throw qrErr('BAD_TX_TYPE', `알 수 없는 tx_type: ${txType}`);
  }
  validateTxId(txId);

  const samples = reader.uvarint(5);
  assertRange(samples, F11QR_RANGE.samples, 'samples');
  const tripKm = reader.uvarint(3);
  assertRange(tripKm, F11QR_RANGE.tripKm, 'trip_km');
  const tripMin = reader.uvarint(3);
  assertRange(tripMin, F11QR_RANGE.tripMin, 'trip_min');

  const flags = reader.u8();
  if (flags & F11QR_FLAGS_RESERVED_MASK) throw qrErr('RESERVED_NONZERO', `flags bit4..7 비-0: 0x${flags.toString(16)}`);
  const coldStart = flags & 0x01 ? 1 : 0;
  const regenInt = flags & 0x02 ? 1 : 0;
  const dpfValid = flags & 0x04 ? 1 : 0;
  const hasBattCnt = flags & 0x08 ? 1 : 0;

  const bitmap = reader.u32le();
  if (bitmap & F11QR_BITMAP_RESERVED_MASK) {
    throw qrErr('RESERVED_BITMAP', `presence bitmap bit26..31 비-0: 0x${bitmap.toString(16)}`);
  }

  const fields = {};
  for (const spec of FIELD_SPECS) {
    if (((bitmap >>> spec.bit) & 1) === 0) {
      fields[spec.key] = null;
      continue;
    }
    const scaled = spec.signed ? reader.svarint() : reader.uvarint(5);
    const v = scaled / spec.scale;
    assertRange(v, spec.range, spec.key);
    fields[spec.key] = v;
  }

  let scannedAt = '';
  if (((bitmap >>> SCANNED_BIT) & 1) !== 0) {
    let scannedEpoch;
    if (txType === 0) {
      const delta = reader.svarint();
      scannedEpoch = txEpoch + delta;
    } else {
      scannedEpoch = reader.uvarint(6);
    }
    if (!Number.isFinite(scannedEpoch) || scannedEpoch < 0 || scannedEpoch > F11QR_MAX_EPOCH_SEC) {
      throw qrErr('BAD_SCANNED_AT', `scanned_at epoch 범위 밖: ${scannedEpoch}`);
    }
    // 계약: scanned_epoch_s === 0 은 결측("") 보존, > 0 이면 UTC ISO 8601 `Z` (밀리초 없음)
    scannedAt = scannedEpoch === 0 ? '' : epochSecToUtcIsoZ(scannedEpoch);
  }

  let dtcCodes = '';
  let ext = null;
  let odometerKm = null;
  if (version === F11QR_VERSION_V2) {
    const extBitmap = reader.u32le();
    if (extBitmap & F11QR_EXT_RESERVED_MASK) {
      throw qrErr('RESERVED_EXT_BITMAP', `ext_bitmap bit22..31 비-0: 0x${extBitmap.toString(16)}`);
    }
    ext = emptyR4Ext();
    for (let bit = 0; bit <= F11QR_EXT_ADAPT_BIT; bit++) {
      if (((extBitmap >>> bit) & 1) === 0) continue;
      if (bit === F11QR_EXT_DTC_BIT) {
        dtcCodes = readDtcBlock(reader);
        continue;
      }
      if (bit === F11QR_EXT_CLUTCH_BIT) {
        const c = readClutchBlock(reader);
        ext.clutch_fill_mbar = c.fill_mbar;
        ext.clutch_fast_ms = c.fast_ms;
        continue;
      }
      if (bit === F11QR_EXT_ADAPT_BIT) {
        const a = decodeClutchAdaptBlock(reader);
        ext.clutch_adapt_mbar = a.mbar;
        ext.clutch_adapt_ms = a.ms;
        for (let i = 0; i < 5; i++) {
          ext[`clutch_${CLUTCH_LETTERS[i]}_adapt_mbar`] = a.mbar[i];
          ext[`clutch_${CLUTCH_LETTERS[i]}_adapt_ms`] = a.ms[i];
        }
        continue;
      }
      const spec = EXT_SPEC_BY_BIT.get(bit);
      if (!spec) continue;
      const scaled = spec.signed ? reader.svarint() : reader.uvarint(5);
      const v = spec.scale === 1 ? scaled : roundDecimal(scaled / spec.scale, decimalsForScale(spec.scale));
      if (bit === F11QR_EXT_ODOMETER_BIT) {
        if (v < 0 || v > F11QR_MAX_ODOMETER_KM) throw qrErr('OUT_OF_RANGE', `odometer_km: ${v} 범위 밖`);
        odometerKm = v > 0 ? Math.round(v) : null;
      } else if (bit === F11QR_EXT_TRIP_FUEL_BIT) {
        // v24 계약: raw 1..20000 (0.01..200.00 L), raw 0·미포함은 null, 범위 밖은 거부
        if (v < 0 || v > F11QR_MAX_TRIP_FUEL_L) throw qrErr('OUT_OF_RANGE', `trip_fuel_l: ${v} 범위 밖`);
        ext.trip_fuel_l = v > 0 ? v : null;
      } else {
        assertRange(v, spec.range, spec.key);
        ext[spec.key] = v;
      }
    }
  }

  return buildDecodedTrip({
    txId,
    scannedAt,
    samples,
    tripKm,
    tripMin,
    coldStart,
    regenInt,
    dpfValid,
    hasBattCnt,
    fields,
    version,
    ext,
    dtcCodes,
    odometerKm
  });
}

/**
 * F11QR v1 결정론적 복원 (순수 함수).
 * decoded trip 은 ENET `trips/pending/*.json` 과 같은 필드명 + 파생 필드(fuel_pct, boost_bar, dpf_soot,
 * avg_batt_v, raw_json, memo, source, adapter, odometer_km=null, dtc_codes="") 를 갖는다.
 */
export function buildDecodedTrip({ txId, scannedAt, samples, tripKm, tripMin, coldStart, regenInt, dpfValid, hasBattCnt, fields, version = F11QR_VERSION, ext = null, dtcCodes = '', odometerKm = null }) {
  const f = fields;
  const fuelPct = f.fuel_l === null ? null : Math.round(clamp((f.fuel_l / F11QR_FUEL_TANK_L) * 100, 0, 100) * 10) / 10;
  const avgBattV = hasBattCnt === 1 ? (f.battery_v === null ? null : f.battery_v) : null;
  const boostBar = f.max_boost_bar !== null ? f.max_boost_bar : (f.last_boost_bar !== null ? f.last_boost_bar : null);
  const tripFuelL = ext && ext.trip_fuel_l !== null && ext.trip_fuel_l !== undefined ? ext.trip_fuel_l : null;
  // v31 bit21 적응값은 73열 시트 계약을 건드리지 않도록 raw_json 안에도 보존한다 (값이 있을 때만)
  const adaptFlat = {};
  if (ext) {
    for (const kind of F11QR_CLUTCH_ADAPT_KINDS) {
      for (let i = 0; i < 5; i++) {
        const k = `clutch_${CLUTCH_LETTERS[i]}_adapt_${kind}`;
        if (ext[k] !== null && ext[k] !== undefined) adaptFlat[k] = ext[k];
      }
    }
  }
  const hasAdapt = Object.keys(adaptFlat).length > 0;
  const rawJson = JSON.stringify({
    samples,
    trip_km: tripKm,
    trip_min: tripMin,
    avg_cons_l100: f.avg_cons_l100,
    cold_start: coldStart,
    dpf_ash_g: f.dpf_ash_g,
    dpf_since_km: f.dpf_dist_since_km,
    dpf_avg_km: f.dpf_avg_regen_km,
    max_egt_c: f.max_egt_c,
    ...(tripFuelL !== null ? { trip_fuel_l: tripFuelL } : {}),
    ...(hasAdapt ? adaptFlat : {})
  });
  const ashTxt = f.dpf_ash_g === null ? '-' : f.dpf_ash_g.toFixed(1);
  const sinceTxt = f.dpf_dist_since_km === null ? '-' : String(f.dpf_dist_since_km);
  const avgTxt = f.dpf_avg_regen_km === null ? '-' : String(f.dpf_avg_regen_km);
  const memo = dpfValid === 1
    ? `trip ${tripKm}km ${tripMin}m, samples ${samples}, ash ${ashTxt}g, since ${sinceTxt}/${avgTxt}km`
    : `trip ${tripKm}km ${tripMin}m, samples ${samples}`;

  const base = {
    tx_id: txId,
    scanned_at: scannedAt,
    source: 'nbt_most2_trip',
    adapter: 'HU_NBT MOST2 + CDS',
    odometer_km: null,
    samples,
    trip_km: tripKm,
    trip_min: tripMin,
    cold_start: coldStart,
    dpf_regen_interrupted: regenInt,
    dpf_valid: dpfValid,
    has_batt_cnt: hasBattCnt,
    avg_batt_v: avgBattV,
    ambient_temp_c: f.ambient_temp_c,
    fuel_l: f.fuel_l,
    fuel_pct: fuelPct,
    range_km: f.range_km,
    battery_soc_pct: f.battery_soc_pct,
    avg_cons_l100: f.avg_cons_l100,
    battery_v: f.battery_v,
    min_batt_v: f.min_batt_v,
    coolant_c: f.coolant_c,
    oil_c: f.oil_c,
    intake_c: f.intake_c,
    atf_c: f.atf_c,
    max_boost_bar: f.max_boost_bar,
    last_boost_bar: f.last_boost_bar,
    boost_bar: boostBar,
    start_clt_c: f.start_clt_c,
    warmup_to_75c_s: f.warmup_to_75c_s,
    max_clt_c: f.max_clt_c,
    max_eoil_c: f.max_eoil_c,
    max_atf_c: f.max_atf_c,
    max_egt_c: f.max_egt_c,
    diffp_idle_hpa: f.diffp_idle_hpa,
    diffp_load_hpa: f.diffp_load_hpa,
    dpf_soot_g: f.dpf_soot_g,
    dpf_soot: f.dpf_soot_g,
    dpf_ash_g: f.dpf_ash_g,
    dpf_dist_since_km: f.dpf_dist_since_km,
    dpf_avg_regen_km: f.dpf_avg_regen_km,
    dtc_codes: '',
    raw_json: rawJson,
    memo
  };
  if (version !== F11QR_VERSION_V2) return base; // v1 100% 하위 호환 — 기존 키 구성 그대로
  return {
    ...base,
    qr_version: 2,
    odometer_km: odometerKm,
    dtc_codes: dtcCodes,
    ...(ext || emptyR4Ext())
  };
}

/* -------------------------------------------------------------------------- */
/* 프레임 인코딩 / 디코딩                                                         */
/* -------------------------------------------------------------------------- */
export function buildF11QrText(frameBytes, version = F11QR_VERSION) {
  return (version === F11QR_VERSION_V2 ? F11QR_TEXT_PREFIX_V2 : F11QR_TEXT_PREFIX) + base45Encode(frameBytes);
}

/**
 * QR 텍스트 `F11:<version>:<BASE45>` 파싱 → { version, bytes } (v1/v2).
 * Base45 알파벳에는 공백(' ')이 실제 문자로 포함되므로 trim 하지 않는다.
 */
export function parseF11QrTextParts(text) {
  if (typeof text !== 'string') throw qrErr('NOT_F11QR', 'QR 텍스트가 문자열이 아닙니다');
  const m = /^F11:(\d+):([0-9A-Z $%*+\-./:]+)$/.exec(text);
  if (!m) {
    if (/^F11:\d+:/.test(text)) throw qrErr('BAD_BASE45', 'Base45 허용 문자 외 문자가 포함되어 있습니다');
    throw qrErr('NOT_F11QR', 'F11QR 형식(F11:1:<BASE45> 또는 F11:2:<BASE45>)이 아닙니다');
  }
  const version = Number(m[1]);
  if (version !== F11QR_VERSION && version !== F11QR_VERSION_V2) {
    throw qrErr('UNSUPPORTED_VERSION', `F11QR 텍스트 버전 ${m[1]} 미지원 (v1/v2만 지원)`);
  }
  const prefixChars = `F11:${m[1]}:`.length;
  return { version, prefixChars, base45: m[2], bytes: base45Decode(m[2]) };
}

/** QR 텍스트 `F11:<version>:<BASE45>` 파싱 → 프레임 바이트. */
export function parseF11QrText(text) {
  return parseF11QrTextParts(text).bytes;
}

/**
 * 저수준 프레임 빌더 — reserved/flags 검증을 하지 않는다(테스트·향후 압축 확장용).
 * 일반 인코딩은 encodeF11QrPage() 를 사용하세요.
 */
export function buildF11QrFrameRaw({
  magic = F11QR_MAGIC,
  version = F11QR_VERSION,
  frameFlags = 0,
  batchId = 0,
  pageIndex = 0,
  pageCount = 1,
  tripCount = 1,
  reserved = 0,
  payload = new Uint8Array(0)
} = {}) {
  const w = new ByteWriter();
  w.u8(magic[0]).u8(magic[1]).u8(version).u8(frameFlags);
  w.u32le(batchId);
  w.u8(pageIndex).u8(pageCount).u8(tripCount).u8(reserved);
  w.raw(payload);
  const body = w.toUint8Array();
  const out = new Uint8Array(body.length + F11QR_CRC_BYTES);
  out.set(body, 0);
  const crc = crc32(body);
  const off = body.length;
  out[off] = crc & 0xFF;
  out[off + 1] = (crc >>> 8) & 0xFF;
  out[off + 2] = (crc >>> 16) & 0xFF;
  out[off + 3] = (crc >>> 24) & 0xFF;
  return out;
}

/**
 * 페이지 1장 인코딩: 12B 헤더 + trip_cnt 개 레코드 + 4B CRC32(LE).
 * @returns {Uint8Array} 프레임 바이트
 */
export function encodeF11QrPage(trips, { batchId = 0, pageIndex = 0, pageCount = 1, frameFlags = 0, version = F11QR_VERSION } = {}) {
  if (version !== F11QR_VERSION && version !== F11QR_VERSION_V2) {
    throw qrErr('UNSUPPORTED_VERSION', `F11QR 인코딩 버전 ${version} 미지원 (v1/v2만 지원)`);
  }
  if (!Array.isArray(trips) || trips.length < 1 || trips.length > F11QR_MAX_TRIP_CNT) {
    throw qrErr('BAD_TRIP_CNT', `trip_cnt 는 1..${F11QR_MAX_TRIP_CNT} 이어야 합니다`);
  }
  if (!Number.isInteger(batchId) || batchId < 0 || batchId > F11QR_MAX_BATCH_ID) {
    throw qrErr('BAD_BATCH_ID', `batch_id 는 uint32 여야 합니다: ${batchId}`);
  }
  if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > F11QR_MAX_PAGE_CNT) {
    throw qrErr('BAD_PAGE_CNT', `page_cnt 는 1..${F11QR_MAX_PAGE_CNT} 이어야 합니다: ${pageCount}`);
  }
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) {
    throw qrErr('BAD_PAGE_IDX', `page_idx ${pageIndex} 가 0..${pageCount - 1} 밖입니다`);
  }
  if (!Number.isInteger(frameFlags) || frameFlags < 0 || frameFlags > 0xFF) {
    throw qrErr('BAD_FRAME_FLAGS', `frame_flags 범위 밖: ${frameFlags}`);
  }
  if (frameFlags & 0x01) throw qrErr('UNSUPPORTED_FRAME_FLAGS', '압축 프레임(bit0=1)은 v1 인코더 미지원');
  if (frameFlags & 0xFE) throw qrErr('RESERVED_NONZERO', 'frame_flags bit1..7 은 0 이어야 합니다');

  const body = new ByteWriter();
  for (const t of trips) body.raw(encodeTripRecord(t, version));
  return buildF11QrFrameRaw({
    version,
    frameFlags,
    batchId,
    pageIndex,
    pageCount,
    tripCount: trips.length,
    reserved: 0,
    payload: body.toUint8Array()
  });
}

function readU32LE(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

/**
 * QR 텍스트 / 프레임 바이트 / ArrayBuffer 를 디코딩해 페이지 객체를 돌려준다.
 * 검증 순서(김치 QC): Base45 → 최소 길이(16B) → **IEEE CRC32 선검증** → 헤더(magic/version/flags/reserved)
 * → 페이지 범위 → 레코드 파싱 → 잔여 바이트 0 확인.
 */
export function decodeF11QrPage(input) {
  let bytes;
  let base45Chars = null;
  let expectedVersion = null;
  if (typeof input === 'string') {
    const parts = parseF11QrTextParts(input);
    bytes = parts.bytes;
    base45Chars = input.length - parts.prefixChars;
    expectedVersion = parts.version;
  } else if (input instanceof Uint8Array) {
    bytes = input;
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else if (ArrayBuffer.isView(input)) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else {
    throw qrErr('BAD_INPUT', 'QR 텍스트 또는 Uint8Array 프레임이 필요합니다');
  }
  if (bytes.length < F11QR_OVERHEAD_BYTES) {
    throw qrErr('TOO_SHORT', `프레임이 최소 ${F11QR_OVERHEAD_BYTES}B 보다 짧습니다 (${bytes.length}B)`);
  }

  const bodyEnd = bytes.length - F11QR_CRC_BYTES;
  const expectedCrc = readU32LE(bytes, bodyEnd);
  const actualCrc = crc32(bytes.subarray(0, bodyEnd));
  if (actualCrc !== expectedCrc) {
    throw qrErr('BAD_CRC', `CRC32 불일치 (frame 0x${expectedCrc.toString(16)}, calc 0x${actualCrc.toString(16)})`);
  }

  // CRC 구간을 레코드가 넘어 읽지 못하도록 bodyEnd 로 잘라낸 뷰로 파싱한다
  const r = new ByteReader(bytes.subarray(0, bodyEnd));
  const magic0 = r.u8();
  const magic1 = r.u8();
  if (magic0 !== F11QR_MAGIC[0] || magic1 !== F11QR_MAGIC[1]) {
    throw qrErr('BAD_MAGIC', `magic 이 ${'"F1"'} 이 아닙니다`);
  }
  const version = r.u8();
  if (version !== F11QR_VERSION && version !== F11QR_VERSION_V2) {
    throw qrErr('UNSUPPORTED_VERSION', `프레임 버전 ${version} 미지원 (v1/v2만 지원)`);
  }
  if (expectedVersion !== null && version !== expectedVersion) {
    throw qrErr('PREFIX_VERSION_MISMATCH', `QR 접두 버전(v${expectedVersion})과 프레임 버전(v${version})이 다릅니다`);
  }
  const frameFlags = r.u8();
  if (frameFlags & 0x01) throw qrErr('UNSUPPORTED_FRAME_FLAGS', '압축 프레임(frame_flags bit0=1)은 v1 미지원');
  if (frameFlags & 0xFE) throw qrErr('RESERVED_NONZERO', `frame_flags bit1..7 비-0: 0x${frameFlags.toString(16)}`);
  const batchId = r.u32le();
  const pageIndex = r.u8();
  const pageCount = r.u8();
  const tripCount = r.u8();
  const reserved = r.u8();
  if (reserved !== 0) throw qrErr('RESERVED_NONZERO', `헤더 reserved 바이트 비-0: 0x${reserved.toString(16)}`);
  if (pageCount < 1 || pageCount > F11QR_MAX_PAGE_CNT) throw qrErr('BAD_PAGE_CNT', `page_cnt 범위 밖: ${pageCount}`);
  if (pageIndex >= pageCount) throw qrErr('BAD_PAGE_IDX', `page_idx ${pageIndex} >= page_cnt ${pageCount}`);
  if (tripCount < 1 || tripCount > F11QR_MAX_TRIP_CNT) throw qrErr('BAD_TRIP_CNT', `trip_cnt 범위 밖: ${tripCount}`);

  const trips = [];
  for (let i = 0; i < tripCount; i++) trips.push(decodeTripRecord(r, version));
  if (r.pos !== bodyEnd) {
    throw qrErr('TRAILING_BYTES', `레코드 ${tripCount}개 파싱 후 잔여 바이트 ${bodyEnd - r.pos}B`);
  }

  return {
    version,
    frameFlags,
    batchId,
    pageIndex,
    pageCount,
    tripCount,
    trips,
    frameBytes: bytes.length,
    payloadBytes: bodyEnd - F11QR_HEADER_BYTES,
    crc32: actualCrc,
    base45Chars: base45Chars === null ? base45LengthForBytes(bytes.length) : base45Chars
  };
}

/**
 * 여러 주행을 V14-M 한 페이지 예산(실효 payload 332B, 최대 16건)에 맞춰 페이지로 분할・인코딩.
 * @returns {{ batchId, pageCount, totalTrips, maxPayloadBytes, pages: Array<{pageIndex, pageCount, tripCount, frameBytes, payloadBytes, base45Chars, base45, qrText, bytes}> }}
 */
export function encodeF11QrBatch(trips, {
  batchId = 0,
  maxPayloadBytes = F11QR_V14M.maxPayloadBytes,
  maxTripsPerPage = F11QR_MAX_TRIP_CNT,
  version = F11QR_VERSION
} = {}) {
  if (!Array.isArray(trips) || trips.length === 0) throw qrErr('BAD_TRIP', '인코딩할 trip 이 없습니다');
  if (version !== F11QR_VERSION && version !== F11QR_VERSION_V2) {
    throw qrErr('UNSUPPORTED_VERSION', `F11QR 인코딩 버전 ${version} 미지원 (v1/v2만 지원)`);
  }
  if (!Number.isInteger(batchId) || batchId < 0 || batchId > F11QR_MAX_BATCH_ID) throw qrErr('BAD_BATCH_ID', `batch_id 범위 밖: ${batchId}`);
  if (!Number.isInteger(maxPayloadBytes) || maxPayloadBytes < 1) throw qrErr('BAD_ARG', 'maxPayloadBytes 가 유효하지 않습니다');
  if (!Number.isInteger(maxTripsPerPage) || maxTripsPerPage < 1 || maxTripsPerPage > F11QR_MAX_TRIP_CNT) {
    throw qrErr('BAD_ARG', `maxTripsPerPage 는 1..${F11QR_MAX_TRIP_CNT}`);
  }

  const recordLengths = trips.map((t) => encodeTripRecord(t, version).length);
  const groups = [];
  let cur = { start: 0, count: 0, bytes: 0 };
  for (let i = 0; i < trips.length; i++) {
    const len = recordLengths[i];
    if (len > maxPayloadBytes) {
      throw qrErr('TOO_LARGE', `주행 레코드 ${len}B 가 페이지 payload ${maxPayloadBytes}B 를 초과합니다 (tx_id=${trips[i].tx_id})`);
    }
    if (cur.count >= maxTripsPerPage || cur.bytes + len > maxPayloadBytes) {
      groups.push(cur);
      cur = { start: i, count: 0, bytes: 0 };
    }
    cur.count++;
    cur.bytes += len;
  }
  if (cur.count > 0) groups.push(cur);
  if (groups.length > F11QR_MAX_PAGE_CNT) {
    throw qrErr('TOO_MANY_PAGES', `페이지 ${groups.length}개 > 최대 ${F11QR_MAX_PAGE_CNT}`);
  }

  const pageCount = groups.length;
  const textPrefix = version === F11QR_VERSION_V2 ? F11QR_TEXT_PREFIX_V2 : F11QR_TEXT_PREFIX;
  const pages = groups.map((g, pageIndex) => {
    const pageTrips = trips.slice(g.start, g.start + g.count);
    const frame = encodeF11QrPage(pageTrips, { batchId, pageIndex, pageCount, version });
    const base45 = base45Encode(frame);
    return {
      version,
      pageIndex,
      pageCount,
      tripCount: pageTrips.length,
      frameBytes: frame.length,
      payloadBytes: frame.length - F11QR_OVERHEAD_BYTES,
      base45Chars: base45.length,
      base45,
      qrText: textPrefix + base45,
      bytes: frame
    };
  });
  return { version, batchId, pageCount, totalTrips: trips.length, maxPayloadBytes, maxTripsPerPage, pages };
}

/**
 * 디코딩된 페이지들(또는 QR 텍스트/프레임 배열)을 한 배치로 합치고 tx_id 중복을 제거한다.
 * 기본값은 전체 페이지가 있어야 성공(requireComplete: true).
 */
export function assembleF11QrBatch(pages, { requireComplete = true } = {}) {
  const decoded = (pages || []).map((p) => (p && Array.isArray(p.trips) ? p : decodeF11QrPage(p)));
  if (!decoded.length) throw qrErr('EMPTY_BATCH', '페이지가 없습니다');
  const { batchId, pageCount, version } = decoded[0];
  const byPage = new Map();
  for (const p of decoded) {
    if (p.batchId !== batchId || p.pageCount !== pageCount || p.version !== version) {
      throw qrErr('BATCH_MISMATCH', `배치 불일치 (batch ${p.batchId}/${p.pageCount} v${p.version} vs ${batchId}/${pageCount} v${version})`);
    }
    if (!byPage.has(p.pageIndex)) byPage.set(p.pageIndex, p);
  }
  const missingPages = [];
  for (let i = 0; i < pageCount; i++) if (!byPage.has(i)) missingPages.push(i);
  if (requireComplete && missingPages.length) throw qrErr('PAGES_MISSING', `누락 페이지: ${missingPages.join(', ')}`);
  const trips = [];
  const seen = new Set();
  for (let i = 0; i < pageCount; i++) {
    const p = byPage.get(i);
    if (!p) continue;
    for (const t of p.trips) {
      if (seen.has(t.tx_id)) continue;
      seen.add(t.tx_id);
      trips.push(t);
    }
  }
  return {
    version,
    batchId,
    pageCount,
    receivedPages: [...byPage.keys()].sort((a, b) => a - b),
    missingPages,
    complete: missingPages.length === 0,
    trips
  };
}

/* -------------------------------------------------------------------------- */
/* QR V14-M 용량 계산 유틸리티                                                   */
/* -------------------------------------------------------------------------- */
/**
 * QR Alphanumeric 용량(기본 V14-M = 528자)에서 `F11:1:` 접두를 뺀 Base45 예산에 들어가는 최대 프레임 바이트 수.
 * Base45: 2B→3자, 1B→2자 이므로 maxFrameBytes 는 348 (522자) → 실효 payload 332B.
 */
export function maxFrameBytesForQrAlphanum(alphanumCapacity = F11QR_V14M.alphanumericCapacity, prefixChars = F11QR_TEXT_PREFIX.length) {
  const budget = alphanumCapacity - prefixChars;
  if (budget < 2) return 0;
  const evenN = 2 * Math.floor(budget / 3);
  const oddN = 2 * Math.floor((budget - 2) / 3) + 1;
  return Math.max(evenN, oddN);
}

export function qrCapacityReport(recordBytes = null) {
  const maxBase45Chars = F11QR_V14M.alphanumericCapacity - F11QR_TEXT_PREFIX.length;
  const maxFrameBytes = maxFrameBytesForQrAlphanum();
  const maxPayloadBytes = maxFrameBytes - F11QR_OVERHEAD_BYTES;
  const report = {
    qrVersion: '14-M',
    alphanumericCapacity: F11QR_V14M.alphanumericCapacity,
    prefixChars: F11QR_TEXT_PREFIX.length,
    maxBase45Chars,
    maxFrameBytes,
    overheadBytes: F11QR_OVERHEAD_BYTES,
    maxPayloadBytes,
    maxTripsPerPage: F11QR_MAX_TRIP_CNT
  };
  if (recordBytes !== null) {
    report.recordBytes = recordBytes;
    report.fitsSingleRecord = recordBytes <= maxPayloadBytes;
    report.tripsPerPage = recordBytes > 0 ? Math.min(F11QR_MAX_TRIP_CNT, Math.floor(maxPayloadBytes / recordBytes)) : 0;
  }
  return report;
}

/* -------------------------------------------------------------------------- */
/* 시트 업로드 payload 생성 (QR 복원 trip -> append_obd)                         */
/* -------------------------------------------------------------------------- */
function numOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v.trim())) return Number(v);
  return null;
}

/**
 * v20 `odometer_km` 계약 — 유효한 양수 `1 .. 2,000,000` km 만 `Math.round(odo)` 정수로 보존한다.
 * 값이 없거나 null/0 이하/상한 초과(또는 반올림 0)이면 null. (F11QR v1 은 항상 null 유지)
 */
export function normalizeOdometerKm(value) {
  if (value === null || value === undefined || value === '') return null;
  let n;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^\s*-?(?:0|[1-9]\d*)(?:\.\d+)?\s*$/.test(value)) n = Number(value);
  else return null;
  if (!Number.isFinite(n) || n <= 0 || n > F11QR_MAX_ODOMETER_KM) return null;
  const rounded = Math.round(n);
  return (rounded >= 1 && rounded <= F11QR_MAX_ODOMETER_KM) ? rounded : null;
}

/**
 * v24 `trip_fuel_l` 계약 — uvarint ×100 (0.01 L 단위), 유효 raw 1..20000 (0.01..200.00 L).
 * 결측/0 이하/비숫자/상한 초과는 null. (상한 초과 인코딩 거부는 encodeR4Ext 가 OUT_OF_RANGE 로 처리)
 */
export function normalizeTripFuelL(value) {
  if (value === null || value === undefined || value === '') return null;
  let n;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^\s*-?(?:0|[1-9]\d*)(?:\.\d+)?\s*$/.test(value)) n = Number(value);
  else return null;
  if (!Number.isFinite(n) || n <= 0 || n > F11QR_MAX_TRIP_FUEL_L) return null;
  const raw = Math.round(n * F11QR_TRIP_FUEL_SCALE);
  if (raw < 1 || raw > F11QR_MAX_TRIP_FUEL_RAW) return null;
  return raw / F11QR_TRIP_FUEL_SCALE;
}

function valOrEmpty(v) {
  return (v === null || v === undefined || v === '') ? '' : v;
}

/**
 * F11QR v2 / NEXT6 R4 확장 필드·8HP 클러치 배열·trip_fuel_l 을 OBD스캔 73열 컬럼으로 펼친다.
 * (평면 JSON 키 `clutch_a_fill_mbar`… 도 그대로 허용, 배열이 있으면 누락 칸만 채운다)
 */
export function r4ExtToObdCols(t) {
  const src = t || {};
  const out = {
    qr_version: valOrEmpty(src.qr_version),
    inj_c1_mg: valOrEmpty(src.inj_c1_mg),
    inj_c2_mg: valOrEmpty(src.inj_c2_mg),
    inj_c3_mg: valOrEmpty(src.inj_c3_mg),
    inj_c4_mg: valOrEmpty(src.inj_c4_mg),
    inj_max_dev_mg: valOrEmpty(src.inj_max_dev_mg),
    oil_level_mm: valOrEmpty(src.oil_level_mm),
    max_fuel_temp_c: valOrEmpty(src.max_fuel_temp_c),
    rail_max_dev_bar: valOrEmpty(src.rail_max_dev_bar),
    boost_max_dev_bar: valOrEmpty(src.boost_max_dev_bar),
    idle_maf_kgh: valOrEmpty(src.idle_maf_kgh),
    ibs_v: valOrEmpty(src.ibs_v),
    ibs_current_a: valOrEmpty(src.ibs_current_a),
    batt_temp_c: valOrEmpty(src.batt_temp_c),
    alt_max_a: valOrEmpty(src.alt_max_a),
    egr_pct: valOrEmpty(src.egr_pct)
  };
  const fills = Array.isArray(src.clutch_fill_mbar) ? src.clutch_fill_mbar : null;
  const fasts = Array.isArray(src.clutch_fast_ms) ? src.clutch_fast_ms : null;
  for (let i = 0; i < 5; i++) {
    const ch = CLUTCH_LETTERS[i];
    const fk = `clutch_${ch}_fill_mbar`;
    out[fk] = valOrEmpty(src[fk] !== undefined && src[fk] !== null && src[fk] !== '' ? src[fk] : (fills ? fills[i] : ''));
  }
  for (let i = 0; i < 5; i++) {
    const ch = CLUTCH_LETTERS[i];
    const sk = `clutch_${ch}_fast_ms`;
    out[sk] = valOrEmpty(src[sk] !== undefined && src[sk] !== null && src[sk] !== '' ? src[sk] : (fasts ? fasts[i] : ''));
  }
  out.vtg_oil_age = valOrEmpty(src.vtg_oil_age);
  out.vtg_wear = valOrEmpty(src.vtg_wear);
  out.trip_fuel_l = valOrEmpty(src.trip_fuel_l);
  return out;
}

/**
 * QR 로 복원한 trip 객체 -> `append_obd` payload.
 * - `odometer_km`: v20 계약 — 유효한 양수(>0)가 있으면 `Math.round` 정수 보존, 없으면/0 이하 null
 *   (절대 currentOdometerKm 로 덮지 않는다 — 값 자체가 없을 때만 null)
 * - `scanned_at`: "" 결측 그대로 보존, **`timestamp` 별칭은 절대 채우지 않는다** (라이브 v3 가 빈 scanned_at 을 timestamp 로 채우는 것 방지)
 * - `dpf_regen_interrupted` 등 플래그: 결측(null)은 null 유지, 0/1 은 그대로 (false 강제 변환 금지)
 * - `dpf_soot`/`dpf_soot_g`, `boost_bar`, `egt_pre_dpf_c` 등 28열·44열 별칭 동시 충족
 * - NEXT6 R4 확장 29열(qr_version·inj_*·clutch_*·vtg_*·trip_fuel_l) 포함 — v1 trip 은 빈 값('')
 */
export function buildObdPayloadFromTrip(trip) {
  if (!trip || typeof trip !== 'object') throw qrErr('BAD_TRIP', 'trip 객체가 아닙니다');
  validateTxId(trip.tx_id);
  const scannedAt = typeof trip.scanned_at === 'string' ? trip.scanned_at : '';
  const memo = typeof trip.memo === 'string' ? trip.memo : '';
  const rawJson = typeof trip.raw_json === 'string' ? trip.raw_json : JSON.stringify(trip.raw_json ?? {});
  const dtcCodes = Array.isArray(trip.dtc_codes) ? trip.dtc_codes.join(',') : (typeof trip.dtc_codes === 'string' ? trip.dtc_codes : '');
  const qrVer = Number(trip.qr_version) === F11QR_VERSION_V2 ? 2 : 1;
  const odoKm = normalizeOdometerKm(trip.odometer_km);

  const soot = numOrNull(trip.dpf_soot_g !== undefined ? trip.dpf_soot_g : trip.dpf_soot);
  const payload = {
    tx_id: trip.tx_id,
    scanned_at: scannedAt, // "" 결측 보존. timestamp 별칭 없음.
    source: 'nbt_most2_trip',
    adapter: qrVer === 2 ? 'HU_NBT F11QR v2' : 'HU_NBT MOST2 + CDS',
    odometer_km: odoKm,
    samples: numOrNull(trip.samples),
    trip_km: numOrNull(trip.trip_km),
    trip_min: numOrNull(trip.trip_min),
    cold_start: flagOrNull(trip.cold_start, 'cold_start'),
    dpf_valid: flagOrNull(trip.dpf_valid, 'dpf_valid'),
    has_batt_cnt: flagOrNull(trip.has_batt_cnt, 'has_batt_cnt'),
    avg_batt_v: numOrNull(trip.avg_batt_v),
    dpf_regen_interrupted: flagOrNull(trip.dpf_regen_interrupted, 'dpf_regen_interrupted'),
    ambient_temp_c: numOrNull(trip.ambient_temp_c),
    fuel_l: numOrNull(trip.fuel_l),
    fuel_pct: numOrNull(trip.fuel_pct),
    range_km: numOrNull(trip.range_km),
    battery_soc_pct: numOrNull(trip.battery_soc_pct),
    avg_cons_l100: numOrNull(trip.avg_cons_l100),
    battery_v: numOrNull(trip.battery_v),
    min_batt_v: numOrNull(trip.min_batt_v),
    coolant_c: numOrNull(trip.coolant_c),
    oil_c: numOrNull(trip.oil_c),
    intake_c: numOrNull(trip.intake_c),
    atf_c: numOrNull(trip.atf_c),
    max_boost_bar: numOrNull(trip.max_boost_bar),
    last_boost_bar: numOrNull(trip.last_boost_bar),
    boost_bar: numOrNull(trip.boost_bar),
    start_clt_c: numOrNull(trip.start_clt_c),
    warmup_to_75c_s: numOrNull(trip.warmup_to_75c_s),
    max_clt_c: numOrNull(trip.max_clt_c),
    max_eoil_c: numOrNull(trip.max_eoil_c),
    max_atf_c: numOrNull(trip.max_atf_c),
    max_egt_c: numOrNull(trip.max_egt_c),
    egt_pre_dpf_c: numOrNull(trip.max_egt_c),
    diffp_idle_hpa: numOrNull(trip.diffp_idle_hpa),
    diffp_load_hpa: numOrNull(trip.diffp_load_hpa),
    dpf_soot: soot,
    dpf_soot_g: soot,
    dpf_ash_g: numOrNull(trip.dpf_ash_g),
    dpf_dist_since_km: numOrNull(trip.dpf_dist_since_km),
    dpf_avg_regen_km: numOrNull(trip.dpf_avg_regen_km),
    dtc_codes: dtcCodes,
    raw_json: rawJson,
    memo,
    ...r4ExtToObdCols({ ...trip, qr_version: qrVer })
  };
  assertSafeSheetPayload(payload);
  return payload;
}
