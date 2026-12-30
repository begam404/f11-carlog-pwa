/**
 * F11 차계부 v26 단위 테스트 — 전역 part_code 제출 잠금 · 모달 닫기 지연 제거 · FIXED_ANNUAL 조기 완료 · 카테고리 '행정' 보존
 *
 * 실행: `node --test tests/test_v26.mjs` (또는 `npm test`)
 *  A. 버전 범프 v26 일관성(sw.js·index.html·js/app.js·package.json) · 무관 영역 계약 유지
 *  B. FIXED_ANNUAL 조기 완료 — 90일 경계(2026-12-29 / 2027-01-15 / 2026-01-20 / 11-02 vs 11-01 / mid-year / SSOT record)
 *  C. openCycleModal 카테고리 <select> — '행정' 포함 + 미등록 카테고리 selected 보존
 *  D. 전역 part_code 잠금(모달 재열기 중복 차단·다른 part_code 허용·finally 해제)
 *  E. 늦게 끝난 커밋이 새로 연 다른 모달을 닫지 않음 · closeModal/renderAll/showToast 즉시 실행(listOutbox 비동기)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  computeCycleStatuses,
  generateUuid,
  todayLocalStr,
  toNumberOrNull,
  FIXED_ANNUAL_EARLY_WINDOW_DAYS
} from '../js/calc.js';
import { DEFAULT_CATEGORIES, RULE_TYPES } from '../js/config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const INDEX_HTML = read('index.html');
const APP_JS = read('js/app.js');
const CALC_JS = read('js/calc.js');
const SW_JS = read('sw.js');
const PKG = JSON.parse(read('package.json'));

const at = (y, m, d) => new Date(y, m - 1, d, 12, 0, 0);

function fixedAnnual(overrides = {}) {
  return {
    part_code: 'TAX_CAR',
    name: '자동차세 1월 연납',
    category: '행정',
    rule_type: 'FIXED_ANNUAL',
    fixed_mmdd: '01-31',
    last_date: '',
    last_km: '',
    ...overrides
  };
}

function statusOf(cycles, records, today) {
  const cs = computeCycleStatuses(cycles, records, 180000, today);
  return cs.all[0];
}

/* -------------------------------------------------------------------------- */
/* A. 버전 범프 · 무관 영역                                                     */
/* -------------------------------------------------------------------------- */
test('A1. v26 버전 범프 일관성 — sw.js · index.html · app.js · package.json (v26 이상, 파일 간 버전 동일)', () => {
  // v27+: 릴리스마다 버전이 올라가므로 v26 이상인지 + 파일 간 버전이 모두 같은지만 확인한다(현재 버전 고정은 최신 릴리스 테스트가 한다)
  const cache = SW_JS.match(/const CACHE_NAME = 'f11-carlog-v(\d+)';/);
  assert.ok(cache, 'sw.js CACHE_NAME 형식');
  const ver = Number(cache[1]);
  assert.ok(ver >= 26, `버전이 v26 이상이어야 한다: v${ver}`);
  assert.ok(!SW_JS.includes(`f11-carlog-v${ver - 1}`));
  assert.equal((INDEX_HTML.match(new RegExp(`\\?v=${ver}`, 'g')) || []).length, 4, `index.html ?v=${ver} 는 4곳`);
  assert.ok(!INDEX_HTML.includes(`?v=${ver - 1}`));
  assert.ok(APP_JS.includes(`const APP_VERSION = 'v${ver}';`));
  assert.ok(APP_JS.includes(`./sw.js?v=${ver}`));
  assert.ok(!APP_JS.includes(`./sw.js?v=${ver - 1}`));
  assert.equal(PKG.version, `${ver}.0.0`);
  assert.ok(PKG.scripts.test.includes('tests/test_v26.mjs'));
  assert.ok(read('README.md').includes('**v26**'));
});

test('A2. 무관 영역 계약 유지 — F11QR_FUEL_TANK_L 70 · 탱크 기본 67', () => {
  const qr = read('js/qr-codec.js');
  const cfg = read('js/config.js');
  assert.ok(qr.includes('F11QR_FUEL_TANK_L = 70'));
  assert.ok(cfg.includes('tankCapacityL: 67'));
});

/* -------------------------------------------------------------------------- */
/* B. FIXED_ANNUAL 조기 완료                                                    */
/* -------------------------------------------------------------------------- */
test('B1. 2026-12-29 완료(전년 연말 조기 납부) → 다음 기한 2028-01-31 · bucket ok', () => {
  const s = statusOf([fixedAnnual({ last_date: '2026-12-29' })], [], at(2026, 12, 29));
  assert.equal(s.nextDueDate, '2028-01-31');
  assert.equal(s.daysRemaining, 398);
  assert.equal(s.bucket, 'ok');
  assert.equal(s.overdue, false);
});

test('B2. 2027-01-15 완료(기한 16일 전) → 다음 기한 2028-01-31 · bucket ok', () => {
  const s = statusOf([fixedAnnual({ last_date: '2027-01-15' })], [], at(2026, 12, 29));
  assert.equal(s.nextDueDate, '2028-01-31');
  assert.equal(s.daysRemaining, 398);
  assert.equal(s.bucket, 'ok');
});

test('B3. 2026-01-20 완료(2026-12-29 기준) → 다음 기한 2027-01-31 · D-33 urgent', () => {
  const s = statusOf([fixedAnnual({ last_date: '2026-01-20' })], [], at(2026, 12, 29));
  assert.equal(s.nextDueDate, '2027-01-31');
  assert.equal(s.daysRemaining, 33);
  assert.equal(s.bucket, 'urgent');
  assert.equal(s.overdue, false);
});

test('B4. 기존 기준(1/5 완료 · 2026-12-23 기준) 유지 → 2027-01-31 urgent', () => {
  const s = statusOf([fixedAnnual({ last_date: '2026-01-05' })], [], at(2026, 12, 23));
  assert.equal(s.nextDueDate, '2027-01-31');
  assert.equal(s.bucket, 'urgent');
});

test('B5. 90일 경계 — 2026-11-02(정확히 90일 전)는 조기 완료(2028-01-31 ok), 2026-11-01(91일 전)은 아님(2027-01-31 urgent)', () => {
  assert.equal(FIXED_ANNUAL_EARLY_WINDOW_DAYS, 90);
  const inside = statusOf([fixedAnnual({ last_date: '2026-11-02' })], [], at(2026, 12, 29));
  assert.equal(inside.nextDueDate, '2028-01-31');
  assert.equal(inside.bucket, 'ok');
  const outside = statusOf([fixedAnnual({ last_date: '2026-11-01' })], [], at(2026, 12, 29));
  assert.equal(outside.nextDueDate, '2027-01-31');
  assert.equal(outside.daysRemaining, 33);
  assert.equal(outside.bucket, 'urgent');
});

test('B6. mid-year 완료(2026-06-15)는 조기 완료가 아니다 → 다음 기한 2027-01-31 urgent', () => {
  const s = statusOf([fixedAnnual({ last_date: '2026-06-15' })], [], at(2026, 12, 29));
  assert.equal(s.nextDueDate, '2027-01-31');
  assert.equal(s.daysRemaining, 33);
  assert.equal(s.bucket, 'urgent');
});

test('B7. 고정일 당일 완료(2026-01-31) → 다음 기한 2027-01-31 urgent', () => {
  const s = statusOf([fixedAnnual({ last_date: '2026-01-31' })], [], at(2026, 12, 29));
  assert.equal(s.nextDueDate, '2027-01-31');
  assert.equal(s.bucket, 'urgent');
});

test('B8. 전년도 연말 조기 완료(2025-12-29) → 2027-01-31 urgent (2026 회차는 마친 상태)', () => {
  const s = statusOf([fixedAnnual({ last_date: '2025-12-29' })], [], at(2026, 12, 29));
  assert.equal(s.nextDueDate, '2027-01-31');
  assert.equal(s.daysRemaining, 33);
  assert.equal(s.bucket, 'urgent');
});

test('B9. 전년도 mid-year 완료(2025-06-15) → 2026-01-31 overdue (기한 놓침)', () => {
  const s = statusOf([fixedAnnual({ last_date: '2025-06-15' })], [], at(2026, 12, 29));
  assert.equal(s.nextDueDate, '2026-01-31');
  assert.equal(s.overdue, true);
  assert.equal(s.bucket, 'urgent');
});

test('B10. 완료 이력 없음 — 2026-12-29 기준 2026-01-31 overdue / 2026-01-10 기준 2026-01-31 D-21 urgent', () => {
  const past = statusOf([fixedAnnual({ last_date: '' })], [], at(2026, 12, 29));
  assert.equal(past.nextDueDate, '2026-01-31');
  assert.equal(past.overdue, true);
  const before = statusOf([fixedAnnual({ last_date: '' })], [], at(2026, 1, 10));
  assert.equal(before.nextDueDate, '2026-01-31');
  assert.equal(before.daysRemaining, 21);
  assert.equal(before.bucket, 'urgent');
});

test('B11. SSOT — TAX_CAR 기록(2026-12-29)이 cycle.last_date 보다 우선 → 2028-01-31 ok', () => {
  const rec = { id: 'rec_1', tx_id: 'tx_1', date: '2026-12-29', category: '행정', part_code: 'TAX_CAR', title: '자동차세 1월 연납', amount: 0, odometer_km: 179795, deleted_at: '' };
  const s = statusOf([fixedAnnual({ last_date: '2026-01-31' })], [rec], at(2026, 12, 29));
  assert.equal(s.last_date, '2026-12-29');
  assert.equal(s.sourceIsRecord, true);
  assert.equal(s.nextDueDate, '2028-01-31');
  assert.equal(s.bucket, 'ok');
});

test('B12. 다른 고정일(03-11 자동차 보험) — 2026-12-29 완료(72일 전)는 2028-03-11 ok, 2026-03-12 완료는 2027-03-11 urgent', () => {
  const early = statusOf([fixedAnnual({ part_code: 'INS_CAR', name: '자동차 보험 갱신', fixed_mmdd: '03-11', last_date: '2026-12-29' })], [], at(2026, 12, 29));
  assert.equal(early.nextDueDate, '2028-03-11');
  assert.equal(early.bucket, 'ok');
  const normal = statusOf([fixedAnnual({ part_code: 'INS_CAR', name: '자동차 보험 갱신', fixed_mmdd: '03-11', last_date: '2026-03-12' })], [], at(2026, 12, 29));
  assert.equal(normal.nextDueDate, '2027-03-11');
  assert.equal(normal.bucket, 'urgent');
});

test('B13. snooze_days 는 조기 완료로 넘긴 다음 기한(2028-01-31)에 그대로 더해진다', () => {
  const s = statusOf([{ ...fixedAnnual({ last_date: '2026-12-29' }), snooze_days: 30 }], [], at(2026, 12, 29));
  assert.equal(s.nextDueDate, '2028-03-01');
  assert.equal(s.bucket, 'ok');
});

test('B14. calc.js 소스 — 90일 조기 완료 창 상수와 분기 존재', () => {
  assert.ok(CALC_JS.includes('export const FIXED_ANNUAL_EARLY_WINDOW_DAYS = 90;'));
  assert.ok(CALC_JS.includes('gapToFixed <= FIXED_ANNUAL_EARLY_WINDOW_DAYS'));
  assert.ok(CALC_JS.includes('targetYear = fixedYearAfterLast + 1;'));
});

/* -------------------------------------------------------------------------- */
/* C/D/E 공용 — app.js 함수 추출 + 최소 DOM/스토리지 스텁 vm 하네스              */
/* -------------------------------------------------------------------------- */
function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `app.js 에서 function ${name} 을 찾지 못했다`);
  const end = src.indexOf('\n}', start);
  assert.ok(end > start, `function ${name} 의 끝을 찾지 못했다`);
  return src.slice(start, end + 2);
}

function extractMsgConst() {
  const m = APP_JS.match(/const CHECK_STORAGE_UNAVAILABLE_MSG_ = '[^']*';/);
  assert.ok(m, 'CHECK_STORAGE_UNAVAILABLE_MSG_ 상수');
  return m[0];
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = async (n = 6) => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};

function makeElement(id) {
  const classes = new Set();
  const listeners = {};
  return {
    id,
    value: '',
    textContent: '',
    hidden: false,
    disabled: false,
    dataset: {},
    style: {},
    scrollTop: 0,
    _listeners: listeners,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        if (force === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); }
        else if (force) classes.add(c); else classes.delete(c);
      }
    },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
}

function createHarness() {
  const persistent = {
    modalBackdrop: makeElement('modalBackdrop'),
    modalTitle: makeElement('modalTitle'),
    modalBody: makeElement('modalBody'),
    toast: makeElement('toast')
  };
  persistent.modalBackdrop.classList.add('hidden');
  persistent.toast.classList.add('hidden');

  const controls = {
    commit: [],
    listOutbox: [],
    renderAll: 0,
    updateSyncPill: 0,
    backgroundSync: [],
    toasts: []
  };

  let elements = {};
  const buildElements = (html) => {
    const map = {};
    for (const m of String(html).matchAll(/id="([^"]+)"/g)) {
      const id = m[1];
      const el = makeElement(id);
      if (id === 'cDate') el.value = '2026-12-29';
      if (id === 'cKm') el.value = '180000';
      if (id === 'cAmount') el.value = '0';
      if (id === 'checkFormError') el.hidden = true;
      map[id] = el;
    }
    if (map.checkForm) {
      const btn = makeElement('checkFormSubmit');
      btn.textContent = '기록 저장 + 다음 주기 재계산';
      map.checkForm.querySelector = (sel) => (String(sel).includes('submit') ? btn : null);
      map.checkForm._submitBtn = btn;
    }
    if (map.cycleForm) {
      const btn = makeElement('cycleFormSubmit');
      map.cycleForm.querySelector = (sel) => (String(sel).includes('submit') ? btn : null);
    }
    return map;
  };

  let modalHtml = '';
  Object.defineProperty(persistent.modalBody, 'innerHTML', {
    get: () => modalHtml,
    set: (v) => { modalHtml = String(v); elements = buildElements(modalHtml); }
  });

  const $ = (id) => {
    if (persistent[id]) return persistent[id];
    if (elements[id]) return elements[id];
    return null;
  };

  const sandbox = {
    $,
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    generateUuid,
    todayLocalStr,
    toNumberOrNull
  };
  sandbox.__DEFAULT_CATEGORIES = DEFAULT_CATEGORIES;
  sandbox.__RULE_TYPES = RULE_TYPES;
  sandbox.ensureModalHistoryEntry_ = () => {};
  sandbox.scheduleModalHistoryRelease_ = () => {};
  sandbox.handleQrSessionOnModalClose_ = () => {};
  sandbox.commitMaintenanceCheck = (payload) => {
    const d = deferred();
    controls.commit.push({ payload, ...d });
    return d.promise;
  };
  sandbox.listOutbox = () => {
    const d = deferred();
    controls.listOutbox.push(d);
    return d.promise;
  };
  sandbox.renderAll = () => { controls.renderAll += 1; };
  sandbox.updateSyncPill = () => { controls.updateSyncPill += 1; };
  sandbox.syncAfterSaveInBackground_ = (label) => { controls.backgroundSync.push(label); };
  sandbox.isGasConfigured = (s) => Boolean(s && s.gasUrl);

  vm.createContext(sandbox);
  const code = [
    'const DEFAULT_CATEGORIES = __DEFAULT_CATEGORIES;',
    'const RULE_TYPES = __RULE_TYPES;',
    'const state = {',
    '  settings: { gasUrl: "", apiToken: "", tankCapacityL: 67, currentOdometerKm: 180000, odoUpdatedAt: "" },',
    '  records: [], cycles: [], cycleOverrides: {}, obdScans: [], qrTrips: [], pendingCount: 0, syncStatus: "demo"',
    '};',
    'let toastTimer = null;',
    'const inFlightCheckCodes = new Set();',
    'let modalInstanceSeq = 0;',
    'let activeModalInstanceId = 0;',
    extractMsgConst(),
    extractFn(APP_JS, 'esc'),
    extractFn(APP_JS, 'showToast'),
    extractFn(APP_JS, 'isModalOpen_'),
    extractFn(APP_JS, 'isOnline_'),
    extractFn(APP_JS, 'openModal'),
    extractFn(APP_JS, 'closeModal'),
    extractFn(APP_JS, 'openCheckModal'),
    extractFn(APP_JS, 'openCycleModal'),
    `globalThis.__api = {
      state, inFlightCheckCodes, openModal, closeModal, openCheckModal, openCycleModal, isModalOpen_,
      get activeModalInstanceId() { return activeModalInstanceId; },
      get modalInstanceSeq() { return modalInstanceSeq; }
    };`
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'app.js[extracted-v26]' });

  const api = sandbox.__api;
  const toastText = () => persistent.toast.textContent;

  return { api, sandbox, $, persistent, elements: () => elements, controls, toastText, modalBodyHtml: () => modalHtml };
}

/** openCheckModal 로 만든 완료 체크 모달의 제출 핸들러를 꺼내 호출한다 */
function submitCheckForm($) {
  const form = $('checkForm');
  assert.ok(form, 'checkForm 이 열려 있어야 한다');
  const handler = (form._listeners.submit || [])[0];
  assert.ok(handler, 'submit 핸들러가 등록돼 있어야 한다');
  return handler({ preventDefault() {} });
}

function cycleItem(over = {}) {
  return {
    part_code: 'TAX_CAR',
    name: '자동차세 1월 연납',
    category: '행정',
    rule_type: 'FIXED_ANNUAL',
    fixed_mmdd: '01-31',
    last_date: '2026-01-31',
    ...over
  };
}

function commitResult(payload) {
  const rec = payload.record;
  return {
    recordAdded: true,
    cycle: { part_code: payload.cycle.part_code, last_date: payload.cycle.last_date, last_km: payload.cycle.last_km, updated_at: payload.cycle.updated_at },
    odo: payload.odo ? { ...payload.odo } : null
  };
}

/* -------------------------------------------------------------------------- */
/* C. openCycleModal 카테고리 <select> — '행정' + 미등록 카테고리 보존            */
/* -------------------------------------------------------------------------- */
function parseSelectedCategory(html) {
  const block = html.slice(html.indexOf('<select id="cyCat">'), html.indexOf('</select>', html.indexOf('<select id="cyCat">')));
  const opts = [...block.matchAll(/<option value="([^"]*)"\s*(selected)?>([^<]*)<\/option>/g)].map((m) => ({
    value: m[1], selected: Boolean(m[2]), label: m[3]
  }));
  return opts;
}

test("C1. DEFAULT_CATEGORIES 에 '행정' 포함", () => {
  assert.ok(DEFAULT_CATEGORIES.includes('행정'));
  assert.ok(read('js/config.js').includes("'행정'"));
});

test("C2. openCycleModal — 기존 category '행정' 이 '주유'로 바뀌지 않고 <option value=\"행정\" selected> 로 보존된다", () => {
  const h = createHarness();
  h.api.openCycleModal({ ...fixedAnnual({ last_date: '2026-12-29', last_km: 179795, note: '' }) });
  const opts = parseSelectedCategory(h.modalBodyHtml());
  assert.equal(opts.length, DEFAULT_CATEGORIES.length);
  const selected = opts.filter((o) => o.selected);
  assert.equal(selected.length, 1, 'selected 옵션은 정확히 1개');
  assert.equal(selected[0].value, '행정');
  assert.equal(opts[0].value, '주유', '첫 옵션은 종전처럼 주유');
});

test('C3. openCycleModal — 기본 목록에 없는 미등록 카테고리도 selected 옵션으로 보존된다(개수 +1, 중복 없음)', () => {
  const h = createHarness();
  h.api.openCycleModal({ part_code: 'X', name: '테스트', category: '미등록카테고리', rule_type: 'RELATIVE', interval_km: 10000, interval_months: 12, last_date: '2026-01-01' });
  const opts = parseSelectedCategory(h.modalBodyHtml());
  assert.equal(opts.length, DEFAULT_CATEGORIES.length + 1);
  const selected = opts.filter((o) => o.selected);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].value, '미등록카테고리');
  assert.equal(opts.filter((o) => o.value === '미등록카테고리').length, 1);
});

test('C4. openCycleModal — 신규 추가(category 기본 정비)·기존 정비 는 목록 그대로(중복 옵션 없음)', () => {
  const h = createHarness();
  h.api.openCycleModal(null);
  let opts = parseSelectedCategory(h.modalBodyHtml());
  assert.equal(opts.length, DEFAULT_CATEGORIES.length);
  assert.equal(opts.filter((o) => o.selected)[0].value, '정비');
  h.api.openCycleModal({ part_code: 'ENG_OIL', name: '엔진오일', category: '정비', rule_type: 'RELATIVE', interval_km: 10000, interval_months: 12, last_date: '2026-01-01' });
  opts = parseSelectedCategory(h.modalBodyHtml());
  assert.equal(opts.length, DEFAULT_CATEGORIES.length);
  assert.equal(opts.filter((o) => o.selected)[0].value, '정비');
});

test('C5. openCycleModal 소스 — cycleCats 로 옵션을 만들고 DEFAULT_CATEGORIES 원본은 건드리지 않는다', () => {
  const fn = extractFn(APP_JS, 'openCycleModal');
  assert.ok(fn.includes('const cycleCategory = String(c.category || \'\').trim();'));
  assert.ok(fn.includes('const cycleCats ='));
  assert.ok(fn.includes('cycleCats.map((cat) => `<option value="${esc(cat)}" ${cat === c.category ? \'selected\' : \'\'}>'));
  assert.equal(DEFAULT_CATEGORIES[0], '주유', 'DEFAULT_CATEGORIES 순서 유지');
});

/* -------------------------------------------------------------------------- */
/* D. 전역 part_code 제출 잠금                                                  */
/* -------------------------------------------------------------------------- */
test('D1. 모달을 닫고 같은 카드를 다시 열어도 커밋 중이면 중복 제출 차단 — 이미 저장 중이에요… 토스트, 두 번째 커밋 0건', async () => {
  const h = createHarness();
  const item = cycleItem();

  h.api.openCheckModal(item);
  const p1 = submitCheckForm(h.$);
  await flush();
  assert.equal(h.controls.commit.length, 1, '첫 제출은 커밋 시작');
  assert.equal(h.api.inFlightCheckCodes.has('TAX_CAR'), true);
  const firstBtn = h.elements().checkForm._submitBtn;
  assert.equal(firstBtn.disabled, true);
  assert.equal(firstBtn.textContent, '저장 중…');

  // 사용자가 모달을 닫고 같은 카드를 다시 열어 새 폼 인스턴스가 만들어진 상황
  h.api.closeModal();
  assert.equal(h.api.isModalOpen_(), false);
  h.api.openCheckModal(item);
  const secondForm = h.$('checkForm');
  assert.notEqual(secondForm, firstBtn, '새 모달 인스턴스');
  const p2 = submitCheckForm(h.$);
  await p2;
  await flush();

  assert.equal(h.controls.commit.length, 1, '전역 잠금 — 두 번째 제출은 커밋을 시작하지 않는다');
  assert.ok(h.toastText().includes('이미 저장 중이에요…'), `안내 토스트: ${h.toastText()}`);
  assert.equal(secondForm.dataset.submitting, undefined, '차단된 폼은 잠금 표시를 남기지 않는다');
  assert.equal(secondForm._submitBtn.disabled, false);

  // 첫 커밋이 끝나면 finally 에서 잠금 해제 — 같은 카드도 다시 제출할 수 있다
  h.controls.commit[0].resolve(commitResult(h.controls.commit[0].payload));
  await p1;
  await flush();
  assert.equal(h.api.inFlightCheckCodes.has('TAX_CAR'), false);

  h.api.openCheckModal(item);
  const p3 = submitCheckForm(h.$);
  await flush();
  assert.equal(h.controls.commit.length, 2, '잠금 해제 후에는 다시 커밋');
  h.controls.commit[1].resolve(commitResult(h.controls.commit[1].payload));
  await p3;
});

test('D2. 다른 part_code 는 커밋 중에도 제출이 허용된다', async () => {
  const h = createHarness();
  h.api.openCheckModal(cycleItem({ part_code: 'TAX_CAR' }));
  const p1 = submitCheckForm(h.$);
  await flush();
  assert.equal(h.controls.commit.length, 1);

  h.api.closeModal();
  h.api.openCheckModal(cycleItem({ part_code: 'WIPER', name: '와이퍼', category: '정비', rule_type: 'RELATIVE' }));
  const p2 = submitCheckForm(h.$);
  await flush();
  assert.equal(h.controls.commit.length, 2, '다른 part_code 는 허용');
  assert.equal(h.controls.commit[1].payload.cycle.part_code, 'WIPER');
  assert.equal(h.api.inFlightCheckCodes.has('TAX_CAR'), true);
  assert.equal(h.api.inFlightCheckCodes.has('WIPER'), true);

  h.controls.commit[0].resolve(commitResult(h.controls.commit[0].payload));
  h.controls.commit[1].resolve(commitResult(h.controls.commit[1].payload));
  await Promise.all([p1, p2]);
  assert.equal(h.api.inFlightCheckCodes.size, 0, '모든 커밋 종료 후 잠금 비어 있음');
});

test('D3. 커밋 실패 시에도 finally 에서 잠금 해제·버튼 복구 — 저장 실패 토스트 후 같은 카드 재제출 가능', async () => {
  const h = createHarness();
  h.api.openCheckModal(cycleItem());
  const p1 = submitCheckForm(h.$);
  await flush();
  h.controls.commit[0].reject(new Error('IDB boom'));
  await p1;
  await flush();

  assert.ok(h.toastText().includes('저장 실패 — 다시 시도해 주세요'));
  const btn = h.elements().checkForm._submitBtn;
  assert.equal(btn.disabled, false);
  assert.equal(btn.textContent, '기록 저장 + 다음 주기 재계산');
  assert.equal(h.api.inFlightCheckCodes.has('TAX_CAR'), false, '실패 후 잠금 해제');
  assert.equal(h.api.isModalOpen_(), true, '실패 시 모달 유지');

  const p2 = submitCheckForm(h.$);
  await flush();
  assert.equal(h.controls.commit.length, 2, '실패 후 재시도 허용');
  h.controls.commit[1].resolve(commitResult(h.controls.commit[1].payload));
  await p2;
});

test('D4. STORAGE_UNAVAILABLE 실패도 모달·폼 유지 + 잠금 해제(finally)', async () => {
  const h = createHarness();
  h.api.openCheckModal(cycleItem());
  const p1 = submitCheckForm(h.$);
  await flush();
  const err = new Error('no durable storage');
  err.code = 'STORAGE_UNAVAILABLE';
  h.controls.commit[0].reject(err);
  await p1;
  await flush();

  assert.equal(h.api.isModalOpen_(), true);
  const errEl = h.$('checkFormError');
  assert.equal(errEl.hidden, false);
  assert.ok(errEl.textContent.includes('오프라인 저장소'));
  assert.equal(h.api.inFlightCheckCodes.has('TAX_CAR'), false);
  assert.equal(h.controls.renderAll, 0, '실패 시 렌더/모달 닫기 없음');
  assert.equal(h.api.state.records.length, 0);
});

/* -------------------------------------------------------------------------- */
/* E. 늦게 끝난 커밋 · 즉시 closeModal · 비동기 listOutbox                       */
/* -------------------------------------------------------------------------- */
test('E1. 늦게 끝난 커밋은 새로 연 다른 모달을 닫지 않는다(모달 인스턴스 id 방어)', async () => {
  const h = createHarness();
  h.api.openCheckModal(cycleItem());
  const instanceA = h.api.activeModalInstanceId;
  const p1 = submitCheckForm(h.$);
  await flush();

  // 커밋 대기 중 사용자가 모달을 닫고 다른 모달을 연다
  h.api.closeModal();
  h.api.openModal('다른 모달', '<p id="other">새 모달</p>');
  const instanceB = h.api.activeModalInstanceId;
  assert.notEqual(instanceA, instanceB);

  h.controls.commit[0].resolve(commitResult(h.controls.commit[0].payload));
  await p1;
  await flush();

  assert.equal(h.api.isModalOpen_(), true, '새 모달이 열린 채로 남아 있어야 한다');
  assert.equal(h.$('modalTitle').textContent, '다른 모달');
  assert.ok(h.modalBodyHtml().includes('새 모달'));
  assert.equal(h.api.activeModalInstanceId, instanceB);
  assert.equal(h.controls.renderAll, 1, '데이터 렌더는 그대로 반영');
  assert.ok(h.toastText().includes('로컬 저장됨'));
  assert.equal(h.api.state.records.length, 1);
});

test('E2. 자기 모달이 아직 열려 있으면 정상적으로 닫는다', async () => {
  const h = createHarness();
  h.api.openCheckModal(cycleItem());
  const p1 = submitCheckForm(h.$);
  await flush();
  h.controls.commit[0].resolve(commitResult(h.controls.commit[0].payload));
  await p1;
  await flush();

  assert.equal(h.api.isModalOpen_(), false, '자기 모달은 닫힘');
  assert.equal(h.modalBodyHtml(), '', 'closeModal 이 모달 본문을 비운다');
  assert.equal(h.api.activeModalInstanceId, 0);
  assert.equal(h.controls.renderAll, 1);
  assert.ok(h.toastText().includes('자동차세 1월 연납 완료 · 로컬 저장됨'));
});

test('E3. closeModal·renderAll·showToast 는 listOutbox 응답을 기다리지 않고 즉시 실행 — pendingCount 는 비동기 갱신', async () => {
  const h = createHarness();
  h.api.openCheckModal(cycleItem());
  const p1 = submitCheckForm(h.$);
  await flush();

  // listOutbox 는 아직 미해결인 채로 커밋만 끝낸다
  h.controls.commit[0].resolve(commitResult(h.controls.commit[0].payload));
  await p1;
  await flush();

  assert.equal(h.controls.listOutbox.length, 1, 'listOutbox 호출됨');
  assert.equal(h.api.isModalOpen_(), false, 'listOutbox 미해결이어도 모달 닫힘');
  assert.equal(h.controls.renderAll, 1, 'listOutbox 미해결이어도 렌더');
  assert.ok(h.toastText().includes('로컬 저장됨'), 'listOutbox 미해결이어도 토스트');
  assert.equal(h.api.state.pendingCount, 0, '아직 pendingCount 갱신 전');

  h.controls.listOutbox[0].resolve([{ tx_id: 'a' }, { tx_id: 'b' }]);
  await flush();
  assert.equal(h.api.state.pendingCount, 2, 'listOutbox 응답 후 pendingCount 반영');
  assert.ok(h.controls.updateSyncPill >= 2, 'pendingCount 갱신 후 updateSyncPill 재호출');
});

test('E4. listOutbox 실패(.catch) 해도 흐름이 깨지지 않는다 — 모달 닫힘·토스트·기록 반영 유지', async () => {
  const h = createHarness();
  h.api.openCheckModal(cycleItem());
  const p1 = submitCheckForm(h.$);
  await flush();
  h.controls.commit[0].resolve(commitResult(h.controls.commit[0].payload));
  await p1;
  await flush();

  h.controls.listOutbox[0].reject(new Error('idb read fail'));
  await flush();
  assert.equal(h.api.isModalOpen_(), false);
  assert.equal(h.api.state.records.length, 1);
  assert.equal(h.api.inFlightCheckCodes.size, 0);
});

test('E5. openCheckModal 소스 — finally 해제·인스턴스 가드·비동기 listOutbox·await listOutbox 없음', () => {
  const fn = extractFn(APP_JS, 'openCheckModal');
  assert.ok(fn.includes('const inFlightCheckCodes = new Set();') || APP_JS.includes('const inFlightCheckCodes = new Set();'));
  assert.ok(fn.includes('if (inFlightCheckCodes.has(cycleItem.part_code)) {'));
  assert.ok(fn.includes("showToast('이미 저장 중이에요…');"));
  assert.ok(fn.includes('inFlightCheckCodes.add(cycleItem.part_code);'));
  assert.ok(fn.includes('} finally {'));
  assert.ok(fn.includes('inFlightCheckCodes.delete(cycleItem.part_code);'));
  assert.ok(!fn.includes('await listOutbox()'), 'listOutbox 를 await 하지 않는다');
  assert.ok(fn.includes('listOutbox().then((box) => {'));
  assert.ok(fn.includes('activeModalInstanceId === modalInstanceId'), '모달 인스턴스 가드');
  assert.ok(fn.includes('if (isModalOpen_() && activeModalInstanceId === modalInstanceId) closeModal();'));
  const commitIdx = fn.indexOf('await commitMaintenanceCheck({');
  const closeIdx = fn.indexOf('if (isModalOpen_() && activeModalInstanceId === modalInstanceId) closeModal();', commitIdx);
  const renderIdx = fn.indexOf('renderAll();', createIdx(fn, 'if (isModalOpen_() && activeModalInstanceId === modalInstanceId) closeModal();'));
  const toastIdx = fn.indexOf('showToast(willSync', renderIdx);
  const listIdx = fn.indexOf('listOutbox().then(', renderIdx);
  assert.ok(commitIdx > 0 && closeIdx > commitIdx && renderIdx > closeIdx && toastIdx > renderIdx && listIdx > toastIdx, '닫기→렌더→토스트→listOutbox 순서');
  assert.ok(APP_JS.includes('activeModalInstanceId = ++modalInstanceSeq;'));
  assert.ok(extractFn(APP_JS, 'closeModal').includes('activeModalInstanceId = 0;'));
  assert.ok(fn.includes('const modalInstanceId = activeModalInstanceId;'));
});

function createIdx(src, needle) {
  const i = src.indexOf(needle);
  assert.ok(i >= 0, `needle not found: ${needle}`);
  return i;
}
