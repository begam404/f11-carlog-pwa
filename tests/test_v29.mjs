/**
 * F11 차계부 v29 단위 테스트 — OBD 탭 개편
 *  A. 버전 범프 v29 일관성(sw.js·index.html·js/app.js·package.json·README) · 무관 영역 계약 유지
 *  B. 최종 OBD 탭 카드 순서 6개 (QR 회수 → R4 진단 스냅샷 → OBD 데이터 분석 → 트립별 구간연비 → 최신 스캔 이력 → OBD 스캔+주행요약 가져오기 병합)
 *  C. iDrive QR 회수 — 업로드 실패/대기 건만 목록 표시 · 0건이면 빈 목록/숨김 · 재전송 버튼 조건부 · 헤더 count 생략
 *  D. R4 진단 스냅샷 — 1·2순위 핵심 기본 노출 + 3순위 보조 `더 보기 (보조 항목)` 접기 (DTC·인젝터 편차·레일·DPF·IBS·발전기·TC·오일레벨·부스트)
 *  E. OBD 데이터 분석 — 설명 문구 전부 제거 · 핵심 3항목 기본 + `더 보기 (세부 항목)` 접기
 *  F. 트립별 구간연비 — 요약 가중평균만 · 최근 1건 기본 → 더 보기 10구간 → 전체 보기(모달) · 설명/서브통계 제거
 *  G. 최신 스캔 이력 — 기본 3건 → 더 보기 10건 → 전체 보기 · 공통 접기 헬퍼(.log-toggle + 1.5px SVG)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeTripFuelEfficiency, formatNumber, formatKstTimestamp_ } from '../js/calc.js';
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
/* A. 버전 범프 v29 · 무관 영역                                                  */
/* -------------------------------------------------------------------------- */
test('A1. v29 버전 범프 일관성 — sw.js · index.html · app.js · package.json · README (v29 이상, 파일 간 버전 동일)', () => {
  // v30+: 릴리스마다 버전이 올라가므로 v29 이상인지 + 파일 간 버전이 모두 같은지만 확인한다(현재 버전 고정은 최신 릴리스 테스트가 한다)
  const cache = SW_JS.match(/const CACHE_NAME = 'f11-carlog-v(\d+)';/);
  assert.ok(cache, 'sw.js CACHE_NAME 형식');
  const ver = Number(cache[1]);
  assert.ok(ver >= 29, `버전이 v29 이상이어야 한다: v${ver}`);
  assert.ok(!SW_JS.includes(`f11-carlog-v${ver - 1}`));
  assert.equal((INDEX_HTML.match(new RegExp(`\\?v=${ver}`, 'g')) || []).length, 4, `index.html ?v=${ver} 는 4곳`);
  assert.ok(!INDEX_HTML.includes(`?v=${ver - 1}`));
  assert.ok(APP_JS.includes(`const APP_VERSION = 'v${ver}';`));
  assert.ok(APP_JS.includes(`./sw.js?v=${ver}`));
  assert.ok(!APP_JS.includes(`./sw.js?v=${ver - 1}`));
  assert.equal(PKG.version, `${ver}.0.0`);
  assert.ok(PKG.scripts.test.includes('tests/test_v29.mjs'));
  assert.ok(README.includes('**v29**'));
  assert.ok(README.includes(`**v${ver}**`));
});

test('A2. 무관 영역 계약 유지 — F11QR_FUEL_TANK_L 70 · 탱크 기본 67 · qr-codec/qr-scanner/gas/Code.gs 무변경 계약', () => {
  const qr = read('js/qr-codec.js');
  const cfg = read('js/config.js');
  const scanner = read('js/qr-scanner.js');
  assert.ok(qr.includes('F11QR_FUEL_TANK_L = 70'));
  assert.ok(cfg.includes('tankCapacityL: 67'));
  assert.ok(scanner.includes('pinDeviceId'));
  assert.ok(APP_JS.includes('카메라가 중단되었습니다 — 렌즈를 바꾸거나 사진첩에서 불러오세요.'));
  assert.ok(qr.includes('export function r4ExtToObdCols'));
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
/* B. OBD 탭 최종 카드 순서 (정확히 6개)                                          */
/* -------------------------------------------------------------------------- */
test('B1. OBD 탭 최상위 카드 6개 — iDrive QR 회수 → R4 진단 스냅샷 → OBD 데이터 분석 → 트립별 구간연비 → 최신 스캔 이력 → OBD 스캔+주행요약 가져오기', () => {
  const obd = obdSectionHtml_();
  const ids = [...obd.matchAll(/<div (?:class="card" )?id="(qrScanCard|r4SnapshotCard|obdAnalysisCard|tripMpgCard|obdHistoryCard|obdScanCard)"/g)].map((m) => m[1]);
  assert.deepEqual(ids, ['qrScanCard', 'r4SnapshotCard', 'obdAnalysisCard', 'tripMpgCard', 'obdHistoryCard', 'obdScanCard']);
  // 최상위 카드(.card)는 정확히 6개 + 숨김 결과 카드는 병합 카드 내부(#obdResultCard)
  assert.equal((obd.match(/^      <div (?:class="card" id="[a-zA-Z]+"|id="r4SnapshotCard" class="card")>/gm) || []).length, 6, '최상위 .card 카드 정확히 6개');
  const titles = [...obd.matchAll(/<h2 class="card-title">([^<]+)<\/h2>/g)].map((m) => m[1]);
  assert.deepEqual(titles, ['iDrive QR 회수', 'R4 진단 스냅샷', 'OBD 데이터 분석', '트립별 구간연비', '최신 스캔 이력', 'OBD 스캔', '스캔 결과']);
  // 병합 카드 = OBD 스캔 + 주행요약 가져오기 + 숨김 스캔 결과
  const scanIdx = obd.indexOf('id="obdScanCard"');
  const after = obd.slice(scanIdx);
  assert.ok(after.includes('id="btnObdScan"') && after.includes('BLE 스캔'));
  assert.ok(after.includes('id="tripImportCard"'));
  assert.ok(after.includes('id="tripJsonFile"') && after.includes('id="btnSaveTripJson"'));
  assert.ok(after.includes('id="obdResultCard" class="scan-result hidden"'), '스캔 결과 카드는 hidden 상태로 병합 카드 안');
  assert.ok(after.includes('id="obdMetricsGrid"') && after.includes('id="obdDtcBox"'));
  // R4 카드는 iDrive QR 회수 바로 아래
  const qrIdx = obd.indexOf('id="qrScanCard"');
  const r4Idx = obd.indexOf('id="r4SnapshotCard"');
  const between = obd.slice(qrIdx, obd.lastIndexOf('<div', r4Idx));
  assert.ok(!/<div[^>]*class="(?:card|obd-action-card|obd-scan-card)"/.test(between));
  assert.ok(!EMOJI_RE.test(obd), 'OBD 탭 HTML 이모지 0');
});

test('B2. 트립별 구간연비·OBD 데이터 분석 카드 — 설명 문구(field-hint·analysis-note·trip-mpg-caption) 0', () => {
  const obd = obdSectionHtml_();
  assert.ok(!obd.includes('field-hint'));
  assert.ok(!obd.includes('trip-mpg-caption'));
  const analysisFn = extractFn(APP_JS, 'renderObdAnalysisSummary');
  assert.ok(!analysisFn.includes('class="analysis-note'), '실주행 N건 기준 문구 제거');
  assert.ok(!analysisFn.includes('class="analysis-noise'), '음수 차압 안내 문구 제거');
  assert.ok(!analysisFn.includes('${it.note'), '인사이트 설명 note 제거');
  const tripFn = extractFn(APP_JS, 'renderTripMpgCard_');
  assert.ok(!tripFn.includes('trip-mpg-caption'), '캡션 제거');
  assert.ok(!tripFn.includes('skippedParts'), '건너뜀 서브통계 제거');
  const sumFn = extractFn(APP_JS, 'tripMpgSummaryHtml_');
  assert.ok(sumFn.includes('최근 구간</div>'), 'v30: 좌우 2칸 카드 복원 (좌: 최근 구간)');
  assert.ok(sumFn.includes('<div class="m-label">평균</div>'), 'v32b: 우: 평균 카드');
  assert.ok(!sumFn.includes('가중 평균'), 'v32b: 가중 평균 문구 제거');
  assert.ok(!sumFn.includes('Σkm'), 'v32: 평균 수식 제거');
  assert.ok(sumFn.includes('trip-mpg-summary'), '원래 2칸 요약 클래스');
  assert.ok(!sumFn.includes('single'), 'v29 단일 칸 클래스 없음');
});

/* -------------------------------------------------------------------------- */
/* C. iDrive QR 회수 — 실패/대기 건만                                             */
/* -------------------------------------------------------------------------- */
function createQrHarness() {
  let listHtml = '';
  let toggleHandler = null;
  let toggleEl = null;
  const listEl = {
    classList: makeClassList(['hidden']),
    get innerHTML() { return listHtml; },
    set innerHTML(v) { listHtml = String(v); toggleEl = null; toggleHandler = null; },
    querySelectorAll: () => [],
    addEventListener: () => {}
  };
  const metaEl = { textContent: '', classList: makeClassList(['hidden']) };
  const retryBtn = { textContent: '', classList: makeClassList(['hidden']) };
  const $ = (id) => {
    if (id === 'qrInboxList') return listEl;
    if (id === 'qrInboxMeta') return metaEl;
    if (id === 'btnQrRetryAll') return retryBtn;
    if (id === 'qrInboxToggle') {
      if (!listHtml.includes('id="qrInboxToggle"')) return null;
      if (!toggleEl) toggleEl = { id: 'qrInboxToggle', addEventListener: (type, fn) => { if (type === 'click') toggleHandler = fn; } };
      return toggleEl;
    }
    return null;
  };
  const sandbox = { console, $, openAllCollectedDataModal_: () => {} };
  vm.createContext(sandbox);
  const code = [
    'const OBD_RECENT_COLLAPSED_COUNT = 3;',
    'const OBD_EXPANDED_LIMIT = 10;',
    'const TRIP_MPG_COLLAPSED_COUNT = 1;',
    `const ICON_CHEVRON = '<svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>';`,
    'let state = { qrTrips: [], qrInboxExpanded: false };',
    "function formatTripScannedAt_(t) { return (t && t.scanned_at) || '시각 미기록'; }",
    "function qrTripMetaParts_(t) { return [Number(t.qr_version) === 2 ? 'v2' : '', `${t.trip_km || 0} km`].filter(Boolean); }",
    'function qrStatusBadge_(s) { return `<span class="badge">${s}</span>`; }',
    'function openQrTripDetailModal_() {}',
    'function retryQrTrip_() {}',
    extractFn(APP_JS, 'esc'),
    extractFn(APP_JS, 'isQrPendingStatus_'),
    extractFn(APP_JS, 'collapseRecentRows_'),
    extractFn(APP_JS, 'recentToggleHtml_'),
    extractFn(APP_JS, 'allMoreBtnHtml_'),
    extractFn(APP_JS, 'moreToggleHtml_'),
    extractFn(APP_JS, 'renderQrInbox'),
    'globalThis.__api = { renderQrInbox, setTrips: (t) => { state.qrTrips = t; }, getState: () => state };'
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v29-qr]' });
  return {
    api: sandbox.__api,
    listEl,
    metaEl,
    retryBtn,
    clickToggle: () => { assert.ok(toggleHandler); toggleHandler(); },
    rowCount: () => (listEl.innerHTML.match(/class="record-item tappable"/g) || []).length
  };
}

const qrTrip_ = (i, status, err = '') => ({
  tx_id: `nbt_20261230_1500${String(i).padStart(2, '0')}_${i}`,
  batch_id: i,
  received_at: `2026-12-30T06:${String(i).padStart(2, '0')}:00Z`,
  status,
  retries: 0,
  last_error: err,
  payload: { scanned_at: `2026-12-30 15:${String(i).padStart(2, '0')}`, qr_version: 2, trip_km: 10 + i }
});

test('C1. QR 회수 목록 — UPLOADED·DUPLICATE 성공 건 제외, 실패/대기(FAILED·QUEUED·RECEIVED)만 표시 · 재전송 버튼은 실패/대기 있을 때만', () => {
  const h = createQrHarness();
  h.api.setTrips([
    qrTrip_(1, 'UPLOADED'), qrTrip_(2, 'UPLOADED'), qrTrip_(3, 'DUPLICATE'),
    qrTrip_(4, 'FAILED', '네트워크 오류'), qrTrip_(5, 'QUEUED', '대기 중'), qrTrip_(6, 'RECEIVED'),
    qrTrip_(7, 'UPLOADED')
  ]);
  h.api.renderQrInbox();
  // 최신순(received_at desc): 6 RECEIVED, 5 QUEUED, 4 FAILED → 3건 (기본 최근 3건)
  assert.equal(h.rowCount(), 3);
  assert.equal(h.metaEl.textContent, '대기/실패 3건');
  assert.ok(!h.listEl.innerHTML.includes('UPLOADED'), '성공 건 미표시');
  assert.ok(!h.listEl.innerHTML.includes('DUPLICATE'), '중복 건 미표시');
  assert.ok(h.listEl.innerHTML.includes('FAILED'));
  assert.ok(h.listEl.innerHTML.includes('QUEUED'));
  assert.ok(h.listEl.innerHTML.includes('RECEIVED'));
  assert.ok(!h.listEl.innerHTML.includes('id="qrInboxToggle"'), '3건이면 더보기 없음');
  assert.equal((h.listEl.innerHTML.match(/data-qr-retry=/g) || []).length, 3, '실패/대기 행마다 재전송');
  assert.equal(h.retryBtn.classList.contains('hidden'), false);
  assert.equal(h.retryBtn.textContent, '실패·대기 3건 재전송');
  assert.ok(h.listEl.innerHTML.includes('네트워크 오류'));
});

test('C2. QR 회수 0건(실패/대기 없음) → 목록 비움·숨김 · 헤더 카운트 생략 · 재전송 버튼 숨김', () => {
  const h = createQrHarness();
  h.api.setTrips([qrTrip_(1, 'UPLOADED'), qrTrip_(2, 'DUPLICATE'), qrTrip_(3, 'UPLOADED')]);
  h.api.renderQrInbox();
  assert.equal(h.rowCount(), 0);
  assert.equal(h.listEl.innerHTML, '');
  assert.equal(h.listEl.classList.contains('hidden'), true);
  assert.equal(h.metaEl.textContent, '');
  assert.equal(h.metaEl.classList.contains('hidden'), true);
  assert.equal(h.retryBtn.classList.contains('hidden'), true);
});

test('C3. QR 회수 실패/대기 12건 — 접힘 3건 → 더 보기 펼침 10건 + 맨 아래 `전체 보기` 버튼 · 접기 복귀', () => {
  const h = createQrHarness();
  h.api.setTrips(Array.from({ length: 12 }, (_, i) => qrTrip_(i + 1, 'FAILED', '오류')));
  h.api.renderQrInbox();
  assert.equal(h.rowCount(), 3);
  assert.ok(h.listEl.innerHTML.includes('<span>더 보기</span>'));
  assert.ok(!h.listEl.innerHTML.includes('더 보기 ('), 'v30: 괄호 설명·건수 없음');
  assert.ok(!h.listEl.innerHTML.includes('qrInboxAllMore'));
  h.clickToggle();
  assert.equal(h.rowCount(), 10, '펼침은 최근 10건');
  assert.ok(h.listEl.innerHTML.includes('id="qrInboxAllMore"'));
  assert.ok(h.listEl.innerHTML.includes('<span>전체 보기</span>'));
  assert.ok(h.listEl.innerHTML.includes('<span>접기</span>'));
  assert.ok(!h.listEl.innerHTML.includes('('), 'v30: 버튼 라벨에 괄호 0');
  h.clickToggle();
  assert.equal(h.rowCount(), 3);
});

/* -------------------------------------------------------------------------- */
/* D. R4 진단 스냅샷 — 1·2순위 기본 + 3순위 보조 더 보기                           */
/* -------------------------------------------------------------------------- */
function fullRaw(extra = {}) {
  return JSON.stringify({
    tx_id: 'nbt_20261230_063113_2408541',
    scanned_at: '2026-12-30T06:31:13Z',
    source: 'nbt_most2_trip',
    adapter: 'HU_NBT F11QR v2',
    qr_version: 2,
    inj_c1_mg: -0.32, inj_c2_mg: 0.12, inj_c3_mg: 0.42, inj_c4_mg: -0.18, inj_max_dev_mg: 0.42,
    oil_level_mm: 62.5, max_fuel_temp_c: 42, rail_max_dev_bar: 18, boost_max_dev_bar: 0.08,
    idle_maf_kgh: 46.8, ibs_v: 14.42, ibs_current_a: -2.4, batt_temp_c: 14.3, alt_max_a: 168, egr_pct: 38.5,
    vtg_oil_age: 48200, vtg_wear: 315, trip_fuel_l: 1.25, diffp_idle_hpa: 20, dpf_avg_regen_km: 446,
    clutch_fill_mbar: [1200, 1300, 1250, 1400, 1350],
    clutch_fast_ms: [100, 110, 105, 120, 115],
    ...extra
  });
}

function row29(raw = fullRaw(), top = {}) {
  return {
    tx_id: 'nbt_20261230_063113_2408541',
    scanned_at: '2026-12-30T06:31:13Z',
    source: 'nbt_most2_trip',
    odometer_km: 179861,
    battery_v: 14.3,
    coolant_c: 86,
    raw_json: raw,
    ...top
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
    'globalThis.__api = { hasR4Data_, pickLatestR4Record_, renderR4SnapshotCard_, mergeScanRawFallback_, getState: () => state };'
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v29-r4]' });
  return {
    els,
    api: sandbox.__api,
    state: sandbox.state,
    clickToggle: () => { assert.ok(toggleHandler, 'R4 더 보기 토글 핸들러'); toggleHandler(); }
  };
}

test('D1. R4 기본 화면(v30) — 핵심 9칸 + 보조 6칸 = 15칸 전부 노출 · 8HP 클러치 표도 기본 · 펼침은 hidden + `더 보기`', () => {
  const h = createR4Harness();
  h.state.obdScans = [row29()];
  h.api.renderR4SnapshotCard_();
  const html = h.els.r4SnapshotBody.innerHTML;
  const labelVal = (label) => {
    const m = new RegExp(`<div class="m-label[^"]*">${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</div>\\s*<div class="m-val"[^>]*>([^<]*)</div>`).exec(html);
    return m ? m[1] : null;
  };
  assert.ok(html.includes('DTC 없음'));
  assert.ok(html.includes('r4-core-head'));
  assert.ok(html.includes('인젝터 보정량 (mg/hub)'));
  // C1~C4 컴팩트 4칸
  assert.equal((html.match(/class="inj-box /g) || []).length, 4);
  assert.ok(html.includes('+0.42') && html.includes('-0.32'));
  // 핵심 9칸
  assert.equal(labelVal('인젝터 편차'), '0.42 mg');
  assert.equal(labelVal('레일 최대편차'), '18 bar');
  assert.equal(labelVal('부스트 최대편차'), '0.08 bar');
  assert.equal(labelVal('오일레벨'), '62.5 mm');
  assert.equal(labelVal('IBS 전압'), '14.42 V');
  assert.equal(labelVal('발전기 최대'), '168 A');
  assert.equal(labelVal('TC 오일 열화도'), '48,200');
  assert.equal(labelVal('TC 클러치 마모도'), '315');
  assert.equal(labelVal('DPF 차압 / 재생 주기'), '20 hPa · 446 km');
  // v29에서 접혀 있던 보조 6칸도 기본 화면에 전부 노출
  assert.equal(labelVal('최고 연료온'), '42°C');
  assert.equal(labelVal('EGR 개도율'), '38.5%');
  assert.equal(labelVal('공회전 MAF'), '46.8 kg/h');
  assert.equal(labelVal('IBS 전류'), '-2.4 A');
  assert.equal(labelVal('배터리 온도'), '14.3°C');
  assert.equal(labelVal('트립 연료소모'), '1.25 L');
  const coreStart = html.indexOf('class="r4-metric-grid r4-core-grid"');
  const coreHtml = html.slice(coreStart, html.indexOf('<div id="r4AllBody"'));
  assert.equal((coreHtml.match(/class="metric-cell"/g) || []).length, 15, '기본 화면 15칸(핵심 9 + 보조 6)');
  // 8HP 클러치 표도 기본 노출 + 펼침 영역(#r4AllBody)은 hidden
  assert.ok(html.includes('clutch-table') && html.includes('Clutch E'), '8HP 클러치 표 기본');
  assert.ok(html.includes('<div id="r4AllBody" class="r4-aux hidden">'));
  assert.ok(html.includes('id="r4MoreToggle"'));
  assert.ok(html.includes('aria-expanded="false"'));
  assert.ok(html.includes('<span>더 보기</span>'));
  assert.ok(!html.includes('더 보기 ('));
  assert.ok(!html.includes('>접기<'));
  assert.ok(!EMOJI_RE.test(html), '이모지 0');
});

test('D2. R4 더 보기 펼침(v30) — 기본 화면에 없는 나머지 진단 데이터(주행거리·냉각수·배터리 등) 노출 · 토글 클릭 시 펼침/접힘', () => {
  const h = createR4Harness();
  h.state.obdScans = [row29()];
  h.api.renderR4SnapshotCard_();
  const html = h.els.r4SnapshotBody.innerHTML;
  const auxIdx = html.indexOf('id="r4AllBody"');
  const coreIdx = html.indexOf('class="r4-metric-grid r4-core-grid"');
  assert.ok(auxIdx > coreIdx, '전체 진단 데이터 영역은 기본 그리드 뒤');
  const auxHtml = html.slice(auxIdx);
  assert.ok(auxHtml.includes('주행거리') && auxHtml.includes('179,861 km'));
  assert.ok(auxHtml.includes('냉각수 온도') && auxHtml.includes('86°C'));
  assert.ok(auxHtml.includes('배터리 전압') && auxHtml.includes('14.3 V'));
  // 토글 클릭 → 펼침
  h.clickToggle();
  assert.equal(h.state.r4AuxExpanded, true);
  let html2 = h.els.r4SnapshotBody.innerHTML;
  assert.ok(html2.includes('<div id="r4AllBody" class="r4-aux">'));
  assert.ok(html2.includes('aria-expanded="true"'));
  assert.ok(html2.includes('<span>접기</span>'));
  assert.ok(!html2.includes('더 보기'));
  // 다시 클릭 → 접힘
  h.clickToggle();
  assert.equal(h.state.r4AuxExpanded, false);
  html2 = h.els.r4SnapshotBody.innerHTML;
  assert.ok(html2.includes('<div id="r4AllBody" class="r4-aux hidden">'));
});

test('D3. R4 DTC 있으면 빨강 배지 · 결측 데이터 0이어도 기본 15칸 모두 `-` 유지 · 추가 진단 데이터 없으면 토글 없음', () => {
  const h = createR4Harness();
  h.state.obdScans = [row29(fullRaw({ dtc_codes: 'P0401, P2002' }))];
  h.api.renderR4SnapshotCard_();
  assert.ok(h.els.r4SnapshotBody.innerHTML.includes('DTC P0401, P2002'));
  assert.ok(h.els.r4SnapshotBody.innerHTML.includes('class="badge rose r4-dtc"'));

  // qr_version 2 외 모든 값 결측
  h.state.obdScans = [{ tx_id: 'nbt_empty', scanned_at: '2026-12-30T06:31:13Z', raw_json: JSON.stringify({ qr_version: 2 }) }];
  h.api.renderR4SnapshotCard_();
  const html = h.els.r4SnapshotBody.innerHTML;
  const corePart = html.slice(html.indexOf('class="r4-metric-grid r4-core-grid"'));
  assert.equal((corePart.match(/class="metric-cell"/g) || []).length, 15, '기본 15칸 유지');
  assert.ok(html.includes('DTC 없음'));
  assert.ok(!html.includes('r4MoreToggle'), '추가 진단 데이터 없으면 토글 없음');
  assert.ok(!html.includes('15칸'));
  assert.ok(!EMOJI_RE.test(html));
});

/* -------------------------------------------------------------------------- */
/* E. OBD 데이터 분석 — 설명 제거 · 핵심 3항목 기본 + 세부 더 보기                 */
/* -------------------------------------------------------------------------- */
function createAnalysisHarness() {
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
    OBD_INSIGHT_STATUS: {
      ok: { label: '정상', cls: 'emerald' },
      watch: { label: '관찰', cls: 'amber' },
      check: { label: '확인', cls: 'rose' }
    },
    ICON_CHEVRON: '<svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>',
    analyzeObdScans_: () => ({
      total: 15, drivingCount: 12, idleCount: 3, negDiffpCount: 1, noiseNote: '음수 차압 1건은 센서 오프셋으로 분석에서 자동 제외',
      insights: [
        { key: 'battery', title: '배터리', status: 'ok', value: '평균 14.1V · 최저 12.4V', sub: '12.30 15:31 · SOC 78% · 시동 강하', scan: null },
        { key: 'dpf', title: 'DPF 재생', status: 'watch', value: '수트 19.20g · 애쉬 4.79g', sub: '재생 감지 · 28.00 → 19.20g · 617°C · 12.30 15:31', note: '공회전 차압 20 hPa · 음수 = 센서 오프셋', scan: { tx_id: 'tx1' } },
        { key: 'temp', title: '온도 이상치', status: 'ok', value: '100°C 돌파 없음', sub: '최고 냉각 88 / 오일 95°C', scan: null }
      ]
    }),
    findScanByTx_: () => null,
    openObdScanDetailModal_: () => {},
    esc: (s) => String(s)
  };
  vm.createContext(sandbox);
  const code = [
    extractFn(APP_JS, 'moreToggleHtml_'),
    'let state = { obdScans: [{ tx_id: "tx1" }], obdAnalysisExpanded: false };',
    extractFn(APP_JS, 'renderObdAnalysisSummary'),
    'globalThis.__api = { renderObdAnalysisSummary, getState: () => state, setExpanded: (v) => { state.obdAnalysisExpanded = v; } };'
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v29-analysis]' });
  return {
    api: sandbox.__api,
    summary,
    meta,
    clickToggle: () => { assert.ok(toggleHandler); toggleHandler(); }
  };
}

test('E1. OBD 데이터 분석 — 설명 문구 0(실주행 기준·음수 차압·센서 오프셋 note 없음) · 기본은 핵심 3항목만(세부 sub 숨김) + `더 보기`', () => {
  const h = createAnalysisHarness();
  h.api.renderObdAnalysisSummary();
  const html = h.summary.innerHTML;
  assert.equal(h.meta.textContent, '전체 15건');
  assert.equal((html.match(/class="obd-insight(?: tappable)?"/g) || []).length, 3, '핵심 인사이트 3개');
  assert.ok(html.includes('평균 14.1V · 최저 12.4V'));
  assert.ok(html.includes('수트 19.20g · 애쉬 4.79g'));
  assert.ok(html.includes('100°C 돌파 없음'));
  assert.ok(!html.includes('obd-insight-sub'), '접힘 상태에선 세부(sub) 숨김');
  assert.ok(!html.includes('SOC 78%'));
  assert.ok(!html.includes('실주행 12건 기준'), '설명 문구 제거');
  assert.ok(!html.includes('음수 차압'), '설명 문구 제거');
  assert.ok(!html.includes('센서 오프셋'), '설명 note 제거');
  assert.ok(!html.includes('analysis-note'));
  assert.ok(!html.includes('analysis-noise'));
  assert.ok(html.includes('id="obdAnalysisToggle"'));
  assert.ok(html.includes('aria-expanded="false"'));
  assert.ok(html.includes('<span>더 보기</span>'));
  assert.ok(!html.includes('세부 항목'));
  assert.ok(!html.includes('더 보기 ('));
  assert.ok(!EMOJI_RE.test(html));
});

test('E2. OBD 데이터 분석 — 더 보기 클릭 시 세부(sub) 표시 + `접기`, 다시 클릭 시 접힘', () => {
  const h = createAnalysisHarness();
  h.api.renderObdAnalysisSummary();
  h.clickToggle();
  assert.equal(h.api.getState().obdAnalysisExpanded, true);
  const html = h.summary.innerHTML;
  assert.equal((html.match(/class="obd-insight-sub num"/g) || []).length, 3, '세부 3개 표시');
  assert.ok(html.includes('SOC 78%'));
  assert.ok(html.includes('재생 감지 · 28.00 → 19.20g'));
  assert.ok(html.includes('최고 냉각 88 / 오일 95°C'));
  assert.ok(html.includes('aria-expanded="true"'));
  assert.ok(html.includes('<span>접기</span>'));
  assert.ok(!html.includes('더 보기'));
  assert.ok(html.includes('<span>접기</span>'));
  h.clickToggle();
  assert.equal(h.api.getState().obdAnalysisExpanded, false);
  assert.ok(!h.summary.innerHTML.includes('obd-insight-sub'));
});

/* -------------------------------------------------------------------------- */
/* F. 트립별 구간연비 — 가중평균만 · 최근 1건 → 10구간 → 전체 보기                   */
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
    'globalThis.__api = { renderTripMpgCard_, openTripMpgAllModal_, getState: () => state };'
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v29-trip]' });
  return { api: sandbox.__api, els, modal, state: sandbox.state };
}

test('F1. 트립별 구간연비 접힘 — 요약은 최근 구간 · 가중 평균 카드 2칸 · 중복 행 0 · `더 보기` (설명/서브통계 없음)', () => {
  const h = createTripHarness();
  h.state.obdScans = preciseScans(12);
  const res = computeTripFuelEfficiency(h.state.obdScans);
  assert.equal(res.segmentCount, 12, '정밀 트립 12구간');
  h.api.renderTripMpgCard_();
  const html = h.els.tripMpgBody.innerHTML;
  assert.equal(h.els.tripMpgMeta.textContent, '12구간');
  // v30: 요약 셀 2개 = 좌우 큰 카드(최근 구간 · 가중 평균) · v32: 수식 삭제
  assert.equal((html.match(/class="metric-cell"/g) || []).length, 2);
  assert.ok(html.includes('<div class="m-label">최근 구간</div>'));
  assert.ok(html.includes('<div class="m-label">평균</div>'));
  assert.ok(!html.includes('가중 평균'), 'v32b: 가중 평균 문구 제거');
  assert.ok(!html.includes('Σkm'), 'v32: 평균 수식 제거');
  assert.ok(html.includes(`${res.weightedAvgKmPerL.toFixed(1)}<span class="trip-mpg-unit"> km/L</span>`));
  assert.ok(html.includes('trip-mpg-summary') && !html.includes('trip-mpg-summary single'));
  assert.ok(!html.includes('field-hint'));
  assert.ok(!html.includes('trip-mpg-caption'));
  assert.ok(!html.includes('누적 중'));
  // v32: 접힘에서는 좌측 카드와 중복되는 최근 1건 행을 그리지 않는다
  assert.equal((html.match(/class="trip-mpg-row"/g) || []).length, 0, 'v32: 접힘 중복 행 0');
  assert.ok(!html.includes('id="tripMpgList"'), 'v32: 접힘 목록 없음');
  // 최신 구간이 좌측 카드에 표시
  const latest = res.segments[res.segments.length - 1];
  assert.ok(html.includes(`${latest.kmPerL.toFixed(1)}<span class="trip-mpg-unit"> km/L</span>`));
  assert.ok(html.includes('<span>더 보기</span>'));
  assert.ok(!html.includes('더 보기 ('), 'v30: 괄호 설명·건수 없음');
  assert.ok(html.includes('aria-expanded="false"'));
  assert.ok(!html.includes('tripMpgAllMore'), '접힘에는 전체 보기 버튼 없음');
  assert.ok(!EMOJI_RE.test(html));
  // 순서: 요약 2칸 카드 → 더 보기 (v32: 중복 행 없음)
  assert.ok(html.indexOf('trip-mpg-summary') < html.indexOf('tripMpgToggle'));
});

test('F2. 트립별 구간연비 펼침 — 최근 10구간 + 맨 아래 `전체 보기` + `접기`', () => {
  const h = createTripHarness();
  h.state.obdScans = preciseScans(12);
  h.state.tripMpgExpanded = true;
  h.api.renderTripMpgCard_();
  const html = h.els.tripMpgBody.innerHTML;
  assert.equal((html.match(/class="trip-mpg-row"/g) || []).length, 10, '펼침은 최근 10구간');
  assert.ok(html.includes('id="tripMpgAllMore"'));
  assert.ok(html.includes('<span>전체 보기</span>'));
  assert.ok(html.includes('<span>접기</span>'));
  assert.ok(!html.includes('더 보기 (') && !html.includes('접기 (') && !html.includes('전체 보기 ('), 'v30: 버튼 라벨 괄호 0');
  assert.ok(html.includes('aria-expanded="true"'));
  // 전체 보기 버튼은 목록(10행) 뒤 · 접기 토글은 그 아래
  assert.ok(html.indexOf('tripMpgAllMore') > html.lastIndexOf('class="trip-mpg-row"'));
  assert.ok(html.indexOf('tripMpgToggle') > html.indexOf('tripMpgAllMore'));
});

test('F3. 트립별 구간연비 전체 보기 모달 — 전체 12구간 목록 + 가중평균 요약', () => {
  const h = createTripHarness();
  h.state.obdScans = preciseScans(12);
  h.api.openTripMpgAllModal_();
  assert.equal(h.modal.title, '트립별 구간연비 전체 (12구간)');
  assert.equal((h.modal.html.match(/class="trip-mpg-row"/g) || []).length, 12);
  assert.ok(h.modal.html.includes('<div class="m-label">최근 구간</div>'));
  assert.ok(h.modal.html.includes('<div class="m-label">평균</div>'));
  assert.ok(!h.modal.html.includes('가중 평균'), 'v32b: 가중 평균 문구 제거');
  assert.ok(!h.modal.html.includes('Σkm'), 'v32: 전체 보기 모달 수식 제거');
  assert.ok(!EMOJI_RE.test(h.modal.html));
});

test('F4. 트립별 구간연비 10구간 이하 — 펼쳐도 전체 보기 버튼 없음 · 구간 0이면 빈 상태만', () => {
  const h = createTripHarness();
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
/* G. 공통 접기 규칙 — 더 보기 3→10 · 전체 보기(>10) · 최신 스캔 이력                 */
/* -------------------------------------------------------------------------- */
test('G1. collapseRecentRows_ — 접힘 3건 / 펼침 10건 상한 / 트립연비는 접힘 1건', () => {
  const h = createQrHarness();
  const sandbox = { console };
  vm.createContext(sandbox);
  const code = [
    'const OBD_RECENT_COLLAPSED_COUNT = 3;',
    'const OBD_EXPANDED_LIMIT = 10;',
    'const TRIP_MPG_COLLAPSED_COUNT = 1;',
    extractFn(APP_JS, 'esc'),
    extractFn(APP_JS, 'collapseRecentRows_'),
    extractFn(APP_JS, 'recentToggleHtml_'),
    extractFn(APP_JS, 'allMoreBtnHtml_'),
    extractFn(APP_JS, 'moreToggleHtml_'),
    'globalThis.__api = { collapseRecentRows_, recentToggleHtml_, allMoreBtnHtml_, moreToggleHtml_ };'
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v29-helpers]' });
  const api = sandbox.__api;
  const items = Array.from({ length: 15 }, (_, i) => ({ n: i }));
  assert.equal(api.collapseRecentRows_(items, false).length, 3);
  assert.deepEqual(api.collapseRecentRows_(items, true).map((x) => x.n), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], '펼침은 최근 10건 상한');
  assert.deepEqual(api.collapseRecentRows_(items.slice(0, 8), true).map((x) => x.n), [0, 1, 2, 3, 4, 5, 6, 7], '10건 이하면 그대로');
  assert.deepEqual(api.collapseRecentRows_(items, false, 1).map((x) => x.n), [0], '트립연비 접힘 1건');
  assert.equal(api.collapseRecentRows_(items, true, 1).length, 10);
  // 전체 보기 버튼: 10건 이하면 없음, 11건부터
  assert.equal(api.allMoreBtnHtml_('b', 10), '');
  assert.equal(api.allMoreBtnHtml_('b', 9), '');
  const btn = api.allMoreBtnHtml_('b', 15);
  assert.ok(btn.includes('id="b"') && btn.includes('<span>전체 보기</span>') && btn.includes('stroke-width="1.5"') && btn.includes('record-all-btn'));
  assert.ok(!btn.includes('('), 'v30: 전체 보기 괄호 없음');
  assert.ok(!EMOJI_RE.test(btn));
  // 더 보기 토글 문구 (v30: 괄호 설명·건수 제거)
  const t = api.recentToggleHtml_('t', 'c', false, 15);
  assert.ok(t.includes('<span>더 보기</span>') && t.includes('aria-expanded="false"') && t.includes('stroke-width="1.5"'));
  const t2 = api.recentToggleHtml_('t', 'c', true, 15);
  assert.ok(t2.includes('<span>접기</span>') && t2.includes('aria-expanded="true"'));
  assert.equal(api.recentToggleHtml_('t', 'c', false, 3), '');
  // 범용 토글
  const mt = api.moreToggleHtml_('m', 'ct', false);
  assert.ok(mt.includes('<span>더 보기</span>') && mt.includes('class="log-toggle record-more-btn"'));
  const mt2 = api.moreToggleHtml_('m', 'ct', true);
  assert.ok(mt2.includes('<span>접기</span>') && mt2.includes('aria-expanded="true"'));
});

test('G2. 최신 스캔 이력 소스 계약 —collapseRecentRows_(list, histExpanded) · 펼침 10건 아래 histAllBtnHtml + histToggleHtml · 전체 보기 → openAllCollectedDataModal_("all")', () => {
  const fn = extractFn(APP_JS, 'renderTabObd');
  assert.ok(fn.includes('const histExpanded = Boolean(state.obdHistoryExpanded);'));
  assert.ok(fn.includes('collapseRecentRows_(list, histExpanded)'));
  assert.ok(fn.includes("recentToggleHtml_('obdHistoryToggle', 'obdHistoryList', histExpanded, list.length)"));
  assert.ok(fn.includes("allMoreBtnHtml_('obdHistoryAllMore', list.length)"));
  assert.ok(fn.includes('histAllBtnHtml + histToggleHtml'), '10건 아래 전체 보기 → 접기 토글 순서');
  assert.ok(fn.includes("openAllCollectedDataModal_('all')"));
  assert.ok(APP_JS.includes("openAllCollectedDataModal_('qr')"));
  // 이모지 0 · 1.5px 선형 SVG chevron 유지 (공통 토글 헬퍼들)
  for (const name of ['recentToggleHtml_', 'allMoreBtnHtml_', 'moreToggleHtml_']) {
    const f = extractFn(APP_JS, name);
    assert.ok(f.includes('stroke-width="1.5"'), `${name} 1.5px SVG`);
    assert.ok(!EMOJI_RE.test(f), `${name} 이모지 0`);
  }
});

test('G3. CSS — R4 기본 그리드/펼침/클러치 · 트립연비 2칸 요약 · 병합 스캔 카드 스타일 존재', () => {
  for (const needle of ['.r4-core-head', '.r4-core-grid', '.r4-clutch', '.r4-aux', '.r4-diag-grid', '#obdScanCard .scan-result', '.obd-merge-sep', '.obd-import-block', '.trip-mpg-summary', '.record-all-btn']) {
    assert.ok(CSS.includes(needle), `css 에 ${needle}`);
  }
});
