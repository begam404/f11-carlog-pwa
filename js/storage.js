const DB_NAME = 'f11_carlog_db';
const DB_VERSION = 1;

const STORES = {
  SNAPSHOT: 'snapshot',
  OUTBOX: 'outbox',
  SETTINGS: 'settings'
};

let dbPromise = null;
const memFallback = {
  snapshot: new Map(),
  outbox: new Map(),
  settings: new Map()
};
let usingFallback = false;

function openDb() {
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === 'undefined') {
    usingFallback = true;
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
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        usingFallback = true;
        resolve(null);
      };
    } catch {
      usingFallback = true;
      resolve(null);
    }
  });
  return dbPromise;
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

export async function clearAllLocalData() {
  const db = await openDb();
  if (!db || usingFallback) {
    memFallback.snapshot.clear();
    memFallback.outbox.clear();
    return true;
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORES.SNAPSHOT, STORES.OUTBOX], 'readwrite');
    tx.objectStore(STORES.SNAPSHOT).clear();
    tx.objectStore(STORES.OUTBOX).clear();
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}
