import { STORAGE_KEYS } from './config.js';

const DB_NAME = 'f11_carlog_db';
// v2: iDrive QR 주행요약 회수함(`qr_trips`, keyPath 'tx_id') 추가. 기존 snapshot/outbox/settings 는 무손실 유지.
const DB_VERSION = 2;

const STORES = {
  SNAPSHOT: 'snapshot',
  OUTBOX: 'outbox',
  SETTINGS: 'settings',
  QR_TRIPS: 'qr_trips'
};

let dbPromise = null;
const memFallback = {
  snapshot: new Map(),
  outbox: new Map(),
  settings: new Map(),
  qr_trips: new Map()
};
let usingFallback = false;
let fallbackWarned = false;

/**
 * ⚠ memory fallback 은 **비내구성(non-durable)** 저장소다 — 브라우저에 IndexedDB 가 없거나 열기에 실패한 환경
 *   (구형 웹뷰·시크릿 모드 일부·Node 단위 테스트)에서만 쓰며, 페이지를 새로고침하면 저장한 내용이 사라진다.
 *   영속 저장이 필요한 실제 사용 경로(완료 체크 등)는 IndexedDB 단일 트랜잭션으로 커밋해야 한다.
 */
function warnNonDurableFallback() {
  if (fallbackWarned) return;
  fallbackWarned = true;
  if (typeof window !== 'undefined' && typeof console !== 'undefined' && console.warn) {
    console.warn('[F11 차계부] IndexedDB를 쓸 수 없어 memory fallback 으로 동작합니다 — 비내구성 저장(새로고침 시 소실)');
  }
}

function openDb() {
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === 'undefined') {
    usingFallback = true;
    warnNonDurableFallback();
    return Promise.resolve(null);
  }
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORES.SNAPSHOT)) {
          db.createObjectStore(STORES.SNAPSHOT, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORES.OUTBOX)) {
          db.createObjectStore(STORES.OUTBOX, { keyPath: 'tx_id' });
        }
        if (!db.objectStoreNames.contains(STORES.SETTINGS)) {
          db.createObjectStore(STORES.SETTINGS, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORES.QR_TRIPS)) {
          db.createObjectStore(STORES.QR_TRIPS, { keyPath: 'tx_id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        usingFallback = true;
        warnNonDurableFallback();
        resolve(null);
      };
    } catch {
      usingFallback = true;
      warnNonDurableFallback();
      resolve(null);
    }
  });
  return dbPromise;
}

/** 현재 저장소가 영속(IndexedDB)인지 — false 면 비내구성 memory fallback. */
export function isDurableStorage() {
  return !usingFallback && typeof indexedDB !== 'undefined';
}

/** 테스트 전용: 연결 캐시 초기화(fake indexedDB 주입·제거 후 재연결용). 저장 데이터는 건드리지 않는다. */
export function __resetStorageConnectionForTest() {
  dbPromise = null;
  usingFallback = false;
  fallbackWarned = true;
}

function idbReq(storeName, mode, fn) {
  return openDb().then((db) => {
    if (!db || usingFallback) {
      return fn(null, memFallback[storeName]);
    }
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const req = fn(store, null);
      if (!req || typeof req.onsuccess === 'undefined') {
        tx.oncomplete = () => resolve(req);
        tx.onerror = () => reject(tx.error);
        return;
      }
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  });
}

export async function getSetting(key, fallback = null) {
  try {
    const res = await idbReq(STORES.SETTINGS, 'readonly', (store, mem) => {
      if (mem) return mem.get(key) || null;
      return store.get(key);
    });
    if (res && res.value !== undefined) return res.value;
    // Secondary fallback to localStorage for quick boot reads
    const ls = typeof localStorage !== 'undefined' ? localStorage.getItem(`f11_${key}`) : null;
    if (ls !== null) {
      try { return JSON.parse(ls); } catch { return ls; }
    }
    return fallback;
  } catch {
    return fallback;
  }
}

export async function setSetting(key, value) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`f11_${key}`, JSON.stringify(value));
    }
  } catch { /* ignore quota */ }
  return idbReq(STORES.SETTINGS, 'readwrite', (store, mem) => {
    if (mem) {
      mem.set(key, { key, value });
      return true;
    }
    return store.put({ key, value });
  });
}

export async function loadSnapshot() {
  const keys = ['records', 'cycles', 'recalls', 'obdScans', 'meta'];
  const out = {};
  for (const k of keys) {
    const row = await idbReq(STORES.SNAPSHOT, 'readonly', (store, mem) => {
      if (mem) return mem.get(k) || null;
      return store.get(k);
    });
    out[k] = row ? row.value : (k === 'meta' ? {} : []);
  }
  return out;
}

export async function saveSnapshotPart(key, value) {
  return idbReq(STORES.SNAPSHOT, 'readwrite', (store, mem) => {
    if (mem) {
      mem.set(key, { key, value, updated_at: new Date().toISOString() });
      return true;
    }
    return store.put({ key, value, updated_at: new Date().toISOString() });
  });
}

export async function saveFullSnapshot(snapshot) {
  const db = await openDb();
  const entries = [
    ['records', snapshot.records || []],
    ['cycles', snapshot.cycles || []],
    ['recalls', snapshot.recalls || []],
    ['obdScans', snapshot.obdScans || []],
    ['meta', snapshot.meta || {}]
  ];
  if (!db || usingFallback) {
    entries.forEach(([k, v]) => memFallback.snapshot.set(k, { key: k, value: v }));
    return true;
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORES.SNAPSHOT, 'readwrite');
    const store = tx.objectStore(STORES.SNAPSHOT);
    entries.forEach(([k, v]) => store.put({ key: k, value: v, updated_at: new Date().toISOString() }));
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

/* -------------------------------------------------------------------------- */
/* v25 P1 — 완료 체크(check_maintenance) 원자 커밋                               */
/*   한 readwrite 트랜잭션으로 records(snapshot) + cycles(snapshot) + settings  */
/*   + outbox 를 한꺼번에 커밋한다. tx.oncomplete(전체 커밋) 에서만 resolve,     */
/*   tx.onerror/tx.onabort 에서는 reject 하고 IndexedDB 가 트랜잭션 전체를       */
/*   롤백하므로 부분 저장(기록만 남고 outbox=0 등)이 디스크에 남지 않는다.       */
/*   최신 저장본을 트랜잭션 안에서 읽어 필요한 부분만 패치하므로 동시에 다른    */
/*   갱신(더 큰 ODO·주기)이 커밋돼 있으면 그 값을 되돌리거나 덮어쓰지 않는다.    */
/* -------------------------------------------------------------------------- */
function buildCyclePatch_(cur, cycle, nowIso) {
  // 최신 저장본을 기준으로 필요한 필드만 패치 — 값이 더 작은(오래된) 동시 갱신으로 뒤로 가지 않는다
  const updated = { ...cur, updated_at: cycle.updated_at || nowIso };
  const curKm = cur && cur.last_km !== '' && cur.last_km !== undefined && cur.last_km !== null ? Number(cur.last_km) : null;
  const newKm = cycle.last_km !== null && cycle.last_km !== undefined && cycle.last_km !== '' ? Number(cycle.last_km) : null;
  if (newKm !== null && Number.isFinite(newKm) && (curKm === null || !Number.isFinite(curKm) || newKm >= curKm)) {
    updated.last_km = newKm;
  }
  const curDate = cur && cur.last_date ? String(cur.last_date) : '';
  const newDate = cycle.last_date ? String(cycle.last_date) : '';
  if (newDate && newDate >= curDate) updated.last_date = newDate;
  return updated;
}

function mirrorSettingsToLocal_(km, at) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(`f11_${STORAGE_KEYS.CURRENT_ODO_KM}`, JSON.stringify(km));
    localStorage.setItem(`f11_${STORAGE_KEYS.ODO_UPDATED_AT}`, JSON.stringify(at || ''));
  } catch { /* ignore quota */ }
}

/**
 * @param {object} p
 * @param {object} p.record      추가할 기록 객체(tx_id·id 포함)
 * @param {object|null} p.cycle  { part_code, last_date, last_km, updated_at } — last_km null 이면 기존 값 유지
 * @param {object|null} p.cycleFallback  저장본 cycles 에 해당 part_code 가 없을 때만 끼워 넣을 주기 객체
 *                                   (메모리 상태의 주기를 보존 — 예: 직전 pull 이 서버의 빈 cycles 로 저장본을 덮은 경우)
 * @param {object|null} p.odo    { km, at } — 저장된 ODO 보다 클 때만 반영
 * @param {object} p.outboxItem  outbox 에 적재할 항목(check_maintenance)
 * @returns {Promise<{recordAdded:boolean, cycle:object|null, odo:{km:number, at:string}|null}>}
 */
export async function commitMaintenanceCheck({ record, cycle = null, cycleFallback = null, odo = null, outboxItem } = {}) {
  if (!record || !outboxItem) throw new Error('commitMaintenanceCheck: record and outboxItem are required');
  const db = await openDb();
  if (!db || usingFallback) return commitMaintenanceCheckMemory_({ record, cycle, cycleFallback, odo, outboxItem });

  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction([STORES.SNAPSHOT, STORES.SETTINGS, STORES.OUTBOX], 'readwrite');
    } catch (err) {
      reject(err);
      return;
    }
    const nowIso = new Date().toISOString();
    const result = { recordAdded: false, cycle: null, odo: null };
    let settled = false;
    let txError = null;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(txError || err || new Error('IndexedDB transaction failed'));
    };
    const abortWith = (err) => {
      if (!txError) txError = err || new Error('IndexedDB transaction aborted');
      try { tx.abort(); } catch { /* noop */ }
    };
    // 요청 onsuccess 핸들러 안에서 동기 예외(put 의 QuotaExceededError 등)가 나도 uncaught 로 새지 않게
    //   잡아서 트랜잭션을 중단한다 — onabort → reject 로 호출부에 전달된다.
    const guard = (fn) => () => {
      try { fn(); } catch (err) { abortWith(err); }
    };
    tx.oncomplete = () => {
      if (settled) return;
      settled = true;
      if (result.odo) mirrorSettingsToLocal_(result.odo.km, result.odo.at);
      resolve(result);
    };
    tx.onerror = () => fail(txError || tx.error || new Error('IndexedDB transaction error'));
    tx.onabort = () => fail(txError || tx.error || new Error('IndexedDB transaction aborted'));

    try {
      const snap = tx.objectStore(STORES.SNAPSHOT);
      const settingsStore = tx.objectStore(STORES.SETTINGS);
      const outboxStore = tx.objectStore(STORES.OUTBOX);

      // 1) outbox — 같은 트랜잭션이므로 커밋 전에는 디스크에 보이지 않는다
      outboxStore.put(outboxItem);

      // 2) records — 저장본 기준으로 tx_id/id 중복 없이 1건만 추가
      const recReq = snap.get('records');
      recReq.onsuccess = guard(() => {
        const cur = Array.isArray(recReq.result && recReq.result.value) ? recReq.result.value : [];
        const txId = String(record.tx_id || '');
        const id = String(record.id || '');
        const idx = cur.findIndex((r) => (txId && String(r.tx_id || '') === txId) || (id && String(r.id || '') === id));
        let next;
        if (idx >= 0) {
          next = cur.slice();
          next[idx] = { ...cur[idx], ...record };
        } else {
          next = [...cur, record];
          result.recordAdded = true;
        }
        snap.put({ key: 'records', value: next, updated_at: nowIso });
      });

      // 3) cycles — 저장본의 해당 part_code 만 패치(다른 주기·다른 동시 갱신은 그대로 보존)
      if (cycle && cycle.part_code) {
        const cycReq = snap.get('cycles');
        cycReq.onsuccess = guard(() => {
          const cur = Array.isArray(cycReq.result && cycReq.result.value) ? cycReq.result.value : [];
          const idx = cur.findIndex((c) => String(c.part_code || '') === String(cycle.part_code));
          if (idx < 0) {
            // 저장본에 이 주기가 없으면(메모리에만 있는 경우) fallback 주기를 끼워 넣어 잃지 않게 한다
            if (cycleFallback && typeof cycleFallback === 'object' && cycleFallback.part_code) {
              snap.put({ key: 'cycles', value: [...cur, cycleFallback], updated_at: nowIso });
              result.cycle = cycleFallback;
            }
            return;
          }
          const updated = buildCyclePatch_(cur[idx], cycle, nowIso);
          const next = cur.slice();
          next[idx] = updated;
          snap.put({ key: 'cycles', value: next, updated_at: nowIso });
          result.cycle = updated;
        });
      }

      // 4) settings — ODO 는 저장된 값보다 클 때만 올린다(동시에 더 큰 값이 저장됐으면 보존)
      if (odo && Number.isFinite(Number(odo.km)) && Number(odo.km) > 0) {
        const km = Math.round(Number(odo.km));
        const odoReq = settingsStore.get(STORAGE_KEYS.CURRENT_ODO_KM);
        const atReq = settingsStore.get(STORAGE_KEYS.ODO_UPDATED_AT);
        let curKm = null;
        let curAt = '';
        let odoReady = false;
        let atReady = false;
        const decide = guard(() => {
          if (!odoReady || !atReady) return;
          if (curKm !== null && Number.isFinite(curKm) && km <= curKm) {
            result.odo = { km: curKm, at: curAt || '' };
            return;
          }
          const at = odo.at || nowIso;
          settingsStore.put({ key: STORAGE_KEYS.CURRENT_ODO_KM, value: km });
          settingsStore.put({ key: STORAGE_KEYS.ODO_UPDATED_AT, value: at });
          result.odo = { km, at };
        });
        odoReq.onsuccess = guard(() => {
          const v = odoReq.result ? odoReq.result.value : null;
          curKm = v === null || v === undefined || v === '' ? null : Number(v);
          odoReady = true;
          decide();
        });
        atReq.onsuccess = guard(() => {
          curAt = atReq.result && atReq.result.value !== undefined && atReq.result.value !== null ? String(atReq.result.value) : '';
          atReady = true;
          decide();
        });
      }
    } catch (err) {
      abortWith(err);
    }
  });
}

/** memory fallback 경로 — 비내구성. 그래도 스테이징 결과를 한 번에 반영해 "전부 아니면 전무" 를 지킨다. */
function commitMaintenanceCheckMemory_({ record, cycle, cycleFallback, odo, outboxItem }) {
  const nowIso = new Date().toISOString();
  const result = { recordAdded: false, cycle: null, odo: null };

  const recRow = memFallback.snapshot.get('records');
  const curRecords = Array.isArray(recRow && recRow.value) ? recRow.value : [];
  const txId = String(record.tx_id || '');
  const id = String(record.id || '');
  const idx = curRecords.findIndex((r) => (txId && String(r.tx_id || '') === txId) || (id && String(r.id || '') === id));
  let nextRecords;
  if (idx >= 0) {
    nextRecords = curRecords.slice();
    nextRecords[idx] = { ...curRecords[idx], ...record };
  } else {
    nextRecords = [...curRecords, record];
    result.recordAdded = true;
  }

  let nextCycles = null;
  if (cycle && cycle.part_code) {
    const cycRow = memFallback.snapshot.get('cycles');
    const curCycles = Array.isArray(cycRow && cycRow.value) ? cycRow.value : [];
    const cIdx = curCycles.findIndex((c) => String(c.part_code || '') === String(cycle.part_code));
    if (cIdx >= 0) {
      const updated = buildCyclePatch_(curCycles[cIdx], cycle, nowIso);
      nextCycles = curCycles.slice();
      nextCycles[cIdx] = updated;
      result.cycle = updated;
    } else if (cycleFallback && typeof cycleFallback === 'object' && cycleFallback.part_code) {
      nextCycles = [...curCycles, cycleFallback];
      result.cycle = cycleFallback;
    }
  }

  let odoWrite = null;
  if (odo && Number.isFinite(Number(odo.km)) && Number(odo.km) > 0) {
    const km = Math.round(Number(odo.km));
    const curRow = memFallback.settings.get(STORAGE_KEYS.CURRENT_ODO_KM);
    const curKm = curRow && curRow.value !== undefined && curRow.value !== null && curRow.value !== '' ? Number(curRow.value) : null;
    const atRow = memFallback.settings.get(STORAGE_KEYS.ODO_UPDATED_AT);
    const curAt = atRow && atRow.value !== undefined && atRow.value !== null ? String(atRow.value) : '';
    if (curKm !== null && Number.isFinite(curKm) && km <= curKm) {
      result.odo = { km: curKm, at: curAt };
    } else {
      const at = odo.at || nowIso;
      odoWrite = { km, at };
      result.odo = { km, at };
    }
  }

  // --- 스테이징이 끝난 뒤 한 번에 반영 (도중 예외가 나면 아무것도 바뀌지 않는다) ---
  memFallback.snapshot.set('records', { key: 'records', value: nextRecords, updated_at: nowIso });
  if (nextCycles) memFallback.snapshot.set('cycles', { key: 'cycles', value: nextCycles, updated_at: nowIso });
  if (odoWrite) {
    memFallback.settings.set(STORAGE_KEYS.CURRENT_ODO_KM, { key: STORAGE_KEYS.CURRENT_ODO_KM, value: odoWrite.km });
    memFallback.settings.set(STORAGE_KEYS.ODO_UPDATED_AT, { key: STORAGE_KEYS.ODO_UPDATED_AT, value: odoWrite.at });
    mirrorSettingsToLocal_(odoWrite.km, odoWrite.at);
  }
  memFallback.outbox.set(outboxItem.tx_id, outboxItem);
  return Promise.resolve(result);
}

export async function addOutboxItem(item) {
  return idbReq(STORES.OUTBOX, 'readwrite', (store, mem) => {
    if (mem) {
      mem.set(item.tx_id, item);
      return true;
    }
    return store.put(item);
  });
}

export async function listOutbox() {
  const rows = await idbReq(STORES.OUTBOX, 'readonly', (store, mem) => {
    if (mem) return Array.from(mem.values());
    return store.getAll();
  });
  return (rows || []).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

export async function removeOutboxItem(txId) {
  return idbReq(STORES.OUTBOX, 'readwrite', (store, mem) => {
    if (mem) {
      mem.delete(txId);
      return true;
    }
    return store.delete(txId);
  });
}

/* -------------------------------------------------------------------------- */
/* QR 주행요약 회수함 (IndexedDB v2: qr_trips, keyPath 'tx_id')                 */
/*   { tx_id, batch_id, received_at, status, last_error, retries, payload }     */
/*   status: 'RECEIVED' | 'QUEUED' | 'UPLOADED' | 'DUPLICATE' | 'FAILED'       */
/*   payload: ENET 과 동일한 원본 trip JSON 객체 — 절대 변형·삭제하지 않는다.      */
/* -------------------------------------------------------------------------- */
export async function getQrTrip(txId) {
  const res = await idbReq(STORES.QR_TRIPS, 'readonly', (store, mem) => {
    if (mem) return mem.get(txId) || null;
    return store.get(txId);
  });
  return res || null;
}

export async function upsertQrTrip(record) {
  if (!record || !record.tx_id) throw new Error('upsertQrTrip: tx_id is required');
  const row = record;
  return idbReq(STORES.QR_TRIPS, 'readwrite', (store, mem) => {
    if (mem) {
      mem.set(row.tx_id, row);
      return true;
    }
    return store.put(row);
  });
}

/** received_at 최신순 (동일 시각은 tx_id 오름차순) */
export async function listQrTrips() {
  const rows = await idbReq(STORES.QR_TRIPS, 'readonly', (store, mem) => {
    if (mem) return Array.from(mem.values());
    return store.getAll();
  });
  return (rows || []).slice().sort((a, b) =>
    String(b.received_at || '').localeCompare(String(a.received_at || '')) ||
    String(a.tx_id || '').localeCompare(String(b.tx_id || ''))
  );
}

export async function updateQrTripStatus(txId, status, patch = {}) {
  const cur = await getQrTrip(txId);
  if (!cur) return null;
  const next = { ...cur, ...patch, status };
  await upsertQrTrip(next);
  return next;
}

export async function clearAllLocalData() {
  const db = await openDb();
  if (!db || usingFallback) {
    memFallback.snapshot.clear();
    memFallback.outbox.clear();
    memFallback.qr_trips.clear();
    return true;
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORES.SNAPSHOT, STORES.OUTBOX, STORES.QR_TRIPS], 'readwrite');
    tx.objectStore(STORES.SNAPSHOT).clear();
    tx.objectStore(STORES.OUTBOX).clear();
    tx.objectStore(STORES.QR_TRIPS).clear();
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}
