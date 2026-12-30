/**
 * F11QR v1 스캐너 — 후면 카메라 스트림 제어 + QR 디코딩(BarcodeDetector 우선 → 로컬 jsQR 폴백)
 * + 다중 페이지 수집기(QrTripCollector).
 *
 * - 카메라: getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } })
 * - v19: 마지막으로 정상 재생된 `deviceId` 를 localStorage(`f11_qr_camera_device_id`)에 저장해 start() 때 가장 먼저 시도하고,
 *   실패(0×0·검은 화면)하면 enumerateDevices() 의 뒤쪽 카메라(후면 후보 우선 → 나머지 videoinput)를 deviceId 로 차례로 시도한다.
 *   삼성 깨진 렌즈처럼 videoWidth>0 이어도 완전히 검은 프레임(maxLuma<8 && avgLuma<3, ~350ms 간격 2회 연속)은
 *   죽은 렌즈로 보고 다음 렌즈로 자동 전환한다.
 * - v27: 사용자가 드롭다운·[렌즈 전환]으로 직접 고른 렌즈(`selectCamera()`/`start({ pinDeviceId })`)는
 *   그 렌즈만 시도하고 검은 화면·무프레임·트랙 종료 시에도 다른 렌즈로 자동 점프하지 않는다(사유를 오류로 던짐).
 *   pin 없는 자동 시작만 저장 deviceId → 제네릭 제약 → 후면→전면 후보를 순회하며, 죽은 렌즈의 저장값은 지운다.
 *   트랙 `ended` 는 우리가 스스로 정리할 때(_unbindStream/stop)와 하드웨어 종료를 구분한다.
 * - BarcodeDetector 는 런타임에 `qr_code` 지원을 확인한 뒤에만 우선 사용, 미지원/예외 시 `js/vendor/jsqr.js`(Apache-2.0) 폴백.
 * - V14-M(73×73) 최적화: 중앙 정사각형 크롭 + 최대 1024px 스케일링, canvas getContext('2d', { willReadFrequently: true }),
 *   jsQR(..., { inversionAttempts: 'attemptBoth' }).
 * - 종료/언마운트/취소/에러 시 모든 track.stop() + 오프스크린 canvas.width/height = 0 으로 메모리 해제.
 * - 보안: URL 해시(`#qr=`) 등 외부 주입 경로를 읽지 않는다. QR 데이터는 카메라 프레임 또는
 *   사용자가 모달에 직접 붙여넣은 텍스트에서만 취한다.
 */
import jsQR from './vendor/jsqr.js';
import { decodeF11QrPage, F11QrError } from './qr-codec.js';

export const QR_CAMERA_CONSTRAINTS = Object.freeze({
  video: {
    facingMode: { ideal: 'environment' },
    width: { ideal: 1280 },
    height: { ideal: 720 }
  },
  audio: false
});
/**
 * 1차 제약(1280×720 ideal)으로 영상 프레임이 들어오지 않을 때 순서대로 다시 시도하는 단순 제약.
 * (일부 삼성/Android WebAPK 카메라 HAL 은 해상도 ideal 을 걸면 스트림은 열리는데 프레임이 0×0 으로 멈춘다)
 */
export const QR_CAMERA_FALLBACK_CONSTRAINTS = Object.freeze([
  Object.freeze({ video: Object.freeze({ facingMode: Object.freeze({ ideal: 'environment' }) }), audio: false }),
  Object.freeze({ video: true, audio: false })
]);
export const QR_CAMERA_ATTEMPTS = Object.freeze([QR_CAMERA_CONSTRAINTS, ...QR_CAMERA_FALLBACK_CONSTRAINTS]);
export const QR_VIDEO_READY_TIMEOUT_MS = 2500;
export const QR_VIDEO_STALL_MS = 2500;
export const QR_CROP_MAX_SIDE = 1024;
export const QR_SCAN_INTERVAL_MS = 160;
export const QR_DUP_EMIT_THROTTLE_MS = 900;

/* -------------------------------------------------------------------------- */
/* v19 렌즈 저장·자동 우회·검은 화면 판정                                            */
/* -------------------------------------------------------------------------- */
export const QR_CAMERA_STORAGE_KEY = 'f11_qr_camera_device_id';
export const QR_CAMERA_LABEL_STORAGE_KEY = 'f11_qr_camera_label';
export const QR_BLACK_FRAME_CHECK_MS = 350;
export const QR_BLACK_FRAME_MAX_LUMA = 8;
export const QR_BLACK_FRAME_AVG_LUMA = 3;
export const QR_LUMA_SAMPLE_SIZE = 32;

const CAMERA_REAR_LABEL_RE = /back|rear|environment|후면|facing back/i;
const CAMERA_FRONT_LABEL_RE = /front|user|전면|facing front/i;

/** deviceId 하나만 정확히 지정하는 카메라 제약 (`{ video: { deviceId: { exact } }, audio: false }`). */
export function deviceCameraConstraints(deviceId) {
  return Object.freeze({
    video: Object.freeze({ deviceId: Object.freeze({ exact: deviceId }) }),
    audio: false
  });
}

/**
 * 후면(환경) 카메라 후보인지 라벨로 판정한다.
 * back/rear/environment/후면/facing back 이 있으면 후면, front/user/전면/facing front 만 있으면 전면,
 * 표기가 없으면 전면은 아니므로 후면 후보로 본다.
 */
export function isRearCameraLabel(label) {
  const s = String(label || '');
  if (CAMERA_REAR_LABEL_RE.test(s)) return true;
  return !CAMERA_FRONT_LABEL_RE.test(s);
}

/** 상태줄·선택 목록에 쓰는 짧은 렌즈 이름 (예: `후면 2`, `전면 1`, `렌즈 3`, 그 밖의 라벨은 짧게 자른 원문). */
export function shortCameraLabel(label, index = 0) {
  const raw = String(label || '').replace(/\s+/g, ' ').trim();
  if (!raw) return `렌즈 ${index + 1}`;
  const front = CAMERA_FRONT_LABEL_RE.test(raw);
  const rear = CAMERA_REAR_LABEL_RE.test(raw);
  if (!front && !rear) return raw.length > 18 ? `${raw.slice(0, 17)}…` : raw;
  const facing = rear && !front ? '후면' : (front && !rear ? '전면' : '렌즈');
  const num = raw.match(/\d+/);
  return num ? `${facing} ${num[0]}` : facing;
}

/**
 * enumerateDevices() 결과에서 videoinput 만 골라 중복·빈 deviceId 를 버리고 시도 순서로 정렬한다.
 * 후면 후보(라벨 근거)를 먼저, 전면·판별 불가 등 나머지 videoinput 은 뒤에 둔다.
 * @returns {Array<{deviceId:string, label:string, shortLabel:string, rear:boolean}>}
 */
export function orderCameraCandidates(devices) {
  const seen = new Set();
  const normalized = [];
  for (const d of Array.isArray(devices) ? devices : []) {
    if (!d || typeof d !== 'object') continue;
    if (d.kind && d.kind !== 'videoinput') continue;
    const deviceId = String(d.deviceId || '');
    if (!deviceId || seen.has(deviceId)) continue;
    seen.add(deviceId);
    const label = String(d.label || '');
    normalized.push({
      deviceId,
      label,
      shortLabel: shortCameraLabel(label, normalized.length),
      rear: isRearCameraLabel(label)
    });
  }
  return [...normalized.filter((c) => c.rear), ...normalized.filter((c) => !c.rear)];
}

/** 32×32 정도의 작은 캔버스로 현재 영상 프레임의 밝기(최대·평균 luma 0~255)를 잰다. 잴 수 없으면 null. */
export function sampleVideoLuma(video, { size = QR_LUMA_SAMPLE_SIZE, doc = null, canvas = null } = {}) {
  if (!video || !video.videoWidth || !video.videoHeight) return null;
  const d = doc || (typeof document !== 'undefined' ? document : null);
  if (!d || typeof d.createElement !== 'function') return null;
  try {
    let c = canvas;
    if (!c) c = d.createElement('canvas');
    if (c.width !== size || c.height !== size) { c.width = size; c.height = size; }
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx || typeof ctx.drawImage !== 'function' || typeof ctx.getImageData !== 'function') return null;
    ctx.drawImage(video, 0, 0, size, size);
    const data = ctx.getImageData(0, 0, size, size).data;
    let max = 0;
    let sum = 0;
    const count = size * size;
    for (let i = 0; i < data.length; i += 4) {
      const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      if (luma > max) max = luma;
      sum += luma;
    }
    return { maxLuma: max, avgLuma: sum / count };
  } catch {
    return null;
  }
}

/** 표본이 완전히 검은 화면인지 (maxLuma < 8 && avgLuma < 3). */
export function isBlackFrameSample(sample) {
  return Boolean(sample) &&
    Number(sample.maxLuma) < QR_BLACK_FRAME_MAX_LUMA &&
    Number(sample.avgLuma) < QR_BLACK_FRAME_AVG_LUMA;
}

/**
 * 깨진 렌즈(검은 화면) 판정: 지금 표본이 검고, delayMs(~350ms) 뒤 두 번째 표본도 검으면 true.
 * 첫 표본이 밝으면 즉시 false. 캔버스를 쓸 수 없어 표본을 못 얻으면 false.
 */
export async function isBlackFrame(video, { delayMs = QR_BLACK_FRAME_CHECK_MS, sampler = null } = {}) {
  const take = typeof sampler === 'function' ? sampler : (v) => sampleVideoLuma(v, { size: QR_LUMA_SAMPLE_SIZE });
  let first = null;
  try { first = await take(video); } catch { first = null; }
  if (!isBlackFrameSample(first)) return false;
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, delayMs)));
  let second = null;
  try { second = await take(video); } catch { second = null; }
  return isBlackFrameSample(second);
}

function defaultCameraStorage_() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch { return null; }
}

function readStreamDeviceId_(stream) {
  try {
    const tracks = stream && typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks() : [];
    const track = Array.isArray(tracks) && tracks.length ? tracks[0] : null;
    const settings = track && typeof track.getSettings === 'function' ? track.getSettings() : null;
    return settings && settings.deviceId ? String(settings.deviceId) : '';
  } catch { return ''; }
}

/* -------------------------------------------------------------------------- */
/* 다중 페이지 수집기                                                            */
/* -------------------------------------------------------------------------- */
/**
 * 페이지 누락·역순·중복 수신을 처리하고, 배치가 바뀌어도 이미 받은 독립 페이지의 주행 데이터를
 * tx_id 기준으로 병합 보관한다.
 *
 * 스냅샷 필드: batchId, totalPages, receivedCount, receivedPages, missingPages, totalTrips, trips,
 *              complete, batchCount, completedBatches
 * (진행률/누락은 현재 활성 배치 기준, trips 는 모든 배치에서 수신한 주행의 tx_id 병합본)
 */
export class QrTripCollector {
  constructor({ onUpdate = null } = {}) {
    this.onUpdate = onUpdate;
    this.batches = new Map(); // batchId -> { batchId, pageCount, pages: Map<pageIndex, page> }
    this.activeBatchId = null;
    this.tripsByTxId = new Map(); // tx_id -> decoded trip (모든 배치 병합)
    this.tripBatchIds = new Map(); // tx_id -> 처음 수신한 batchId
    this.completedBatches = new Set();
  }

  get batchId() { return this.activeBatchId; }
  get totalPages() { return this._activeBatch()?.pageCount || 0; }
  get receivedCount() { return this._activeBatch()?.pages.size || 0; }
  get missingPages() { return this._missingPages(this._activeBatch()); }
  get totalTrips() { return this.tripsByTxId.size; }
  get trips() { return [...this.tripsByTxId.values()]; }
  get isComplete() {
    const b = this._activeBatch();
    return Boolean(b && b.pageCount > 0 && b.pages.size === b.pageCount);
  }

  _activeBatch() {
    return this.activeBatchId === null ? null : this.batches.get(this.activeBatchId) || null;
  }

  _missingPages(batch) {
    const missing = [];
    if (!batch) return missing;
    for (let i = 0; i < batch.pageCount; i++) if (!batch.pages.has(i)) missing.push(i);
    return missing;
  }

  getBatchIdForTrip(txId) {
    return this.tripBatchIds.has(txId) ? this.tripBatchIds.get(txId) : null;
  }

  /**
   * QR 텍스트/프레임 바이트/디코딩된 페이지를 수신한다.
   * @returns {{ accepted: boolean, duplicate: boolean, conflict: boolean, outOfOrder: boolean,
   *             batchId: number, pageIndex: number, complete: boolean, snapshot: object }}
   */
  addPage(input) {
    const page = input && Array.isArray(input.trips) ? input : decodeF11QrPage(input);
    const { batchId, pageIndex, pageCount } = page;
    let batch = this.batches.get(batchId);
    if (batch && batch.pageCount !== pageCount) {
      throw new F11QrError('BATCH_CONFLICT', `batch ${batchId}: page_cnt ${pageCount} 가 기존 ${batch.pageCount} 와 다릅니다`);
    }
    if (!batch) {
      batch = { batchId, pageCount, pages: new Map() };
      this.batches.set(batchId, batch);
    }

    const prevCount = batch.pages.size;
    const wasComplete = prevCount === batch.pageCount && batch.pageCount > 0;
    let duplicate = false;
    let conflict = false;
    let outOfOrder = false;
    let accepted = false;

    if (batch.pages.has(pageIndex)) {
      duplicate = true;
      const prev = batch.pages.get(pageIndex);
      const prevIds = prev.trips.map((t) => t.tx_id).join('|');
      const nextIds = page.trips.map((t) => t.tx_id).join('|');
      if (prevIds !== nextIds) conflict = true;
    } else {
      accepted = true;
      outOfOrder = pageIndex !== prevCount;
      batch.pages.set(pageIndex, page);
      for (const trip of page.trips) {
        if (!this.tripsByTxId.has(trip.tx_id)) {
          this.tripsByTxId.set(trip.tx_id, trip);
          this.tripBatchIds.set(trip.tx_id, batchId);
        }
      }
    }

    this.activeBatchId = batchId;
    const complete = batch.pages.size === batch.pageCount && batch.pageCount > 0;
    if (complete && !wasComplete) this.completedBatches.add(batchId);

    const result = { accepted, duplicate, conflict, outOfOrder, batchId, pageIndex, complete };
    const snapshot = this.snapshot(result);
    if (typeof this.onUpdate === 'function') {
      try { this.onUpdate(snapshot, result); } catch { /* UI callback errors must not break collection */ }
    }
    return { ...result, snapshot };
  }

  snapshot(extra = null) {
    const batch = this._activeBatch();
    const receivedPages = batch ? [...batch.pages.keys()].sort((a, b) => a - b) : [];
    const missingPages = this._missingPages(batch);
    const trips = [...this.tripsByTxId.values()];
    const snap = {
      batchId: this.activeBatchId,
      totalPages: batch ? batch.pageCount : 0,
      receivedCount: receivedPages.length,
      receivedPages,
      missingPages,
      totalTrips: trips.length,
      trips,
      complete: Boolean(batch && batch.pageCount > 0 && receivedPages.length === batch.pageCount),
      batchCount: this.batches.size,
      completedBatches: [...this.completedBatches]
    };
    return extra ? { ...snap, ...extra } : snap;
  }

  reset() {
    this.batches.clear();
    this.activeBatchId = null;
    this.tripsByTxId.clear();
    this.tripBatchIds.clear();
    this.completedBatches.clear();
  }
}

/* -------------------------------------------------------------------------- */
/* BarcodeDetector 런타임 지원 확인                                              */
/* -------------------------------------------------------------------------- */
export async function isBarcodeDetectorSupported() {
  try {
    const BD = typeof globalThis !== 'undefined' ? globalThis.BarcodeDetector : undefined;
    if (typeof BD !== 'function') return false;
    if (typeof BD.getSupportedFormats === 'function') {
      const formats = await BD.getSupportedFormats();
      return Array.isArray(formats) ? formats.includes('qr_code') : false;
    }
    return true;
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* 카메라 스캐너                                                                 */
/* -------------------------------------------------------------------------- */
export class QrCameraScanner {
  constructor({
    video = null,
    onDetect = null,
    onError = null,
    intervalMs = QR_SCAN_INTERVAL_MS,
    maxSide = QR_CROP_MAX_SIDE,
    readyTimeoutMs = QR_VIDEO_READY_TIMEOUT_MS,
    stallMs = QR_VIDEO_STALL_MS,
    constraints = null,
    onStatus = null,
    storage = undefined,
    deviceIdKey = QR_CAMERA_STORAGE_KEY,
    labelKey = QR_CAMERA_LABEL_STORAGE_KEY,
    blackFrameCheckMs = QR_BLACK_FRAME_CHECK_MS,
    blackFrameSampler = null,
    enumerateDevicesFn = null
  } = {}) {
    this.video = video;
    this.onDetect = onDetect;
    this.onError = onError;
    this.onStatus = onStatus;
    this.intervalMs = intervalMs;
    this.maxSide = maxSide;
    this.readyTimeoutMs = readyTimeoutMs;
    this.stallMs = stallMs;
    this.constraints = Array.isArray(constraints) && constraints.length ? constraints : QR_CAMERA_ATTEMPTS;
    this.storage = storage === undefined ? defaultCameraStorage_() : storage;
    this.deviceIdKey = deviceIdKey;
    this.labelKey = labelKey;
    this.blackFrameCheckMs = blackFrameCheckMs;
    this.blackFrameSampler = blackFrameSampler;
    this.enumerateDevicesFn = enumerateDevicesFn;

    this.cameras = [];              // [{ deviceId, label, shortLabel, rear }] — 후면 후보 우선 정렬
    this.activeDeviceId = '';       // 지금 실제로 재생 중인 카메라 deviceId
    this.activeCameraLabel = '';
    this.pinnedDeviceId = '';       // v27: 수동 선택으로 고정한 렌즈 deviceId (자동 우회 금지)
    this._triedDeviceIds = new Set();
    this._enumerated = false;
    this._lumaCanvas = null;
    this._attemptInProgress = false; // start() 시도 루프 안인지 (트랙 ended 를 다음 후보 판단에 넘김)
    this._attemptEndedError = null;
    this._trackEndedHandlers = [];   // [{ track, handler }] — 우리가 정리할 때 ended 오탐 방지

    this.stream = null;
    this._playError = null;
    this._stalledSince = 0;
    this._stallReported = false;
    this.bufferCanvas = null;
    this.ctx = null;
    this.detector = null;
    this.detectorReady = false;
    this.timer = null;
    this.running = false;
    this._scanning = false;
    this._lastText = '';
    this._lastAt = 0;
  }

  static isSupported() {
    return typeof navigator !== 'undefined' &&
      Boolean(navigator.mediaDevices) &&
      typeof navigator.mediaDevices.getUserMedia === 'function';
  }

  get isRunning() { return this.running; }

  async start({ pinDeviceId = null } = {}) {
    if (this.running) return;
    if (!QrCameraScanner.isSupported()) {
      const err = new Error('이 브라우저에서는 카메라(getUserMedia)를 사용할 수 없습니다. HTTPS 환경인지 확인하세요.');
      err.code = 'UNSUPPORTED';
      throw err;
    }
    if (!this.video) {
      const err = new Error('video 요소를 찾을 수 없습니다.');
      err.code = 'NO_VIDEO';
      throw err;
    }
    this._detachTrackEndedHandlers_();
    this.running = true;
    this._playError = null;
    this._stalledSince = 0;
    this._stallReported = false;
    this.cameras = [];
    this.activeDeviceId = '';
    this.activeCameraLabel = '';
    this._triedDeviceIds = new Set();
    this._enumerated = false;
    this._attemptInProgress = false;
    this._attemptEndedError = null;

    // v27: 수동 선택 렌즈(pinDeviceId / selectCamera)는 그 렌즈만 시도한다 (자동 우회 금지)
    //      pin 없는 최초 자동 시작만 저장 렌즈 → 제네릭 제약 → 후면→전면 후보를 순회한다.
    const pinId = String(pinDeviceId || '').trim();
    const pinned = Boolean(pinId);
    this.pinnedDeviceId = pinned ? pinId : '';
    const queue = [];
    const genericAttempts = this.constraints.map((c) => ({ kind: 'generic', constraints: c }));
    if (pinned) {
      this._triedDeviceIds.add(pinId);
      await this._enumerateCameras_();
      if (!this.running) return;
      const cam = (this.cameras || []).find((c) => c.deviceId === pinId) || null;
      queue.push(this._deviceAttempt_(pinId, cam ? cam.label : '', cam ? cam.shortLabel : ''));
    } else {
      const savedId = this._readSavedCameraId_();
      if (savedId) queue.push(this._deviceAttempt_(savedId, this._readSavedCameraLabel_()));
      queue.push(...genericAttempts);
    }

    let attemptNo = 0;
    let lastDiagnostic = null;
    let lastFailedMeta = null;
    let attached = false;
    const markTried = (deviceId) => {
      if (!deviceId) return;
      this._triedDeviceIds.add(deviceId);
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].kind === 'device' && queue[i].deviceId === deviceId) queue.splice(i, 1);
      }
    };
    const metaFor = (deviceId, attempt) => {
      const cams = this.cameras || [];
      const cam = cams.find((c) => c.deviceId === deviceId) || null;
      const index = cams.findIndex((c) => c.deviceId === deviceId);
      const label = (cam && cam.label) || (attempt && attempt.label) || '';
      const shortLabel = (cam && cam.shortLabel) || (attempt && attempt.shortLabel) ||
        shortCameraLabel(label, index >= 0 ? index : 0);
      return { deviceId: deviceId || '', lensLabel: label, lensShortLabel: shortLabel };
    };
    const lensError = (baseErr, { code = '', deviceId = '', attempt = null, diagnostic = undefined } = {}) => {
      const meta = metaFor(deviceId, attempt);
      const err = baseErr instanceof Error ? baseErr : new Error(String(baseErr || '카메라 오류'));
      if (code && !err.code) err.code = code;
      if (!err.code) err.code = 'GUM_ERROR';
      if (meta.deviceId) err.deviceId = meta.deviceId;
      if (meta.lensLabel) err.lensLabel = meta.lensLabel;
      if (meta.lensShortLabel) err.lensShortLabel = meta.lensShortLabel;
      if (diagnostic !== undefined) err.diagnostic = diagnostic;
      err.pinned = true;
      return err;
    };

    try {
      while (this.running) {
        const attempt = queue.shift();
        if (!attempt) break;
        attemptNo++;
        if (attempt.kind === 'device') this._triedDeviceIds.add(attempt.deviceId);
        this._emitStatus({
          phase: 'requesting', attempt: attemptNo, attempts: attemptNo + queue.length,
          pinned,
          ...(attempt.deviceId ? { deviceId: attempt.deviceId } : {})
        });

        let stream;
        try {
          stream = await navigator.mediaDevices.getUserMedia(attempt.constraints);
        } catch (err) {
          if (!this.running) return;
          if (attempt.kind === 'device' && canRetryGetUserMedia_(err)) this._clearSavedCameraIf_(attempt.deviceId);
          if (pinned) throw lensError(err, { code: 'GUM_ERROR', deviceId: attempt.deviceId, attempt });
          if (canRetryGetUserMedia_(err)) {
            // 첫 실패라면 권한이 아직 없을 수 있다 — 열면 deviceId 후보가 채워지고, 아니면 빈 목록으로 남는다
            if (!this._enumerated) await this._enqueueDeviceAttempts_(queue);
            if (!this.running) return;
            if (queue.length > 0) {
              this._emitStatus({
                phase: 'retrying', attempt: attemptNo, attempts: attemptNo + queue.length,
                error: { name: (err && err.name) || '', message: (err && err.message) || '' },
                reason: 'gum-error',
                ...(attempt.deviceId ? { deviceId: attempt.deviceId } : {})
              });
              continue;
            }
          }
          throw err;
        }
        if (!this.running) {
          // start() 대기 중 stop() 이 호출된 경우 — 켜진 트랙을 즉시 정리
          stopStreamTracks(stream);
          return;
        }

        // 권한이 허용된 직후: 카메라 목록을 확보한다. 자동 시작은 남은 후보를 제네릭 제약보다 먼저 큐에 넣고,
        // 수동 고정(pinned)은 그 렌즈만 시도하므로 다른 렌즈를 큐에 넣지 않는다.
        if (!this._enumerated) {
          if (pinned) {
            await this._enumerateCameras_();
            if (!this.running) { stopStreamTracks(stream); return; }
          } else {
            await this._enqueueDeviceAttempts_(queue);
            if (!this.running) { stopStreamTracks(stream); return; }
          }
        }
        const actualDeviceId = readStreamDeviceId_(stream) || attempt.deviceId || '';
        if (attempt.kind === 'device' && actualDeviceId) markTried(actualDeviceId);

        // srcObject 대입 *전에* muted/defaultMuted/playsinline/autoplay 를 모두 세팅한다.
        // (Android Chrome WebAPK 는 순서가 어긋나면 검은 화면으로 멈춘다)
        this._attemptEndedError = null;
        this._attemptInProgress = true;
        this._bindStream(stream);
        // srcObject 직후 즉시 play() — waitForVideoReady 가 첫 줄에서 바로 호출한다.
        const diag = await waitForVideoReady(this.video, { timeoutMs: this.readyTimeoutMs });
        if (!this.running) { this.stop(); return; }
        this._playError = diag.playError || null;

        const endedEarly = this._attemptEndedError;
        if (!endedEarly && diag.ok) {
          // v19: 프레임 크기가 있어도 완전히 검은 렌즈(삼성 깨진 광각 등)는 죽은 렌즈로 본다
          const black = await this._isVideoBlack_(this.video);
          if (!this.running) { this.stop(); return; }
          const endedAfterBlack = this._attemptEndedError;
          if (!endedAfterBlack && !black) {
            this._attemptInProgress = false;
            this._activateCamera_(stream, attempt);
            attached = true;
            break;
          }
          if (endedAfterBlack || this._attemptEndedError) {
            this._attemptInProgress = false;
            const endedErr = this._attemptEndedError;
            const meta = metaFor(actualDeviceId, attempt);
            if (actualDeviceId) this._clearSavedCameraIf_(actualDeviceId);
            lastDiagnostic = { ...describeVideoState(this.video, this._playError), blackFrame: false };
            this._unbindStream();
            if (pinned) throw lensError(endedErr, { code: 'TRACK_ENDED', deviceId: actualDeviceId, attempt });
            lastFailedMeta = meta;
            this._emitStatus({
              phase: 'retrying', attempt: attemptNo, attempts: attemptNo + queue.length,
              diagnostic: lastDiagnostic, reason: 'track-ended',
              ...(meta.deviceId ? { deviceId: meta.deviceId, lensLabel: meta.lensLabel, lensShortLabel: meta.lensShortLabel } : {})
            });
            continue;
          }
          // black === true
          this._attemptInProgress = false;
          markTried(actualDeviceId);
          const meta = metaFor(actualDeviceId, attempt);
          lastDiagnostic = { ...describeVideoState(this.video, this._playError), blackFrame: true };
          lastFailedMeta = meta;
          if (actualDeviceId) this._clearSavedCameraIf_(actualDeviceId);
          this._unbindStream();
          if (pinned) {
            throw lensError(
              Object.assign(new Error('선택한 렌즈가 검은 화면만 보냅니다.'), { code: 'LENS_BLACK_FRAME' }),
              { code: 'LENS_BLACK_FRAME', deviceId: actualDeviceId, attempt, diagnostic: lastDiagnostic }
            );
          }
          this._emitStatus({
            phase: 'retrying', attempt: attemptNo, attempts: attemptNo + queue.length,
            diagnostic: lastDiagnostic, reason: 'black-frame',
            ...(meta.deviceId ? { deviceId: meta.deviceId, lensLabel: meta.lensLabel, lensShortLabel: meta.lensShortLabel } : {})
          });
          continue;
        }

        // 트랙이 스스로 종료됐거나(endedEarly) 스트림은 열렸는데 프레임이 0×0/일시정지면 정리하고
        // 자동 시작은 다음 후보(단순 제약·다른 렌즈)로, 수동 고정은 그 자리에서 오류로 알린다.
        this._attemptInProgress = false;
        markTried(actualDeviceId);
        const meta = metaFor(actualDeviceId, attempt);
        lastFailedMeta = meta;
        if (actualDeviceId) this._clearSavedCameraIf_(actualDeviceId);
        if (endedEarly) {
          lastDiagnostic = { ...describeVideoState(this.video, this._playError), blackFrame: false };
          this._unbindStream();
          if (pinned) throw lensError(endedEarly, { code: 'TRACK_ENDED', deviceId: actualDeviceId, attempt });
          this._emitStatus({
            phase: 'retrying', attempt: attemptNo, attempts: attemptNo + queue.length,
            diagnostic: lastDiagnostic, reason: 'track-ended',
            ...(meta.deviceId ? { deviceId: meta.deviceId, lensLabel: meta.lensLabel, lensShortLabel: meta.lensShortLabel } : {})
          });
          continue;
        }
        lastDiagnostic = diag;
        this._unbindStream();
        if (pinned) {
          throw lensError(
            new Error(`카메라 영상이 들어오지 않습니다 (${formatVideoDiagnostic(diag)})`),
            { code: 'VIDEO_NO_FRAMES', deviceId: actualDeviceId, attempt, diagnostic: diag }
          );
        }
        this._emitStatus({
          phase: 'retrying', attempt: attemptNo, attempts: attemptNo + queue.length,
          diagnostic: diag, reason: 'no-frames',
          ...(meta.deviceId ? { deviceId: meta.deviceId, lensLabel: meta.lensLabel, lensShortLabel: meta.lensShortLabel } : {})
        });
      }
      this._attemptInProgress = false;
      if (!this.running) { this.stop(); return; }
      if (!attached) {
        const diag = lastDiagnostic || describeVideoState(this.video, this._playError);
        const err = Object.assign(
          new Error(`카메라 영상이 들어오지 않습니다 (${formatVideoDiagnostic(diag)})${diag && diag.blackFrame ? ' · 검은 화면' : ''}`),
          { code: 'VIDEO_NO_FRAMES', diagnostic: diag }
        );
        if (lastFailedMeta) {
          if (lastFailedMeta.deviceId) err.deviceId = lastFailedMeta.deviceId;
          if (lastFailedMeta.lensLabel) err.lensLabel = lastFailedMeta.lensLabel;
          if (lastFailedMeta.lensShortLabel) err.lensShortLabel = lastFailedMeta.lensShortLabel;
        }
        this._emitStatus({ phase: 'failed', diagnostic: diag });
        this.stop();
        throw err;
      }

      if (typeof document !== 'undefined') {
        this.bufferCanvas = document.createElement('canvas');
        this.ctx = this.bufferCanvas.getContext('2d', { willReadFrequently: true });
      }
      await this._initDetector();
      if (!this.running) return;
      this._emitStatus({ phase: 'playing', ...this.getCameraStatus() });
      this._schedule();
    } catch (err) {
      this._attemptInProgress = false;
      this._detachTrackEndedHandlers_();
      this.stop();
      throw err;
    }
  }

  /* ------------------------------------------------------------------------ */
  /* v19: 렌즈 저장·열거·전환                                                       */
  /* ------------------------------------------------------------------------ */
  _readSavedCameraId_() {
    try { return (this.storage && this.storage.getItem(this.deviceIdKey)) || ''; } catch { return ''; }
  }

  _readSavedCameraLabel_() {
    try { return (this.storage && this.storage.getItem(this.labelKey)) || ''; } catch { return ''; }
  }

  _saveWorkingCamera_(deviceId, label) {
    try {
      if (this.storage && deviceId) this.storage.setItem(this.deviceIdKey, String(deviceId));
      if (this.storage && label) this.storage.setItem(this.labelKey, String(label));
    } catch { /* 저장소 불가(사생활 보호 모드 등)는 무시 */ }
  }

  /** v27: 죽은 렌즈(검은 화면·무프레임·트랙 종료·시작 실패)의 저장값을 지운다. */
  _clearSavedCamera_() {
    try { if (this.storage && typeof this.storage.removeItem === 'function') this.storage.removeItem(this.deviceIdKey); } catch { /* noop */ }
    try { if (this.storage && typeof this.storage.removeItem === 'function') this.storage.removeItem(this.labelKey); } catch { /* noop */ }
  }

  _clearSavedCameraIf_(deviceId) {
    if (!deviceId) return;
    if (this._readSavedCameraId_() === String(deviceId)) this._clearSavedCamera_();
  }

  _deviceAttempt_(deviceId, label = '', shortLabel = '') {
    return {
      kind: 'device',
      deviceId,
      label: label || '',
      shortLabel: shortLabel || '',
      constraints: deviceCameraConstraints(deviceId)
    };
  }

  /** 지금까지 확인된 videoinput 카메라 목록(후면 후보 우선). */
  getCameras() {
    return (this.cameras || []).map((c, i) => ({
      index: i, deviceId: c.deviceId, label: c.label, shortLabel: c.shortLabel, rear: c.rear
    }));
  }

  /** 상태줄 표시용: 현재 렌즈 deviceId·라벨·인덱스·전체 개수 */
  getCameraStatus() {
    const cameras = this.getCameras();
    const idx = cameras.findIndex((c) => c.deviceId === this.activeDeviceId);
    const cam = idx >= 0 ? cameras[idx] : null;
    const label = this.activeCameraLabel || (cam ? cam.label : '');
    return {
      deviceId: this.activeDeviceId || '',
      label,
      shortLabel: cam ? cam.shortLabel : shortCameraLabel(label, idx >= 0 ? idx : 0),
      cameraIndex: idx,
      cameraCount: cameras.length,
      cameras
    };
  }

  /** enumerateDevices() 를 다시 읽어 카메라 목록을 갱신한다. */
  async refreshCameras() {
    await this._enumerateCameras_();
    return this.getCameras();
  }

  /** 다음 videoinput 카메라로 순환 전환한다(수동 선택 — 그 렌즈만 시도, 실패 시 자동 우회 없음, 성공 시 localStorage 저장). */
  async switchCamera() {
    const before = this.activeDeviceId;
    const cams = (this.cameras && this.cameras.length) ? this.cameras : await this._enumerateCameras_();
    if (!cams.length) return null;
    const idx = cams.findIndex((c) => c.deviceId === before);
    const next = cams[(idx + 1) % cams.length];
    return this.selectCamera(next.deviceId);
  }

  /**
   * v27: 지정한 deviceId 렌즈(수동 선택)로 스캐너를 다시 시작한다.
   * 그 렌즈만 시도하고, 검은 화면·무프레임·트랙 종료·getUserMedia 실패 시 다른 렌즈로 자동 우회하지 않고
   * 렌즈 라벨·code/name/message·diagnostic 이 담긴 오류를 던진다.
   */
  async selectCamera(deviceId) {
    if (!deviceId) return null;
    this.stop();
    await this.start({ pinDeviceId: String(deviceId) });
    return this.getCameraStatus();
  }

  async _enumerateCameras_() {
    let inputs = [];
    try {
      const fn = this.enumerateDevicesFn ||
        (typeof navigator !== 'undefined' && navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function'
          ? () => navigator.mediaDevices.enumerateDevices()
          : null);
      if (fn) {
        const all = await fn();
        inputs = (Array.isArray(all) ? all : []).filter((d) => d && d.kind === 'videoinput');
      }
    } catch { inputs = []; }
    const next = orderCameraCandidates(inputs);
    const sig = (list) => (list || []).map((c) => `${c.deviceId}|${c.label}`).join('\n');
    const changed = sig(next) !== sig(this.cameras);
    this.cameras = next;
    this._enumerated = next.length > 0;
    if (changed) {
      this._emitStatus({ phase: 'cameras', cameras: this.getCameras(), activeDeviceId: this.activeDeviceId });
    }
    return next;
  }

  async _enqueueDeviceAttempts_(queue) {
    await this._enumerateCameras_();
    const queued = new Set(queue.filter((a) => a.kind === 'device').map((a) => a.deviceId));
    const extra = [];
    for (const c of this.cameras) {
      if (!c.deviceId || this._triedDeviceIds.has(c.deviceId) || queued.has(c.deviceId)) continue;
      queued.add(c.deviceId);
      extra.push(this._deviceAttempt_(c.deviceId, c.label, c.shortLabel));
    }
    if (extra.length) queue.unshift(...extra);
    return extra.length;
  }

  async _isVideoBlack_(video) {
    if (!video) return false;
    let sampler = this.blackFrameSampler;
    if (!sampler) {
      if (typeof document === 'undefined' || typeof document.createElement !== 'function') return false;
      try {
        if (!this._lumaCanvas) this._lumaCanvas = document.createElement('canvas');
      } catch { return false; }
      sampler = (v) => sampleVideoLuma(v, { size: QR_LUMA_SAMPLE_SIZE, canvas: this._lumaCanvas });
    }
    try { return await isBlackFrame(video, { delayMs: this.blackFrameCheckMs, sampler }); }
    catch { return false; }
  }

  _activateCamera_(stream, attempt) {
    let deviceId = attempt.deviceId || '';
    const trackId = readStreamDeviceId_(stream);
    if (trackId) deviceId = trackId;
    const cam = (this.cameras || []).find((c) => c.deviceId === deviceId) || null;
    this.activeDeviceId = deviceId;
    this.activeCameraLabel = (cam && cam.label) || attempt.label || '';
    // 실제로 밝은 프레임이 나온 렌즈만 저장한다
    if (deviceId) this._saveWorkingCamera_(deviceId, this.activeCameraLabel);
  }

  _emitStatus(info) {
    if (typeof this.onStatus !== 'function') return;
    try { this.onStatus(info); } catch { /* UI 콜백 오류가 스캐너를 멈추지 않게 */ }
  }

  /** srcObject 대입 전에 <video> 를 준비하고 스트림을 연결한다. */
  _bindStream(stream) {
    this.stream = stream;
    prepareVideoElement(this.video);
    this.video.srcObject = stream;
    this._attachTrackEndedHandlers_(stream);
  }

  /** v27: 트랙 ended 리스너를 붙인다. 우리가 stop()/언바인드할 때는 반드시 먼저 떼어낸다. */
  _attachTrackEndedHandlers_(stream) {
    this._detachTrackEndedHandlers_();
    let tracks = [];
    try { tracks = stream && typeof stream.getTracks === 'function' ? stream.getTracks() : []; } catch { tracks = []; }
    for (const track of Array.isArray(tracks) ? tracks : []) {
      const handler = () => this._handleTrackEnded_(stream, track);
      try { track?.addEventListener?.('ended', handler); } catch { /* noop */ }
      this._trackEndedHandlers.push({ track, handler });
    }
  }

  _detachTrackEndedHandlers_() {
    const list = this._trackEndedHandlers || [];
    for (const entry of list) {
      try { entry.track?.removeEventListener?.('ended', entry.handler); } catch { /* noop */ }
    }
    this._trackEndedHandlers = [];
  }

  /**
   * v27: 카메라 트랙이 스스로 종료(하드웨어·OS 회수 등)됐을 때.
   * start() 시도 루프 안이면 기록만 해 두고 루프가 수동 고정=오류 / 자동=다음 후보로 판단한다.
   * 재생 중이면 죽은 렌즈의 저장값을 지우고 스캔을 멈춘 뒤 onError(TRACK_ENDED)로 알린다.
   */
  _handleTrackEnded_(stream, track) {
    if (this.stream !== stream || !this.running) return;
    const status = this.getCameraStatus();
    const deviceId = status.deviceId || readStreamDeviceId_(stream) || '';
    const cam = (this.cameras || []).find((c) => c.deviceId === deviceId) || null;
    const label = status.label || (cam && cam.label) || '';
    const shortLabel = status.shortLabel || (cam && cam.shortLabel) || shortCameraLabel(label, 0);
    const err = Object.assign(new Error('카메라 스트림이 종료되었습니다.'), {
      code: 'TRACK_ENDED',
      deviceId,
      lensLabel: label,
      lensShortLabel: shortLabel,
      pinned: Boolean(this.pinnedDeviceId)
    });
    if (this._attemptInProgress) {
      this._attemptEndedError = err;
      return;
    }
    this._clearSavedCameraIf_(deviceId);
    this.stop();
    this._emitError(err);
  }

  /** 실패한 시도의 스트림을 정리한다 (다음 제약으로 폴백하기 전). 우리가 멈추는 것은 ended 오류로 보지 않는다. */
  _unbindStream() {
    const stream = this.stream;
    this._detachTrackEndedHandlers_();
    this.stream = null;
    if (stream) stopStreamTracks(stream);
    if (this.video) {
      try { this.video.pause?.(); } catch { /* noop */ }
      try { this.video.srcObject = null; } catch { /* noop */ }
    }
  }

  async _initDetector() {
    this.detector = null;
    this.detectorReady = false;
    try {
      const BD = typeof globalThis !== 'undefined' ? globalThis.BarcodeDetector : undefined;
      if (typeof BD !== 'function') return;
      if (typeof BD.getSupportedFormats === 'function') {
        const formats = await BD.getSupportedFormats();
        if (!Array.isArray(formats) || !formats.includes('qr_code')) return;
      }
      this.detector = new BD({ formats: ['qr_code'] });
      this.detectorReady = true;
    } catch {
      this.detector = null;
      this.detectorReady = false; // jsQR 폴백
    }
  }

  _schedule() {
    if (!this.running) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      if (!this.running) return;
      this._checkVideoHealth_();
      if (!this.running) return;
      try { await this.scanOnce(); } catch { /* 프레임 단위 오류는 무시하고 다음 프레임 계속 */ }
      if (this.running) this._schedule();
    }, this.intervalMs);
  }

  /** 실행 중 카메라 영상이 멈추면(프레임 0×0·일시정지) 조용한 검은 화면 대신 오류를 알린다. */
  _checkVideoHealth_() {
    const v = this.video;
    const healthy = Boolean(v && v.videoWidth > 0 && v.videoHeight > 0 && !v.paused);
    if (healthy) {
      if (this._stalledSince) {
        this._stalledSince = 0;
        this._stallReported = false;
        this._emitStatus({ phase: 'recovered' });
      }
      return;
    }
    const now = Date.now();
    if (!this._stalledSince) this._stalledSince = now;
    if (this._stallReported || now - this._stalledSince < this.stallMs) return;
    this._stallReported = true;
    const diag = describeVideoState(v, this._playError);
    this._emitStatus({ phase: 'stalled', diagnostic: diag });
    this._emitError(Object.assign(
      new Error(`카메라 영상이 멈췄습니다 (${formatVideoDiagnostic(diag)})`),
      { code: 'VIDEO_STALLED', diagnostic: diag }
    ));
  }

  _grabCanvas() {
    const v = this.video;
    const vw = v?.videoWidth || 0;
    const vh = v?.videoHeight || 0;
    if (!vw || !vh || !this.bufferCanvas || !this.ctx) return null;
    const side = Math.min(vw, vh); // 중앙 정사각형 크롭
    const sx = Math.floor((vw - side) / 2);
    const sy = Math.floor((vh - side) / 2);
    const outSide = Math.min(side, this.maxSide); // 최대 1024px 스케일링
    const c = this.bufferCanvas;
    if (c.width !== outSide || c.height !== outSide) {
      c.width = outSide;
      c.height = outSide;
    }
    this.ctx.imageSmoothingEnabled = true;
    this.ctx.drawImage(v, sx, sy, side, side, 0, 0, outSide, outSide);
    return { canvas: c, width: outSide, height: outSide };
  }

  /** 한 프레임 스캔 (테스트/직접 호출용으로 공개) */
  async scanOnce() {
    if (this._scanning) return null;
    this._scanning = true;
    try {
      const grab = this._grabCanvas();
      if (!grab) return null;
      let text = null;

      if (this.detectorReady && this.detector) {
        try {
          const results = await this.detector.detect(grab.canvas);
          if (Array.isArray(results)) {
            const hit = results.find((r) => (!r.format || r.format === 'qr_code') && r.rawValue);
            if (hit) text = String(hit.rawValue);
          }
        } catch {
          // BarcodeDetector 가 런타임에 실패하면 jsQR 로 폴백
          this.detectorReady = false;
          this.detector = null;
        }
      }

      if (!text) {
        const image = this.ctx.getImageData(0, 0, grab.width, grab.height);
        const result = jsQR(image.data, grab.width, grab.height, { inversionAttempts: 'attemptBoth' });
        if (result && result.data) text = result.data;
      }

      if (text) this._emitDetect(text);
      return text;
    } finally {
      this._scanning = false;
    }
  }

  _emitDetect(text) {
    const now = Date.now();
    if (text === this._lastText && now - this._lastAt < QR_DUP_EMIT_THROTTLE_MS) return;
    this._lastText = text;
    this._lastAt = now;
    if (typeof this.onDetect === 'function') {
      try { this.onDetect(text); } catch (err) { this._emitError(err); }
    }
  }

  _emitError(err) {
    if (typeof this.onError === 'function') {
      try { this.onError(err); } catch { /* noop */ }
    }
  }

  /** 카메라·타이머·오프스크린 canvas 를 모두 정리한다. 여러 번 호출해도 안전. */
  stop() {
    this._detachTrackEndedHandlers_();
    this.running = false;
    this.pinnedDeviceId = '';
    this._attemptInProgress = false;
    this._attemptEndedError = null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.stream) {
      stopStreamTracks(this.stream);
      this.stream = null;
    }
    if (this.video) {
      try { this.video.pause?.(); } catch { /* noop */ }
      try { this.video.srcObject = null; } catch { /* noop */ }
    }
    if (this.bufferCanvas) {
      try { this.bufferCanvas.width = 0; this.bufferCanvas.height = 0; } catch { /* noop */ }
    }
    if (this._lumaCanvas) {
      try { this._lumaCanvas.width = 0; this._lumaCanvas.height = 0; } catch { /* noop */ }
    }
    this._lumaCanvas = null;
    this.bufferCanvas = null;
    this.ctx = null;
    this.detector = null;
    this.detectorReady = false;
    this._playError = null;
    this._stalledSince = 0;
    this._stallReported = false;
    this._scanning = false;
    this._lastText = '';
    this._lastAt = 0;
    this._enumerated = false;
    this.activeDeviceId = '';
    this.activeCameraLabel = '';
  }
}

export function createQrScanner(options = {}) {
  return new QrCameraScanner(options);
}

/* -------------------------------------------------------------------------- */
/* 사진첩(갤러리) 이미지 QR 해독                                                 */
/* -------------------------------------------------------------------------- */
export const QR_GALLERY_MAX_SIDE = 1600;
export const QR_GALLERY_MAX_SIDES = Object.freeze([1600, 1024, 640]);
export const QR_GALLERY_CROP_RATIOS = Object.freeze([0.6, 0.3]);

/**
 * 한 장의 RGBA ImageData 에서 jsQR 로 QR 텍스트를 읽는다. (순수 함수 — Node.js 단위 테스트용)
 * 카메라 스캐너와 같은 옵션(inversionAttempts: 'attemptBoth')을 쓴다.
 */
export function decodeQrFromImageData(imageData) {
  if (!imageData || !imageData.data || !imageData.width || !imageData.height) return null;
  const data = imageData.data instanceof Uint8ClampedArray ? imageData.data : new Uint8ClampedArray(imageData.data);
  const res = jsQR(data, imageData.width, imageData.height, { inversionAttempts: 'attemptBoth' });
  return res && res.data ? String(res.data) : null;
}

/**
 * 사진 해독 시도 목록을 계산한다.
 *  - 전체 이미지: 긴 변을 maxSides(1600 → 1024 → 640)로 줄여 시도 (작은 이미지는 축소하지 않음)
 *  - 중앙 정사각 크롭: QR 이 화면 가운데 작게 찍힌 사진을 위해 짧은 변의 60% → 30%를 잘라 최대 1024px 까지 확대
 * @returns {Array<{sx:number, sy:number, sw:number, sh:number, tw:number, th:number}>}
 */
export function buildQrGalleryAttempts(width, height, { maxSides = QR_GALLERY_MAX_SIDES, cropRatios = QR_GALLERY_CROP_RATIOS } = {}) {
  const attempts = [];
  const seen = new Set();
  const push = (sx, sy, sw, sh, maxSide, allowUpscale) => {
    if (!(sw > 0) || !(sh > 0)) return;
    const fit = maxSide / Math.max(sw, sh);
    const f = allowUpscale ? Math.min(2, fit) : Math.min(1, fit);
    const tw = Math.max(1, Math.round(sw * f));
    const th = Math.max(1, Math.round(sh * f));
    if (tw < 32 || th < 32) return;
    const key = `${sx},${sy},${sw},${sh},${tw},${th}`;
    if (seen.has(key)) return;
    seen.add(key);
    attempts.push({ sx, sy, sw, sh, tw, th });
  };
  for (const maxSide of maxSides) push(0, 0, width, height, maxSide, false);
  for (const ratio of cropRatios) {
    const side = Math.round(Math.min(width, height) * ratio);
    if (side < 64) continue;
    const sx = Math.floor((width - side) / 2);
    const sy = Math.floor((height - side) / 2);
    push(sx, sy, side, side, 1024, true);
  }
  return attempts;
}

/** BarcodeDetector 가 있으면 네이티브 감지를 먼저 시도한다 (실패·미지원은 null). */
async function detectQrWithBarcodeDetector_(source) {
  try {
    const BD = typeof globalThis !== 'undefined' ? globalThis.BarcodeDetector : undefined;
    if (typeof BD !== 'function') return null;
    if (typeof BD.getSupportedFormats === 'function') {
      const formats = await BD.getSupportedFormats();
      if (!Array.isArray(formats) || !formats.includes('qr_code')) return null;
    }
    const detector = new BD({ formats: ['qr_code'] });
    const results = await detector.detect(source);
    const hit = Array.isArray(results) ? results.find((r) => (!r.format || r.format === 'qr_code') && r.rawValue) : null;
    return hit ? String(hit.rawValue) : null;
  } catch {
    return null;
  }
}

/** 파일(Blob)을 canvas drawImage 가능한 소스로 연다 — EXIF 회전을 반영한다. */
async function openImageSource_(file) {
  if (typeof createImageBitmap === 'function' && typeof Blob !== 'undefined' && file instanceof Blob) {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return { source: bmp, width: bmp.width, height: bmp.height, close() { try { bmp.close?.(); } catch { /* noop */ } } };
    } catch { /* 다음 방법 시도 */ }
    try {
      const bmp = await createImageBitmap(file);
      return { source: bmp, width: bmp.width, height: bmp.height, close() { try { bmp.close?.(); } catch { /* noop */ } } };
    } catch { /* <img> 폴백 */ }
  }
  if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw Object.assign(new Error('이 브라우저에서는 이미지를 열 수 없습니다.'), { code: 'IMAGE_DECODE_FAILED' });
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise((resolve, reject) => {
      img.onload = () => resolve(true);
      img.onerror = () => reject(Object.assign(new Error('이미지를 열 수 없습니다.'), { code: 'IMAGE_DECODE_FAILED' }));
      img.src = url;
    });
    const width = img.naturalWidth || img.width || 0;
    const height = img.naturalHeight || img.height || 0;
    return { source: img, width, height, close() { try { URL.revokeObjectURL(url); } catch { /* noop */ } } };
  } catch (err) {
    try { URL.revokeObjectURL(url); } catch { /* noop */ }
    throw err;
  }
}

/**
 * 사진첩에서 고른 이미지 파일에서 QR 텍스트를 읽는다.
 * BarcodeDetector(있으면) → jsQR 다중 시도(전체 축소 3단계 + 중앙 크롭 2단계, inversionAttempts 'attemptBoth').
 * @returns {Promise<null | { text: string, width: number, height: number, via: string, attempt?: object }>}
 */
export async function decodeQrFromImageFile(file, {
  maxSides = QR_GALLERY_MAX_SIDES,
  cropRatios = QR_GALLERY_CROP_RATIOS,
  document: doc = (typeof document !== 'undefined' ? document : null),
  useBarcodeDetector = true
} = {}) {
  if (!file) return null;
  const loaded = await openImageSource_(file);
  try {
    const { source, width, height } = loaded;
    if (!width || !height) {
      throw Object.assign(new Error('이미지 크기를 읽을 수 없습니다.'), { code: 'IMAGE_DECODE_FAILED' });
    }

    if (useBarcodeDetector) {
      const nativeText = await detectQrWithBarcodeDetector_(source);
      if (nativeText) return { text: nativeText, width, height, via: 'barcode-detector' };
    }

    if (!doc || typeof doc.createElement !== 'function') {
      throw Object.assign(new Error('이 브라우저에서는 이미지 해독(canvas)을 사용할 수 없습니다.'), { code: 'NO_CANVAS' });
    }
    const canvas = doc.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw Object.assign(new Error('이미지 해독 canvas 를 만들 수 없습니다.'), { code: 'NO_CANVAS' });

    const attempts = buildQrGalleryAttempts(width, height, { maxSides, cropRatios });
    try {
      for (const attempt of attempts) {
        canvas.width = attempt.tw;
        canvas.height = attempt.th;
        ctx.imageSmoothingEnabled = true;
        if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(source, attempt.sx, attempt.sy, attempt.sw, attempt.sh, 0, 0, attempt.tw, attempt.th);
        const image = ctx.getImageData(0, 0, attempt.tw, attempt.th);
        const text = decodeQrFromImageData(image);
        if (text) return { text, width, height, via: 'jsqr', attempt };
      }
    } finally {
      try { canvas.width = 0; canvas.height = 0; } catch { /* noop */ }
    }
    return null;
  } finally {
    loaded.close();
  }
}

function stopStreamTracks(stream) {
  try {
    for (const track of stream.getTracks()) {
      try { track.stop(); } catch { /* noop */ }
    }
  } catch { /* noop */ }
}

function canRetryGetUserMedia_(err) {
  const name = err && err.name;
  return name === 'OverconstrainedError' ||
    name === 'ConstraintNotSatisfiedError' ||
    name === 'NotFoundError' ||
    name === 'DevicesNotFoundError' ||
    name === 'TypeError' ||
    name === 'AbortError' ||
    name === 'NotReadableError';
}

/** srcObject 대입 전에 <video> 를 무음·인라인·자동재생으로 준비한다. */
export function prepareVideoElement(video) {
  if (!video) return;
  try { video.muted = true; } catch { /* noop */ }
  try { video.defaultMuted = true; } catch { /* noop */ }
  try { video.playsInline = true; } catch { /* noop */ }
  try { video.autoplay = true; } catch { /* noop */ }
  for (const attr of ['playsinline', 'webkit-playsinline', 'muted', 'autoplay']) {
    try { video.setAttribute?.(attr, ''); } catch { /* noop */ }
  }
}

/** 영상 프레임이 실제로 들어오고 재생 중인지 판정한다. */
export function isVideoPlayable(video) {
  return Boolean(
    video &&
    (video.readyState === undefined || video.readyState >= 2) &&
    video.videoWidth > 0 &&
    video.videoHeight > 0 &&
    !video.paused
  );
}

function getVideoTrack_(video) {
  try {
    const tracks = video && video.srcObject && typeof video.srcObject.getVideoTracks === 'function'
      ? video.srcObject.getVideoTracks()
      : null;
    return Array.isArray(tracks) && tracks.length ? tracks[0] : null;
  } catch { return null; }
}

/** 검은 화면 진단에 필요한 실제 상태 값(readyState·크기·paused·track.readyState·play 오류 이름). */
export function describeVideoState(video, playError = null, attempt = null) {
  const track = getVideoTrack_(video);
  const diag = {
    readyState: video && typeof video.readyState === 'number' ? video.readyState : 0,
    videoWidth: (video && Number(video.videoWidth)) || 0,
    videoHeight: (video && Number(video.videoHeight)) || 0,
    paused: video ? Boolean(video.paused) : true,
    trackReadyState: track ? (track.readyState || 'unknown') : 'none',
    errName: playError && playError.name ? String(playError.name) : '',
    errMessage: playError && playError.message ? String(playError.message) : ''
  };
  if (attempt !== null && attempt !== undefined) diag.attempt = attempt;
  return diag;
}

/** 사람이 읽는 진단 문자열: `0×0, readyState=0, paused=true, track.readyState=live` (+ `, err=이름`). */
export function formatVideoDiagnostic(diag = {}) {
  const d = diag || {};
  const parts = [
    `${d.videoWidth || 0}×${d.videoHeight || 0}`,
    `readyState=${d.readyState === undefined ? 0 : d.readyState}`,
    `paused=${Boolean(d.paused)}`,
    `track.readyState=${d.trackReadyState || 'none'}`
  ];
  if (d.errName) parts.push(`err=${d.errName}`);
  return parts.join(', ');
}

const VIDEO_READY_EVENTS = ['loadedmetadata', 'loadeddata', 'canplay', 'playing', 'resize'];

/**
 * srcObject 대입 직후 호출 — 즉시 play() 를 시작하고, loadedmetadata/canplay 마다 play() 를 재시도하며
 * videoWidth>0 && videoHeight>0 && !paused 가 될 때까지 최대 timeoutMs(기본 2500ms) 기다린다.
 * play() 거부는 삼키지 않고 진단(errName)에 남긴다.
 * @returns {Promise<{ok:boolean, readyState:number, videoWidth:number, videoHeight:number, paused:boolean,
 *                    trackReadyState:string, errName:string, errMessage:string, playError:Error|null}>}
 */
export function waitForVideoReady(video, { timeoutMs = QR_VIDEO_READY_TIMEOUT_MS } = {}) {
  if (!video) {
    return Promise.resolve({ ok: false, ...describeVideoState(null), playError: null });
  }
  let playError = null;
  const tryPlay = () => {
    if (typeof video.play !== 'function') return;
    try {
      const p = video.play();
      if (p && typeof p.then === 'function') {
        p.catch((err) => { if (!playError) playError = err || new Error('play() rejected'); });
      }
    } catch (err) {
      if (!playError) playError = err || new Error('play() threw');
    }
  };
  // 즉시 재생 시작 — Android WebAPK 에서는 loadedmetadata/canplay 를 기다리면 영원히 검은 화면으로 남는다.
  tryPlay();
  const snapshot = (ok) => ({ ok, ...describeVideoState(video, playError), playError });
  if (isVideoPlayable(video)) return Promise.resolve(snapshot(true));

  return new Promise((resolve) => {
    let done = false;
    let poll = null;
    let timer = null;
    const cleanup = () => {
      if (poll) { clearInterval(poll); poll = null; }
      if (timer) { clearTimeout(timer); timer = null; }
      for (const ev of VIDEO_READY_EVENTS) {
        try { video.removeEventListener?.(ev, onEvent); } catch { /* noop */ }
      }
    };
    const finish = (ok) => {
      if (done) return;
      done = true;
      cleanup();
      resolve(snapshot(ok));
    };
    const onEvent = () => {
      tryPlay(); // 메타데이터/재생 가능 시점에 play() 한 번 더 재시도
      if (isVideoPlayable(video)) finish(true);
    };
    for (const ev of VIDEO_READY_EVENTS) {
      try { video.addEventListener?.(ev, onEvent); } catch { /* noop */ }
    }
    poll = setInterval(() => { if (isVideoPlayable(video)) finish(true); }, 100);
    timer = setTimeout(() => finish(isVideoPlayable(video)), Math.max(0, timeoutMs));
  });
}
