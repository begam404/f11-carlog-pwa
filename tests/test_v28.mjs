/**
 * F11 차계부 v28 단위 테스트 — OBD 탭 정리 (TC 라벨 · QR 설명 제거 · 프로브 삭제 · 주행요약 가져오기 최하단 · 1탭식 최근 3건 접기 · R4 raw_json 폴백)
 *
 * 실행: `node --test tests/test_v28.mjs` (또는 `npm test`)
 *  A. 버전 범프 v28 일관성(sw.js·index.html·js/app.js·package.json·README) · 무관 영역 계약 유지
 *  B. R4 진단 스냅샷 — `TC 오일 열화도`·`TC 클러치 마모도` 라벨 · 28열 sync_all 행의 raw_json 폴백 병합
 *  C. OBD 탭 구조 — 프로브 삭제 · 카드 순서(qrScan → 최신 스캔 이력 → … → R4 → 주행요약 가져오기 최하단)
 *  D. iDrive QR 회수 카드 — 설명 문구 제거 · 1탭 카드 패턴(.card/.card-header) · QR 회수함 목록 통합
 *  E. 최근 기록 접기 — 1탭처럼 기본 최근 3건 + `더 보기 (전체 N건)` ↔ `접기 (최근 3건)` 토글
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatNumber, formatKstTimestamp_ } from '../js/calc.js';
import { r4ExtToObdCols } from '../js/qr-codec.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const INDEX_HTML = read('index.html');
const APP_JS = read('js/app.js');
const SW_JS = read('sw.js');
const CSS = read('css/app.css');
const PKG = JSON.parse(read('package.json'));
const README = read('README.md');
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function obdSectionHtml_() {
  const start = INDEX_HTML.indexOf('<section id="tab-obd"');
  assert.ok(start >= 0, 'index.html 에 #tab-obd 섹션이 있어야 한다');
  const end = INDEX_HTML.indexOf('</section>', start);
  assert.ok(end > start);
  return INDEX_HTML.slice(start, end);
}

/* -------------------------------------------------------------------------- */
/* A. 버전 범프 v28 · 무관 영역                                                  */
/* -------------------------------------------------------------------------- */
test('A1. v28 버전 범프 일관성 — sw.js · index.html · app.js · package.json · README', () => {
  assert.ok(SW_JS.includes("const CACHE_NAME = 'f11-carlog-v28';"));
  assert.ok(!SW_JS.includes('f11-carlog-v27'));
  assert.equal((INDEX_HTML.match(/\?v=28/g) || []).length, 4, 'index.html ?v=28 는 4곳');
  assert.ok(!INDEX_HTML.includes('?v=27'));
  assert.ok(APP_JS.includes("const APP_VERSION = 'v28';"));
  assert.ok(APP_JS.includes('./sw.js?v=28'));
  assert.ok(!APP_JS.includes('./sw.js?v=27'));
  assert.equal(PKG.version, '28.0.0');
  assert.ok(PKG.scripts.test.includes('tests/test_v28.mjs'));
  assert.ok(README.includes('**v28**'));
});

test('A2. 무관 영역 계약 유지 — F11QR_FUEL_TANK_L 70 · 탱크 기본 67 · qr-codec/qr-scanner 무변경 계약', () => {
  const qr = read('js/qr-codec.js');
  const cfg = read('js/config.js');
  const scanner = read('js/qr-scanner.js');
  assert.ok(qr.includes('F11QR_FUEL_TANK_L = 70'));
  assert.ok(cfg.includes('tankCapacityL: 67'));
  // v27 렌즈 수동 고정·TRACK_ENDED 계약은 그대로
  assert.ok(scanner.includes('pinDeviceId'));
  assert.ok(APP_JS.includes('카메라가 중단되었습니다 — 렌즈를 바꾸거나 사진첩에서 불러오세요.'));
  // qr-codec 73열 계약 유지
  assert.ok(qr.includes('export function r4ExtToObdCols'));
});

/* -------------------------------------------------------------------------- */
/* 공용 — app.js 함수 추출 + 최소 DOM vm 하네스                                   */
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

function createR4Harness() {
  const els = {
    r4SnapshotBody: { innerHTML: '' },
    r4SnapshotSub: { textContent: '대기 중' }
  };
  const sandbox = {
    console,
    $: (id) => els[id] || null,
    state: { obdScans: [], qrTrips: [] },
    formatNumber,
    formatKstTimestamp_,
    r4ExtToObdCols
  };
  vm.createContext(sandbox);
  const code = [
    extractFn(APP_JS, 'esc'),
    extractFn(APP_JS, 'hasVal_'),
    extractFn(APP_JS, 'injClass_'),
    extractFn(APP_JS, 'fmtTripFuelL_'),
    extractFn(APP_JS, 'scanRawObj_'),
    extractFn(APP_JS, 'r4HasFields_'),
    extractFn(APP_JS, 'mergeScanRawFallback_'),
    extractFn(APP_JS, 'hasR4Data_'),
    extractFn(APP_JS, 'pickLatestR4Record_'),
    extractFn(APP_JS, 'renderR4SnapshotCard_'),
    'globalThis.__api = { hasR4Data_, pickLatestR4Record_, renderR4SnapshotCard_, mergeScanRawFallback_ };'
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v28-r4]' });
  return { els, api: sandbox.__api, state: sandbox.state };
}

function createQrInboxHarness() {
  let listHtml = '';
  let toggleHandler = null;
  let toggleEl = null;
  const listEl = {
    get innerHTML() { return listHtml; },
    set innerHTML(v) { listHtml = String(v); toggleEl = null; toggleHandler = null; },
    querySelectorAll: () => [],
    addEventListener: () => {}
  };
  const metaEl = { textContent: '' };
  const retryBtn = { textContent: '', classList: makeClassList(['hidden']) };
  const $ = (id) => {
    if (id === 'qrInboxList') return listEl;
    if (id === 'qrInboxMeta') return metaEl;
    if (id === 'btnQrRetryAll') return retryBtn;
    if (id === 'qrInboxToggle') {
      if (!listHtml.includes('id="qrInboxToggle"')) return null;
      if (!toggleEl) {
        toggleEl = { id: 'qrInboxToggle', addEventListener: (type, fn) => { if (type === 'click') toggleHandler = fn; } };
      }
      return toggleEl;
    }
    return null;
  };
  const sandbox = { console, $ };
  vm.createContext(sandbox);
  const code = [
    'const OBD_RECENT_COLLAPSED_COUNT = 3;',
    `const ICON_CHEVRON = '<svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>';`,
    'let state = { qrTrips: [], qrInboxExpanded: false };',
    "function formatTripScannedAt_(t) { return (t && t.scanned_at) || '시각 미기록'; }",
    "function qrTripMetaParts_(t) { return [Number(t.qr_version) === 2 ? 'v2' : '', `${t.trip_km || 0} km`].filter(Boolean); }",
    'function qrStatusBadge_(s) { return `<span class="badge">${s}</span>`; }',
    'function openQrTripDetailModal_() {}',
    'function retryQrTrip_() {}',
    extractFn(APP_JS, 'esc'),
    extractFn(APP_JS, 'collapseRecentRows_'),
    extractFn(APP_JS, 'recentToggleHtml_'),
    extractFn(APP_JS, 'renderQrInbox'),
    'globalThis.__api = { renderQrInbox, collapseRecentRows_, recentToggleHtml_, getState: () => state, setTrips: (t) => { state.qrTrips = t; } };'
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v28-qr]' });
  return {
    api: sandbox.__api,
    listEl,
    metaEl,
    retryBtn,
    clickToggle: () => { assert.ok(toggleHandler, '토글 클릭 핸들러가 있어야 한다'); toggleHandler(); },
    rowCount: () => (listEl.innerHTML.match(/class="record-item tappable"/g) || []).length
  };
}

/* -------------------------------------------------------------------------- */
/* B. R4 라벨 · raw_json 폴백                                                    */
/* -------------------------------------------------------------------------- */
function raw28Json(extra = {}) {
  return JSON.stringify({
    tx_id: 'nbt_20261230_063113_2408541',
    scanned_at: '2026-12-30T06:31:13Z',
    source: 'nbt_most2_trip',
    adapter: 'HU_NBT F11QR v2',
    qr_version: 2,
    idle_maf_kgh: 46.8,
    trip_fuel_l: 1.25,
    trip_km: 12,
    trip_min: 18,
    dpf_soot_g: 8.4,
    ...extra
  });
}

/** 라이브 OBD스캔 28열 행 — R4 최상위 컬럼이 하나도 없고 raw_json 안에만 R4 값이 있다. */
function row28(over = {}) {
  return {
    tx_id: 'nbt_20261230_063113_2408541',
    scanned_at: '2026-12-30T06:31:13Z',
    source: 'nbt_most2_trip',
    odometer_km: 179861,
    battery_v: 14.3,
    coolant_c: 86,
    dpf_soot_g: 8.4,
    raw_json: raw28Json(),
    ...over
  };
}

test('B1. R4 라벨 — `VTG 오일 나이` → `TC 오일 열화도`, `VTG 마모` → `TC 클러치 마모도`', () => {
  assert.ok(APP_JS.includes("['TC 오일 열화도',"));
  assert.ok(APP_JS.includes("['TC 클러치 마모도',"));
  assert.ok(!APP_JS.includes('VTG 오일 나이'));
  assert.ok(!APP_JS.includes("'VTG 마모'"));
});

test('B2. 28열 sync_all 행(raw_json 안에만 qr_version 2·idle_maf_kgh 46.8·trip_fuel_l 1.25) → R4 카드가 공회전 MAF 46.8 kg/h · 트립 연료소모 1.25 L 표시', () => {
  const h = createR4Harness();
  const row = row28();
  // 최상위에는 R4 컬럼이 없다
  assert.equal(row.qr_version, undefined);
  assert.equal(row.idle_maf_kgh, undefined);
  assert.equal(row.trip_fuel_l, undefined);
  assert.equal(h.api.hasR4Data_(row), true, 'raw_json 폴백으로 R4 데이터가 있어야 한다');
  h.state.obdScans = [row];
  h.api.renderR4SnapshotCard_();
  const html = h.els.r4SnapshotBody.innerHTML;
  assert.match(html, /<div class="m-label">공회전 MAF<\/div>\s*<div class="m-val"[^>]*>46\.8 kg\/h<\/div>/);
  assert.match(html, /<div class="m-label">트립 연료소모<\/div>\s*<div class="m-val"[^>]*>1\.25 L<\/div>/);
  assert.match(html, /<div class="m-label">TC 오일 열화도<\/div>\s*<div class="m-val"[^>]*>-<\/div>/);
  assert.match(html, /<div class="m-label">TC 클러치 마모도<\/div>\s*<div class="m-val"[^>]*>-<\/div>/);
  assert.ok(!html.includes('R4 데이터 없음'));
  assert.ok(!EMOJI_RE.test(html), '이모지 0');
  assert.equal(h.els.r4SnapshotSub.textContent, '2026-12-30 15:31', 'UTC ISO Z → KST 벽시계 부제');
});

test('B3. raw_json 폴백 병합 — 최상위 값 우선 · 깨진 raw_json 무시 · R4 없는 행은 빈 상태 1줄', () => {
  const h = createR4Harness();
  // 최상위 값이 있으면 최상위 우선
  const merged = h.api.mergeScanRawFallback_(row28({ idle_maf_kgh: 40.2, trip_fuel_l: '' }));
  assert.equal(merged.idle_maf_kgh, 40.2);
  assert.equal(merged.trip_fuel_l, 1.25, '빈 최상위 값은 raw_json 값 유지');
  assert.equal(merged.qr_version, 2);
  // 깨진 raw_json + R4 없음 → false
  assert.equal(h.api.hasR4Data_({ tx_id: 'x', scanned_at: '2026-12-30T06:00:00Z', raw_json: '{not json' }), false);
  // R4 없는 28열 행 → 빈 상태
  h.state.obdScans = [{ tx_id: 'plain', scanned_at: '2026-12-30T05:00:00Z', raw_json: JSON.stringify({ trip_km: 20, dpf_soot_g: 7.1 }) }];
  h.api.renderR4SnapshotCard_();
  assert.equal(h.els.r4SnapshotBody.innerHTML, '<div class="empty-state">R4 데이터 없음 (NBT v2 인코더 대기)</div>');
  assert.equal(h.els.r4SnapshotSub.textContent, '대기 중');
});

test('B4. pickLatestR4Record_ — 여러 28열 행 중 최신 시각의 raw_json R4 스냅샷을 고른다', () => {
  const h = createR4Harness();
  const older = row28({ tx_id: 'nbt_old', scanned_at: '2026-12-30T04:10:50Z', raw_json: raw28Json({ idle_maf_kgh: 41.3, trip_fuel_l: 0.94 }) });
  const newer = row28({ tx_id: 'nbt_new', scanned_at: '2026-12-30T06:31:13Z', raw_json: raw28Json({ idle_maf_kgh: 46.8, trip_fuel_l: 1.25 }) });
  h.state.obdScans = [older, newer];
  const picked = h.api.pickLatestR4Record_();
  assert.ok(picked);
  assert.equal(picked.rec.idle_maf_kgh, 46.8);
  assert.equal(picked.rec.trip_fuel_l, 1.25);
  assert.equal(picked.ts, '2026-12-30T06:31:13Z');
});

/* -------------------------------------------------------------------------- */
/* C. 프로브 삭제 · OBD 탭 카드 순서                                               */
/* -------------------------------------------------------------------------- */
test('C1. 프로브 섹션 삭제 — OBD 탭에 probe.html·프로브 카드가 없다', () => {
  const obd = obdSectionHtml_();
  assert.ok(!/probe/i.test(obd), 'OBD 탭 HTML 에 probe 참조 0');
  assert.ok(!obd.includes('프로브'), 'OBD 탭 HTML 에 프로브 0');
  assert.ok(!INDEX_HTML.includes('프로브 열기'));
  // probe.html 파일 자체와 sw.js 앱 셸 항목은 그대로 둔다(직접 URL 접근 보존)
  assert.ok(fs.existsSync(path.join(ROOT, 'probe.html')));
  assert.ok(SW_JS.includes("'./probe.html'"));
});

test('C2. OBD 탭 카드 순서 — iDrive QR 회수 → 최신 스캔 이력 → … → R4 진단 스냅샷 → 주행요약 가져오기(최하단)', () => {
  const obd = obdSectionHtml_();
  const marks = [
    ['id="qrScanCard"', '<h2 class="card-title">iDrive QR 회수</h2>'],
    ['id="obdHistoryCard"', '<h2 class="card-title">최신 스캔 이력</h2>'],
    ['id="obdAnalysisCard"', '<h2 class="card-title">OBD 데이터 분석</h2>'],
    ['id="tripMpgCard"', '<h2 class="card-title">트립별 구간연비</h2>'],
    ['<div class="obd-action-title">OBD 스캔</div>', null],
    ['id="obdResultCard"', '<h2 class="card-title">스캔 결과</h2>'],
    ['id="r4SnapshotCard"', '<h2 class="card-title">R4 진단 스냅샷</h2>'],
    ['id="tripImportCard"', '<div class="obd-action-title">주행요약 가져오기</div>']
  ];
  const pos = marks.map(([needle, title]) => {
    const i = obd.indexOf(needle);
    assert.ok(i >= 0, `${needle} 가 OBD 탭에 있어야 한다`);
    if (title) assert.ok(obd.includes(title), `${title} 제목이 있어야 한다`);
    return i;
  });
  for (let i = 1; i < pos.length; i++) {
    assert.ok(pos[i] > pos[i - 1], `카드 순서가 어긋났다: ${marks[i][0]} (${pos[i]}) <= ${marks[i - 1][0]} (${pos[i - 1]})`);
  }
  // 주행요약 가져오기 뒤에는 다른 카드가 없다 (최하단)
  const afterTrip = obd.slice(obd.indexOf('id="tripImportCard"'));
  assert.ok(!/<div[^>]*class="(?:card|obd-action-card)"/.test(afterTrip), '주행요약 가져오기 뒤에 다른 카드 없음');
  assert.ok(afterTrip.includes('id="tripJsonFile"'));
  assert.ok(afterTrip.includes('id="btnSaveTripJson"'));
  // R4 카드가 주행요약 가져오기 바로 위
  const tripIdx = obd.indexOf('id="tripImportCard"');
  const between = obd.slice(obd.indexOf('id="r4SnapshotCard"'), obd.lastIndexOf('<div', tripIdx));
  assert.ok(!/<div[^>]*class="(?:card|obd-action-card)"/.test(between), 'R4 진단 스냅샷 바로 아래에 주행요약 가져오기');
});

/* -------------------------------------------------------------------------- */
/* D. iDrive QR 회수 카드 — 설명 문구 제거 · 1탭 카드 패턴                          */
/* -------------------------------------------------------------------------- */
test('D1. iDrive QR 회수 카드 — 설명·안내 문구 0, 제목·핵심 버튼·목록만 · 1탭 카드 패턴(.card/.card-header.has-action)', () => {
  const obd = obdSectionHtml_();
  const start = obd.indexOf('id="qrScanCard"');
  const end = obd.indexOf('id="obdHistoryCard"');
  assert.ok(start >= 0 && end > start);
  const card = obd.slice(start, end);
  // 1탭 카드 패턴
  assert.ok(obd.includes('<div class="card" id="qrScanCard">'));
  assert.ok(card.includes('<div class="card-header has-action">'));
  assert.ok(card.includes('<h2 class="card-title">iDrive QR 회수</h2>'));
  assert.ok(card.includes('<div class="card-head-side">'));
  assert.ok(card.includes('<button type="button" class="pill-btn" id="btnQrAll" aria-haspopup="dialog">전체 보기</button>'));
  assert.ok(card.includes('id="qrInboxMeta"'));
  // 핵심 버튼 2개
  assert.ok(card.includes('id="btnQrScan"'));
  assert.ok(card.includes('id="btnQrGallery"'));
  assert.ok(card.includes('iDrive QR 스캔'));
  assert.ok(card.includes('사진첩에서 불러오기'));
  // QR 회수함 목록·재전송 버튼을 카드 안으로 통합
  assert.ok(card.includes('id="qrInboxList"'));
  assert.ok(card.includes('id="btnQrRetryAll"'));
  // 설명 문구 제거
  assert.ok(!card.includes('field-hint'), '설명 문구(field-hint) 없음');
  assert.ok(!card.includes('HU_NBT 주행요약 QR'));
  assert.ok(!card.includes('같은 검증'));
  assert.ok(!card.includes('업로드합니다'));
  assert.ok(!card.includes('이어서 수신'));
  assert.ok(!card.includes('F11QR v1/v2'), '기술 배지 제거');
  assert.ok(!card.includes('QR 회수함'), '별도 QR 회수함 카드 제거(목록은 iDrive QR 회수 카드 안)');
  assert.ok(!obd.includes('id="qrInboxCard"'));
  assert.ok(!EMOJI_RE.test(card), '이모지 0');
  // 1.5px 선형 SVG 아이콘 유지
  assert.ok(card.includes('stroke-width="1.5"'));
});

test('D2. QR 전체 보기 — 카드 헤더 pill 은 QR 필터 모달을 연다 · 토글 CSS 공통', () => {
  assert.ok(APP_JS.includes("openAllCollectedDataModal_('qr')"));
  assert.ok(APP_JS.includes("$('btnQrAll').addEventListener('click'"));
  assert.ok(CSS.includes('#qrScanCard .card-header'));
  assert.ok(CSS.includes('#qrScanCard #qrInboxList'));
});

/* -------------------------------------------------------------------------- */
/* E. 최근 기록 접기 — 1탭처럼 기본 최근 3건 + 더 보기/접기 토글                     */
/* -------------------------------------------------------------------------- */
test('E1. collapseRecentRows_ — 접힘 기본 최근 3건 · 펼침 전체 · 3건 이하는 그대로', () => {
  const h = createQrInboxHarness();
  const items = Array.from({ length: 7 }, (_, i) => ({ n: i }));
  assert.deepEqual(h.api.collapseRecentRows_(items, false).map((x) => x.n), [0, 1, 2]);
  assert.deepEqual(h.api.collapseRecentRows_(items, true).map((x) => x.n), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(h.api.collapseRecentRows_(items.slice(0, 2), false).map((x) => x.n), [0, 1]);
});

test('E2. recentToggleHtml_ — 접힘 `더 보기 (전체 N건)` ↔ 펼침 `접기 (최근 3건)` · .log-toggle · aria-expanded · 1.5px SVG', () => {
  const h = createQrInboxHarness();
  const collapsed = h.api.recentToggleHtml_('obdHistoryToggle', 'obdHistoryList', false, 41);
  assert.ok(collapsed.includes('class="log-toggle record-more-btn"'));
  assert.ok(collapsed.includes('id="obdHistoryToggle"'));
  assert.ok(collapsed.includes('aria-controls="obdHistoryList"'));
  assert.ok(collapsed.includes('aria-expanded="false"'));
  assert.ok(collapsed.includes('더 보기 (전체 41건)'));
  assert.ok(collapsed.includes('stroke-width="1.5"'));
  assert.ok(!EMOJI_RE.test(collapsed));

  const expanded = h.api.recentToggleHtml_('obdHistoryToggle', 'obdHistoryList', true, 41);
  assert.ok(expanded.includes('aria-expanded="true"'));
  assert.ok(expanded.includes('접기 (최근 3건)'));
  assert.ok(!expanded.includes('더 보기'));

  assert.equal(h.api.recentToggleHtml_('x', 'y', false, 3), '', '3건 이하면 토글 없음');
  assert.equal(h.api.recentToggleHtml_('x', 'y', false, 0), '');
});

test('E3. 소스 계약 — 최신 스캔 이력·iDrive QR 회수 둘 다 같은 접기 헬퍼 + 기본 접힘 상태', () => {
  assert.ok(APP_JS.includes('obdHistoryExpanded: false'));
  assert.ok(APP_JS.includes('qrInboxExpanded: false'));
  const tabObd = extractFn(APP_JS, 'renderTabObd');
  assert.ok(tabObd.includes('const histExpanded = Boolean(state.obdHistoryExpanded);'));
  assert.ok(tabObd.includes('collapseRecentRows_(list, histExpanded)'));
  assert.ok(tabObd.includes("recentToggleHtml_('obdHistoryToggle', 'obdHistoryList', histExpanded, list.length)"));
  assert.ok(tabObd.includes('state.obdHistoryExpanded = !state.obdHistoryExpanded;'));
  assert.ok(tabObd.includes("+ histToggleHtml"));
  assert.ok(!tabObd.includes('list.slice(0, 20)'), '기존 20건 고정 노출 제거');
  const qrInbox = extractFn(APP_JS, 'renderQrInbox');
  assert.ok(qrInbox.includes('const expanded = Boolean(state.qrInboxExpanded);'));
  assert.ok(qrInbox.includes('collapseRecentRows_(list, expanded)'));
  assert.ok(qrInbox.includes("recentToggleHtml_('qrInboxToggle', 'qrInboxList', expanded, list.length)"));
  assert.ok(qrInbox.includes('state.qrInboxExpanded = !state.qrInboxExpanded;'));
});

test('E4. renderQrInbox — 5건 중 접힌 상태에선 최신 3행 + 더 보기 토글, 토글 클릭 시 5행 + 접기 토글 · 상태/에러 표시 유지', () => {
  const h = createQrInboxHarness();
  const mk = (i, status, err = '') => ({
    tx_id: `nbt_20261230_15000${i}_${i}`,
    batch_id: i,
    received_at: `2026-12-30T06:3${i}:00Z`,
    status,
    retries: 0,
    last_error: err,
    payload: { scanned_at: `2026-12-30 15:3${i}`, qr_version: 2, trip_km: 10 + i }
  });
  h.api.setTrips([mk(1, 'UPLOADED'), mk(2, 'UPLOADED'), mk(3, 'DUPLICATE'), mk(4, 'FAILED', '네트워크 오류'), mk(5, 'UPLOADED')]);
  h.api.renderQrInbox();

  assert.equal(h.metaEl.textContent, '5건', '헤더 건수는 전체 건수');
  assert.equal(h.rowCount(), 3, '접힘 기본 최근 3건만');
  assert.ok(h.listEl.innerHTML.includes('id="qrInboxToggle"'));
  assert.ok(h.listEl.innerHTML.includes('더 보기 (전체 5건)'));
  assert.ok(h.listEl.innerHTML.includes('aria-expanded="false"'));
  // 접힌 목록 = 최신 3건(received_at 내림차순: 5,4,3) → FAILED 행의 에러 표시가 보인다
  assert.ok(h.listEl.innerHTML.includes('네트워크 오류'));
  assert.ok(h.listEl.innerHTML.includes('qr-err'));
  assert.ok(h.listEl.innerHTML.includes('class="badge"'));
  assert.ok(!h.listEl.innerHTML.includes('qr-txid'), 'tx_id 행은 1탭 행 구성에 맞게 제거(상세 모달에 유지)');
  assert.equal(h.retryBtn.classList.contains('hidden'), false, '실패·대기 있으면 재전송 버튼 표시');
  assert.equal(h.retryBtn.textContent, '실패·대기 1건 재전송');

  // 토글 클릭 → 전체 5건 + 접기 토글
  h.clickToggle();
  assert.equal(h.api.getState().qrInboxExpanded, true);
  assert.equal(h.rowCount(), 5);
  assert.ok(h.listEl.innerHTML.includes('접기 (최근 3건)'));
  assert.ok(h.listEl.innerHTML.includes('aria-expanded="true"'));

  // 다시 클릭 → 접힘 복귀
  h.clickToggle();
  assert.equal(h.api.getState().qrInboxExpanded, false);
  assert.equal(h.rowCount(), 3);
});
