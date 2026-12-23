import { addOutboxItem, listOutbox, removeOutboxItem, saveFullSnapshot } from './storage.js';
import { generateUuid } from './calc.js';

const REQUEST_TIMEOUT_MS = 8000;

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

export async function pullAll(settings) {
  const res = await callGas(settings, 'sync_all', {}, 12000);
  const snapshot = {
    records: Array.isArray(res.records) ? res.records : [],
    cycles: Array.isArray(res.cycles) ? res.cycles : [],
    recalls: Array.isArray(res.recalls) ? res.recalls : [],
    obdScans: Array.isArray(res.obdScans) ? res.obdScans : [],
    meta: { serverTime: res.serverTime || new Date().toISOString() }
  };
  await saveFullSnapshot(snapshot);
  return snapshot;
}

let flushingPromise = null;

/**
 * FIFO sequential Outbox flush.
 * - Retains item on network/timeout error and increments retries.
 * - Drops permanently on 4xx/validation error while reporting the error message.
 */
export async function flushOutbox(settings, onProgress) {
  if (!isGasConfigured(settings)) {
    return { flushed: 0, remaining: (await listOutbox()).length, errors: [] };
  }
  if (!navigator.onLine) {
    return { flushed: 0, remaining: (await listOutbox()).length, errors: [] };
  }
  if (flushingPromise) return flushingPromise;

  flushingPromise = (async () => {
    const queue = await listOutbox();
    let flushed = 0;
    const errors = [];

    for (const item of queue) {
      try {
        if (onProgress) onProgress({ state: 'syncing', pending: queue.length - flushed });
        await callGas(settings, item.action, { ...item.payload, tx_id: item.tx_id });
        await removeOutboxItem(item.tx_id);
        flushed++;
      } catch (err) {
        if (err.kind === 'fatal') {
          errors.push(`${item.action}: ${err.message}`);
          await removeOutboxItem(item.tx_id);
        } else {
          item.retries = (item.retries || 0) + 1;
          item.last_error = err.message;
          await addOutboxItem(item);
          errors.push(err.message);
          break; // Stop FIFO on network/timeout error to preserve ordering
        }
      }
    }

    const remaining = (await listOutbox()).length;
    if (onProgress) onProgress({ state: remaining > 0 ? 'pending' : (errors.length ? 'error' : 'online'), pending: remaining, errors });
    return { flushed, remaining, errors };
  })();

  try {
    return await flushingPromise;
  } finally {
    flushingPromise = null;
  }
}

export async function enqueueAction(settings, action, payload, txId = generateUuid(), onProgress = null) {
  const item = {
    tx_id: txId,
    action,
    payload: { ...payload, tx_id: txId },
    created_at: new Date().toISOString(),
    retries: 0,
    last_error: ''
  };
  await addOutboxItem(item);

  if (!isGasConfigured(settings) || !navigator.onLine) {
    const remaining = (await listOutbox()).length;
    return { queued: true, synced: false, tx_id: txId, remaining };
  }

  const res = await flushOutbox(settings, onProgress);
  return {
    queued: true,
    synced: res.remaining === 0 && res.errors.length === 0,
    tx_id: txId,
    remaining: res.remaining,
    errors: res.errors
  };
}
