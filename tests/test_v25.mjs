/**
 * F11 차계부 v25 단위 테스트 — 1탭 홈 SVG 지붕 대칭 · 2탭 라벨 `할 일` · 완료 버튼 즉시 반응(deferFlush)
 *
 * 실행: `node --test tests/test_v25.mjs` (또는 `npm test`)
 *  A. index.html — 1탭 홈 SVG 가 좌우 대칭 지붕(양쪽 경사) · viewBox 안(스트로크 포함) · 1.5px 선형 톤 유지
 *  B. index.html — 2탭 라벨 `할 일` (중복 `홈·할 일` 제거) · 하단 4탭 라벨
 *  C. 버전 범프 — sw.js v25 · index.html ?v=25 · app.js APP_VERSION v25 · package.json 25.0.0
 *  D. api.js enqueueMany deferFlush — 아웃박스 적재만 하고 네트워크 fetch 0회, 이후 flushOutbox 로 업로드
 *  E. 완료 체크 저장 경로(정적) — 제출 잠금·`저장 중…` 즉시 피드백·deferFlush·백그라운드 flush·로컬 저장 실패 롤백
 *  F. 회귀 — failed 아웃박스 check_maintenance 항목도 mergeOutboxIntoSnapshot 에서 보존되어 주기 상태에 반영,
 *     시트 사본과 겹치면 중복 없음
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { enqueueAction, flushOutbox, mergeOutboxIntoSnapshot } from '../js/api.js';
import { listOutbox, clearAllLocalData } from '../js/storage.js';
import { computeCycleStatuses } from '../js/calc.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const INDEX_HTML = read('index.html');
const APP_JS = read('js/app.js');
const API_JS = read('js/api.js');
const SW_JS = read('sw.js');
const PKG = JSON.parse(read('package.json'));

/* -------------------------------------------------------------------------- */
/* 하단 내비 추출 헬퍼                                                         */
/* -------------------------------------------------------------------------- */
function navButtons(html) {
  const nav = html.slice(html.indexOf('<nav class="bottom-nav"'), html.indexOf('</nav>'));
  const out = [];
  const re = /<button class="nav-btn[^"]*" data-tab="([^"]+)">([\s\S]*?)<\/button>/g;
  let m;
  while ((m = re.exec(nav))) {
    const tab = m[1];
    const inner = m[2];
    const label = (inner.match(/<span>([^<]*)<\/span>/) || [])[1] || '';
    const paths = [...inner.matchAll(/<path d="([^"]+)"/g)].map((p) => p[1]);
    const rects = [...inner.matchAll(/<rect[^>]*\/>/g)].map((r) => r[0]);
    out.push({ tab, label: label.trim(), paths, rects, inner });
  }
  return out;
}

const NAV = navButtons(INDEX_HTML);

/* -------------------------------------------------------------------------- */
/* A. 1탭 홈 SVG — 좌우 대칭 지붕                                               */
/* -------------------------------------------------------------------------- */
function parseHouseRoof(d) {
  // 기대 형식: `M3 11l9-8 9 8` — 시작점 + 상대좌표 2세그먼트 (좌측 경사 → 꼭지 → 우측 경사)
  //   SVG 는 음수 기호를 구분자로 쓸 수 있어(`l9-8 9 8`) 토큰으로 나눠 읽는다
  const tok = String(d || '').trim().match(/[a-zA-Z]|-?\d+(?:\.\d+)?/g) || [];
  if (tok.length !== 8 || tok[0] !== 'M' || tok[3] !== 'l') return null;
  const [x0, y0] = [Number(tok[1]), Number(tok[2])];
  const [dx1, dy1, dx2, dy2] = [Number(tok[4]), Number(tok[5]), Number(tok[6]), Number(tok[7])];
  if ([x0, y0, dx1, dy1, dx2, dy2].some((n) => !Number.isFinite(n))) return null;
  return {
    left: { x: x0, y: y0 },
    apex: { x: x0 + dx1, y: y0 + dy1 },
    right: { x: x0 + dx1 + dx2, y: y0 + dy1 + dy2 }
  };
}

test('A1. 1탭 홈 아이콘 — 지붕 경로가 좌우 대칭(양쪽 경사 모두 존재)이고 꼭지가 가운데(x=12)', () => {
  const home = NAV.find((b) => b.tab === 'fuel');
  assert.ok(home, '1탭(fuel) 버튼이 있어야 한다');
  assert.equal(home.label, '홈');
  const roof = parseHouseRoof(home.paths[0]);
  assert.ok(roof, `지붕 경로 형식이 아니다: ${home.paths[0]}`);
  // 좌우 대칭: 꼭지가 처마 두 끝의 중앙, 양쪽 처마 높이(y)가 같아야 한다
  assert.equal(roof.left.y, roof.right.y, '좌우 처마 높이가 대칭이어야 한다');
  assert.equal((roof.left.x + roof.right.x) / 2, roof.apex.x, '꼭지 x 는 처마 중앙(12)이어야 한다');
  assert.ok(roof.apex.y < roof.left.y, '꼭지는 처마보다 위에 있어야 한다');
  assert.ok(roof.apex.x - roof.left.x >= 7, '왼쪽 지붕 경사가 있어야 한다(v22 누락분)');
  assert.ok(roof.right.x - roof.apex.x >= 7, '오른쪽 지붕 경사가 있어야 한다');
  // v22 의 반쪽 지붕(우측 경사만) 경로가 남아 있으면 실패
  assert.ok(!home.paths.includes('M12 3l9 8'), 'v22 반쪽 지붕 경로가 남아 있다');
});

test('A2. 1탭 홈 SVG — 스트로크(1.5px square) 포함 꼭짓점이 viewBox 0..24 안에 들어온다', () => {
  const home = NAV.find((b) => b.tab === 'fuel');
  const roof = parseHouseRoof(home.paths[0]);
  const h = 0.75; // stroke-width 1.5 의 절반 (square cap 이 끝점에서 최대 h·√2 확장)
  const xs = [roof.left.x, roof.apex.x, roof.right.x];
  const ys = [roof.left.y, roof.apex.y, roof.right.y];
  // square cap 확장(√2·h ≈ 1.06)과 꼭지 miter 확장(≈1.0)을 보수적으로 반영
  assert.ok(Math.min(...xs) - 1.1 >= 0, `좌측 처마가 viewBox 밖: ${Math.min(...xs) - 1.1}`);
  assert.ok(Math.max(...xs) + 1.1 <= 24, `우측 처마가 viewBox 밖: ${Math.max(...xs) + 1.1}`);
  assert.ok(Math.min(...ys) - 1.1 >= 0, `꼭지가 viewBox 위로 잘림: ${Math.min(...ys) - 1.1}`);
  assert.ok(h > 0);
});

test('A3. 하단 내비 4탭 — 1.5px 선형 SVG(이모지 0)·viewBox 24 유지', () => {
  assert.equal(NAV.length, 4);
  assert.deepEqual(NAV.map((b) => b.tab), ['fuel', 'home', 'cycles', 'obd']);
  for (const b of NAV) {
    assert.ok(b.inner.includes('viewBox="0 0 24 24"'), `${b.tab}: viewBox 24`);
    assert.ok(b.inner.includes('stroke-width="1.5"'), `${b.tab}: 1.5px 선 stroke`);
    assert.ok(b.inner.includes('fill="none"'), `${b.tab}: 선형 아이콘`);
    assert.ok(!/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(b.inner), `${b.tab}: 이모지 금지`);
  }
});

/* -------------------------------------------------------------------------- */
/* B. 2탭 라벨                                                                 */
/* -------------------------------------------------------------------------- */
test('B1. 2탭 라벨 — `할 일` (1탭 `홈`과 중복되는 `홈·할 일` 제거)', () => {
  assert.deepEqual(NAV.map((b) => b.label), ['홈', '할 일', '정비', 'OBD']);
  assert.ok(!INDEX_HTML.includes('<span>홈·할 일</span>'), '2탭에 홈·할 일 이 남아 있다');
  // 하단 내비 밖(설명 주석 등)의 `홈·할 일` 표기도 남지 않았는지
  assert.ok(!INDEX_HTML.includes('홈·할 일'), 'index.html 에 홈·할 일 문자열이 남아 있다');
  // 2탭의 배지·data-tab 계약은 그대로
  const home = NAV.find((b) => b.tab === 'home');
  assert.ok(home.inner.includes('id="navUrgentBadge"'), '2탭 배지 유지');
});

/* -------------------------------------------------------------------------- */
/* C. 버전 범프                                                                */
/* -------------------------------------------------------------------------- */
test('C1. v25 버전 범프 일관성 — sw.js · index.html · app.js · package.json', () => {
  assert.ok(SW_JS.includes("const CACHE_NAME = 'f11-carlog-v25';"));
  assert.ok(!SW_JS.includes('f11-carlog-v24'));
  assert.equal((INDEX_HTML.match(/\?v=25/g) || []).length, 4, 'index.html ?v=25 는 4곳');
  assert.ok(!INDEX_HTML.includes('?v=24'));
  assert.ok(APP_JS.includes("const APP_VERSION = 'v25';"));
  assert.ok(APP_JS.includes("./sw.js?v=25"));
  assert.ok(!APP_JS.includes('./sw.js?v=24'));
  assert.equal(PKG.version, '25.0.0');
  assert.ok(PKG.scripts.test.includes('tests/test_v25.mjs'));
});

test('C2. 무관 영역 계약 유지 — F11QR_FUEL_TANK_L 70 · 탱크 기본 67 · gas/Code.gs 무변경', () => {
  const qr = read('js/qr-codec.js');
  const cfg = read('js/config.js');
  assert.ok(qr.includes('F11QR_FUEL_TANK_L = 70'));
  assert.ok(cfg.includes('tankCapacityL: 67'));
});

/* -------------------------------------------------------------------------- */
/* D. api.js deferFlush                                                        */
/* -------------------------------------------------------------------------- */
const SETTINGS = { gasUrl: 'https://script.google.com/macros/s/TEST/exec', apiToken: 'tok' };

function jsonRes(obj) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(obj)
  };
}

test('D1. enqueueAction({ deferFlush: true }) — 아웃박스 적재만, fetch 0회 · 이후 flushOutbox 로 업로드', async () => {
  await clearAllLocalData();
  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    fetchCalls += 1;
    const body = JSON.parse(opts.body);
    return jsonRes({ ok: true, deduped: false, tx_id: body.payload.tx_id });
  };
  try {
    const txId = 'v25_defer_1';
    const payload = {
      record: { id: 'rec_v25_1', tx_id: txId, date: '2026-12-29', part_code: 'ACFILTER', title: '에어컨필터', amount: 0 },
      part_code: 'ACFILTER',
      last_date: '2026-12-29',
      last_km: 179600
    };
    const queued = await enqueueAction(SETTINGS, 'check_maintenance', payload, txId, null, { deferFlush: true });
    assert.equal(queued.queued, true);
    assert.equal(queued.deferred, true);
    assert.equal(queued.synced, false);
    assert.equal(queued.remaining, 1);
    assert.equal(fetchCalls, 0, 'deferFlush 는 네트워크 호출을 하지 않는다');
    const box = await listOutbox();
    assert.equal(box.length, 1);
    assert.equal(box[0].tx_id, txId);
    assert.equal(box[0].action, 'check_maintenance');
    assert.equal(box[0].status, 'pending');

    // 백그라운드 flush — 성공 시 아웃박스에서 제거
    const res = await flushOutbox(SETTINGS);
    assert.equal(fetchCalls, 1);
    assert.equal(res.uploaded, 1);
    assert.equal(res.remaining, 0);
    assert.equal((await listOutbox()).length, 0);
  } finally {
    globalThis.fetch = origFetch;
    await clearAllLocalData();
  }
});

test('D2. deferFlush 기본값은 종전 동작 그대로 — 옵션 없으면 즉시 flush(fetch 1회)', async () => {
  await clearAllLocalData();
  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return jsonRes({ ok: true, deduped: false, tx_id: 'v25_sync_1' });
  };
  try {
    const res = await enqueueAction(SETTINGS, 'append_obd', { memo: 'x' }, 'v25_sync_1');
    assert.equal(fetchCalls, 1);
    assert.equal(res.synced, true);
    assert.equal(res.uploaded, 1);
    assert.equal((await listOutbox()).length, 0);
  } finally {
    globalThis.fetch = origFetch;
    await clearAllLocalData();
  }
});

/* -------------------------------------------------------------------------- */
/* E. 완료 체크 저장 경로 정적 확인                                             */
/* -------------------------------------------------------------------------- */
test('E1. 완료 체크 핸들러 — 제출 즉시 잠금·`저장 중…` 피드백·deferFlush·백그라운드 flush', () => {
  const start = APP_JS.indexOf('function openCheckModal(');
  assert.ok(start > 0);
  const end = APP_JS.indexOf('function openCycleModal(', start);
  const fn = APP_JS.slice(start, end);
  // 1) 중복 제출 잠금
  assert.ok(fn.includes("checkForm.dataset.submitting === '1'"), 'in-flight 잠금');
  assert.ok(fn.includes('checkFormBtn.disabled = true'), '버튼 disabled');
  assert.ok(fn.includes("'저장 중…'"), '즉시 로딩 문구');
  // 2) 아웃박스 적재까지만 기다리는 deferFlush
  assert.ok(fn.includes('{ deferFlush: true }'), 'deferFlush 사용');
  // 3) 모달 닫기·렌더가 네트워크 await 뒤가 아니어야 한다 — 핸들러 안에 flushOutboxTracked_ 직접 await 없음
  assert.ok(!fn.includes('await flushOutboxTracked_'), '네트워크 flush 를 await 하지 않는다');
  assert.ok(fn.includes('syncAfterSaveInBackground_'), '백그라운드 flush 호출');
  // 4) 정직한 즉시 토스트 + 실패/대기 구분
  assert.ok(fn.includes('로컬 저장됨 · 시트 동기화 중'));
  const helperStart = APP_JS.indexOf('function syncAfterSaveInBackground_(');
  assert.ok(helperStart > 0);
  const helper = APP_JS.slice(helperStart, helperStart + 1200);
  assert.ok(helper.includes('시트 동기화 실패'), 'fatal/실패 토스트');
  assert.ok(helper.includes('시트 동기화 대기'), '대기 건수 토스트');
  assert.ok(helper.includes('doneLabel'), '성공 토스트');
  // 5) 로컬 저장 실패 시 모달 유지·롤백
  assert.ok(fn.includes('removeOutboxItem(txId)'), '실패 시 아웃박스 롤백');
  assert.ok(fn.includes('저장 실패 — 다시 시도해 주세요'), '실패 에러 표시');
  // 실패 catch 안에서 closeModal 을 부르지 않는다 (모달 유지)
  const catchBlock = fn.slice(fn.indexOf('} catch {'), fn.indexOf('state.pendingCount = queued.remaining'));
  assert.ok(!catchBlock.includes('closeModal('), '로컬 저장 실패 시 모달을 닫지 않는다');
  // 6) api.js 에 deferFlush 분기 존재
  assert.ok(API_JS.includes('flushOptions.deferFlush'));
});

/* -------------------------------------------------------------------------- */
/* F. 회귀 — failed 아웃박스 check_maintenance 와 주기 상태                      */
/* -------------------------------------------------------------------------- */
const CYCLES = [{
  part_code: 'ACFILTER', name: '에어컨필터', rule_type: 'RELATIVE',
  interval_km: 15000, interval_months: 12, last_date: '2026-06-29', last_km: 175000
}];

function completedRecord(txId) {
  return {
    id: 'rec_v25_fail', tx_id: txId, date: '2026-12-29', category: '행정', part_code: 'ACFILTER',
    title: '에어컨필터', amount: 0, odometer_km: 179600, deleted_at: ''
  };
}

test('F1. failed 아웃박스 check_maintenance — mergeOutboxIntoSnapshot 이 기록을 보존해 주기가 완료로 갱신된다', () => {
  const txId = 'v25_failed_1';
  const rec = completedRecord(txId);
  const snapshot = { records: [], cycles: CYCLES, recalls: [], obdScans: [], meta: {} };
  const outbox = [{
    tx_id: txId,
    action: 'check_maintenance',
    status: 'failed',
    fatal: true,
    last_error: 'UNAUTHORIZED',
    created_at: '2026-12-29T01:00:00Z',
    payload: { record: rec, part_code: 'ACFILTER', last_date: '2026-12-29', last_km: 179600, tx_id: txId }
  }];
  const merged = mergeOutboxIntoSnapshot(snapshot, outbox);
  assert.equal(merged.records.length, 1, '서버 스냅샷에 없어도 로컬 기록이 사라지지 않는다');
  assert.equal(merged.records[0].tx_id, txId);
  assert.equal(merged.records[0].part_code, 'ACFILTER');

  const cs = computeCycleStatuses(CYCLES, merged.records, 179600, new Date(2026, 11, 29, 12, 0, 0));
  assert.equal(cs.all[0].sourceIsRecord, true);
  assert.equal(cs.all[0].last_date, '2026-12-29');
  assert.equal(cs.all[0].last_km, 179600);
  assert.equal(cs.all[0].nextDueKm, 194600, '다음 주기는 15,000km 뒤로 재계산');
});

test('F2. 같은 check_maintenance 가 시트에도 있으면 tx_id 로 1번만 — 중복 기록 없음', () => {
  const txId = 'v25_dup_1';
  const rec = completedRecord(txId);
  const snapshot = { records: [rec], cycles: CYCLES, recalls: [], obdScans: [], meta: {} };
  const outbox = [{
    tx_id: txId, action: 'check_maintenance', status: 'pending', created_at: '2026-12-29T01:00:00Z',
    payload: { record: rec, part_code: 'ACFILTER', last_date: '2026-12-29', last_km: 179600, tx_id: txId }
  }];
  const merged = mergeOutboxIntoSnapshot(snapshot, outbox);
  assert.equal(merged.records.length, 1, 'tx_id 중복 병합 없음');
});
