import { RULE_TYPES, VEHICLE_DEFAULTS } from './config.js';

const MS_PER_DAY = 86400000;
const AVG_DAYS_PER_MONTH = 30.4375;
/** v26: FIXED_ANNUAL 고정일 직전 이 기간(일) 안의 완료는 '다음 회차 조기 완료'로 인정한다 */
export const FIXED_ANNUAL_EARLY_WINDOW_DAYS = 90;

export function toNumberOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const cleaned = String(v).replace(/,/g, '').trim();
  if (cleaned === '') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

export function toBool(v) {
  if (v === true || v === 1) return true;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    return s === 'true' || s === '1' || s === 'y' || s === 'yes' || s === '만땅';
  }
  return false;
}

export function normalizeDateStr(v) {
  if (!v) return '';
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(v).trim().replace(/\./g, '-').replace(/\//g, '-');
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return s;
  return `${m[1]}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`;
}

export function parseLocalDate(dateStr) {
  const norm = normalizeDateStr(dateStr);
  const m = norm.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
}

export function todayLocalStr(refDate = new Date()) {
  return normalizeDateStr(refDate);
}

export function diffDays(fromDate, toDate) {
  const a = fromDate instanceof Date ? fromDate : parseLocalDate(fromDate);
  const b = toDate instanceof Date ? toDate : parseLocalDate(toDate);
  if (!a || !b) return null;
  return Math.round((b.getTime() - a.getTime()) / MS_PER_DAY);
}

export function addMonthsStr(dateStr, months) {
  const d = parseLocalDate(dateStr);
  if (!d || !Number.isFinite(months)) return '';
  // 순수 연/월/일 정수 계산 + 목표 월 말일 클램핑.
  // JS Date 월 가감은 말일 오버플로가 난다(예: 2026-12-31 -3m → 2026-10-01, 2026-05-31 -3m → 2026-03-03,
  // 윤년 2024-05-31 -3m → 2024-03-03). 목표 월의 말일로 클램핑해 12-31 -3m → 09-30, 05-31 -3m → 02-28/02-29.
  const y = d.getFullYear();
  const m = d.getMonth() + 1; // 1..12
  const day = d.getDate();
  const total = y * 12 + (m - 1) + Math.round(months);
  const ty = Math.floor(total / 12);
  const tm = ((total % 12) + 12) % 12 + 1; // 1..12
  const lastDay = new Date(Date.UTC(ty, tm, 0)).getUTCDate(); // tm(1-based)월의 말일
  const td = Math.min(day, lastDay);
  return `${ty}-${String(tm).padStart(2, '0')}-${String(td).padStart(2, '0')}`;
}

export function addDaysStr(dateStr, days) {
  const d = parseLocalDate(dateStr);
  if (!d || !Number.isFinite(days)) return '';
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate() + Math.round(days), 12, 0, 0, 0);
  return normalizeDateStr(target);
}

export function formatNumber(n, digits = 0) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '-';
  return Number(n).toLocaleString('ko-KR', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  });
}

export function formatKRW(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '0원';
  return `${Math.round(Number(n)).toLocaleString('ko-KR')}원`;
}

/* -------------------------------------------------------------------------- */
/* 표시용 시각 (Asia/Seoul KST)                                                */
/* -------------------------------------------------------------------------- */
export const KST_MISSING_LABEL = '시각 미기록';
const KST_TIME_ZONE = 'Asia/Seoul';
const ISO_WITH_ZONE_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/i;
const NAIVE_STAMP_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/;
let kstPartsFormatter_ = null;

function getKstPartsFormatter_() {
  if (!kstPartsFormatter_) {
    kstPartsFormatter_ = new Intl.DateTimeFormat('en-CA', {
      timeZone: KST_TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    });
  }
  return kstPartsFormatter_;
}

/**
 * 표시용 시각 문자열 → KST 'YYYY-MM-DD HH:MM' (24시간, 분 단위).
 * - null/undefined/공백만 있는 문자열: '시각 미기록' (new Date("") 를 호출하지 않는다)
 * - 타임존이 붙은 ISO 8601(`Z`, `±HH:MM`, `±HHMM`, 밀리초 허용): Asia/Seoul 벽시계로 변환
 *   예) '2026-12-26T00:14:39Z' → '2026-12-26 09:14'
 * - 타임존이 없는 문자열('2026-12-26 9:14', '2026-12-26T09:14'): +9h 이동 없이 자리수만 정규화
 *   예) '2026-12-26 9:14' → '2026-12-26 09:14'
 * - 그 밖의 형식: trim 한 원문을 그대로 돌려준다.
 */
export function formatKstTimestamp_(raw) {
  if (raw === null || raw === undefined) return KST_MISSING_LABEL;
  const s = String(raw).trim();
  if (!s) return KST_MISSING_LABEL;
  if (ISO_WITH_ZONE_RE.test(s)) {
    // '+0900'(콜론 없음)도 Date.parse 가 읽지만 엔진 차이를 피해 명시적으로 정규화한다.
    const normalized = s.replace(/^([^T ]+) /, '$1T').replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
    const d = new Date(normalized);
    if (!Number.isNaN(d.getTime())) {
      const parts = {};
      for (const p of getKstPartsFormatter_().formatToParts(d)) {
        if (p.type !== 'literal') parts[p.type] = p.value;
      }
      return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
    }
  }
  const naive = NAIVE_STAMP_RE.exec(s);
  if (naive) {
    return `${naive[1]}-${naive[2]}-${naive[3]} ${naive[4].padStart(2, '0')}:${naive[5]}`;
  }
  return s;
}

export function isActiveRecord(rec) {
  return rec && !rec.deleted_at;
}

export function isFullFill(rec) {
  if (toBool(rec.is_full)) return true;
  const pct = toNumberOrNull(rec.after_pct);
  return pct !== null && pct >= 98;
}

export function getEffectiveAfterPct(rec) {
  const pct = toNumberOrNull(rec.after_pct);
  if (pct !== null && pct >= 0 && pct <= 100) return pct;
  if (toBool(rec.is_full)) return 100;
  return null;
}

/**
 * Partial-fill corrected fuel economy calculation.
 *
 * Correct formula between consecutive fill-ups (i-1 -> i):
 *   consumedL = curr.liters + ((prevAfterPct - currAfterPct) * tankCapacityL) / 100
 *
 * Notes:
 * - Never confuse missing odometer (null/empty) with 0. Both missing and <= 0 break the chain.
 * - Intermediate partial fills telescope accurately into the next full-to-full span.
 */
export function computeFuelMetrics(records, tankCapacityL = VEHICLE_DEFAULTS.tankCapacityL) {
  const tankL = toNumberOrNull(tankCapacityL) || VEHICLE_DEFAULTS.tankCapacityL;

  const fuels = (records || [])
    .filter((r) => isActiveRecord(r) && String(r.category || '').trim() === '주유')
    .map((r) => {
      const odo = toNumberOrNull(r.odometer_km);
      const liters = toNumberOrNull(r.liters);
      const amount = toNumberOrNull(r.amount) || 0;
      const rawUnit = toNumberOrNull(r.unit_price);
      const unitPrice = rawUnit !== null && rawUnit > 0
        ? rawUnit
        : (liters && liters > 0 && amount > 0 ? Math.round(amount / liters) : null);
      const afterPct = getEffectiveAfterPct(r);
      const full = isFullFill(r);
      return {
        raw: r,
        id: r.id || r.tx_id || '',
        date: normalizeDateStr(r.date),
        odometer_km: odo !== null && odo > 0 ? odo : null,
        missingOdo: odo === null || odo <= 0,
        liters: liters !== null && liters > 0 ? liters : null,
        amount,
        unit_price: unitPrice,
        after_pct: afterPct,
        is_full: full,
        created_at: r.created_at || ''
      };
    })
    .sort((a, b) => {
      const d = a.date.localeCompare(b.date);
      if (d !== 0) return d;
      if (a.odometer_km !== null && b.odometer_km !== null && a.odometer_km !== b.odometer_km) {
        return a.odometer_km - b.odometer_km;
      }
      return String(a.created_at).localeCompare(String(b.created_at));
    });

  const points = [];
  let prev = null;
  let lastFull = null;
  let pendingPartialLiters = 0;
  let spanValid = false;

  for (let i = 0; i < fuels.length; i++) {
    const cur = fuels[i];
    const pt = {
      ...cur,
      deltaKm: null,
      consumedL: null,
      kmPerL: null,
      isEstimated: false,
      chainBreak: false,
      breakReason: null,
      confirmedSpanKmL: null,
      confirmedSpanKm: null,
      confirmedSpanL: null
    };

    if (cur.missingOdo) {
      pt.chainBreak = true;
      pt.breakReason = '주행거리 미입력';
      // Break both segment and full-to-full span chains
      prev = null;
      lastFull = null;
      pendingPartialLiters = 0;
      spanValid = false;
      points.push(pt);
      continue;
    }

    if (prev !== null) {
      const deltaKm = cur.odometer_km - prev.odometer_km;
      if (deltaKm <= 0) {
        pt.chainBreak = true;
        pt.breakReason = '주행거리 역전/동일';
      } else if (cur.liters === null) {
        pt.chainBreak = true;
        pt.breakReason = '주유량 누락';
      } else if (prev.after_pct !== null && cur.after_pct !== null) {
        const consumedL = cur.liters + ((prev.after_pct - cur.after_pct) * tankL) / 100;
        if (consumedL > 0.5) {
          const kmPerL = deltaKm / consumedL;
          // Sanity clamp check: flag wildly implausible values rather than polluting chart
          if (kmPerL >= 2 && kmPerL <= 40) {
            pt.deltaKm = deltaKm;
            pt.consumedL = Number(consumedL.toFixed(2));
            pt.kmPerL = Number(kmPerL.toFixed(2));
            pt.isEstimated = !(prev.is_full && cur.is_full);
          } else {
            pt.chainBreak = true;
            pt.breakReason = '보정연비 이상치';
          }
        } else {
          pt.chainBreak = true;
          pt.breakReason = '보정주유량 <= 0';
        }
      } else if (prev.is_full && cur.is_full) {
        const kmPerL = deltaKm / cur.liters;
        if (kmPerL >= 2 && kmPerL <= 40) {
          pt.deltaKm = deltaKm;
          pt.consumedL = Number(cur.liters.toFixed(2));
          pt.kmPerL = Number(kmPerL.toFixed(2));
          pt.isEstimated = false;
        }
      } else {
        pt.breakReason = '잔량% 미입력';
      }
    } else if (i > 0) {
      pt.chainBreak = true;
      pt.breakReason = '직전 주행거리 누락';
    }

    // Track confirmed full-to-full spans across intermediate partial fills
    if (cur.is_full && cur.liters !== null) {
      if (spanValid && lastFull !== null) {
        const spanKm = cur.odometer_km - lastFull.odometer_km;
        const spanL = pendingPartialLiters + cur.liters;
        if (spanKm > 0 && spanL > 0) {
          const spanEff = spanKm / spanL;
          if (spanEff >= 2 && spanEff <= 40) {
            pt.confirmedSpanKm = spanKm;
            pt.confirmedSpanL = Number(spanL.toFixed(2));
            pt.confirmedSpanKmL = Number(spanEff.toFixed(2));
          }
        }
      }
      lastFull = cur;
      pendingPartialLiters = 0;
      spanValid = true;
    } else if (spanValid && cur.liters !== null) {
      pendingPartialLiters += cur.liters;
    } else {
      spanValid = false;
      pendingPartialLiters = 0;
    }

    prev = cur;
    points.push(pt);
  }

  const confirmedPoints = points.filter((p) => p.confirmedSpanKmL !== null);
  const validEffPoints = points.filter((p) => p.kmPerL !== null);
  const pricePoints = points.filter((p) => p.unit_price !== null && p.unit_price > 0);

  const avgConfirmedKmL = confirmedPoints.length
    ? confirmedPoints.reduce((s, p) => s + p.confirmedSpanKm, 0) /
      confirmedPoints.reduce((s, p) => s + p.confirmedSpanL, 0)
    : null;

  const avgCorrectedKmL = validEffPoints.length
    ? validEffPoints.reduce((s, p) => s + p.deltaKm, 0) /
      validEffPoints.reduce((s, p) => s + p.consumedL, 0)
    : null;

  const latestEff = [...points].reverse().find((p) => p.kmPerL !== null) || null;
  const latestPrice = pricePoints.length ? pricePoints[pricePoints.length - 1].unit_price : null;
  const avgPrice = pricePoints.length
    ? pricePoints.reduce((s, p) => s + p.unit_price, 0) / pricePoints.length
    : null;
  const minPrice = pricePoints.length ? Math.min(...pricePoints.map((p) => p.unit_price)) : null;
  const maxPrice = pricePoints.length ? Math.max(...pricePoints.map((p) => p.unit_price)) : null;
  const totalLiters = points.reduce((s, p) => s + (p.liters || 0), 0);
  const totalFuelAmount = points.reduce((s, p) => s + p.amount, 0);

  return {
    tankCapacityL: tankL,
    points,
    byId: Object.fromEntries(points.map((p) => [p.id, p])),
    summary: {
      count: points.length,
      confirmedCount: confirmedPoints.length,
      missingOdoCount: points.filter((p) => p.missingOdo).length,
      avgConfirmedKmL: avgConfirmedKmL !== null ? Number(avgConfirmedKmL.toFixed(2)) : null,
      avgCorrectedKmL: avgCorrectedKmL !== null ? Number(avgCorrectedKmL.toFixed(2)) : null,
      latestKmL: latestEff ? latestEff.kmPerL : null,
      latestIsEstimated: latestEff ? latestEff.isEstimated : false,
      latestPrice,
      avgPrice: avgPrice !== null ? Math.round(avgPrice) : null,
      minPrice,
      maxPrice,
      totalLiters: Number(totalLiters.toFixed(1)),
      totalFuelAmount
    }
  };
}

/**
 * Preview fuel efficiency for a new/edited fuel record in the entry form.
 */
export function previewFuelEntry(draft, records, tankCapacityL = VEHICLE_DEFAULTS.tankCapacityL) {
  const tempId = '__draft_preview__';
  const tempRec = {
    ...draft,
    id: draft.id || tempId,
    category: '주유',
    created_at: new Date().toISOString()
  };
  const filtered = (records || []).filter((r) => isActiveRecord(r) && r.id !== tempRec.id);
  filtered.push(tempRec);
  const metrics = computeFuelMetrics(filtered, tankCapacityL);
  return metrics.byId[tempRec.id] || null;
}

/**
 * 직전 QR/iDrive 주행요약(F11QR v1)의 연료 잔량 힌트 (v18).
 * - `obdScans`(로컬 QR 행·시트 동기화 행)과 `qrTrips`(IndexedDB 회수함 payload) 양쪽을 본다.
 * - source 가 `nbt_most2_trip` 인 주행요약만 사용한다(BLE 스캔 잔량 등은 제외).
 * - 같은 tx_id 는 한 번만 세고, scanned_at/timestamp(없으면 received_at) 최신순으로 고른다.
 * - v23: pct 는 유효한 fuel_l(0 이상 유한수)이 있으면 설정 탱크(`tankCapacityL`, 기본 67L) 대비
 *   `clamp(0, 100, fuel_l / tankCapacityL * 100)` 을 우선한다. QR `fuel_pct` 는 공용 계약상 70L 기준이라
 *   67L 설정과 섞이면 모순(예: 67L → 95.7%)이 생기기 때문이다.
 * - fuel_l 이 없을 때만 예전처럼 fuel_pct → fuel_level_pct 로 폴백한다(공용 QR 계약·서버 payload 무변경).
 * - 사용자 입력(`fAfterPct` 등)을 자동으로 덮어쓰지 않는다 — 제안 표시용 값만 돌려준다.
 */
export function findLatestTripFuelHint(obdScans, qrTrips = [], tankCapacityL = VEHICLE_DEFAULTS.tankCapacityL) {
  const tankRaw = toNumberOrNull(tankCapacityL);
  const tank = tankRaw !== null && tankRaw > 0 ? tankRaw : VEHICLE_DEFAULTS.tankCapacityL;
  const byKey = new Map();
  let anon = 0;

  const consider = (src, fallbackStamp = '', fallbackTx = '') => {
    if (!src || typeof src !== 'object') return;
    const source = String(src.source || '').trim();
    if (source && source !== 'nbt_most2_trip') return;
    const fuelLRaw = toNumberOrNull(src.fuel_l);
    const fuelL = fuelLRaw !== null && fuelLRaw >= 0 ? fuelLRaw : null; // 음수·비유한수는 없는 값으로 본다
    const pct = toNumberOrNull(src.fuel_pct) ?? toNumberOrNull(src.fuel_level_pct);
    if (fuelL === null && pct === null) return;
    const txId = String(src.tx_id || fallbackTx || '').trim();
    const key = txId || `__anon_${anon++}`;
    const stamp = String(src.scanned_at || src.timestamp || fallbackStamp || '').trim();
    const prev = byKey.get(key);
    if (prev) {
      // 같은 tx_id 의 다른 사본(로컬 OBD 행 ↔ qr_trips payload)은 빈 값만 보충한다
      if (prev.fuelL === null && fuelL !== null) prev.fuelL = fuelL;
      if (prev.pctRaw === null && pct !== null) prev.pctRaw = pct;
      if (!prev.stamp && stamp) prev.stamp = stamp;
      return;
    }
    byKey.set(key, { fuelL, pctRaw: pct, stamp, txId });
  };

  for (const s of obdScans || []) consider(s);
  for (const rec of qrTrips || []) {
    if (rec && rec.payload) consider(rec.payload, rec.received_at || '', rec.tx_id || '');
  }

  const cands = Array.from(byKey.values());
  if (!cands.length) return null;
  cands.sort((a, b) => b.stamp.localeCompare(a.stamp) || b.txId.localeCompare(a.txId));
  const top = cands[0];

  // v23: 유효한 fuel_l 이 있으면 설정 탱크 기준으로 우선 계산(0~100 clamp·소수 1자리).
  //      fuel_l 이 없을 때만 QR/스캔의 fuel_pct(70L 기준일 수 있음)로 폴백한다.
  const pct = top.fuelL !== null
    ? Math.min(100, Math.max(0, Math.round((top.fuelL / tank) * 1000) / 10))
    : (top.pctRaw !== null ? Math.max(0, Math.min(100, top.pctRaw)) : null);
  const litersToFull = top.fuelL !== null
    ? Math.max(0, Math.round((tank - top.fuelL) * 10) / 10)
    : (pct !== null ? Math.max(0, Math.round(((100 - pct) / 100) * tank * 10) / 10) : null);

  return {
    fuelL: top.fuelL,
    pct,
    litersToFull,
    tankL: tank,
    stamp: top.stamp,
    dateLabel: top.stamp ? formatKstTimestamp_(top.stamp) : KST_MISSING_LABEL,
    txId: top.txId
  };
}

/* -------------------------------------------------------------------------- */
/* v21: 트립별 구간연비 — OBD스캔의 odometer_km(우선)/trip_km + fuel_l 만 사용     */
/*   v24: trip_fuel_l(실측 트립 연료) + trip_km 이 있으면 정밀 연비 우선         */
/*   (누적 연료 분사량 등 새 채널은 추가하지 않는다)                              */
/* -------------------------------------------------------------------------- */
export const TRIP_MPG_DEFAULTS = Object.freeze({
  minDistanceKm: 30, // 이보다 짧은 구간은 정수 L 반올림 오차가 커서 '누적 중' 처리(기준점 유지)
  minFuelL: 2,       // 마찬가지로 소모량이 2L 미만이면 '누적 중'
  minKmPerL: 3,      // km/L < 3 → 이상치 제외
  maxKmPerL: 40,     // km/L > 40 → 이상치 제외
  recentCount: 5,
  preciseMinKm: 1,       // v24: trip_fuel_l 정밀 트립 최소 거리 (km)
  preciseMinFuelL: 0.05  // v24: trip_fuel_l 정밀 트립 최소 연료량 (L)
});

/**
 * v24: 정밀 트립 연비 — 유효한 trip_fuel_l(`>= 0.05 L`)과 trip_km(`>= 1 km`)이 모두 있으면
 * `trip_km / trip_fuel_l` 을 소수 1자리로 돌려준다. 하나라도 없거나 범위 밖이면 null.
 */
export function computePreciseTripKmPerL(tripKm, tripFuelL, options = {}) {
  const cfg = (options && typeof options === 'object') ? options : {};
  const minKm = Number.isFinite(Number(cfg.preciseMinKm)) ? Number(cfg.preciseMinKm) : TRIP_MPG_DEFAULTS.preciseMinKm;
  const minFuelL = Number.isFinite(Number(cfg.preciseMinFuelL)) ? Number(cfg.preciseMinFuelL) : TRIP_MPG_DEFAULTS.preciseMinFuelL;
  const km = toNumberOrNull(tripKm);
  const l = toNumberOrNull(tripFuelL);
  if (km === null || l === null || km < minKm || l < minFuelL || !(l > 0)) return null;
  return Math.round((km / l) * 10) / 10;
}

/** 표시용 시각 문자열 → KST 기준 정렬용 epoch ms (형식이 아니면 null) */
function tripStampSortMs_(raw) {
  const label = formatKstTimestamp_(raw);
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(label);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])) - 9 * 3600 * 1000;
}

function parseRawJsonObject_(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  try {
    const o = JSON.parse(raw);
    return o && typeof o === 'object' ? o : null;
  } catch (_e) {
    return null;
  }
}

/**
 * OBD 스캔 한 행 → 구간연비 계산용 유효 행.
 * - 시각: scanned_at 우선, 없으면 timestamp. 시각이 없거나 해석 불가면 제외.
 * - 거리: odometer_km(양수) 우선, 없으면 trip_km(양수). trip_km 은 행 또는 raw_json 안에서 찾는다.
 * - 연료: fuel_l(양수). 없으면 raw_json 의 fuel_l 을 본다.
 * - v24 정밀 트립: trip_fuel_l(행 또는 raw_json) >= 0.05 L 과 trip_km >= 1 km 이 모두 있으면
 *   `precise = true` (이 행은 탱크 잔량 차분 없이 trip_km / trip_fuel_l 로 바로 계산).
 */
function resolveTripFuelRow_(scan, fallbackIdx = 0, opts = {}) {
  if (!scan || typeof scan !== 'object') return null;
  const rawObj = parseRawJsonObject_(scan.raw_json);
  const tsRaw = String(
    (scan.scanned_at !== undefined && scan.scanned_at !== null && scan.scanned_at !== '')
      ? scan.scanned_at
      : (scan.timestamp !== undefined && scan.timestamp !== null ? scan.timestamp : '')
  ).trim();
  if (!tsRaw) return null;
  const sortMs = tripStampSortMs_(tsRaw);
  if (sortMs === null) return null;

  let tripKm = toNumberOrNull(scan.trip_km);
  if (tripKm === null || tripKm <= 0) tripKm = rawObj ? toNumberOrNull(rawObj.trip_km) : null;
  if (tripKm !== null && tripKm <= 0) tripKm = null;
  let tripFuelL = toNumberOrNull(scan.trip_fuel_l);
  if (tripFuelL === null || tripFuelL <= 0) tripFuelL = rawObj ? toNumberOrNull(rawObj.trip_fuel_l) : null;
  if (tripFuelL !== null && tripFuelL <= 0) tripFuelL = null;

  const preciseMinKm = Number.isFinite(Number(opts.preciseMinKm)) ? Number(opts.preciseMinKm) : TRIP_MPG_DEFAULTS.preciseMinKm;
  const preciseMinFuelL = Number.isFinite(Number(opts.preciseMinFuelL)) ? Number(opts.preciseMinFuelL) : TRIP_MPG_DEFAULTS.preciseMinFuelL;
  const precise = tripKm !== null && tripKm >= preciseMinKm && tripFuelL !== null && tripFuelL >= preciseMinFuelL;

  let fuelL = toNumberOrNull(scan.fuel_l);
  if (fuelL === null || fuelL <= 0) {
    fuelL = rawObj ? toNumberOrNull(rawObj.fuel_l) : null;
  }
  if (fuelL === null || fuelL <= 0) fuelL = null;
  if (!precise && fuelL === null) return null;

  let source = null;
  let distance = null;
  const odo = toNumberOrNull(scan.odometer_km);
  if (odo !== null && odo > 0) {
    source = 'odometer';
    distance = odo;
  } else if (tripKm !== null && tripKm > 0) {
    source = 'trip';
    distance = tripKm;
  }
  if (!precise && source === null) return null;

  const key = String(scan.tx_id || scan.scan_id || '').trim();
  return {
    key: key || `__anon_${fallbackIdx}`,
    idx: fallbackIdx,
    ts: formatKstTimestamp_(tsRaw), // 'YYYY-MM-DD HH:MM' (KST)
    sortMs,
    fuelL,
    distanceKm: distance,
    source,
    precise,
    tripKm: precise ? tripKm : null,
    tripFuelL: precise ? tripFuelL : null
  };
}

/**
 * v21 트립별 구간연비.
 * OBD스캔 행들의 `odometer_km`(우선)·`trip_km` 과 `fuel_l` 만으로 시간순 구간(기준점 → 현재)을 계산한다.
 *
 * 규칙:
 *  - v24: 해당 행에 유효한 `trip_fuel_l`(>= 0.05 L)과 `trip_km`(>= 1 km)이 있으면 탱크 잔량 차분 없이
 *    `trip_km / trip_fuel_l`(소수 1자리) 정밀 실측 연비를 바로 구간으로 넣는다(짧은 시내 구간도 즉시 계산).
 *    이 행은 새 기준점이 되고, 다음 폴백 행은 이 행의 탱크 잔량부터 차분한다.
 *  - 폴백(기존 v21): `curr.fuel_l > prev.fuel_l` → 주유 발생으로 보고 구간 리셋(연비 미계산, 새 기준점)
 *  - 거리 소스 불일치(odometer_km ↔ trip_km) 또는 Δ거리 <= 0 → 기준점만 갱신
 *  - 짧은 구간(Δ거리 < minDistanceKm 또는 Δfuel < minFuelL) → '누적 중'으로 건너뛰고
 *    기준점(anchor)을 유지해 다음 유효 행까지 합산
 *  - 비정상 극단치(km/L < minKmPerL 또는 > maxKmPerL) → '이상치'로 제외하고 새 기준점
 *
 * 반환: { segments(시간순), recent(최신순 최대 recentCount), latest, segmentCount,
 *         totalDistanceKm, totalFuelL, weightedAvgKmPerL(Σkm/ΣL), latestKmPerL,
 *         skipped{short,refuel,reset,anomaly}, counts{...}, rowCount, invalidCount }
 */
export function computeTripFuelEfficiency(obdScans, options = {}) {
  const cfg = { ...TRIP_MPG_DEFAULTS, ...(options && typeof options === 'object' ? options : {}) };
  const minDistanceKm = Number.isFinite(Number(cfg.minDistanceKm)) ? Number(cfg.minDistanceKm) : TRIP_MPG_DEFAULTS.minDistanceKm;
  const minFuelL = Number.isFinite(Number(cfg.minFuelL)) ? Number(cfg.minFuelL) : TRIP_MPG_DEFAULTS.minFuelL;
  const minKmPerL = Number.isFinite(Number(cfg.minKmPerL)) ? Number(cfg.minKmPerL) : TRIP_MPG_DEFAULTS.minKmPerL;
  const maxKmPerL = Number.isFinite(Number(cfg.maxKmPerL)) ? Number(cfg.maxKmPerL) : TRIP_MPG_DEFAULTS.maxKmPerL;
  const recentCount = Math.max(1, Math.round(Number(cfg.recentCount) || TRIP_MPG_DEFAULTS.recentCount));
  const preciseMinKm = Number.isFinite(Number(cfg.preciseMinKm)) ? Number(cfg.preciseMinKm) : TRIP_MPG_DEFAULTS.preciseMinKm;
  const preciseMinFuelL = Number.isFinite(Number(cfg.preciseMinFuelL)) ? Number(cfg.preciseMinFuelL) : TRIP_MPG_DEFAULTS.preciseMinFuelL;

  const list = Array.isArray(obdScans) ? obdScans : [];
  const seen = new Set();
  const rows = [];
  let invalidCount = 0;
  list.forEach((scan, i) => {
    const r = resolveTripFuelRow_(scan, i, { preciseMinKm, preciseMinFuelL });
    if (!r) { invalidCount += 1; return; }
    if (seen.has(r.key)) return; // 같은 tx_id 사본(로컬 행 ↔ outbox/시트)은 1번만
    seen.add(r.key);
    rows.push(r);
  });
  rows.sort((a, b) => (a.sortMs - b.sortMs) || (a.idx - b.idx));

  const segments = [];
  const skipped = { short: [], refuel: [], reset: [], anomaly: [] };
  let anchor = null;
  let prev = null;
  for (const row of rows) {
    // 0) v24 정밀 트립(trip_fuel_l + trip_km): 탱크 잔량 차분 없이 이 트립 자체 연비를 바로 계산
    if (row.precise) {
      const kmPerL = row.tripKm / row.tripFuelL;
      if (kmPerL < minKmPerL || kmPerL > maxKmPerL) {
        skipped.anomaly.push({
          key: row.key, fromKey: row.key, ts: row.ts, fromTs: row.ts,
          dKm: row.tripKm, dFuel: row.tripFuelL, kmPerL, precise: true
        });
      } else {
        segments.push({
          fromKey: row.key,
          toKey: row.key,
          fromTs: row.ts,
          toTs: row.ts,
          ts: row.ts,
          distanceKm: row.tripKm,
          fuelL: row.tripFuelL,
          kmPerL: Math.round(kmPerL * 10) / 10,
          source: 'trip_fuel',
          precise: true
        });
      }
      anchor = row;
      prev = row;
      continue;
    }

    if (!anchor) { anchor = row; prev = row; continue; }

    // 1) 주유 발생: 직전 행보다 잔량이 늘었으면 구간을 끊고 새 기준점으로
    if (prev.fuelL !== null && row.fuelL !== null && row.fuelL > prev.fuelL) {
      skipped.refuel.push({ key: row.key, fromKey: prev.key, ts: row.ts, fromTs: prev.ts, fuelL: row.fuelL, prevFuelL: prev.fuelL });
      anchor = row;
      prev = row;
      continue;
    }
    // 1.5) 기준점이 정밀 트립이라 탱크 잔량이 없으면 차분 불가 → 기준점만 갱신
    if (anchor.fuelL === null) {
      skipped.reset.push({ key: row.key, fromKey: anchor.key, ts: row.ts, fromTs: anchor.ts, reason: 'fuel' });
      anchor = row;
      prev = row;
      continue;
    }
    // 2) 거리 소스 불일치 → 기준점만 갱신
    if (row.source !== anchor.source) {
      skipped.reset.push({ key: row.key, fromKey: anchor.key, ts: row.ts, fromTs: anchor.ts, reason: 'source', fromSource: anchor.source, toSource: row.source });
      anchor = row;
      prev = row;
      continue;
    }
    const dKm = row.distanceKm - anchor.distanceKm;
    const dFuel = anchor.fuelL - row.fuelL;
    // 3) Δ거리 <= 0 (트립 리셋·주행거리 역전) → 기준점만 갱신
    if (dKm <= 0) {
      skipped.reset.push({ key: row.key, fromKey: anchor.key, ts: row.ts, fromTs: anchor.ts, reason: 'distance', dKm });
      anchor = row;
      prev = row;
      continue;
    }
    // 4) 짧은 구간 → '누적 중' (기준점 유지, 다음 유효 행까지 합산)
    if (dKm < minDistanceKm || dFuel < minFuelL) {
      skipped.short.push({ key: row.key, fromKey: anchor.key, ts: row.ts, fromTs: anchor.ts, dKm, dFuel });
      prev = row;
      continue;
    }
    const kmPerL = dKm / dFuel;
    // 5) 비정상 극단치 → '이상치' 제외, 새 기준점
    if (kmPerL < minKmPerL || kmPerL > maxKmPerL) {
      skipped.anomaly.push({ key: row.key, fromKey: anchor.key, ts: row.ts, fromTs: anchor.ts, dKm, dFuel, kmPerL });
      anchor = row;
      prev = row;
      continue;
    }
    segments.push({
      fromKey: anchor.key,
      toKey: row.key,
      fromTs: anchor.ts,
      toTs: row.ts,
      ts: row.ts,
      distanceKm: dKm,
      fuelL: dFuel,
      kmPerL,
      source: row.source
    });
    anchor = row;
    prev = row;
  }

  const totalDistanceKm = segments.reduce((sum, s) => sum + s.distanceKm, 0);
  const totalFuelL = segments.reduce((sum, s) => sum + s.fuelL, 0);
  const weightedAvgKmPerL = totalFuelL > 0 ? totalDistanceKm / totalFuelL : null;
  const latest = segments.length ? segments[segments.length - 1] : null;
  const recent = segments.slice(-recentCount).reverse();

  return {
    segments,
    recent,
    latest,
    segmentCount: segments.length,
    totalDistanceKm,
    totalFuelL,
    weightedAvgKmPerL,
    latestKmPerL: latest ? latest.kmPerL : null,
    skipped,
    counts: {
      short: skipped.short.length,
      refuel: skipped.refuel.length,
      reset: skipped.reset.length,
      anomaly: skipped.anomaly.length
    },
    rowCount: rows.length,
    invalidCount,
    thresholds: { minDistanceKm, minFuelL, minKmPerL, maxKmPerL, recentCount, preciseMinKm, preciseMinFuelL }
  };
}

/**
 * Parse MM-DD into { month, day }.
 */
function parseMmDd(mmdd) {
  const m = String(mmdd || '').trim().match(/^(\d{1,2})-(\d{1,2})$/);
  if (!m) return null;
  return { month: Number(m[1]), day: Number(m[2]) };
}

function makeDateStr(year, month, day) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Derive latest matching active record per part_code (Single Source of Truth).
 */
export function buildLatestRecordByPartCode(records) {
  const map = new Map();
  for (const r of records || []) {
    if (!isActiveRecord(r)) continue;
    const code = String(r.part_code || '').trim();
    if (!code) continue;
    const recDate = normalizeDateStr(r.date);
    const recKm = toNumberOrNull(r.odometer_km);
    const prev = map.get(code);
    if (!prev) {
      map.set(code, { date: recDate, km: recKm, record: r });
      continue;
    }
    const cmp = recDate.localeCompare(prev.date);
    if (cmp > 0 || (cmp === 0 && (recKm || 0) >= (prev.km || 0))) {
      map.set(code, {
        date: recDate || prev.date,
        km: recKm !== null && recKm > 0 ? recKm : prev.km,
        record: r
      });
    }
  }
  return map;
}

/**
 * Evaluate maintenance & admin schedule statuses with SSOT derivation from `records`.
 */
export function computeCycleStatuses(
  cycles,
  records,
  currentOdometerKm,
  todayDate = new Date()
) {
  const todayStr = todayLocalStr(todayDate);
  const today = parseLocalDate(todayStr);
  const curKm = toNumberOrNull(currentOdometerKm) || VEHICLE_DEFAULTS.initialOdometerKm;
  const latestMap = buildLatestRecordByPartCode(records);

  const items = (cycles || []).map((c) => {
    const rule = String(c.rule_type || RULE_TYPES.RELATIVE).toUpperCase();
    const matched = latestMap.get(String(c.part_code || '').trim());
    const lastDate = matched?.date || normalizeDateStr(c.last_date) || '';
    const lastKm = (matched?.km !== null && matched?.km !== undefined && matched.km > 0)
      ? matched.km
      : (toNumberOrNull(c.last_km) || null);
    const sourceIsRecord = Boolean(matched);

    const intervalKm = toNumberOrNull(c.interval_km);
    const intervalMonths = toNumberOrNull(c.interval_months);
    const snoozeDays = Math.max(0, toNumberOrNull(c.snooze_days) || 0);
    const snoozeKm = Math.max(0, toNumberOrNull(c.snooze_km) || 0);

    const res = {
      ...c,
      rule_type: rule,
      last_date: lastDate,
      last_km: lastKm,
      sourceIsRecord,
      interval_km: intervalKm,
      interval_months: intervalMonths,
      kmElapsed: null,
      kmRemaining: null,
      kmPct: null,
      nextDueKm: null,
      daysElapsed: null,
      daysRemaining: null,
      timePct: null,
      nextDueDate: '',
      windowState: null, // 'before' | 'open' | 'overdue'
      windowStartDate: '',
      windowEndDate: '',
      maxPct: 0,
      bucket: 'ok', // 'urgent' | 'upcoming' | 'ok' | 'none'
      overdue: false,
      snooze_days: snoozeDays,
      snooze_km: snoozeKm
    };

    if (rule === RULE_TYPES.NONE) {
      res.bucket = 'none';
      return res;
    }

    if (rule === RULE_TYPES.FIXED_ANNUAL) {
      const md = parseMmDd(c.fixed_mmdd);
      if (md) {
        const y = today.getFullYear();
        let targetYear = y;
        const lastYear = lastDate ? Number(lastDate.slice(0, 4)) : null;
        if (lastDate && lastYear !== null) {
          // v26: 고정일 직전(90일 이내)에 미리 완료한 경우 그 회차를 이미 마친 것으로 보고 다음 기한을 1년 뒤로 넘긴다.
          //   예) 01-31 항목을 2026-12-29 완료 → 2027-01-31 회차 조기 납부로 보아 다음 기한 2028-01-31(ok).
          //   고정일에서 90일 넘게 떨어진 완료(예: 6월 중순 완료)는 조기 완료가 아니므로 다음 고정일을 그대로 기한으로 둔다.
          const last = parseLocalDate(lastDate);
          if (last) {
            const lastMonth = last.getMonth() + 1;
            const lastDay = last.getDate();
            const fixedYearAfterLast = (lastMonth < md.month || (lastMonth === md.month && lastDay <= md.day))
              ? last.getFullYear()
              : last.getFullYear() + 1;
            const fixedAfterLast = makeDateStr(fixedYearAfterLast, md.month, md.day);
            const gapToFixed = diffDays(lastDate, fixedAfterLast);
            if (gapToFixed !== null && gapToFixed >= 0 && gapToFixed <= FIXED_ANNUAL_EARLY_WINDOW_DAYS) {
              targetYear = fixedYearAfterLast + 1;
            } else {
              targetYear = fixedYearAfterLast;
            }
          } else if (lastYear >= y) {
            targetYear = y + 1;
          }
        }
        const baseDue = makeDateStr(targetYear, md.month, md.day);
        res.nextDueDate = snoozeDays ? addDaysStr(baseDue, snoozeDays) : baseDue;
        res.daysRemaining = diffDays(today, res.nextDueDate);
        if (lastDate) {
          res.daysElapsed = diffDays(lastDate, today);
        }
        const totalSpan = 365 + snoozeDays;
        const cycleProgress = res.daysRemaining !== null
          ? Math.max(0, Math.min(130, ((totalSpan - res.daysRemaining) / totalSpan) * 100))
          : 0;
        res.timePct = Number(cycleProgress.toFixed(1));
        res.maxPct = res.timePct;
        res.overdue = res.daysRemaining !== null && res.daysRemaining < 0;
      }
    } else if (rule === RULE_TYPES.WINDOW_BIENNIAL) {
      const smd = parseMmDd(c.window_start_mmdd || '01-01');
      const emd = parseMmDd(c.window_end_mmdd || '12-31');
      if (smd && emd) {
        const baseYear = toNumberOrNull(c.base_year);
        const lastYear = lastDate ? Number(lastDate.slice(0, 4)) : null;
        let targetYear;
        if (lastYear !== null) {
          targetYear = lastYear + 2;
        } else if (baseYear !== null) {
          targetYear = baseYear;
        } else {
          targetYear = today.getFullYear();
        }
        const startStr = makeDateStr(targetYear, smd.month, smd.day);
        const endStr = makeDateStr(targetYear, emd.month, emd.day);
        res.windowStartDate = startStr;
        res.windowEndDate = endStr;
        res.nextDueDate = endStr;
        const dStart = diffDays(today, startStr);
        const dEnd = diffDays(today, endStr);
        res.daysRemaining = dEnd;
        if (dEnd < 0) {
          res.windowState = 'overdue';
          res.overdue = true;
          res.timePct = 100;
        } else if (dStart <= 0 && dEnd >= 0) {
          res.windowState = 'open';
          const totalWin = Math.max(1, diffDays(startStr, endStr));
          res.timePct = Number(Math.max(5, Math.min(100, ((totalWin - dEnd) / totalWin) * 100)).toFixed(1));
        } else {
          res.windowState = 'before';
          res.timePct = Number(Math.max(0, Math.min(100, ((730 - dStart) / 730) * 100)).toFixed(1));
        }
        res.maxPct = res.timePct;
      }
    } else {
      // RELATIVE
      if (intervalKm && intervalKm > 0 && lastKm !== null) {
        const effIntervalKm = intervalKm + snoozeKm;
        res.kmElapsed = Math.max(0, curKm - lastKm);
        res.nextDueKm = lastKm + effIntervalKm;
        res.kmRemaining = res.nextDueKm - curKm;
        res.kmPct = Number(((res.kmElapsed / effIntervalKm) * 100).toFixed(1));
        if (res.kmRemaining < 0) res.overdue = true;
      }
      if (intervalMonths && intervalMonths > 0 && lastDate) {
        const totalDays = intervalMonths * AVG_DAYS_PER_MONTH + snoozeDays;
        const baseDue = addMonthsStr(lastDate, intervalMonths);
        res.nextDueDate = snoozeDays ? addDaysStr(baseDue, snoozeDays) : baseDue;
        res.daysElapsed = Math.max(0, diffDays(lastDate, today));
        res.daysRemaining = diffDays(today, res.nextDueDate);
        res.timePct = Number(((res.daysElapsed / totalDays) * 100).toFixed(1));
        if (res.daysRemaining < 0) res.overdue = true;
      }
      res.maxPct = Math.max(res.kmPct || 0, res.timePct || 0);
    }

    // Bucket assignment for Tab 2 (할 일)
    if (
      res.overdue ||
      res.windowState === 'open' ||
      (res.daysRemaining !== null && res.daysRemaining <= 90) ||
      (res.kmPct !== null && res.kmPct >= 85)
    ) {
      res.bucket = 'urgent';
    } else if (
      (res.daysRemaining !== null && res.daysRemaining <= 180) ||
      (res.kmPct !== null && res.kmPct >= 70)
    ) {
      res.bucket = 'upcoming';
    } else {
      res.bucket = 'ok';
    }

    return res;
  });

  // Sort active items by urgency first
  const sortByUrgency = (a, b) => {
    if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
    if (a.windowState === 'open' && b.windowState !== 'open') return -1;
    if (b.windowState === 'open' && a.windowState !== 'open') return 1;
    const da = a.daysRemaining ?? 99999;
    const db = b.daysRemaining ?? 99999;
    if (Math.max(a.maxPct, b.maxPct) >= 70 && Math.abs(b.maxPct - a.maxPct) > 0.1) {
      return b.maxPct - a.maxPct;
    }
    return da - db;
  };

  return {
    all: items,
    urgent: items.filter((i) => i.bucket === 'urgent').sort(sortByUrgency),
    upcoming: items.filter((i) => i.bucket === 'upcoming').sort(sortByUrgency),
    ok: items.filter((i) => i.bucket === 'ok').sort(sortByUrgency),
    none: items.filter((i) => i.bucket === 'none')
  };
}

/**
 * Compute spend summary by category (0-won recalls/warranty safely allowed).
 */
export function computeSpendSummary(records) {
  const active = (records || []).filter(isActiveRecord);
  const byCat = new Map();
  let total = 0;

  for (const r of active) {
    const cat = String(r.category || '기타').trim() || '기타';
    const amt = Math.max(0, toNumberOrNull(r.amount) || 0);
    total += amt;
    const prev = byCat.get(cat) || { category: cat, amount: 0, count: 0 };
    prev.amount += amt;
    prev.count += 1;
    byCat.set(cat, prev);
  }

  const categories = Array.from(byCat.values())
    .map((c) => ({
      ...c,
      pct: total > 0 ? Number(((c.amount / total) * 100).toFixed(1)) : 0
    }))
    .sort((a, b) => b.amount - a.amount);

  return {
    totalAmount: Math.round(total),
    recordCount: active.length,
    zeroCostCount: active.filter((r) => (toNumberOrNull(r.amount) || 0) === 0).length,
    categories
  };
}

/**
 * Collect distinct categories preserving defaults first, then any custom categories from Sheet.
 */
export function collectCategories(defaultCategories, records) {
  const seen = new Set(defaultCategories);
  const result = [...defaultCategories];
  for (const r of records || []) {
    if (!isActiveRecord(r)) continue;
    const cat = String(r.category || '').trim();
    if (cat && !seen.has(cat)) {
      seen.add(cat);
      result.push(cat);
    }
  }
  return result;
}

/**
 * Determine highest known odometer from records & OBD scans.
 */
export function detectMaxOdometer(records, obdScans, fallbackKm = VEHICLE_DEFAULTS.initialOdometerKm) {
  let maxKm = toNumberOrNull(fallbackKm) || VEHICLE_DEFAULTS.initialOdometerKm;
  for (const r of records || []) {
    if (!isActiveRecord(r)) continue;
    const km = toNumberOrNull(r.odometer_km);
    if (km !== null && km > maxKm) maxKm = km;
  }
  for (const s of obdScans || []) {
    const km = toNumberOrNull(s.odometer_km);
    if (km !== null && km > maxKm) maxKm = km;
  }
  return Math.round(maxKm);
}

/**
 * RFC-4180 CSV parser supporting quoted fields, commas, CRLF/LF, and BOM.
 */
export function parseCsv(csvText) {
  const text = String(csvText || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field);
        field = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => String(cell).trim() !== ''));
}

const CSV_HEADER_ALIASES = {
  date: 'date', '날짜': 'date', '일자': 'date', '일시': 'date',
  category: 'category', '카테고리': 'category', '분류': 'category', '구분': 'category',
  part_code: 'part_code', '부품코드': 'part_code', '항목코드': 'part_code',
  title: 'title', '항목': 'title', '내용': 'title', '제목': 'title', '품목': 'title',
  amount: 'amount', '금액': 'amount', '비용': 'amount', '결제금액': 'amount',
  odometer_km: 'odometer_km', '주행거리': 'odometer_km', '누적거리': 'odometer_km', '거리': 'odometer_km', 'km': 'odometer_km',
  liters: 'liters', '주유량': 'liters', '리터': 'liters', 'l': 'liters',
  unit_price: 'unit_price', '단가': 'unit_price', '리터당': 'unit_price',
  after_pct: 'after_pct', '잔량후%': 'after_pct', '주유후잔량': 'after_pct', '잔량%': 'after_pct',
  is_full: 'is_full', '만땅': 'is_full', '가득': 'is_full', '가득여부': 'is_full',
  vendor: 'vendor', '업체': 'vendor', '정비소': 'vendor', '주유소': 'vendor', '장소': 'vendor',
  memo: 'memo', '메모': 'memo', '비고': 'memo',
  source: 'source', '출처': 'source',
  recall_id: 'recall_id', '리콜id': 'recall_id', '리콜번호': 'recall_id',
  tx_id: 'tx_id',
  id: 'id'
};

export function parseCsvRecords(csvText) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) return [];

  const headerRow = rows[0].map((h) => {
    const key = String(h || '').trim().toLowerCase().replace(/\s+/g, '');
    return CSV_HEADER_ALIASES[key] || String(h || '').trim();
  });

  const out = [];
  for (let i = 1; i < rows.length; i++) {
    const raw = rows[i];
    const obj = {};
    headerRow.forEach((col, idx) => {
      if (!col) return;
      obj[col] = raw[idx] !== undefined ? String(raw[idx]).trim() : '';
    });

    const date = normalizeDateStr(obj.date);
    const amount = toNumberOrNull(obj.amount);
    const odo = toNumberOrNull(obj.odometer_km);
    const liters = toNumberOrNull(obj.liters);
    const unitPrice = toNumberOrNull(obj.unit_price);
    const afterPct = toNumberOrNull(obj.after_pct);

    out.push({
      id: obj.id || `imp_${Date.now()}_${i}`,
      tx_id: obj.tx_id || `imp_${date}_${i}_${Math.round(amount || 0)}`,
      date: date || todayLocalStr(),
      category: obj.category || '기타',
      part_code: obj.part_code || '',
      title: obj.title || obj.category || '기록',
      amount: amount !== null ? Math.max(0, amount) : 0,
      odometer_km: odo !== null && odo > 0 ? odo : null,
      liters: liters !== null && liters > 0 ? liters : null,
      unit_price: unitPrice !== null && unitPrice > 0 ? unitPrice : null,
      after_pct: afterPct !== null && afterPct >= 0 && afterPct <= 100 ? afterPct : null,
      is_full: toBool(obj.is_full),
      vendor: obj.vendor || '',
      memo: obj.memo || '',
      source: obj.source || 'import',
      recall_id: obj.recall_id || '',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deleted_at: ''
    });
  }
  return out;
}

export function exportToCsv(rows, columns) {
  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const header = columns.map(esc).join(',');
  const body = (rows || []).map((r) => columns.map((c) => esc(r[c])).join(',')).join('\r\n');
  return `\uFEFF${header}\r\n${body}`;
}

export function generateUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/* -------------------------------------------------------------------------- */
/* v22 순수 헬퍼 — 전체 기록 페이지네이션 · 교환주기 미루기 최하단 · 눈에 띄는 로그     */
/* -------------------------------------------------------------------------- */

/** v22: 전체 기록 기본 표시 건수 (더 보기 1회 추가 건수와 같음) */
export const RECORD_PAGE_STEP = 15;

/**
 * v22: 전체 기록 페이지네이션 — 앞에서 visibleCount 건만 shown 으로 자르고 남은 건수를 돌려준다.
 * visibleCount 는 최소 step(기본 15)으로 본다.
 * @returns {{shown: Array, total: number, visible: number, remaining: number, nextCount: number, hasMore: boolean, nextVisible: number}}
 */
export function computeRecordPage(items, visibleCount = RECORD_PAGE_STEP, step = RECORD_PAGE_STEP) {
  const list = Array.isArray(items) ? items : [];
  const stepN = Math.max(1, Math.round(toNumberOrNull(step) || RECORD_PAGE_STEP));
  const total = list.length;
  const raw = Math.round(toNumberOrNull(visibleCount) || 0);
  const want = Math.max(stepN, raw);
  const shown = list.slice(0, Math.min(total, want));
  const remaining = Math.max(0, total - shown.length);
  const nextCount = Math.min(stepN, remaining);
  return {
    shown,
    total,
    visible: shown.length,
    remaining,
    nextCount,
    hasMore: remaining > 0,
    nextVisible: shown.length + nextCount
  };
}

/** v22: 미루기(개월/거리)가 하나라도 적용된 교환주기 항목인지 */
export function isSnoozedCycle(item) {
  if (!item) return false;
  return (toNumberOrNull(item.snooze_days) || 0) > 0 || (toNumberOrNull(item.snooze_km) || 0) > 0;
}

/**
 * v22: 교환주기 목록 정렬 — 미루기 항목을 맨 아래로 내린다.
 * 입력 순서(임박/교체필요 → 여유 → 정상, 각 버킷은 기존 긴급도 정렬 유지)를 stable 하게 보존하고
 * 미루기 항목 안에서도 같은 순서를 유지한다.
 */
export function sortCyclesWithSnoozeLast(items) {
  const list = (Array.isArray(items) ? items : []).map((item, idx) => ({ item, idx }));
  list.sort((a, b) => {
    const sa = isSnoozedCycle(a.item) ? 1 : 0;
    const sb = isSnoozedCycle(b.item) ? 1 : 0;
    return (sa - sb) || (a.idx - b.idx);
  });
  return list.map((x) => x.item);
}

/**
 * v22: 눈에 띄는 로그 항목 생성 — OBD 이상 징후 스캔(flags) + 미완료 리콜.
 * 각 항목은 원본 대상(obd = state.obdScans 의 인덱스 scanIndex·scanId, recall = recallId)을 들고 있어
 * 탭하면 해당 OBD 스캔 상세(스냅샷) 모달로 바로 연결된다.
 * @param {Array} obdScans
 * @param {Array} recalls
 * @param {{flags?: (scan: object) => Array, limit?: number}} options
 */
export function buildNotableLogItems(obdScans, recalls, options = {}) {
  const opts = (options && typeof options === 'object') ? options : {};
  const flagsFn = typeof opts.flags === 'function' ? opts.flags : () => [];
  const rawLimit = Math.round(toNumberOrNull(opts.limit) || 0);
  const limit = rawLimit > 0 ? rawLimit : 5;
  const items = [];
  const scans = Array.isArray(obdScans) ? obdScans : [];
  for (let i = 0; i < scans.length; i++) {
    const s = scans[i];
    if (!s) continue;
    const flags = flagsFn(s) || [];
    if (!flags.length) continue;
    const top = flags.find((f) => f.level === 'danger') || flags[0];
    const rawStamp = String((s.scanned_at !== undefined && s.scanned_at !== null && s.scanned_at !== '')
      ? s.scanned_at
      : (s.timestamp !== undefined && s.timestamp !== null ? s.timestamp : '')).trim();
    const odo = toNumberOrNull(s.odometer_km);
    items.push({
      kind: 'obd',
      ts: rawStamp,
      level: top.level,
      title: flags.map((f) => f.text).join(' · '),
      label: top.level === 'danger' ? '주의' : '확인',
      meta: `OBD 스캔 · ${formatKstTimestamp_(rawStamp)}${odo !== null && odo > 0 ? ` · ${formatNumber(odo)} km` : ''}`,
      scanIndex: i,
      scanId: String(s.tx_id || s.scan_id || '')
    });
  }
  for (const rc of (Array.isArray(recalls) ? recalls : [])) {
    if (!rc) continue;
    if (rc.status === '완료' || rc.status === '해당없음') continue;
    items.push({
      kind: 'recall',
      ts: `${rc.issued_date || '9999-12-31'}T00:00`,
      level: 'warn',
      title: `미완료 리콜 · ${rc.title || ''}`,
      label: '리콜',
      meta: [rc.recall_id, rc.status, rc.campaign_no && rc.campaign_no !== '미입력' ? rc.campaign_no : ''].filter(Boolean).join(' · '),
      recallId: String(rc.recall_id || '')
    });
  }
  items.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  return items.slice(0, limit);
}

