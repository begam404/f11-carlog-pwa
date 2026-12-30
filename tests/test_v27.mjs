/**
 * F11 차계부 v27 단위 테스트 — QR 렌즈 수동 고정 · TRACK_ENDED UI 복구 · 에러 상세 병기 · 드롭다운 정합성
 *
 * 실행: `node --test tests/test_v27.mjs` (또는 `npm test`)
 *  A. 버전 범프 v27 일관성(sw.js·index.html·js/app.js·package.json·README) · 무관 영역 계약 유지
 *  B. 수동 선택 렌즈 고정 — 검은 화면·무프레임·getUserMedia 실패·트랙 종료 시 다른 렌즈로 자동 점프 0회
 *     + 자동 시작은 죽은 저장 렌즈를 지우고 후면→전면 후보 순회 · 우리가 정리할 때 ended 오탐 0회
 *  C. qrCamErrorMessage_ — code/name/message/시도한 렌즈 라벨 상세 병기
 *  D. handleQrCamError_ — TRACK_ENDED(running=false) 시 버튼 `카메라 켜기` 복구·상태줄 갱신
 *  E. renderQrLensUi_ — 드롭다운 selectedIndex/activeDeviceId/pendingDeviceId 정합성 · 레이아웃(사진첩 버튼 위치)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  QrCameraScanner,
  QR_CAMERA_STORAGE_KEY,
  QR_CAMERA_LABEL_STORAGE_KEY,
  deviceCameraConstraints,
  formatVideoDiagnostic
} from '../js/qr-scanner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const INDEX_HTML = read('index.html');
const APP_JS = read('js/app.js');
const SW_JS = read('sw.js');
const PKG = JSON.parse(read('package.json'));

/* -------------------------------------------------------------------------- */
/* A. 버전 범프 v27 · 무관 영역                                                   */
/* -------------------------------------------------------------------------- */
test('A1. v27 버전 범프 일관성 — sw.js · index.html · app.js · package.json · README (v27 이상, 파일 간 버전 동일)', () => {
  // v28+: 릴리스마다 버전이 올라가므로 v27 이상인지 + 파일 간 버전이 모두 같은지만 확인한다(현재 버전 고정은 최신 릴리스 테스트가 한다)
  const cache = SW_JS.match(/const CACHE_NAME = 'f11-carlog-v(\d+)';/);
  assert.ok(cache, 'sw.js CACHE_NAME 형식');
  const ver = Number(cache[1]);
  assert.ok(ver >= 27, `버전이 v27 이상이어야 한다: v${ver}`);
  assert.ok(!SW_JS.includes(`f11-carlog-v${ver - 1}`));
  assert.equal((INDEX_HTML.match(new RegExp(`\\?v=${ver}`, 'g')) || []).length, 4, `index.html ?v=${ver} 는 4곳`);
  assert.ok(!INDEX_HTML.includes(`?v=${ver - 1}`));
  assert.ok(APP_JS.includes(`const APP_VERSION = 'v${ver}';`));
  assert.ok(APP_JS.includes(`./sw.js?v=${ver}`));
  assert.ok(!APP_JS.includes(`./sw.js?v=${ver - 1}`));
  assert.equal(PKG.version, `${ver}.0.0`);
  assert.ok(PKG.scripts.test.includes('tests/test_v27.mjs'));
  assert.ok(read('README.md').includes('**v27**'));
});

test('A2. 무관 영역 계약 유지 — F11QR_FUEL_TANK_L 70 · 탱크 기본 67 · qr-codec/gas 무변경 계약', () => {
  const qr = read('js/qr-codec.js');
  const cfg = read('js/config.js');
  assert.ok(qr.includes('F11QR_FUEL_TANK_L = 70'));
  assert.ok(cfg.includes('tankCapacityL: 67'));
});

/* -------------------------------------------------------------------------- */
/* B. 스캐너 — 수동 선택 렌즈 고정 (가짜 카메라 하네스)                          */
/* -------------------------------------------------------------------------- */
class FakeTrack {
  constructor() { this.readyState = 'live'; this.stopped = false; this.listeners = {}; }
  stop() { this.stopped = true; this.readyState = 'ended'; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener(type, fn) {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
  }
  emit(type) { for (const fn of [...(this.listeners[type] || [])]) fn({ type }); }
}
class LensTrack extends FakeTrack {
  constructor(deviceId, { emitOnStop = false } = {}) {
    super();
    this.deviceId = deviceId;
    this.emitOnStop = emitOnStop;
  }
  getSettings() { return { deviceId: this.deviceId }; }
  stop() {
    super.stop();
    if (this.emitOnStop) this.emit('ended'); // 일부 Android WebAPK 처럼 stop() 때 ended 를 동기 통지하는 환경 재현
  }
}
class LensStream {
  constructor(deviceId, opts = {}) {
    this.deviceId = deviceId;
    this.track = new LensTrack(deviceId, opts);
  }
  getTracks() { return [this.track]; }
  getVideoTracks() { return [this.track]; }
}
class EmptyStream {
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

async function withMockGetUserMedia(gum, fn) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: gum } } });
  try { return await fn(); }
  finally {
    if (prev) Object.defineProperty(globalThis, 'navigator', prev);
    else { try { delete globalThis.navigator; } catch { /* noop */ } }
  }
}

function makeFakeStorage(init = {}) {
  const m = new Map(Object.entries(init));
  const ops = [];
  return {
    ops,
    getItem: (k) => { ops.push(['get', k]); return m.has(k) ? m.get(k) : null; },
    setItem: (k, v) => { ops.push(['set', k, String(v)]); m.set(k, String(v)); },
    removeItem: (k) => { ops.push(['remove', k]); m.delete(k); },
    _map: m
  };
}

const LENS_DEVICES = [
  { kind: 'videoinput', deviceId: 'cam-front', label: 'Camera 1, Facing front, Orientation 270' },
  { kind: 'videoinput', deviceId: 'cam-ultra', label: 'Camera 0, Facing back, Orientation 90' },
  { kind: 'videoinput', deviceId: 'cam-wide', label: 'Camera 2, Facing back, Orientation 90' },
  { kind: 'videoinput', deviceId: 'cam-tele', label: 'Camera 3, Facing back, Orientation 90' },
  { kind: 'audioinput', deviceId: 'mic-1', label: 'Microphone' }
];
const exactDeviceIdOf_ = (c) => c && c.video && c.video.deviceId && c.video.deviceId.exact;

function makeLensHarness({ cameraFor, blackLenses = new Set(), devices = LENS_DEVICES, emitEndedOnStop = false } = {}) {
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
  const streams = [];
  const gum = async (constraints) => {
    calls.push(constraints);
    const res = cameraFor(constraints, calls.length);
    if (res instanceof Error) throw res;
    if (res === 'empty') { const s = new EmptyStream(); streams.push(s); return s; }
    const s = new LensStream(res.deviceId, { emitOnStop: emitEndedOnStop });
    streams.push(s);
    return s;
  };
  const enumerateDevicesFn = async () => devices;
  const blackFrameSampler = (v) => {
    const id = v && v.srcObject && v.srcObject.deviceId;
    return blackLenses.has(id) ? { maxLuma: 0, avgLuma: 0 } : { maxLuma: 210, avgLuma: 120 };
  };
  return { video, calls, statuses, gum, enumerateDevicesFn, blackFrameSampler, streams };
}

function makeScanner(h, { storage = makeFakeStorage(), errors = [], ...overrides } = {}) {
  return new QrCameraScanner({
    video: h.video,
    readyTimeoutMs: 30,
    intervalMs: 1000,
    storage,
    blackFrameCheckMs: 5,
    blackFrameSampler: h.blackFrameSampler,
    enumerateDevicesFn: h.enumerateDevicesFn,
    onStatus: (s) => h.statuses.push(s),
    onError: (e) => errors.push(e),
    ...overrides
  });
}

test('B1. v27 selectCamera(검은 화면 렌즈) — 고른 렌즈 1개만 시도하고 LENS_BLACK_FRAME(렌즈 정보·진단)으로 실패, 자동 점프 0회', async () => {
  const storage = makeFakeStorage({
    [QR_CAMERA_STORAGE_KEY]: 'cam-wide',
    [QR_CAMERA_LABEL_STORAGE_KEY]: 'Camera 2, Facing back, Orientation 90'
  });
  const h = makeLensHarness({
    cameraFor: (c) => ({ deviceId: exactDeviceIdOf_(c) || 'cam-wide' }),
    blackLenses: new Set(['cam-ultra'])
  });
  const errors = [];
  const scanner = makeScanner(h, { storage, errors });
  await withMockGetUserMedia(h.gum, async () => {
    await scanner.start(); // 자동 시작은 저장된 cam-wide 로 정상 재생
    try {
      assert.equal(scanner.activeDeviceId, 'cam-wide');
      assert.equal(h.calls.length, 1);
      const before = h.calls.length;
      await assert.rejects(() => scanner.selectCamera('cam-ultra'), (err) => {
        assert.equal(err.code, 'LENS_BLACK_FRAME');
        assert.equal(err.name, 'Error');
        assert.equal(err.deviceId, 'cam-ultra');
        assert.equal(err.lensShortLabel, '후면 0');
        assert.equal(err.pinned, true);
        assert.equal(err.diagnostic.blackFrame, true);
        assert.match(err.message, /검은 화면/);
        return true;
      });
      assert.deepEqual(h.calls.slice(before).map(exactDeviceIdOf_), ['cam-ultra'], '고른 렌즈만 시도 — cam-wide 등 다른 렌즈로 자동 점프 0회');
      assert.equal(scanner.isRunning, false);
      assert.equal(storage.getItem(QR_CAMERA_STORAGE_KEY), 'cam-wide', '다른 렌즈(cam-wide) 저장값은 유지');
      assert.equal(h.statuses.some((s) => s.phase === 'retrying'), false, '자동 전환 재시도 상태 없음');
      assert.ok(h.statuses.some((s) => s.phase === 'requesting' && s.pinned === true && s.deviceId === 'cam-ultra'));
      assert.deepEqual(errors, [], '수동 선택 실패는 start() reject 오류로 전달(런타임 onError 아님)');
    } finally { scanner.stop(); }
  });
});

test('B2. v27 start({ pinDeviceId })(무프레임 렌즈) — 다른 렌즈·제네릭 제약 시도 없이 VIDEO_NO_FRAMES + 죽은 저장값 삭제', async () => {
  const storage = makeFakeStorage({ [QR_CAMERA_STORAGE_KEY]: 'cam-ultra', [QR_CAMERA_LABEL_STORAGE_KEY]: 'Camera 0, Facing back, Orientation 90' });
  const h = makeLensHarness({
    cameraFor: (c) => {
      const id = exactDeviceIdOf_(c);
      if (!id) return { deviceId: 'cam-wide' }; // 제네릭 제약이 호출되면 성공해 버리므로 호출 0회를 확인한다
      if (id === 'cam-ultra') return 'empty';
      return { deviceId: id };
    }
  });
  const scanner = makeScanner(h, { storage, readyTimeoutMs: 20 });
  await withMockGetUserMedia(h.gum, async () => {
    await assert.rejects(() => scanner.start({ pinDeviceId: 'cam-ultra' }), (err) => {
      assert.equal(err.code, 'VIDEO_NO_FRAMES');
      assert.equal(err.deviceId, 'cam-ultra');
      assert.equal(err.lensShortLabel, '후면 0');
      assert.equal(err.pinned, true);
      assert.ok(err.diagnostic && typeof err.diagnostic === 'object');
      return true;
    });
    assert.deepEqual(h.calls.map(exactDeviceIdOf_), ['cam-ultra'], '고정 렌즈만 시도 — 제네릭·다른 렌즈 0회');
    assert.equal(scanner.isRunning, false);
    assert.equal(storage.getItem(QR_CAMERA_STORAGE_KEY), null, '죽은 렌즈가 저장값이면 삭제');
    assert.equal(storage.getItem(QR_CAMERA_LABEL_STORAGE_KEY), null);
    assert.ok(storage.ops.some(([op, k]) => op === 'remove' && k === QR_CAMERA_STORAGE_KEY));
  });
});

test('B3. v27 고정 렌즈 getUserMedia 실패(NotReadableError) — 즉시 오류 + 렌즈 정보, 다른 설정·렌즈 재시도 0회', async () => {
  const storage = makeFakeStorage({ [QR_CAMERA_STORAGE_KEY]: 'cam-wide' });
  const h = makeLensHarness({
    cameraFor: (c) => {
      const id = exactDeviceIdOf_(c);
      if (id === 'cam-ultra') return Object.assign(new Error('Could not start video source'), { name: 'NotReadableError' });
      return { deviceId: id || 'cam-wide' };
    }
  });
  const scanner = makeScanner(h, { storage });
  await withMockGetUserMedia(h.gum, async () => {
    await assert.rejects(() => scanner.selectCamera('cam-ultra'), (err) => {
      assert.equal(err.name, 'NotReadableError');
      assert.equal(err.code, 'GUM_ERROR');
      assert.equal(err.deviceId, 'cam-ultra');
      assert.equal(err.lensShortLabel, '후면 0');
      assert.equal(err.pinned, true);
      return true;
    });
    assert.deepEqual(h.calls.map(exactDeviceIdOf_), ['cam-ultra'], '고정 렌즈만 1회 시도');
    assert.equal(scanner.isRunning, false);
    assert.equal(storage.getItem(QR_CAMERA_STORAGE_KEY), 'cam-wide', '관련 없는 저장 렌즈는 유지');
  });
});

test('B4. v27 자동 시작(핀 없음) — 죽은 저장 렌즈(검은 화면)의 저장값을 지우고 후면→전면 후보(cam-wide)로 자동 전환', async () => {
  const storage = makeFakeStorage({
    [QR_CAMERA_STORAGE_KEY]: 'cam-ultra',
    [QR_CAMERA_LABEL_STORAGE_KEY]: 'Camera 0, Facing back, Orientation 90'
  });
  const h = makeLensHarness({
    cameraFor: (c) => ({ deviceId: exactDeviceIdOf_(c) || 'cam-ultra' }),
    blackLenses: new Set(['cam-ultra'])
  });
  const scanner = makeScanner(h, { storage });
  await withMockGetUserMedia(h.gum, async () => {
    await scanner.start();
    try {
      assert.deepEqual(h.calls.map(exactDeviceIdOf_), ['cam-ultra', 'cam-wide'], '저장 렌즈 실패 → 다음 후면 후보 cam-wide');
      assert.equal(scanner.activeDeviceId, 'cam-wide');
      assert.equal(storage.getItem(QR_CAMERA_STORAGE_KEY), 'cam-wide', '실제 동작 렌즈로 저장 갱신');
      assert.ok(storage.ops.some(([op, k]) => op === 'remove' && k === QR_CAMERA_STORAGE_KEY), '죽은 저장 렌즈 삭제 기록');
      const blackRetry = h.statuses.find((s) => s.phase === 'retrying' && s.reason === 'black-frame');
      assert.ok(blackRetry);
      assert.equal(blackRetry.deviceId, 'cam-ultra');
      assert.equal(blackRetry.lensShortLabel, '후면 0');
    } finally { scanner.stop(); }
  });
});

test('B5. v27 재생 중 TRACK_ENDED — running=false · onError(TRACK_ENDED, 렌즈 정보) · 죽은 렌즈 저장값 삭제', async () => {
  const storage = makeFakeStorage({
    [QR_CAMERA_STORAGE_KEY]: 'cam-wide',
    [QR_CAMERA_LABEL_STORAGE_KEY]: 'Camera 2, Facing back, Orientation 90'
  });
  const h = makeLensHarness({ cameraFor: (c) => ({ deviceId: exactDeviceIdOf_(c) || 'cam-wide' }) });
  const errors = [];
  const scanner = makeScanner(h, { storage, errors });
  await withMockGetUserMedia(h.gum, async () => {
    await scanner.start();
    try {
      assert.equal(scanner.activeDeviceId, 'cam-wide');
      h.streams[h.streams.length - 1].track.emit('ended'); // 하드웨어/OS 가 트랙을 종료
      assert.equal(errors.length, 1);
      const err = errors[0];
      assert.equal(err.code, 'TRACK_ENDED');
      assert.equal(err.deviceId, 'cam-wide');
      assert.equal(err.lensShortLabel, '후면 2');
      assert.equal(err.pinned, false);
      assert.equal(scanner.isRunning, false);
      assert.equal(storage.getItem(QR_CAMERA_STORAGE_KEY), null, '죽은 렌즈 저장값 삭제');
      assert.equal(storage.getItem(QR_CAMERA_LABEL_STORAGE_KEY), null);
    } finally { scanner.stop(); }
  });
});

test('B6. v27 우리가 정리할 때(track.stop 이 ended 를 동기 통지하는 환경) ended 오탐 0회 — 검은 렌즈 정리 후 다음 렌즈 정상 재생', async () => {
  const h = makeLensHarness({
    cameraFor: (c) => {
      const id = exactDeviceIdOf_(c);
      if (!id) return { deviceId: 'cam-ultra' }; // 제네릭 기본 카메라 = 깨진 렌즈
      return { deviceId: id };
    },
    blackLenses: new Set(['cam-ultra']),
    emitEndedOnStop: true
  });
  const errors = [];
  const scanner = makeScanner(h, { errors });
  await withMockGetUserMedia(h.gum, async () => {
    await scanner.start();
    try {
      assert.equal(scanner.activeDeviceId, 'cam-wide', '검은 렌즈 언바인드 후 다음 렌즈로 정상 진행');
      assert.equal(errors.length, 0, '우리 정리(stop)로 인한 TRACK_ENDED 오류 0회');
      assert.equal(h.statuses.some((s) => s.phase === 'retrying' && s.reason === 'track-ended'), false);
      // 수동 전환(이전 스트림 stop → 새 렌즈 시작)에서도 ended 오탐 0회
      const info = await scanner.selectCamera('cam-tele');
      assert.equal(info.deviceId, 'cam-tele');
      assert.equal(errors.length, 0);
      assert.equal(scanner.isRunning, true);
    } finally { scanner.stop(); }
  });
});

/* -------------------------------------------------------------------------- */
/* C/D/E 공용 — app.js 함수 추출 + 최소 DOM vm 하네스                            */
/* -------------------------------------------------------------------------- */
function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `app.js 에서 function ${name} 을 찾지 못했다`);
  const end = src.indexOf('\n}', start);
  assert.ok(end > start, `function ${name} 의 끝을 찾지 못했다`);
  return src.slice(start, end + 2);
}

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
    toggle: (c, force) => {
      if (force === undefined) { if (set.has(c)) set.delete(c); else set.add(c); }
      else if (force) set.add(c);
      else set.delete(c);
    }
  };
}

function makeEl(id, { classes = [], text = '' } = {}) {
  return { id, classList: makeClassList(classes), dataset: {}, textContent: text, disabled: false };
}

function makeSelectEl(id) {
  const el = makeEl(id, { classes: ['hidden'] });
  let html = '';
  let options = [];
  let value = '';
  let selectedIndex = -1;
  Object.defineProperty(el, 'innerHTML', {
    get: () => html,
    set: (v) => {
      html = String(v);
      options = [...html.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);
      selectedIndex = options.length ? 0 : -1;
      value = options.length ? options[0] : '';
    }
  });
  Object.defineProperty(el, 'value', {
    get: () => value,
    set: (v) => {
      value = String(v);
      selectedIndex = options.indexOf(value);
    }
  });
  Object.defineProperty(el, 'selectedIndex', {
    get: () => selectedIndex,
    set: (i) => {
      const n = Number(i);
      if (!Number.isFinite(n) || n < -1) return;
      selectedIndex = n < 0 ? -1 : Math.min(n, options.length - 1);
      value = selectedIndex >= 0 ? options[selectedIndex] : '';
    }
  });
  el._options = () => [...options];
  return el;
}

const CAMERAS = [
  { deviceId: 'cam-ultra', label: 'Camera 0, Facing back, Orientation 90', shortLabel: '후면 0', rear: true, index: 0 },
  { deviceId: 'cam-wide', label: 'Camera 2, Facing back, Orientation 90', shortLabel: '후면 2', rear: true, index: 1 },
  { deviceId: 'cam-tele', label: 'Camera 3, Facing back, Orientation 90', shortLabel: '후면 3', rear: true, index: 2 },
  { deviceId: 'cam-front', label: 'Camera 1, Facing front, Orientation 270', shortLabel: '전면 1', rear: false, index: 3 }
];

function createAppHarness() {
  const els = {
    btnQrStopCam: makeEl('btnQrStopCam'),
    btnQrStartCam: makeEl('btnQrStartCam', { classes: ['hidden'] }),
    qrCamError: makeEl('qrCamError', { classes: ['hidden'] }),
    qrScanStatus: makeEl('qrScanStatus'),
    qrLensMeta: makeEl('qrLensMeta', { text: 'v27' }),
    qrCamSelect: makeSelectEl('qrCamSelect')
  };
  const sandbox = {
    console,
    formatVideoDiagnostic,
    $: (id) => els[id] || null
  };
  vm.createContext(sandbox);
  const code = [
    "const APP_VERSION = 'v27';",
    'let qrSession = null;',
    extractFn(APP_JS, 'esc'),
    extractFn(APP_JS, 'qrCamErrorDetail_'),
    extractFn(APP_JS, 'qrCamErrorMessage_'),
    extractFn(APP_JS, 'setQrCamButtons_'),
    extractFn(APP_JS, 'renderQrLensUi_'),
    extractFn(APP_JS, 'handleQrCamError_'),
    extractFn(APP_JS, 'handleQrScannerStatus_'),
    'globalThis.__api = { qrCamErrorMessage_, handleQrCamError_, renderQrLensUi_, handleQrScannerStatus_,',
    '  setQrSession: (s) => { qrSession = s; }, getQrSession: () => qrSession };'
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v27]' });
  return { els, api: sandbox.__api };
}

/* -------------------------------------------------------------------------- */
/* C. 에러 상세 병기                                                             */
/* -------------------------------------------------------------------------- */
test('C1. qrCamErrorMessage_ — TRACK_ENDED 배너에 렌즈 라벨·code·name·message 병기', () => {
  const { api } = createAppHarness();
  const err = Object.assign(new Error('카메라 스트림이 종료되었습니다.'), {
    code: 'TRACK_ENDED', deviceId: 'cam-wide', lensShortLabel: '후면 2'
  });
  const msg = api.qrCamErrorMessage_(err);
  assert.match(msg, /^카메라 스트림이 종료되었습니다\./);
  assert.ok(msg.includes('렌즈 후면 2'), msg);
  assert.ok(msg.includes('code=TRACK_ENDED'), msg);
  assert.ok(msg.includes('name=Error'), msg);
  assert.ok(msg.includes('message=카메라 스트림이 종료되었습니다.'), msg);
});

test('C2. qrCamErrorMessage_ — LENS_BLACK_FRAME(진단·렌즈) · GUM_ERROR(NotReadableError) 상세', () => {
  const { api } = createAppHarness();
  const blackErr = Object.assign(new Error('선택한 렌즈가 검은 화면만 보냅니다.'), {
    code: 'LENS_BLACK_FRAME', deviceId: 'cam-ultra', lensShortLabel: '후면 0',
    diagnostic: { videoWidth: 640, videoHeight: 480, readyState: 4, paused: false, trackReadyState: 'live', blackFrame: true }
  });
  const blackMsg = api.qrCamErrorMessage_(blackErr);
  assert.ok(blackMsg.includes('렌즈 후면 0'), blackMsg);
  assert.ok(blackMsg.includes('code=LENS_BLACK_FRAME'), blackMsg);
  assert.ok(blackMsg.includes('640×480'), blackMsg);
  assert.ok(blackMsg.includes('message=선택한 렌즈가 검은 화면만 보냅니다.'), blackMsg);

  const gumErr = Object.assign(new Error('Could not start video source'), {
    name: 'NotReadableError', code: 'GUM_ERROR', deviceId: 'cam-ultra', lensShortLabel: '후면 0'
  });
  const gumMsg = api.qrCamErrorMessage_(gumErr);
  assert.ok(gumMsg.startsWith('카메라가 다른 앱에서 사용 중입니다.'), gumMsg);
  assert.ok(gumMsg.includes('렌즈 후면 0'), gumMsg);
  assert.ok(gumMsg.includes('code=GUM_ERROR'), gumMsg);
  assert.ok(gumMsg.includes('name=NotReadableError'), gumMsg);
  assert.ok(gumMsg.includes('message=Could not start video source'), gumMsg);
});

/* -------------------------------------------------------------------------- */
/* D. TRACK_ENDED UI 복구                                                        */
/* -------------------------------------------------------------------------- */
test('D1. handleQrCamError_ — TRACK_ENDED(running=false) 시 버튼 카메라 켜기 복구·상태줄 갱신·렌즈 표시 유지', () => {
  const { els, api } = createAppHarness();
  const session = {
    processed: false,
    collector: { totalPages: 0 },
    pendingDeviceId: '',
    cameraInfo: { cameras: CAMERAS, deviceId: 'cam-wide', shortLabel: '후면 2' },
    scanner: { isRunning: false, getCameras: () => CAMERAS }
  };
  api.setQrSession(session);
  const err = Object.assign(new Error('카메라 스트림이 종료되었습니다.'), {
    code: 'TRACK_ENDED', deviceId: 'cam-wide', lensShortLabel: '후면 2'
  });
  api.handleQrCamError_(session, err);

  assert.equal(els.btnQrStopCam.classList.contains('hidden'), true, '카메라 끄기 버튼 숨김');
  assert.equal(els.btnQrStartCam.classList.contains('hidden'), false, '카메라 켜기 버튼 표시');
  assert.equal(els.qrScanStatus.textContent, '카메라가 중단되었습니다 — 렌즈를 바꾸거나 사진첩에서 불러오세요.');
  assert.equal(els.qrCamError.classList.contains('hidden'), false, '에러 배너 표시');
  assert.equal(els.qrCamError.dataset.camDiag, '1');
  assert.ok(els.qrCamError.textContent.includes('code=TRACK_ENDED'));
  assert.ok(els.qrCamError.textContent.includes('렌즈 후면 2'));
  // 드롭다운·상태줄은 마지막으로 동작한 렌즈(cam-wide = 렌즈 2/4)와 일치
  assert.equal(els.qrCamSelect.selectedIndex, 1);
  assert.equal(els.qrCamSelect.value, 'cam-wide');
  assert.equal(els.qrLensMeta.textContent, 'v27 · 렌즈 2/4 · 후면 2');
});

test('D2. handleQrCamError_ — 영상 멈춤(VIDEO_STALLED, running=true)은 버튼을 끄지 않고 배너 상세만 갱신', () => {
  const { els, api } = createAppHarness();
  const session = {
    processed: false,
    collector: { totalPages: 0 },
    pendingDeviceId: '',
    cameraInfo: { cameras: CAMERAS, deviceId: 'cam-wide', shortLabel: '후면 2' },
    scanner: { isRunning: true, getCameras: () => CAMERAS }
  };
  api.setQrSession(session);
  const err = Object.assign(new Error('카메라 영상이 멈췄습니다 (640×480, readyState=4, paused=true, track.readyState=live)'), {
    code: 'VIDEO_STALLED', deviceId: 'cam-wide', lensShortLabel: '후면 2',
    diagnostic: { videoWidth: 640, videoHeight: 480, readyState: 4, paused: true, trackReadyState: 'live' }
  });
  api.handleQrCamError_(session, err);
  assert.equal(els.btnQrStopCam.classList.contains('hidden'), false, '실행 중이면 카메라 끄기 유지');
  assert.equal(els.btnQrStartCam.classList.contains('hidden'), true);
  assert.equal(els.qrScanStatus.textContent, '');
  assert.ok(els.qrCamError.textContent.includes('code=VIDEO_STALLED'));
  assert.ok(els.qrCamError.textContent.includes('렌즈 후면 2'));
});

/* -------------------------------------------------------------------------- */
/* E. 드롭다운 정합성 · 레이아웃                                                   */
/* -------------------------------------------------------------------------- */
test('E1. renderQrLensUi_ — activeDeviceId 와 selectedIndex 일치(렌즈 2/4 → selectedIndex 1), 스테일 렌즈 1 강제 선택 없음', () => {
  const { els, api } = createAppHarness();
  const session = { cameraInfo: { cameras: CAMERAS, deviceId: 'cam-wide', cameraIndex: 1 } };
  api.renderQrLensUi_(session, null);
  assert.equal(els.qrCamSelect.classList.contains('hidden'), false);
  assert.deepEqual(els.qrCamSelect._options(), ['cam-ultra', 'cam-wide', 'cam-tele', 'cam-front']);
  assert.equal(els.qrCamSelect.selectedIndex, 1);
  assert.equal(els.qrCamSelect.value, 'cam-wide');
  assert.equal(els.qrLensMeta.textContent, 'v27 · 렌즈 2/4 · 후면 2');

  // 장치 ID 가 목록에 없으면 임의로 렌즈 1(index 0)을 고른 것처럼 보이지 않는다
  const session2 = { cameraInfo: { cameras: CAMERAS, deviceId: 'cam-unknown' } };
  api.renderQrLensUi_(session2, null);
  assert.equal(els.qrCamSelect.selectedIndex, -1);
  assert.equal(els.qrLensMeta.textContent, 'v27 · 렌즈 -/4');
});

test('E2. renderQrLensUi_ — 전환 중 pendingDeviceId(렌즈 1)를 우선 표시해 이전 렌즈(렌즈 2)로 되돌아가지 않음', () => {
  const { els, api } = createAppHarness();
  const session = {
    processed: false,
    collector: { totalPages: 0 },
    pendingDeviceId: 'cam-ultra',
    cameraInfo: { cameras: CAMERAS, deviceId: 'cam-wide', cameraIndex: 1 }
  };
  api.setQrSession(session);
  api.renderQrLensUi_(session, {
    ...session.cameraInfo,
    pendingDeviceId: 'cam-ultra',
    deviceId: 'cam-ultra'
  });
  assert.equal(els.qrCamSelect.selectedIndex, 0);
  assert.equal(els.qrCamSelect.value, 'cam-ultra');
  assert.equal(els.qrLensMeta.textContent, 'v27 · 렌즈 1/4 · 후면 0');

  // 카메라 목록 갱신(cameras phase) 중에도 pending 렌즈를 유지한다
  api.handleQrScannerStatus_(session, { phase: 'cameras', cameras: CAMERAS, activeDeviceId: '' });
  assert.equal(els.qrCamSelect.selectedIndex, 0);
  assert.equal(els.qrCamSelect.value, 'cam-ultra');

  // 재생 시작(playing) 시 실제 렌즈로 확정하고 pending 해제
  api.handleQrScannerStatus_(session, {
    phase: 'playing', deviceId: 'cam-tele', label: 'Camera 3, Facing back, Orientation 90',
    shortLabel: '후면 3', cameraIndex: 2, cameraCount: 4, cameras: CAMERAS
  });
  assert.equal(session.pendingDeviceId, '');
  assert.equal(els.qrCamSelect.selectedIndex, 2);
  assert.equal(els.qrCamSelect.value, 'cam-tele');
  assert.equal(els.qrLensMeta.textContent, 'v27 · 렌즈 3/4 · 후면 3');
});

test('E3. 레이아웃 — 사진첩에서 불러오기 버튼이 에러 배너 바로 아래(상태 박스 앞)에 있고 1.5px 선형 아이콘·이모지 0 유지', () => {
  const modalStart = APP_JS.indexOf("openModal('iDrive QR 스캔'");
  assert.ok(modalStart >= 0);
  const modalEnd = APP_JS.indexOf('`);', modalStart);
  const modalHtml = APP_JS.slice(modalStart, modalEnd);
  const iError = modalHtml.indexOf('id="qrCamError"');
  const iGallery = modalHtml.indexOf('id="qrGalleryModalPick"');
  const iStatus = modalHtml.indexOf('class="qr-status-box"');
  assert.ok(iError >= 0 && iGallery >= 0 && iStatus >= 0);
  assert.ok(iError < iGallery && iGallery < iStatus, '에러 배너 → 사진첩 버튼 → 상태 박스 순서');
  assert.ok(modalHtml.includes('stroke-width="1.5"'));
  assert.ok(modalHtml.includes('사진첩에서 불러오기'));
  assert.equal(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(modalHtml), false, '이모지 0');
});

test('E4. 소스 계약 — startQrCamera_ onError → handleQrCamError_ · selectQrLens_ 비실행 시 고른 렌즈로 시작 · switchQrLens_ 수동 고정', () => {
  assert.ok(APP_JS.includes('onError: (err) => handleQrCamError_(session, err)'));
  const selectSrc = extractFn(APP_JS, 'selectQrLens_');
  assert.ok(selectSrc.includes('startQrCamera_(session, { pinDeviceId: deviceId })'), '스캐너가 꺼져 있으면 고른 렌즈로 재시작');
  assert.ok(selectSrc.includes('scanner.selectCamera(deviceId)'));
  const switchSrc = extractFn(APP_JS, 'switchQrLens_');
  assert.ok(switchSrc.includes('pinDeviceId: nextId'));
  const startSrc = extractFn(APP_JS, 'startQrCamera_');
  assert.ok(startSrc.includes("scanner.start({ pinDeviceId: pinId })"));
  assert.ok(startSrc.includes('카메라가 중단되었습니다 — 렌즈를 바꾸거나 사진첩에서 불러오세요.'));
});
