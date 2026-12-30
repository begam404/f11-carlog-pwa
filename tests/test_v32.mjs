/**
 * F11 차계부 v32 단위 테스트 — 트립별 구간연비 카드 중복 제거 · 타이포 확대
 *  A. 버전 범프 v32 일관성(sw.js·index.html·js/app.js·package.json·README) · 무관 영역 계약 유지
 *  B. 요약 2칸 카드 — `최근 구간` / `평균` (v32b: `가중 평균` 라벨 단축, 수식 0) · 서브 1줄(`12.30 · 25km / 1.25L` · `475km / 37.8L`, `+`·`소모 `·구간수 0)
 *  C. 접힘 — 좌측 카드와 중복인 최근 1건 행 0 · 목록 없음 · `더 보기`만
 *  D. 펼침 — 최근 10구간(각 행 서브 `25km / 1.25L`) + 10구간 초과 시 `전체 보기` + `접기`
 *  E. 전체 보기 모달 — 같은 라벨(`최근 구간`/`평균`) 요약 · 전체 구간
 *  F. CSS — 요약 카드 타이포 확대(라벨 14px 600 · 숫자 30px 700 · 단위 14px · 서브 12.5px 한 줄 ellipsis)
 *  G. CSS — v32b 토글(더 보기/접기/전체 보기) 고스트·헤어라인 리디자인 + 전역 적용(2버튼 고스트 행)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeTripFuelEfficiency, formatNumber, formatKstTimestamp_ } from '../js/calc.js';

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
/* A. 버전 범프 v32 · 무관 영역                                                  */
/* -------------------------------------------------------------------------- */
test('V32-1. v32 버전 범프 일관성 — sw.js f11-carlog-v32 · index.html ?v=32 4곳 · APP_VERSION v32 · package.json 32.0.0 · README · test_v32 등록', () => {
  assert.ok(SW_JS.includes("const CACHE_NAME = 'f11-carlog-v32';"));
  assert.ok(!SW_JS.includes('f11-carlog-v31'));
  assert.equal((INDEX_HTML.match(/\?v=32/g) || []).length, 4, 'index.html ?v=32 은 4곳');
  assert.ok(!INDEX_HTML.includes('?v=31'));
  assert.ok(APP_JS.includes("const APP_VERSION = 'v32';"));
  assert.ok(APP_JS.includes('./sw.js?v=32'));
  assert.ok(!APP_JS.includes('./sw.js?v=31'));
  assert.equal(PKG.version, '32.0.0');
  assert.ok(PKG.scripts.test.includes('tests/test_v32.mjs'));
  assert.ok(README.includes('**v32**'));
});

test('V32-2. 무관 영역 계약 유지 — 73열 · bit 21 · F11QR_FUEL_TANK_L 70 · 탱크 67 · qr-scanner · gas/Code.gs', () => {
  const qr = read('js/qr-codec.js');
  const cfg = read('js/config.js');
  const scanner = read('js/qr-scanner.js');
  assert.ok(qr.includes('F11QR_FUEL_TANK_L = 70'));
  assert.ok(qr.includes('F11QR_EXT_RESERVED_MASK = 0xFFC00000'));
  assert.ok(qr.includes('F11QR_EXT_ADAPT_BIT = 21'));
  assert.ok(cfg.includes('tankCapacityL: 67'));
  assert.ok(scanner.includes('pinDeviceId'));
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
    'globalThis.__api = { renderTripMpgCard_, openTripMpgAllModal_, tripMpgSummaryHtml_, tripMpgDate_, tripSegDeltaText_, getState: () => state };'
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v32-trip]' });
  return { api: sandbox.__api, els, modal, state: sandbox.state };
}

/* -------------------------------------------------------------------------- */
/* B. 요약 2칸 카드 — 라벨·서브 중복 제거                                         */
/* -------------------------------------------------------------------------- */
test('V32-3. 요약 2칸 카드 — `최근 구간` / `평균` (v32b: 가중 평균 → 평균) · 수식 0 · 서브 1줄(날짜 MM.DD · `+` · `소모 ` · 구간수 0)', () => {
  const h = createTripHarness();
  h.state.obdScans = preciseScans(12);
  const res = computeTripFuelEfficiency(h.state.obdScans);
  const latest = res.segments[res.segments.length - 1];
  h.api.renderTripMpgCard_();
  const html = h.els.tripMpgBody.innerHTML;

  // 라벨: 수식·설명 없음 · 우측 라벨은 `평균` (v32b)
  assert.equal((html.match(/<div class="m-label">최근 구간<\/div>/g) || []).length, 1);
  assert.equal((html.match(/<div class="m-label">평균<\/div>/g) || []).length, 1);
  assert.ok(!html.includes('가중 평균'), 'v32b: `가중 평균` 문구 0');
  assert.ok(!html.includes('Σkm') && !html.includes('ΣL'), '평균 수식 0');
  assert.ok(!html.includes('(Σ'), '괄호 수식 0');

  // 좌측 서브: `MM.DD · 16km / 1.2L` (시간·연도·+·소모 없음)
  const qty = (v) => formatNumber(v, Math.abs(v - Math.round(v)) < 1e-9 ? 0 : 1);
  const mmdd = `${latest.ts.slice(5, 7)}.${latest.ts.slice(8, 10)}`;
  assert.equal(h.api.tripMpgDate_(latest.ts), mmdd);
  assert.equal(h.api.tripSegDeltaText_(latest), `${qty(latest.distanceKm)}km / ${qty(latest.fuelL)}L`);
  assert.ok(html.includes(`<div class="trip-mpg-cell-sub num">${mmdd} · ${qty(latest.distanceKm)}km / ${qty(latest.fuelL)}L</div>`), '좌측 서브 1줄');
  const subs = [...html.matchAll(/<div class="trip-mpg-cell-sub num">([^<]*)<\/div>/g)].map((m) => m[1]);
  assert.equal(subs.length, 2, '서브 2줄(카드당 1줄)');
  for (const sub of subs) {
    assert.ok(!sub.includes('+'), `서브에 + 없음: ${sub}`);
    assert.ok(!sub.includes('소모'), `서브에 소모 없음: ${sub}`);
    assert.ok(!/[<>]/.test(sub));
    assert.ok(!/\d{1,2}:\d{2}/.test(sub), `서브에 시각(분) 없음: ${sub}`);
  }
  assert.ok(!/12\.30 15:19|22:00|\d{4}\./.test(html), '연도·HH:MM 없음');

  // 우측 서브: `201km / 13.2L` (headers `12구간` 중복 없음)
  assert.ok(html.includes(`<div class="trip-mpg-cell-sub num">${qty(res.totalDistanceKm)}km / ${qty(res.totalFuelL)}L</div>`), '우측 서브 1줄');
  assert.ok(!subs[1].includes('구간'), '우측 서브에 구간수 중복 없음');

  // 큰 값 단위 (기존 마크업 유지)
  assert.ok(html.includes(`${latest.kmPerL.toFixed(1)}<span class="trip-mpg-unit"> km/L</span>`));
  assert.ok(html.includes(`${res.weightedAvgKmPerL.toFixed(1)}<span class="trip-mpg-unit"> km/L</span>`));
  assert.ok(!EMOJI_RE.test(html), '이모지 0');
});

/* -------------------------------------------------------------------------- */
/* C. 접힘 — 중복 행 제거                                                        */
/* -------------------------------------------------------------------------- */
test('V32-4. 접힘 — 최근 1번 행 중복 0 · 목록 없음 · 요약 카드 아래 `더 보기`만', () => {
  const h = createTripHarness();
  h.state.obdScans = preciseScans(12);
  h.api.renderTripMpgCard_();
  const html = h.els.tripMpgBody.innerHTML;
  assert.equal(h.els.tripMpgMeta.textContent, '12구간');
  assert.equal((html.match(/class="metric-cell"/g) || []).length, 2);
  assert.equal((html.match(/class="trip-mpg-row"/g) || []).length, 0, '접힘 중복 행 0');
  assert.ok(!html.includes('trip-mpg-list'), '접힘 목록 없음');
  assert.ok(!html.includes('id="tripMpgList"'), '접힘 목록 id 없음');
  assert.equal((html.match(/class="log-toggle record-more-btn"/g) || []).length, 1, '토글 1개');
  assert.ok(html.includes('<span>더 보기</span>'));
  assert.ok(html.includes('aria-expanded="false"'));
  assert.ok(html.indexOf('trip-mpg-summary') < html.indexOf('tripMpgToggle'), '요약 → 더 보기');
  assert.ok(!html.includes('tripMpgAllMore'));
  assert.ok(!html.includes('더 보기 (') && !html.includes('접기 (') && !html.includes('전체 보기 ('), '라벨 괄호 0');
  assert.ok(!html.includes('trip-mpg-caption') && !html.includes('field-hint'), '설명·캡션 0');
  assert.ok(!EMOJI_RE.test(html));
});

test('V32-5. 구간 1개 — 요약 카드만(중복·빈 목록·토글 없음)', () => {
  const h = createTripHarness();
  h.state.obdScans = preciseScans(1);
  h.api.renderTripMpgCard_();
  const html = h.els.tripMpgBody.innerHTML;
  assert.equal((html.match(/class="metric-cell"/g) || []).length, 2);
  assert.equal((html.match(/class="trip-mpg-row"/g) || []).length, 0);
  assert.ok(!html.includes('tripMpgToggle'), '더 볼 구간 없음 → 토글 없음');
  assert.ok(!html.includes('id="tripMpgList"'));
  assert.ok(!html.includes('trip-mpg-list'));
});

/* -------------------------------------------------------------------------- */
/* D. 펼침 — 최근 10구간 + 전체 보기 + 접기                                       */
/* -------------------------------------------------------------------------- */
test('V32-6. 펼침 — 최근 10구간 리스트(각 행 서브 `25km / 1.25L` · `+`·`소모 ` 0) + `전체 보기` + `접기`', () => {
  const h = createTripHarness();
  h.state.obdScans = preciseScans(12);
  h.state.tripMpgExpanded = true;
  h.api.renderTripMpgCard_();
  const html = h.els.tripMpgBody.innerHTML;
  assert.equal((html.match(/class="trip-mpg-row"/g) || []).length, 10, '펼침 최근 10구간');
  assert.ok(html.includes('id="tripMpgList"'));
  assert.ok(html.includes('id="tripMpgAllMore"') && html.includes('<span>전체 보기</span>'));
  assert.ok(html.includes('<span>접기</span>') && html.includes('aria-expanded="true"'));
  assert.ok(html.indexOf('trip-mpg-summary') < html.indexOf('tripMpgList'), '요약 → 목록');
  assert.ok(html.indexOf('tripMpgAllMore') > html.lastIndexOf('class="trip-mpg-row"'), '목록 끝 → 전체 보기');
  assert.ok(html.indexOf('tripMpgToggle') > html.indexOf('tripMpgAllMore'), '전체 보기 → 접기');
  assert.ok(!html.includes('더 보기 (') && !html.includes('접기 (') && !html.includes('전체 보기 ('), '라벨 괄호 0');

  // 각 행 서브 — `25km / 1.25L` 꼴, `+`·`소모 ` 없음
  const deltas = [...html.matchAll(/<div class="trip-mpg-row-delta num">([^<]*)<\/div>/g)].map((m) => m[1]);
  assert.equal(deltas.length, 10);
  for (const d of deltas) {
    assert.match(d, /^\d+(?:\.\d)?km \/ \d+(?:\.\d+)?L$/, `행 서브 형식: ${d}`);
    assert.ok(!d.includes('+') && !d.includes('소모'));
  }
  assert.ok(!/<div class="trip-mpg-row-ts num">\d{4}\./.test(html), '행 시각에 연도 없음');
  assert.ok(!EMOJI_RE.test(html));
});

test('V32-7. 펼침 10구간 이하 — 전체 보기 없음 · 접기만 / 0구간 빈 상태', () => {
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
/* E. 전체 보기 모달 — 같은 라벨 요약                                             */
/* -------------------------------------------------------------------------- */
test('V32-8. 전체 보기 모달 — 같은 깔끔한 라벨(`최근 구간`/`평균`) 요약 2칸 + 전체 12구간', () => {
  const h = createTripHarness();
  h.state.obdScans = preciseScans(12);
  h.api.openTripMpgAllModal_();
  assert.equal(h.modal.title, '트립별 구간연비 전체 (12구간)');
  assert.equal((h.modal.html.match(/class="trip-mpg-row"/g) || []).length, 12);
  assert.equal((h.modal.html.match(/class="metric-cell"/g) || []).length, 2);
  assert.ok(h.modal.html.includes('<div class="metric-grid trip-mpg-summary">'));
  assert.ok(h.modal.html.includes('<div class="m-label">최근 구간</div>'));
  assert.ok(h.modal.html.includes('<div class="m-label">평균</div>'));
  assert.ok(!h.modal.html.includes('가중 평균'), 'v32b: 모달에도 `가중 평균` 0');
  assert.ok(!h.modal.html.includes('Σkm') && !h.modal.html.includes('구간 · '), '수식·구간수 중복 0');
  assert.ok(!h.modal.html.includes('+') && !h.modal.html.includes('소모 '), '모달 목록에도 +·소모 0');
  assert.ok(!EMOJI_RE.test(h.modal.html));
});

/* -------------------------------------------------------------------------- */
/* F. CSS — 요약 카드 타이포 확대                                                 */
/* -------------------------------------------------------------------------- */
test('V32-9. CSS — 요약 2칸 카드 라벨 14px 600 · 숫자 30px 700 tabular · 단위 14px · 서브 12.5px 한 줄 ellipsis · 패딩 확대', () => {
  const block = (sel) => {
    const i = CSS.indexOf(sel);
    assert.ok(i >= 0, `css 에 ${sel}`);
    const open = CSS.indexOf('{', i);
    const close = CSS.indexOf('}', open);
    return CSS.slice(open + 1, close);
  };
  const label = block('.trip-mpg-summary .metric-cell .m-label');
  assert.match(label, /font-size:\s*14px/);
  assert.match(label, /font-weight:\s*600/);
  assert.match(label, /color:\s*var\(--text\)/);

  const val = block('.trip-mpg-summary .metric-cell .m-val');
  assert.match(val, /font-size:\s*30px/);
  assert.match(val, /font-weight:\s*700/);
  assert.match(val, /tabular-nums/);
  assert.match(val, /white-space:\s*nowrap/);

  const unit = block('.trip-mpg-summary .trip-mpg-unit');
  assert.match(unit, /font-size:\s*14px/);

  const sub = block('.trip-mpg-summary .trip-mpg-cell-sub');
  assert.match(sub, /font-size:\s*12\.5px/);
  assert.match(sub, /white-space:\s*nowrap/);
  assert.match(sub, /overflow:\s*hidden/);
  assert.match(sub, /text-overflow:\s*ellipsis/);

  const cell = block('.trip-mpg-summary .metric-cell');
  assert.match(cell, /padding:\s*14px 14px 13px/);
});

/* -------------------------------------------------------------------------- */
/* G. CSS — v32b 토글(더 보기/접기/전체 보기) 고스트·헤어라인 리디자인                */
/* -------------------------------------------------------------------------- */
function cssRule(sel) {
  const escSel = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const re = new RegExp(`(?:^|\\n)${escSel}\\s*\\{([^}]*)\\}`);
  const m = re.exec(CSS);
  assert.ok(m, `css 에 ${sel} 규칙`);
  return m[1];
}

test('V32-10. CSS — .log-toggle 고스트·헤어라인: 박스 제거(bg transparent · border none) · 상단 1px 헤어라인 · 13px/500 · 36px · letter-spacing 0.01em · 중앙 chevron', () => {
  const t = cssRule('.log-toggle');
  assert.match(t, /display:\s*flex/);
  assert.match(t, /align-items:\s*center/);
  assert.match(t, /justify-content:\s*center/);
  assert.match(t, /width:\s*100%/);
  assert.match(t, /height:\s*36px/);
  assert.match(t, /background:\s*transparent/);
  assert.match(t, /border:\s*none/);
  assert.match(t, /border-top:\s*1px solid rgba\(255,\s*255,\s*255,\s*0\.06\)/);
  assert.match(t, /font-size:\s*13px/);
  assert.match(t, /font-weight:\s*500/);
  assert.match(t, /letter-spacing:\s*0\.01em/);
  assert.match(t, /color:\s*var\(--text-dim\)/);
  assert.ok(!/border:\s*1px solid var\(--border\)/.test(t), '투박한 사방 테두리 제거');
  assert.ok(!/#1E1E20/.test(t) && !/var\(--panel/.test(t), '채워진 회색 박스 제거');

  assert.match(cssRule('.log-toggle:hover'), /color:\s*var\(--text\)/);
  const act = cssRule('.log-toggle:active');
  assert.match(act, /background:\s*rgba\(255,\s*255,\s*255,\s*0\.04\)/);
  assert.match(act, /border-radius:\s*10px/);
  assert.match(act, /color:\s*var\(--text\)/);
  assert.match(cssRule('.log-toggle .chev'), /transform:\s*rotate\(90deg\)/);
  assert.match(cssRule('.log-toggle[aria-expanded="true"] .chev'), /transform:\s*rotate\(-90deg\)/);
});

test('V32-11. CSS — 연속 버튼 `전체 보기` + `접기`: 박스 없는 2버튼 고스트 행 + 세로 헤어라인 · 전체 보기 색 통일', () => {
  assert.match(CSS, /#tripMpgBody:has\(> \.record-all-btn\),\n#obdHistoryList:has\(> \.record-all-btn\),\n#qrInboxList:has\(> \.record-all-btn\) \{\n\s*display: grid;\n\s*grid-template-columns: 1fr 1fr;\n\s*column-gap: 0;/);
  assert.match(CSS, /#tripMpgBody:has\(> \.record-all-btn\) > \.trip-mpg-summary/);
  assert.match(CSS, /#obdHistoryList:has\(> \.record-all-btn\) > \.record-item/);
  assert.match(CSS, /grid-column:\s*1 \/ -1/);
  assert.match(cssRule('.record-all-btn + .log-toggle'), /border-left:\s*1px solid rgba\(255,\s*255,\s*255,\s*0\.06\)/);
  assert.match(cssRule('.record-all-btn'), /color:\s*var\(--text-dim\)/);
  assert.match(cssRule('.record-all-btn:hover'), /color:\s*var\(--text\)/);
  assert.match(cssRule('.record-all-btn .chev'), /transform:\s*none/);
  assert.ok(!cssRule('.record-all-btn').includes('#A9BCF5') && !cssRule('.record-all-btn:hover').includes('#C7D4FA'), '전체 보기 파란 강조 제거 — 모든 토글 같은 톤');
  assert.ok(!CSS.includes('.record-all-btn + .log-toggle { margin-top: 4px; }'), '겹치는 박스용 4px 마진 제거');
});

test('V32-12. 전역 적용 — 모든 토글 헬퍼·버튼(1탭 전체 기록·할 일 로그·OBD 5개 목록)이 같은 .log-toggle 클래스 · 1.5px chevron · 이모지 0', () => {
  const helpers = ['recentToggleHtml_', 'allMoreBtnHtml_', 'moreToggleHtml_'];
  for (const name of helpers) {
    const fn = extractFn(APP_JS, name);
    assert.ok(fn.includes('class="log-toggle record-more-btn'), `${name} .log-toggle`);
    assert.ok(fn.includes('stroke-width="1.5"'), `${name} 1.5px chevron`);
    assert.ok(!EMOJI_RE.test(fn), `${name} 이모지 0`);
  }
  assert.ok(extractFn(APP_JS, 'renderRecordList_').includes('class="log-toggle record-more-btn" id="recordListMore"'), '1탭 전체 기록');
  assert.ok(extractFn(APP_JS, 'renderRecentLogs').includes('class="log-toggle" id="recentLogsToggle"'), '할 일 최근 정비·OBD 로그');
  const tabObd = extractFn(APP_JS, 'renderTabObd');
  assert.ok(tabObd.includes("recentToggleHtml_('obdHistoryToggle'"), 'OBD 최신 스캔 이력');
  assert.ok(extractFn(APP_JS, 'renderQrInbox').includes("recentToggleHtml_('qrInboxToggle'"), 'OBD iDrive QR 회수');
  assert.ok(extractFn(APP_JS, 'renderTripMpgCard_').includes("recentToggleHtml_('tripMpgToggle'"), 'OBD 트립별 구간연비');
  assert.ok(extractFn(APP_JS, 'renderR4SnapshotCard_').includes("moreToggleHtml_('r4MoreToggle'"), 'OBD R4 진단 스냅샷');
  assert.ok(APP_JS.includes("moreToggleHtml_('obdAnalysisToggle', 'obdAnalysisSummary', expanded)"), 'OBD 데이터 분석');
  // 한 개 토글 뒤 헤어라인 앞 간격 — 블록 컨테이너(공백 없음 8px)·리스트 flex gap 유지
  assert.match(cssRule('#r4SnapshotBody > .log-toggle'), /margin-top:\s*8px/);
  assert.match(cssRule('#obdAnalysisSummary > .log-toggle'), /margin-top:\s*8px/);
  assert.match(cssRule('.record-more-btn'), /margin-top:\s*0/);
});
