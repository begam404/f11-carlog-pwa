import { addOutboxItem, listOutbox, removeOutboxItem, saveFullSnapshot } from './storage.js';
import { generateUuid } from './calc.js';

const REQUEST_TIMEOUT_MS = 8000;

function isOnline_() {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

export function isGasConfigured(settings) {
  return Boolean(settings && settings.gasUrl && String(settings.gasUrl).trim().startsWith('https://'));
}

/**
 * Google Apps Script Web App CORS-safe POST helper.
 * Always sends Content-Type: text/plain;charset=utf-8 to avoid OPTIONS preflight failures,
 * with redirect: 'follow' and an 8-second AbortController timeout for Lie-Fi protection.
 */
export async function callGas(settings, action, payload = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  if (!isGasConfigured(settings)) {
    const err = new Error('GAS Web App URL이 설정되지 않았습니다.');
    err.kind = 'config';
    throw err;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const resp = await fetch(String(settings.gasUrl).trim(), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      redirect: 'follow',
      body: JSON.stringify({
        token: settings.apiToken || '',
        action,
        payload
      }),
      signal: controller.signal
    });

    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      const err = new Error(`응답 JSON 파싱 실패 (HTTP ${resp.status})`);
      err.kind = resp.status >= 400 && resp.status < 500 ? 'fatal' : 'network';
      err.status = resp.status;
      throw err;
    }

    if (!resp.ok || (json && json.ok === false)) {
      const err = new Error((json && json.error) || `서버 오류 (HTTP ${resp.status})`);
      const isAuthOrValidation =
        resp.status === 400 ||
        resp.status === 401 ||
        resp.status === 403 ||
        (json && (json.code === 'UNAUTHORIZED' || json.code === 'BAD_REQUEST'));
      err.kind = isAuthOrValidation ? 'fatal' : 'network';
      err.status = resp.status;
      err.response = json;
      throw err;
    }

    return json;
  } catch (e) {
    if (e.name === 'AbortError') {
      const err = new Error('서버 응답 지연 (8초 타임아웃 · 오프라인 큐에 보관됨)');
      err.kind = 'network';
      throw err;
    }
    if (!e.kind) {
      e.kind = 'network';
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pure helper (846a22c 이식): merge pending & FAILED outbox mutations into a freshly pulled
 * server snapshot so offline/quarantined entries never vanish from the UI on sync_all.
 */
export function mergeOutboxIntoSnapshot(snapshot, outboxItems = []) {
  const records = Array.isArray(snapshot.records) ? snapshot.records.map((r) => ({ ...r })) : [];
  const cycles = Array.isArray(snapshot.cycles) ? snapshot.cycles.map((c) => ({ ...c })) : [];
  const recalls = Array.isArray(snapshot.recalls) ? snapshot.recalls.map((r) => ({ ...r })) : [];
  const obdScans = Array.isArray(snapshot.obdScans) ? snapshot.obdScans.map((s) => ({ ...s })) : [];

  const sorted = [...(outboxItems || [])].sort((a, b) =>
    String(a.created_at || '').localeCompare(String(b.created_at || ''))
  );

  const hasRecord = (tx, id) => records.some((r) =>
    (tx && String(r.tx_id || '') === tx) || (id && String(r.id || '') === id));
  const mergeRecord = (p) => {
    const tx = String(p.tx_id || '');
    const id = String(p.id || '');
    const idx = id ? records.findIndex((r) => String(r.id || '') === id) : -1;
    if (idx >= 0) records[idx] = { ...records[idx], ...p };
    else if (!hasRecord(tx, id)) records.push({ ...p });
  };
  const mergeCycle = (p) => {
    const code = String(p.part_code || '');
    if (!code) return;
    const idx = cycles.findIndex((c) => String(c.part_code || '') === code);
    if (idx >= 0) cycles[idx] = { ...cycles[idx], ...p };
    else cycles.push({ ...p });
  };
  const mergeRecall = (p) => {
    const rid = String(p.recall_id || '');
    if (!rid) return;
    const idx = recalls.findIndex((r) => String(r.recall_id || '') === rid);
    if (idx >= 0) recalls[idx] = { ...recalls[idx], ...p };
    else recalls.push({ ...p });
  };

  for (const item of sorted) {
    if (!item || !item.action) continue;
    const p = item.payload || {};
    switch (item.action) {
      case 'append_obd': {
        const tx = String(p.tx_id || item.tx_id || '');
        if (tx && !obdScans.some((s) => String(s.tx_id || '') === tx)) {
          obdScans.push({ ...p, tx_id: tx });
        }
        break;
      }
      case 'append_record': {
        const tx = String(p.tx_id || item.tx_id || '');
        const id = String(p.id || '');
        if (!hasRecord(tx, id)) records.push({ ...p, tx_id: tx || p.tx_id });
        break;
      }
      case 'check_maintenance': {
        const rec = p.record;
        if (rec && typeof rec === 'object') {
          const tx = String(rec.tx_id || p.tx_id || item.tx_id || '');
          const id = String(rec.id || '');
          if (!hasRecord(tx, id)) records.push({ ...rec, tx_id: tx || rec.tx_id });
        }
        break;
      }
      case 'update_record': {
        mergeRecord(p);
        break;
      }
      case 'delete_record': {
        const id = String(p.id || '');
        const idx = id ? records.findIndex((r) => String(r.id || '') === id) : -1;
        if (idx >= 0) {
          records[idx].deleted_at = p.deleted_at || records[idx].deleted_at || new Date().toISOString();
        }
        break;
      }
      case 'upsert_cycle': {
        mergeCycle(p);
        break;
      }
      case 'update_recall': {
        mergeRecall(p);
        break;
      }
      case 'bulk_import': {
        for (const r of Array.isArray(p.records) ? p.records : []) mergeRecord(r || {});
        for (const c of Array.isArray(p.cycles) ? p.cycles : []) mergeCycle(c || {});
        for (const r of Array.isArray(p.recalls) ? p.recalls : []) mergeRecall(r || {});
        break;
      }
      default:
        break;
    }
  }

  return {
    records,
    cycles,
    recalls,
    obdScans,
    meta: snapshot.meta ? { ...snapshot.meta } : {}
  };
}

export async function pullAll(settings) {
  const res = await callGas(settings, 'sync_all', {}, 12000);
  const rawSnapshot = {
    records: Array.isArray(res.records) ? res.records : [],
    cycles: Array.isArray(res.cycles) ? res.cycles : [],
    recalls: Array.isArray(res.recalls) ? res.recalls : [],
    obdScans: Array.isArray(res.obdScans) ? res.obdScans : [],
    meta: { serverTime: res.serverTime || new Date().toISOString() }
  };
  // 846a22c: 오프라인·격리(failed) outbox 변이는 서버 스냅샷에 없어도 화면에서 사라지지 않게 합친다
  const outboxItems = await listOutbox();
  const snapshot = mergeOutboxIntoSnapshot(rawSnapshot, outboxItems);
  await saveFullSnapshot(snapshot);
  return snapshot;
}

/**
 * 단일 outbox 항목 전송 + ACK 검증.
 * - 성공 조건: 응답이 `ok === true` 이고, `resp.tx_id` 가 반환된 경우 요청한 `item.tx_id` 와 정확히 일치해야 한다.
 *   (빈 ACK · 다른 tx_id ACK · ok!==true 는 성공으로 오인하지 않고 실패로 격리)
 * - fatal (UNAUTHORIZED / 401 / 403 / 400 / BAD_REQUEST / 잘못된 ACK):
 *     영구 삭제하지 않고 item 을 `status: 'failed', last_error, fatal: true` 로 아웃박스에 보존.
 * - network/timeout: item 유지(retries+1, last_error), 상태는 'failed' 로 승격하지 않는다(pending).
 * @returns {{ ok, fatal, deduped, status: 'UPLOADED'|'DUPLICATE'|'FAILED'|'QUEUED', response, item, error }}
 */
async function submitOutboxItem(settings, item) {
  try {
    const response = await callGas(settings, item.action, { ...item.payload, tx_id: item.tx_id });
    const ackOk = Boolean(response && response.ok === true);
    const respTxId = response && response.tx_id !== undefined && response.tx_id !== null && String(response.tx_id) !== ''
      ? String(response.tx_id)
      : null;
    if (!ackOk || (respTxId !== null && respTxId !== item.tx_id)) {
      const err = new Error(!ackOk
        ? 'ACK 없음 (응답 ok:true 아님)'
        : `ACK tx_id 불일치 (응답 ${respTxId} ≠ 요청 ${item.tx_id})`);
      err.kind = 'fatal';
      err.response = response;
      return isolateFailedItem(item, err);
    }
    const deduped = response.deduped === true;
    return {
      ok: true,
      fatal: false,
      deduped,
      status: deduped ? 'DUPLICATE' : 'UPLOADED',
      response,
      item,
      error: null
    };
  } catch (err) {
    if (err && err.kind === 'fatal') return isolateFailedItem(item, err);
    // network / timeout: 자동 재시도 대상으로 보존 (원본 payload 불변)
    const next = {
      ...item,
      retries: (item.retries || 0) + 1,
      last_error: (err && err.message) || '전송 실패',
      status: item.status === 'failed' ? 'failed' : 'pending'
    };
    await addOutboxItem(next);
    return {
      ok: false,
      fatal: false,
      deduped: false,
      status: 'QUEUED',
      response: null,
      item: next,
      error: err || new Error('전송 실패')
    };
  }
}

async function isolateFailedItem(item, err) {
  const next = {
    ...item,
    status: 'failed',
    fatal: true,
    last_error: (err && err.message) || '전송 실패',
    retries: (item.retries || 0) + 1
  };
  await addOutboxItem(next);
  return {
    ok: false,
    fatal: true,
    deduped: false,
    status: 'FAILED',
    response: err && err.response ? err.response : null,
    item: next,
    error: err || new Error('전송 실패')
  };
}

function toItemInfo(outcome, fallbackItem) {
  const item = outcome.ok ? fallbackItem : outcome.item;
  return {
    item,
    tx_id: item.tx_id,
    action: item.action,
    ok: outcome.ok,
    status: outcome.status,
    deduped: outcome.deduped,
    fatal: outcome.fatal,
    response: outcome.response,
    error: outcome.error,
    retries: item.retries || 0
  };
}

let flushingPromise = null;
// v25 P2: flush 진행 중 새 항목이 적재돼 flush 가 다시 호출되면, 현재 패스 종료 직후
//   **새로 적재된 pending 항목만 1회 이어서** 처리하도록 요청 플래그를 세운다.
let flushRequestedAgain = false;

/** 한 번의 flush 패스 — 현재 outbox 스냅샷을 FIFO 로 처리. 실패(fatal/network) 시 즉시 중단(stopped). */
async function runFlushPass_(settings, onProgress, { includeFailed = false, onlyTxIds = null, onItemResult = null } = {}) {
  const queue = await listOutbox();
  const onlySet = Array.isArray(onlyTxIds) ? new Set(onlyTxIds) : null;
  const candidates = queue.filter((item) => {
    if (onlySet && !onlySet.has(item.tx_id)) return false;
    if (item.status === 'failed' && !includeFailed) return false;
    return true;
  });

  let flushed = 0;
  let uploaded = 0;
  let deduped = 0;
  let failed = 0;
  let stopped = false;
  const errors = [];

  for (const item of candidates) {
    if (onProgress) onProgress({ state: 'syncing', pending: queue.length - flushed });
    const outcome = await submitOutboxItem(settings, item);
    const info = toItemInfo(outcome, item);

    if (outcome.ok) {
      await removeOutboxItem(item.tx_id);
      flushed++;
      if (outcome.deduped) deduped++; else uploaded++;
      if (onItemResult) {
        try { await onItemResult(info); } catch { /* callback errors must not corrupt the queue */ }
      }
    } else {
      failed++;
      errors.push(`${item.action}: ${info.error.message}`);
      if (onItemResult) {
        try { await onItemResult(info); } catch { /* noop */ }
      }
      stopped = true;
      break; // fatal(UNAUTHORIZED 등)·network 모두 루프 중단 (반복 호출 방지 / 순서 보존)
    }
  }

  const remaining = (await listOutbox()).length;
  if (onProgress) {
    onProgress({
      state: remaining > 0 ? 'pending' : (errors.length ? 'error' : 'online'),
      pending: remaining,
      errors
    });
  }
  return { flushed, uploaded, deduped, failed, remaining, errors, stopped };
}

/**
 * FIFO sequential Outbox flush.
 * - 성공(ACK 일치) 항목만 outbox 에서 제거. deduped 여부를 uploaded/deduped 로 구분 보고.
 * - `status === 'failed'` 항목은 자동 루프에서 건너뛴다 (명시적 재전송: `includeFailed: true` 또는 retryOutboxItem).
 * - fatal 오류 시 해당 항목을 failed 로 격리 보관하고 자동 루프를 중단한다 (UNAUTHORIZED 반복 호출 방지).
 * - network/timeout 오류 시 항목을 보존하고 루프를 중단한다.
 * - v25 P2: 실행 중 다시 호출되면(새 pending 적재) 현재 패스가 정상 종료된 뒤 pending 항목만 이어서 1회 더 처리한다.
 *   실패로 중단된 패스 뒤에는 재구동하지 않으며, `failed`/401 항목은 절대 자동 재시도하지 않는다.
 *
 * @param {object|null} onProgress
 * @param {{ includeFailed?: boolean, onlyTxIds?: string[]|null, onItemResult?: Function|null }} options
 * @returns {Promise<{flushed:number, uploaded:number, deduped:number, failed:number, remaining:number, errors:string[]}>}
 */
export async function flushOutbox(settings, onProgress = null, options = {}) {
  const opts = options || {};

  if (!isGasConfigured(settings) || !isOnline_()) {
    return { flushed: 0, uploaded: 0, deduped: 0, failed: 0, remaining: (await listOutbox()).length, errors: [] };
  }
  if (flushingPromise) {
    flushRequestedAgain = true; // 진행 중 새 pending 적재 — 현재 패스 종료 뒤 이어서 처리
    return flushingPromise;
  }

  flushingPromise = (async () => {
    const total = { flushed: 0, uploaded: 0, deduped: 0, failed: 0, remaining: 0, errors: [] };
    let passOptions = { ...opts };
    let passes = 0;
    for (;;) {
      flushRequestedAgain = false;
      const pass = await runFlushPass_(settings, onProgress, passOptions);
      passes++;
      total.flushed += pass.flushed;
      total.uploaded += pass.uploaded;
      total.deduped += pass.deduped;
      total.failed += pass.failed;
      total.remaining = pass.remaining;
      for (const e of pass.errors) total.errors.push(e);
      // 실패(fatal/network)로 중단된 패스는 재구동 금지 — failed/401·network 항목 반복 재시도 방지
      if (pass.stopped) break;
      if (!flushRequestedAgain) break;
      // 이어 도는 패스는 자동 대상 pending 만: includeFailed·onlyTxIds 를 물려주지 않는다
      passOptions = { includeFailed: false, onlyTxIds: null, onItemResult: opts.onItemResult ?? null };
      if (passes >= 5) break; // 안전 상한 — 외부가 계속 재요청해도 무한 루프 없음
    }
    return total;
  })();

  try {
    return await flushingPromise;
  } finally {
    flushingPromise = null;
    flushRequestedAgain = false;
  }
}

/**
 * 단일 아웃박스 항목 명시적 재전송 (실패/대기 건 버튼용).
 * 실패해도 원본은 보존되며, 성공(ACK 일치) 시에만 outbox 에서 제거한다.
 */
export async function retryOutboxItem(settings, txId, { onProgress = null, onItemResult = null } = {}) {
  if (flushingPromise) {
    try { await flushingPromise; } catch { /* noop */ }
  }
  if (!isGasConfigured(settings)) {
    const err = new Error('GAS Web App URL이 설정되지 않았습니다.');
    err.kind = 'config';
    throw err;
  }
  if (!isOnline_()) {
    return { found: false, ok: false, status: 'OFFLINE', deduped: false, fatal: false, error: new Error('오프라인 상태입니다.'), item: null, info: null };
  }
  const queue = await listOutbox();
  const item = queue.find((q) => q.tx_id === txId);
  if (!item) {
    return { found: false, ok: false, status: 'MISSING', deduped: false, fatal: false, error: new Error('아웃박스에 없는 항목입니다.'), item: null, info: null };
  }
  if (onProgress) onProgress({ state: 'syncing', pending: queue.length });
  const outcome = await submitOutboxItem(settings, item);
  const info = toItemInfo(outcome, item);
  if (outcome.ok) await removeOutboxItem(txId);
  if (onItemResult) {
    try { await onItemResult(info); } catch { /* noop */ }
  }
  const remaining = (await listOutbox()).length;
  if (onProgress) {
    onProgress({
      state: remaining > 0 ? 'pending' : (outcome.ok ? 'online' : 'error'),
      pending: remaining,
      errors: outcome.ok ? [] : [info.error.message]
    });
  }
  return { found: true, ...outcome, remaining, info };
}

export async function enqueueMany(settings, actions, onProgress = null, flushOptions = {}) {
  const items = Array.isArray(actions) ? actions : [];
  const emptyRes = async () => {
    const remaining = (await listOutbox()).length;
    return { queued: true, synced: remaining === 0, flushed: 0, remaining, errors: [], uploaded: 0, deduped: 0, failed: 0 };
  };
  if (!items.length) return emptyRes();

  // created_at 을 1ms 씩 전진시켜 FIFO 순서를 결정론적으로 유지한다 (846a22c enqueueMany)
  const base = Date.now();
  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    const txId = a.txId || (a.payload && a.payload.tx_id) || generateUuid();
    await addOutboxItem({
      tx_id: txId,
      action: a.action,
      payload: { ...a.payload, tx_id: txId },
      status: 'pending',
      created_at: new Date(base + i).toISOString(),
      retries: 0,
      last_error: ''
    });
  }

  if (!isGasConfigured(settings) || !isOnline_()) {
    const remaining = (await listOutbox()).length;
    return { queued: true, synced: false, flushed: 0, remaining, errors: [], uploaded: 0, deduped: 0, failed: 0 };
  }

  // v25: deferFlush — 아웃박스 적재까지만 하고 네트워크 flush 는 호출부가 백그라운드로 따로 돌린다.
  //   (완료 버튼 등 탭 즉시 반응이 필요한 저장에서 GAS 왕복을 UI 앞에서 기다리지 않기 위함)
  if (flushOptions && flushOptions.deferFlush) {
    const remaining = (await listOutbox()).length;
    return { queued: true, synced: false, deferred: true, flushed: 0, remaining, errors: [], uploaded: 0, deduped: 0, failed: 0 };
  }

  const res = await flushOutbox(settings, onProgress, flushOptions || {});
  return {
    queued: true,
    synced: res.remaining === 0 && res.failed === 0 && res.errors.length === 0,
    flushed: res.flushed,
    remaining: res.remaining,
    errors: res.errors,
    uploaded: res.uploaded,
    deduped: res.deduped,
    failed: res.failed
  };
}

export async function enqueueAction(settings, action, payload, txId = generateUuid(), onProgress = null, flushOptions = null) {
  const res = await enqueueMany(settings, [{ action, payload, txId }], onProgress, flushOptions || {});
  return { ...res, tx_id: txId };
}
