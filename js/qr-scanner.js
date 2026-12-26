/**
 * F11QR v1 스캐너 — 후면 카메라 스트림 제어 + QR 디코딩(BarcodeDetector 우선 → 로컬 jsQR 폴백)
 * + 다중 페이지 수집기(QrTripCollector).
 *
 * - 카메라: getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } })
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
    onStatus = null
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

  async start() {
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
    this.running = true;
    this._playError = null;
    this._stalledSince = 0;
    this._stallReported = false;
    const attempts = this.constraints;
    let lastDiagnostic = null;
    let attached = false;
    try {
      for (let i = 0; i < attempts.length; i++) {
        this._emitStatus({ phase: 'requesting', attempt: i + 1, attempts: attempts.length });
        let stream;
        try {
          stream = await navigator.mediaDevices.getUserMedia(attempts[i]);
        } catch (err) {
          if (!this.running) return;
          if (i < attempts.length - 1 && canRetryGetUserMedia_(err)) {
            this._emitStatus({
              phase: 'retrying', attempt: i + 1, attempts: attempts.length,
              error: { name: (err && err.name) || '', message: (err && err.message) || '' }
            });
            continue;
          }
          throw err;
        }
        if (!this.running) {
          // start() 대기 중 stop() 이 호출된 경우 — 켜진 트랙을 즉시 정리
          stopStreamTracks(stream);
          return;
        }

        // srcObject 대입 *전에* muted/defaultMuted/playsinline/autoplay 를 모두 세팅한다.
        // (Android Chrome WebAPK 는 순서가 어긋나면 검은 화면으로 멈춘다)
        this._bindStream(stream);
        // srcObject 직후 즉시 play() — waitForVideoReady 가 첫 줄에서 바로 호출한다.
        const diag = await waitForVideoReady(this.video, { timeoutMs: this.readyTimeoutMs });
        if (!this.running) { this.stop(); return; }
        this._playError = diag.playError || null;
        if (diag.ok) { lastDiagnostic = null; attached = true; break; }

        // 스트림은 열렸는데 프레임이 0×0/일시정지면 이 스트림을 정리하고 더 단순한 제약으로 폴백
        lastDiagnostic = diag;
        this._emitStatus({ phase: 'retrying', attempt: i + 1, attempts: attempts.length, diagnostic: diag });
        this._unbindStream();
      }
      if (!this.running) { this.stop(); return; }
      if (!attached) {
        const diag = lastDiagnostic || describeVideoState(this.video, this._playError);
        const err = Object.assign(
          new Error(`카메라 영상이 들어오지 않습니다 (${formatVideoDiagnostic(diag)})`),
          { code: 'VIDEO_NO_FRAMES', diagnostic: diag }
        );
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
      this._emitStatus({ phase: 'playing' });
      this._schedule();
    } catch (err) {
      this.stop();
      throw err;
    }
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
    for (const track of stream.getTracks()) {
      track.addEventListener?.('ended', () => {
        if (this.stream === stream && this.running) {
          this.stop();
          this._emitError(Object.assign(new Error('카메라 스트림이 종료되었습니다.'), { code: 'TRACK_ENDED' }));
        }
      });
    }
  }

  /** 실패한 시도의 스트림을 정리한다 (다음 제약으로 폴백하기 전). */
  _unbindStream() {
    const stream = this.stream;
    if (stream) { stopStreamTracks(stream); this.stream = null; }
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
    this.running = false;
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
