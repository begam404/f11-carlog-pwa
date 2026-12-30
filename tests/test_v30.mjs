/**
 * F11 차계부 v30 단위 테스트 — 버튼 라벨 정리 · 트립연비 2칸 카드 복원 · R4 스냅샷 기본 전 항목 + 펼침 전체 진단 데이터
 *  A. 버전 범프 v30 일관성(sw.js·index.html·js/app.js·package.json·README) · 무관 영역 계약 유지
 *  B. 모든 토글/버튼 라벨의 괄호 설명·건수 제거 — `더 보기` / `접기` / `전체 보기` 만
 *  C. 트립별 구간연비 — 좌우 2칸 큰 카드(최근 구간 · 가중 평균) → 최근 1건 → `더 보기`(10구간) → `전체 보기` + `접기`
 *  D. R4 진단 스냅샷 — 기본 화면에 v29 보조 항목 전부 + 8HP 클러치 표 · 펼치면 모든 진단 데이터(v1 25필드 + v2 + raw_json 중첩)
 *  E. OBD 데이터 분석 — 세부 항목 토글 괄호 제거
 *  F. iDrive QR 회수·최신 스캔 이력 — 같은 접기 규칙 유지, 버튼 라벨 괄호 0
 *  G. 공통 접기 헬퍼 · CSS
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeTripFuelEfficiency, formatNumber, formatKstTimestamp_ } from '../js/calc.js';
import { r4ExtToObdCols, parseF11QrText, decodeF11QrPage } from '../js/qr-codec.js';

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

/* -------------------------------------------------------------------------- */
/* A. 버전 범프 v30 · 무관 영역                                                  */
/* -------------------------------------------------------------------------- */
test('A1. v30 버전 범프 일관성 — sw.js · index.html · app.js · package.json · README (v30 이상, 파일 간 버전 동일)', () => {
  // v31+: 릴리스마다 버전이 올라가므로 v30 이상인지 + 파일 간 버전이 모두 같은지만 확인한다(현재 버전 고정은 최신 릴리스 테스트가 한다)
  const cache = SW_JS.match(/const CACHE_NAME = 'f11-carlog-v(\d+)';/);
  assert.ok(cache, 'sw.js CACHE_NAME 형식');
  const ver = Number(cache[1]);
  assert.ok(ver >= 30, `버전이 v30 이상이어야 한다: v${ver}`);
  assert.ok(!SW_JS.includes(`f11-carlog-v${ver - 1}`));
  assert.equal((INDEX_HTML.match(new RegExp(`\\?v=${ver}`, 'g')) || []).length, 4, `index.html ?v=${ver} 는 4곳`);
  assert.ok(!INDEX_HTML.includes(`?v=${ver - 1}`));
  assert.ok(APP_JS.includes(`const APP_VERSION = 'v${ver}';`));
  assert.ok(APP_JS.includes(`./sw.js?v=${ver}`));
  assert.ok(!APP_JS.includes(`./sw.js?v=${ver - 1}`));
  assert.equal(PKG.version, `${ver}.0.0`);
  assert.ok(PKG.scripts.test.includes('tests/test_v30.mjs'));
  assert.ok(README.includes('**v30**'));
  assert.ok(README.includes(`**v${ver}**`));
});

test('A2. 무관 영역 계약 유지 — F11QR_FUEL_TANK_L 70 · 탱크 기본 67 · qr-codec/qr-scanner 계약 · gas/Code.gs', () => {
  const qr = read('js/qr-codec.js');
  const cfg = read('js/config.js');
  const scanner = read('js/qr-scanner.js');
  assert.ok(qr.includes('F11QR_FUEL_TANK_L = 70'));
  assert.ok(cfg.includes('tankCapacityL: 67'));
  assert.ok(scanner.includes('pinDeviceId'));
  assert.ok(qr.includes('export function r4ExtToObdCols'));
  assert.ok(APP_JS.includes('카메라가 중단되었습니다 — 렌즈를 바꾸거나 사진첩에서 불러오세요.'));
  assert.ok(fs.existsSync(path.join(ROOT, 'gas/Code.gs')));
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

/* -------------------------------------------------------------------------- */
/* B. 버튼 라벨 — 모든 괄호 설명·건수 제거                                         */
/* -------------------------------------------------------------------------- */
test('B1. 공용 토글 헬퍼 라벨 — `더 보기` ↔ `접기`, `전체 보기` (괄호 설명·건수 0)', () => {
  const sandbox = { console };
  vm.createContext(sandbox);
  const code = [
    'const OBD_RECENT_COLLAPSED_COUNT = 3;',
    'const OBD_EXPANDED_LIMIT = 10;',
    extractFn(APP_JS, 'esc'),
    extractFn(APP_JS, 'recentToggleHtml_'),
    extractFn(APP_JS, 'allMoreBtnHtml_'),
    extractFn(APP_JS, 'moreToggleHtml_'),
    'globalThis.__api = { recentToggleHtml_, allMoreBtnHtml_, moreToggleHtml_ };'
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v30-helpers]' });
  const api = sandbox.__api;

  const c = api.recentToggleHtml_('t', 'c', false, 41);
  assert.ok(c.includes('<span>더 보기</span>'));
  assert.ok(!c.includes('(') && !c.includes('건'), '괄호·건수 없음');
  assert.ok(c.includes('aria-expanded="false"') && c.includes('stroke-width="1.5"'));
  const e = api.recentToggleHtml_('t', 'c', true, 41);
  assert.ok(e.includes('<span>접기</span>'));
  assert.ok(!e.includes('(') && !e.includes('건'));
  assert.ok(e.includes('aria-expanded="true"'));

  const all = api.allMoreBtnHtml_('b', 15);
  assert.ok(all.includes('<span>전체 보기</span>'));
  assert.ok(!all.includes('(') && !all.includes('건'));
  assert.ok(all.includes('record-all-btn'));
  assert.equal(api.allMoreBtnHtml_('b', 10), '');
  assert.equal(api.allMoreBtnHtml_('b', 9), '');

  const mt = api.moreToggleHtml_('m', 'ct', false);
  assert.ok(mt.includes('<span>더 보기</span>') && !mt.includes('('));
  const mt2 = api.moreToggleHtml_('m', 'ct', true);
  assert.ok(mt2.includes('<span>접기</span>') && !mt2.includes('('));
  for (const html of [c, e, all, mt, mt2]) assert.ok(!EMOJI_RE.test(html), '이모지 0');
});

test('B2. 소스 전체에 버튼 라벨 괄호 문구 0 — `더 보기 (…`·`접기 (…`·`전체 보기 (…`·`더보기 (…`', () => {
  for (const needle of ['더 보기 (', '더보기 (', '접기 (', '전체 보기 (']) {
    assert.ok(!APP_JS.includes(needle), `app.js 에 '${needle}' 없음`);
  }
  for (const needle of ["'더 보기 (보조 항목)'", "'더 보기 (세부 항목)'", "'더 보기 (전체", "'접기 (최근", "'전체 보기 (총"]) {
    assert.ok(!APP_JS.includes(needle), `app.js 에 ${needle} 없음`);
  }
  assert.ok(!INDEX_HTML.includes('더 보기 ('), 'index.html 버튼 라벨 괄호 없음');
  assert.ok(!INDEX_HTML.includes('전체 보기 ('), 'index.html 전체 보기 괄호 없음');
  // 1탭 전체 기록 더 보기 버튼
  const recFn = extractFn(APP_JS, 'renderRecordList_');
  assert.ok(recFn.includes('<span>더 보기</span>'));
  assert.ok(!recFn.includes('(+${page.nextCount}건)'));
  // 1탭 최근 정비·OBD 로그 토글
  const recentFn = extractFn(APP_JS, 'renderRecentLogs');
  assert.ok(recentFn.includes("expanded ? '접기' : '더 보기'"));
  assert.ok(!recentFn.includes('접기 (최근'));
  assert.ok(!recentFn.includes('더보기 (전체'));
  // index.html 의 헤더 pill 버튼은 `전체 보기` 만
  for (const m of INDEX_HTML.matchAll(/class="pill-btn"[^>]*>([^<]*)</g)) {
    assert.equal(m[1].trim(), '전체 보기', 'pill 버튼 라벨은 전체 보기만');
  }
});

/* -------------------------------------------------------------------------- */
/* C. 트립별 구간연비 — 좌우 2칸 카드 → 최근 1건 → 더 보기                         */
/* -------------------------------------------------------------------------- */
function preciseScans(n = 12) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const hours = String(8 + i).padStart(2, '0');
    out.push({
      tx_id: `nbt_20261230_${hours}0000_${1000 + i}`,
      scanned_at: `2026-12-30T${String(i + 2).padStart(2, '0')}:00:00Z`,
      odometer_km: 179000 + i * 15,
      trip_km: 15 + (i % 5),
      trip_fuel_l: 1.0 + (i % 3) * 0.1
    });
  }
  return out;
}

function createTripHarness() {
  const els = {
    tripMpgBody: { innerHTML: '' },
    tripMpgMeta: { textContent: '' }
  };
  const modal = { title: '', html: '' };
  const sandbox = {
    console,
    $: (id) => {
      if (id === 'tripMpgToggle' && els.tripMpgBody.innerHTML.includes('id="tripMpgToggle"')) return { addEventListener: () => {} };
      if (id === 'tripMpgAllMore' && els.tripMpgBody.innerHTML.includes('id="tripMpgAllMore"')) return { addEventListener: () => {} };
      return els[id] || null;
    },
    state: { obdScans: [], tripMpgExpanded: false },
    computeTripFuelEfficiency,
    formatNumber,
    formatKstTimestamp_,
    openModal: (title, html) => { modal.title = title; modal.html = html; }
  };
  vm.createContext(sandbox);
  const code = [
    'const OBD_RECENT_COLLAPSED_COUNT = 3;',
    'const OBD_EXPANDED_LIMIT = 10;',
    'const TRIP_MPG_COLLAPSED_COUNT = 1;',
    extractFn(APP_JS, 'esc'),
    extractFn(APP_JS, 'shortKst_'),
    extractFn(APP_JS, 'tripMpgDate_'),
    extractFn(APP_JS, 'fmtTripQty_'),
    extractFn(APP_JS, 'fmtTripMpg_'),
    extractFn(APP_JS, 'fmtTripFuelL_'),
    extractFn(APP_JS, 'tripSegDeltaText_'),
    extractFn(APP_JS, 'tripMpgRowHtml_'),
    extractFn(APP_JS, 'collapseRecentRows_'),
    extractFn(APP_JS, 'recentToggleHtml_'),
    extractFn(APP_JS, 'allMoreBtnHtml_'),
    extractFn(APP_JS, 'moreToggleHtml_'),
    extractFn(APP_JS, 'tripMpgSummaryHtml_'),
    extractFn(APP_JS, 'renderTripMpgCard_'),
    extractFn(APP_JS, 'openTripMpgAllModal_'),
    'globalThis.__api = { renderTripMpgCard_, openTripMpgAllModal_, tripMpgSummaryHtml_, getState: () => state };'
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v30-trip]' });
  return { api: sandbox.__api, els, modal, state: sandbox.state };
}

test('C1. 트립별 구간연비 접힘 — 상단 좌우 2칸 큰 카드(최근 구간 · 가중 평균) → 중복 행 0 → `더 보기` (괄호 0)', () => {
  const h = createTripHarness();
  h.state.obdScans = preciseScans(12);
  const res = computeTripFuelEfficiency(h.state.obdScans);
  assert.equal(res.segmentCount, 12, '정밀 트립 12구간');
  h.api.renderTripMpgCard_();
  const html = h.els.tripMpgBody.innerHTML;
  assert.equal(h.els.tripMpgMeta.textContent, '12구간');
  // 좌우 2칸 큰 카드 (v28 원래 마크업·클래스) · v32: 라벨 단순화
  assert.equal((html.match(/class="metric-cell"/g) || []).length, 2, '요약 2칸');
  assert.ok(html.includes('<div class="metric-grid trip-mpg-summary">'));
  assert.ok(html.includes('<div class="m-label">최근 구간</div>'));
  assert.ok(html.includes('<div class="m-label">평균</div>'));
  assert.ok(!html.includes('가중 평균'), 'v32b: 가중 평균 문구 제거');
  assert.ok(!html.includes('Σkm'), 'v32: 평균 수식 제거');
  assert.ok(html.includes('trip-mpg-cell-sub'), 'v28 카드 서브라인 복원');
  const latest = res.segments[res.segments.length - 1];
  assert.equal((html.match(/class="trip-mpg-row"/g) || []).length, 0, 'v32: 접힘 중복 행 0');
  assert.ok(!html.includes('id="tripMpgList"'), 'v32: 접힘 목록 없음');
  assert.ok(html.includes(`${latest.kmPerL.toFixed(1)}<span class="trip-mpg-unit"> km/L</span>`));
  assert.ok(html.includes(`${res.weightedAvgKmPerL.toFixed(1)}<span class="trip-mpg-unit"> km/L</span>`));
  assert.ok(html.includes('<span>더 보기</span>'));
  assert.ok(!html.includes('더 보기 ('), '괄호 설명·건수 제거');
  assert.ok(!html.includes('field-hint') && !html.includes('trip-mpg-caption') && !html.includes('누적 중'));
  // 순서: 요약 2칸 → 더 보기 (v32: 중복 행 없음)
  assert.ok(html.indexOf('trip-mpg-summary') < html.indexOf('tripMpgToggle'));
  assert.ok(!html.includes('tripMpgAllMore'));
  assert.ok(!EMOJI_RE.test(html));
});

test('C2. 트립별 구간연비 펼침 — 최근 10구간 + `전체 보기` + `접기` (괄호 0)', () => {
  const h = createTripHarness();
  h.state.obdScans = preciseScans(12);
  h.state.tripMpgExpanded = true;
  h.api.renderTripMpgCard_();
  const html = h.els.tripMpgBody.innerHTML;
  assert.equal((html.match(/class="trip-mpg-row"/g) || []).length, 10, '펼침은 최근 10구간');
  assert.ok(html.includes('id="tripMpgAllMore"'));
  assert.ok(html.includes('<span>전체 보기</span>'));
  assert.ok(html.includes('<span>접기</span>'));
  assert.ok(!html.includes('더 보기 (') && !html.includes('접기 (') && !html.includes('전체 보기 ('), '버튼 라벨 괄호 0');
  assert.ok(html.includes('aria-expanded="true"'));
  assert.ok(html.indexOf('tripMpgAllMore') > html.lastIndexOf('class="trip-mpg-row"'));
  assert.ok(html.indexOf('tripMpgToggle') > html.indexOf('tripMpgAllMore'));
});

test('C3. 트립별 구간연비 전체 보기 모달 — 제목·전체 12구간·좌우 2칸 요약 / 10구간 이하 전체 보기 없음 / 0구간 빈 상태', () => {
  const h = createTripHarness();
  h.state.obdScans = preciseScans(12);
  h.api.openTripMpgAllModal_();
  assert.equal(h.modal.title, '트립별 구간연비 전체 (12구간)');
  assert.equal((h.modal.html.match(/class="trip-mpg-row"/g) || []).length, 12);
  assert.equal((h.modal.html.match(/class="metric-cell"/g) || []).length, 2);
  assert.ok(h.modal.html.includes('<div class="m-label">최근 구간</div>'));
  assert.ok(h.modal.html.includes('<div class="m-label">평균</div>'));
  assert.ok(!h.modal.html.includes('가중 평균'), 'v32b: 가중 평균 문구 제거');
  assert.ok(!h.modal.html.includes('Σkm'), 'v32: 수식 제거');
  assert.ok(!EMOJI_RE.test(h.modal.html));

  h.state.obdScans = preciseScans(7);
  h.state.tripMpgExpanded = true;
  h.api.renderTripMpgCard_();
  let html = h.els.tripMpgBody.innerHTML;
  assert.equal((html.match(/class="trip-mpg-row"/g) || []).length, 7);
  assert.ok(!html.includes('tripMpgAllMore'));
  assert.ok(html.includes('<span>접기</span>'));

  h.state.obdScans = [];
  h.api.renderTripMpgCard_();
  html = h.els.tripMpgBody.innerHTML;
  assert.equal(html, '<div class="empty-state">구간연비를 계산할 주행요약이 아직 없습니다.</div>');
  assert.equal(h.els.tripMpgMeta.textContent, '0구간');
});

/* -------------------------------------------------------------------------- */
/* D. R4 진단 스냅샷 — 기본 전 항목 + 펼침 전체 진단 데이터                        */
/* -------------------------------------------------------------------------- */
function decodedV2Trip() {
  const vecs = JSON.parse(read('tests/f11qr_v2_vectors.json'));
  return decodeF11QrPage(parseF11QrText(vecs[0].qr)).trips[0];
}

function row30FromTrip(trip = decodedV2Trip(), extraRaw = {}) {
  const rawObj = { ...JSON.parse(trip.raw_json || '{}'), ...extraRaw };
  const rawTrip = { ...trip, raw_json: JSON.stringify(rawObj) };
  return {
    tx_id: trip.tx_id,
    scanned_at: trip.scanned_at,
    source: trip.source,
    odometer_km: 179861,
    battery_v: trip.battery_v,
    coolant_c: trip.coolant_c,
    raw_json: JSON.stringify(rawTrip)
  };
}

function createR4Harness() {
  let toggleHandler = null;
  const els = {
    r4SnapshotBody: { innerHTML: '' },
    r4SnapshotSub: { textContent: '대기 중' }
  };
  const sandbox = {
    console,
    $: (id) => {
      if (id === 'r4MoreToggle') {
        if (!els.r4SnapshotBody.innerHTML.includes('id="r4MoreToggle"')) return null;
        return { addEventListener: (type, fn) => { if (type === 'click') toggleHandler = fn; } };
      }
      return els[id] || null;
    },
    state: { obdScans: [], qrTrips: [], r4AuxExpanded: false },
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
    extractFn(APP_JS, 'clutchAdaptVal_'),
    extractFn(APP_JS, 'clutchAdaptText_'),
    extractFn(APP_JS, 'mergeScanRawFallback_'),
    extractFn(APP_JS, 'hasR4Data_'),
    extractFn(APP_JS, 'pickLatestR4Record_'),
    extractFn(APP_JS, 'r4DiagSpec_'),
    extractFn(APP_JS, 'r4DefaultShownKeys_'),
    extractFn(APP_JS, 'r4IsMetaKey_'),
    extractFn(APP_JS, 'r4DiagCanonicalKey_'),
    extractFn(APP_JS, 'r4DiagOrder_'),
    extractFn(APP_JS, 'r4FlattenDiag_'),
    extractFn(APP_JS, 'r4DiagValueText_'),
    extractFn(APP_JS, 'r4DiagRows_'),
    extractFn(APP_JS, 'moreToggleHtml_'),
    extractFn(APP_JS, 'renderR4SnapshotCard_'),
    'globalThis.__api = { r4DiagRows_, r4FlattenDiag_, renderR4SnapshotCard_, pickLatestR4Record_, getState: () => state };'
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v30-r4]' });
  return {
    els,
    api: sandbox.__api,
    state: sandbox.state,
    clickToggle: () => { assert.ok(toggleHandler, 'R4 더 보기 토글 핸들러'); toggleHandler(); }
  };
}

function labelVal(html, label) {
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`<div class="m-label[^"]*">${esc}</div>\\s*<div class="m-val"[^>]*>([^<]*)</div>`).exec(html);
  return m ? m[1] : null;
}

test('D1. R4 기본 화면 — v29 핵심 9칸 + 접혀 있던 보조 6칸 + 8HP 클러치 표 전부 노출 · 펼침은 hidden + `더 보기`', () => {
  const h = createR4Harness();
  h.state.obdScans = [row30FromTrip()];
  h.api.renderR4SnapshotCard_();
  const html = h.els.r4SnapshotBody.innerHTML;
  assert.ok(html.includes('r4-core-head'));
  assert.ok(html.includes('인젝터 보정량 (mg/hub)'));
  assert.equal((html.match(/class="inj-box /g) || []).length, 4);
  // 핵심 9칸
  assert.equal(labelVal(html, '인젝터 편차'), '2.4 mg');
  assert.equal(labelVal(html, '레일 최대편차'), '18 bar');
  assert.equal(labelVal(html, '부스트 최대편차'), '0.14 bar');
  assert.equal(labelVal(html, '오일레벨'), '64.2 mm');
  assert.equal(labelVal(html, 'IBS 전압'), '14.28 V');
  assert.equal(labelVal(html, '발전기 최대'), '94 A');
  assert.equal(labelVal(html, 'TC 오일 열화도'), '48,200');
  assert.equal(labelVal(html, 'TC 클러치 마모도'), '315');
  assert.equal(labelVal(html, 'DPF 차압 / 재생 주기'), '11.4 hPa · 520 km');
  // v29 에서 `더 보기`로 접혀 있던 보조 6칸
  assert.equal(labelVal(html, '최고 연료온'), '46°C');
  assert.equal(labelVal(html, 'EGR 개도율'), '28.4%');
  assert.equal(labelVal(html, '공회전 MAF'), '38.6 kg/h');
  assert.equal(labelVal(html, 'IBS 전류'), '12.4 A');
  assert.equal(labelVal(html, '배터리 온도'), '18°C');
  assert.equal(labelVal(html, '트립 연료소모'), '-');
  // 8HP 클러치 표도 기본 노출
  assert.ok(html.includes('clutch-table'));
  assert.ok(html.includes('Clutch A') && html.includes('Clutch E'));
  assert.ok(html.includes('>120<') && html.includes('>110<'));
  // 기본 그리드 15칸 · 기본 화면에 펼침 그리드 없음 (hidden)
  const coreHtml = html.slice(html.indexOf('class="r4-metric-grid r4-core-grid"'), html.indexOf('<div class="r4-clutch"'));
  assert.equal((coreHtml.match(/class="metric-cell"/g) || []).length, 15, '기본 15칸');
  assert.ok(html.includes('<div id="r4AllBody" class="r4-aux hidden">'));
  assert.ok(html.includes('id="r4MoreToggle"'));
  assert.ok(html.includes('<span>더 보기</span>'));
  assert.ok(!html.includes('더 보기 ('));
  assert.ok(html.includes('aria-expanded="false"'));
  assert.ok(!html.includes('>접기<'));
  assert.ok(!EMOJI_RE.test(html));
});

test('D2. R4 더 보기 펼침 — 해당 레코드의 모든 진단 데이터(v1 기본 25필드 + v2 확장 + raw_json 중첩) 한글 라벨로 노출', () => {
  const h = createR4Harness();
  h.state.obdScans = [row30FromTrip()];
  h.api.renderR4SnapshotCard_();
  const html = h.els.r4SnapshotBody.innerHTML;
  const allIdx = html.indexOf('id="r4AllBody"');
  assert.ok(allIdx > 0);
  const allHtml = html.slice(allIdx);
  // v1 기본 필드 (한글 라벨 + 값)
  assert.equal(labelVal(allHtml, '주행거리'), '179,861 km');
  assert.equal(labelVal(allHtml, '트립 거리'), '28 km');
  assert.equal(labelVal(allHtml, '트립 시간'), '42 분');
  assert.equal(labelVal(allHtml, '평균 소비'), '6.4 L/100km');
  assert.equal(labelVal(allHtml, '샘플 수'), '184');
  assert.equal(labelVal(allHtml, '연료량'), '42.4 L');
  assert.equal(labelVal(allHtml, '연료 잔량'), '60.6%');
  assert.equal(labelVal(allHtml, '주행 가능 거리'), '612 km');
  assert.equal(labelVal(allHtml, '배터리 SOC'), '84%');
  assert.equal(labelVal(allHtml, '배터리 전압'), '14.32 V');
  assert.equal(labelVal(allHtml, '평균 배터리 전압'), '14.32 V');
  assert.equal(labelVal(allHtml, '최저 배터리 전압'), '12.18 V');
  assert.equal(labelVal(allHtml, '냉각수 온도'), '88°C');
  assert.equal(labelVal(allHtml, '오일 온도'), '94.4°C');
  assert.equal(labelVal(allHtml, '흡기 온도'), '21°C');
  assert.equal(labelVal(allHtml, 'ATF 온도'), '74°C');
  assert.equal(labelVal(allHtml, '시동 냉각수 온도'), '6°C');
  assert.equal(labelVal(allHtml, '75°C 도달'), '420 초');
  assert.equal(labelVal(allHtml, '최고 냉각수 온도'), '92°C');
  assert.equal(labelVal(allHtml, '최고 엔진오일 온도'), '98.2°C');
  assert.equal(labelVal(allHtml, '최고 ATF 온도'), '79°C');
  assert.equal(labelVal(allHtml, '최고 EGT'), '412°C');
  assert.equal(labelVal(allHtml, '최대 부스트'), '1.48 bar');
  assert.equal(labelVal(allHtml, '부스트'), '1.48 bar');
  assert.equal(labelVal(allHtml, '부하 차압'), '142.8 hPa');
  assert.equal(labelVal(allHtml, 'DPF 수트'), '18.74 g');
  assert.equal(labelVal(allHtml, 'DPF 애쉬'), '23.42 g');
  assert.equal(labelVal(allHtml, '냉간 시동'), '예');
  assert.equal(labelVal(allHtml, 'DPF 유효'), '예');
  assert.equal(labelVal(allHtml, '배터리 카운트'), '예');
  assert.equal(labelVal(allHtml, 'DPF 재생 중단'), '아니오');

  // 기본 화면에 이미 뜬 항목은 펼침에서 중복 노출하지 않는다
  const rows = h.api.r4DiagRows_(h.api.pickLatestR4Record_().rec);
  const labels = rows.map(([label]) => label);
  assert.equal(new Set(labels).size, labels.length, '펼침 라벨 중복 0');
  for (const shownLabel of ['인젝터 편차', '레일 최대편차', '오일레벨', 'IBS 전압', '최고 연료온', 'EGR 개도율', '공회전 MAF', 'IBS 전류', '배터리 온도', '트립 연료소모', 'DPF 차압 / 재생 주기']) {
    assert.ok(!labels.includes(shownLabel), `기본 노출 '${shownLabel}' 은 펼침에 없음`);
  }
  // raw_json 중첩 축약 키(dpf_soot·dpf_since_km·dpf_avg_km)가 영문 키명·중복으로 새지 않는다
  assert.ok(!allHtml.includes('>dpf_soot<') && !allHtml.includes('>dpf_since_km<') && !allHtml.includes('>dpf_avg_km<'));
  assert.equal((allHtml.match(/<div class="m-label[^"]*">DPF 수트<\/div>/g) || []).length, 1, 'DPF 수트 1회');
  // 토글 라벨 `더 보기` → 클릭하면 펼침(`접기`) → 다시 `더 보기`
  assert.ok(html.includes('<span>더 보기</span>'));
  h.clickToggle();
  assert.equal(h.state.r4AuxExpanded, true);
  let html2 = h.els.r4SnapshotBody.innerHTML;
  assert.ok(html2.includes('<div id="r4AllBody" class="r4-aux">'));
  assert.ok(html2.includes('<span>접기</span>'));
  assert.ok(html2.includes('aria-expanded="true"'));
  assert.ok(!html2.includes('더 보기 ('));
  h.clickToggle();
  assert.equal(h.state.r4AuxExpanded, false);
  assert.ok(h.els.r4SnapshotBody.innerHTML.includes('<div id="r4AllBody" class="r4-aux hidden">'));
});

test('D3. R4 펼침 — 모르는 원본 키는 키명 그대로 · 중첩 JSON 문자열 파싱 · DTC pending 표시 · 빈 레코드는 토글 없음', () => {
  const h = createR4Harness();
  h.state.obdScans = [row30FromTrip(decodedV2Trip(), {
    custom_diag_key: 77,
    nested_block: '{"sub_a": 3, "sub_b": "ok"}',
    dtc_pending: ['P0401', 'P2002'],
    fuel_l: 42.4
  })];
  h.api.renderR4SnapshotCard_();
  const html = h.els.r4SnapshotBody.innerHTML;
  const allHtml = html.slice(html.indexOf('id="r4AllBody"'));
  assert.equal(labelVal(allHtml, 'custom_diag_key'), '77', '모르는 키는 키명 표시');
  assert.equal(labelVal(allHtml, 'nested_block.sub_a'), '3', '중첩 JSON 파싱');
  assert.equal(labelVal(allHtml, 'nested_block.sub_b'), 'ok');
  assert.equal(labelVal(allHtml, 'DTC Pending'), 'P0401, P2002');
  assert.ok(!EMOJI_RE.test(html));

  // 모든 값 결측(qr_version 2만) → 기본 15칸 `-` 유지 · 추가 진단 데이터 없음 → 토글 없음
  h.state.obdScans = [{ tx_id: 'nbt_empty', scanned_at: '2026-12-30T06:31:13Z', raw_json: JSON.stringify({ qr_version: 2 }) }];
  h.api.renderR4SnapshotCard_();
  const emptyHtml = h.els.r4SnapshotBody.innerHTML;
  const corePart = emptyHtml.slice(emptyHtml.indexOf('class="r4-metric-grid r4-core-grid"'));
  assert.equal((corePart.match(/class="metric-cell"/g) || []).length, 15, '기본 15칸 유지');
  assert.ok(emptyHtml.includes('DTC 없음'));
  assert.ok(!emptyHtml.includes('r4MoreToggle'));
  assert.ok(!EMOJI_RE.test(emptyHtml));
});

/* -------------------------------------------------------------------------- */
/* E. OBD 데이터 분석 — 세부 항목 토글 라벨 괄호 제거                              */
/* -------------------------------------------------------------------------- */
test('E1. OBD 데이터 분석 토글 — `더 보기` ↔ `접기` (세부 항목·괄호 0) · 세부 sub 는 펼침에만', () => {
  const summary = { innerHTML: '', querySelectorAll: () => [] };
  const meta = { textContent: '' };
  let toggleHandler = null;
  const sandbox = {
    console,
    $: (id) => {
      if (id === 'obdAnalysisSummary') return summary;
      if (id === 'obdAnalysisMeta') return meta;
      if (id === 'obdAnalysisToggle') {
        if (!summary.innerHTML.includes('id="obdAnalysisToggle"')) return null;
        return { addEventListener: (type, fn) => { if (type === 'click') toggleHandler = fn; } };
      }
      return null;
    },
    OBD_INSIGHT_STATUS: { ok: { label: '정상', cls: 'emerald' }, watch: { label: '관찰', cls: 'amber' }, check: { label: '확인', cls: 'rose' } },
    ICON_CHEVRON: '<svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>',
    analyzeObdScans_: () => ({
      total: 15, drivingCount: 12, idleCount: 3, negDiffpCount: 1, noiseNote: '음수 차압 1건 제외',
      insights: [
        { key: 'battery', title: '배터리', status: 'ok', value: '평균 14.1V', sub: '12.30 15:31 · SOC 78%', scan: null },
        { key: 'dpf', title: 'DPF 재생', status: 'watch', value: '수트 19.20g', sub: '재생 감지', note: '설명', scan: null }
      ]
    }),
    findScanByTx_: () => null,
    openObdScanDetailModal_: () => {},
    esc: (s) => String(s)
  };
  vm.createContext(sandbox);
  const code = [
    'let state = { obdScans: [{ tx_id: "tx1" }], obdAnalysisExpanded: false };',
    extractFn(APP_JS, 'moreToggleHtml_'),
    extractFn(APP_JS, 'renderObdAnalysisSummary'),
    'globalThis.__api = { renderObdAnalysisSummary, getState: () => state };'
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v30-analysis]' });
  sandbox.__api.renderObdAnalysisSummary();
  let html = summary.innerHTML;
  assert.ok(html.includes('<span>더 보기</span>'));
  assert.ok(!html.includes('세부 항목') && !html.includes('더 보기 ('));
  assert.ok(!html.includes('obd-insight-sub'));
  toggleHandler();
  html = summary.innerHTML;
  assert.ok(html.includes('<span>접기</span>'));
  assert.ok(html.includes('SOC 78%'));
  assert.ok(!html.includes('더 보기 (') && !html.includes('접기 (') && !html.includes('전체 보기 ('), '버튼 라벨 괄호 0');
  toggleHandler();
  assert.ok(!summary.innerHTML.includes('obd-insight-sub'));
});

/* -------------------------------------------------------------------------- */
/* F. 최신 스캔 이력 · iDrive QR 회수 — 같은 규칙 · 버튼 라벨 괄호 0               */
/* -------------------------------------------------------------------------- */
test('F1. 최신 스캔 이력·QR 회수 소스 계약 — 3→10건 접기 · 10건 초과 전체 보기 · 라벨 괄호 0', () => {
  const tabObd = extractFn(APP_JS, 'renderTabObd');
  assert.ok(tabObd.includes('collapseRecentRows_(list, histExpanded)'));
  assert.ok(tabObd.includes("recentToggleHtml_('obdHistoryToggle', 'obdHistoryList', histExpanded, list.length)"));
  assert.ok(tabObd.includes("allMoreBtnHtml_('obdHistoryAllMore', list.length)"));
  assert.ok(tabObd.includes('histAllBtnHtml + histToggleHtml'));
  assert.ok(tabObd.includes("openAllCollectedDataModal_('all')"));
  const qrFn = extractFn(APP_JS, 'renderQrInbox');
  assert.ok(qrFn.includes("recentToggleHtml_('qrInboxToggle', 'qrInboxList', expanded, list.length)"));
  assert.ok(qrFn.includes("allMoreBtnHtml_('qrInboxAllMore', list.length)"));
  assert.ok(qrFn.includes("openAllCollectedDataModal_('qr')"));
  assert.ok(!tabObd.includes('더 보기 (') && !qrFn.includes('더 보기 ('));
  for (const name of ['recentToggleHtml_', 'allMoreBtnHtml_', 'moreToggleHtml_']) {
    const f = extractFn(APP_JS, name);
    assert.ok(f.includes('stroke-width="1.5"'), `${name} 1.5px SVG`);
    assert.ok(!EMOJI_RE.test(f), `${name} 이모지 0`);
  }
});

/* -------------------------------------------------------------------------- */
/* G. 공통 규칙 · CSS                                                            */
/* -------------------------------------------------------------------------- */
test('G1. collapseRecentRows_ — 접힘 3건 / 펼침 10건 상한 / 트립연비 접힘 1건', () => {
  const sandbox = { console };
  vm.createContext(sandbox);
  const code = [
    'const OBD_RECENT_COLLAPSED_COUNT = 3;',
    'const OBD_EXPANDED_LIMIT = 10;',
    'const TRIP_MPG_COLLAPSED_COUNT = 1;',
    extractFn(APP_JS, 'collapseRecentRows_'),
    'globalThis.__api = { collapseRecentRows_ };'
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v30-collapse]' });
  const api = sandbox.__api;
  const items = Array.from({ length: 15 }, (_, i) => ({ n: i }));
  assert.deepEqual(api.collapseRecentRows_(items, false).map((x) => x.n), [0, 1, 2]);
  assert.equal(api.collapseRecentRows_(items, true).length, 10, '펼침은 최근 10건 상한');
  assert.deepEqual(api.collapseRecentRows_(items, false, 1).map((x) => x.n), [0], '트립연비 접힘 1건');
  assert.equal(api.collapseRecentRows_(items, true, 1).length, 10);
});

test('G2. CSS — v30 R4 클러치·진단 그리드 · 트립연비 2칸 요약 스타일 존재', () => {
  for (const needle of ['.trip-mpg-summary', '.trip-mpg-cell-sub', '.r4-clutch .clutch-table', '.r4-diag-grid .metric-cell .m-val', '#r4SnapshotBody > .log-toggle']) {
    assert.ok(CSS.includes(needle), `css 에 ${needle}`);
  }
  assert.ok(!CSS.includes('.trip-mpg-summary.single'), 'v29 단일 칸 CSS 제거');
});
