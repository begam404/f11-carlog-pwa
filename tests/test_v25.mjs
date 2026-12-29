/**
 * F11 차계부 v25 단위 테스트 — 1탭 홈 SVG 지붕 대칭 · 2탭 라벨 `할 일` · 완료 버튼 즉시 반응(deferFlush)
 *
 * 실행: `node --test tests/test_v25.mjs` (또는 `npm test`)
 *  A. index.html — 1탭 홈 SVG 가 좌우 대칭 지붕(양쪽 경사) · viewBox 안(스트로크 포함) · 1.5px 선형 톤 유지
 *  B. index.html — 2탭 라벨 `할 일` (중복 `홈·할 일` 제거) · 하단 4탭 라벨
 *  C. 버전 범프 — sw.js v25 · index.html ?v=25 · app.js APP_VERSION v25 · package.json 25.0.0
 *  D. api.js enqueueMany deferFlush — 아웃박스 적재만 하고 네트워크 fetch 0회, 이후 flushOutbox 로 업로드
 *  E. 완료 체크 저장 경로(정적) — 제출 잠금·`저장 중…` 즉시 피드백·단일 트랜잭션 원자 커밋·백그라운드 flush
 *     + v25 잔여 P1: 비내구성 환경 저장 거절 시 모달 유지·명확한 실패 안내(성공 문구 금지)
 *  F. 회귀 — failed 아웃박스 check_maintenance 항목도 mergeOutboxIntoSnapshot 에서 보존되어 주기 상태에 반영,
 *     시트 사본과 겹치면 중복 없음
 *  G. v25 P1(닷 검수) — 단일 IndexedDB 트랜잭션 원자 커밋(부분 저장 0건) · 동시 다른 갱신(ODO/주기 190000) 보존
 *     + v25 잔여 P1: IndexedDB 미지원/열기 실패(비내구성) → commitMaintenanceCheck STORAGE_UNAVAILABLE reject · 0/0 유지
 *  H. v25 P2(닷 검수) — flush 진행 중 신규 pending 적재 시 재구동 · failed/401 항목 재시도 금지
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { enqueueAction, flushOutbox, mergeOutboxIntoSnapshot } from '../js/api.js';
import {
  listOutbox,
  clearAllLocalData,
  commitMaintenanceCheck,
  loadSnapshot,
  getSetting,
  setSetting,
  saveFullSnapshot,
  addOutboxItem,
  isDurableStorage,
  __resetStorageConnectionForTest
} from '../js/storage.js';
import { STORAGE_KEYS } from '../js/config.js';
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
test('C1. 버전 범프 일관성 — sw.js · index.html · app.js · package.json (v25 이상, 현재 버전 동일)', () => {
  // v26+: 릴리스마다 버전이 올라가므로 v25 이상인지 + 파일 간 버전이 모두 같은지만 확인한다(현재 버전 고정은 최신 릴리스 테스트가 한다)
  const cache = SW_JS.match(/const CACHE_NAME = 'f11-carlog-v(\d+)';/);
  assert.ok(cache, 'sw.js CACHE_NAME 형식');
  const ver = Number(cache[1]);
  assert.ok(ver >= 25, `버전이 v25 이상이어야 한다: v${ver}`);
  assert.equal((INDEX_HTML.match(new RegExp(`\\?v=${ver}`, 'g')) || []).length, 4, `index.html ?v=${ver} 는 4곳`);
  assert.ok(APP_JS.includes(`const APP_VERSION = 'v${ver}';`));
  assert.ok(APP_JS.includes(`./sw.js?v=${ver}`));
  assert.ok(!INDEX_HTML.includes(`?v=${ver - 1}`));
  assert.ok(!APP_JS.includes(`./sw.js?v=${ver - 1}`));
  assert.equal(PKG.version, `${ver}.0.0`);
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
test('E1. 완료 체크 핸들러 — 제출 즉시 잠금·`저장 중…` 피드백·단일 트랜잭션 원자 커밋·백그라운드 flush', () => {
  const start = APP_JS.indexOf('function openCheckModal(');
  assert.ok(start > 0);
  const end = APP_JS.indexOf('function openCycleModal(', start);
  const fn = APP_JS.slice(start, end);
  // 1) 중복 제출 잠금
  assert.ok(fn.includes("checkForm.dataset.submitting === '1'"), 'in-flight 잠금');
  assert.ok(fn.includes('checkFormBtn.disabled = true'), '버튼 disabled');
  assert.ok(fn.includes("'저장 중…'"), '즉시 로딩 문구');
  // 2) v25 P1: 기록·주기·ODO·아웃박스를 단일 트랜잭션 원자 커밋 (별도 저장·실패 롤백 재쓰기 없음)
  assert.ok(fn.includes('await commitMaintenanceCheck({'), '단일 트랜잭션 커밋 호출');
  assert.ok(fn.includes("action: 'check_maintenance'"), 'check_maintenance 아웃박스 항목');
  assert.ok(!fn.includes('saveSnapshotPart('), '기록·주기 별도 저장 없음(트랜잭션으로 묶음)');
  assert.ok(!fn.includes('setSetting('), 'ODO 별도 저장 없음(트랜잭션으로 묶음)');
  assert.ok(!fn.includes('removeOutboxItem('), '실패 롤백으로 디스크를 되쓰지 않는다(부분 저장 자체가 없음)');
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
  // 5) 커밋 실패 시 모달 유지·버튼 복구 — 메모리 상태는 커밋 성공(oncomplete) 뒤에만 반영
  assert.ok(fn.includes('저장 실패 — 다시 시도해 주세요'), '실패 에러 표시');
  const commitIdx = fn.indexOf('await commitMaintenanceCheck({');
  const catchIdx = fn.indexOf('} catch (err) {', commitIdx);
  const successIdx = fn.indexOf('커밋 성공(oncomplete) 뒤', catchIdx);
  assert.ok(catchIdx > commitIdx && successIdx > catchIdx);
  const catchBlock = fn.slice(catchIdx, successIdx);
  assert.ok(catchBlock.includes('resetSubmitBtn()'), '버튼 복구');
  assert.ok(!catchBlock.includes('closeModal('), '로컬 저장 실패 시 모달을 닫지 않는다');
  assert.ok(!catchBlock.includes('state.records'), '실패 시 메모리 롤백 없음(커밋 전 상태 그대로)');
  assert.ok(fn.indexOf('state.records.push(rec)') > successIdx, '메모리 반영은 커밋 성공 뒤');
  // 6) api.js 에 deferFlush 분기 존재(API 표면 유지) + storage.js 단일 트랜잭션 계약
  assert.ok(API_JS.includes('flushOptions.deferFlush'));
  const STORAGE_JS = read('js/storage.js');
  assert.ok(STORAGE_JS.includes("db.transaction([STORES.SNAPSHOT, STORES.SETTINGS, STORES.OUTBOX], 'readwrite')"), '단일 readwrite 트랜잭션');
  assert.ok(STORAGE_JS.includes('tx.oncomplete'), 'tx.oncomplete 기준 resolve');
  assert.ok(STORAGE_JS.includes('tx.onabort'), 'tx.onabort 기준 reject');
  assert.ok(STORAGE_JS.includes('비내구성'), 'memory fallback 비내구성 명시');
});

/* -------------------------------------------------------------------------- */
/* E-2. v25 잔여 P1(닷 검수) — 비내구성 저장 거절 안내(정적)                      */
/* -------------------------------------------------------------------------- */
test('E2. v25 잔여 P1 — STORAGE_UNAVAILABLE 시 모달·폼 유지·버튼 복구·모달 내+토스트 명확한 안내(성공 문구 금지)', () => {
  const start = APP_JS.indexOf('function openCheckModal(');
  const end = APP_JS.indexOf('function openCycleModal(', start);
  const fn = APP_JS.slice(start, end);
  // 1) 모달 안 실패 안내 영역(role=alert)과 명확한 안내 문구
  assert.ok(fn.includes('id="checkFormError"'), '모달 내 실패 안내 영역');
  assert.ok(fn.includes('role="alert"'), '접근성 role=alert');
  assert.ok(fn.includes('checkFormErr.hidden = true'), '새 시도에서 이전 안내 지움');
  assert.ok(APP_JS.includes("'이 브라우저에서는 안전한 오프라인 저장소를 사용할 수 없어 저장하지 않았어요. 브라우저 저장공간/시크릿 모드를 확인해 주세요.'"), '명확한 실패 안내 문구');
  assert.ok(fn.includes('CHECK_STORAGE_UNAVAILABLE_MSG_'), '상수 사용');
  // 2) catch 블록: STORAGE_UNAVAILABLE 를 일반 저장 실패와 구분
  const commitIdx = fn.indexOf('await commitMaintenanceCheck({');
  const catchIdx = fn.indexOf('} catch (err)', commitIdx);
  const successIdx = fn.indexOf('커밋 성공(oncomplete) 뒤', catchIdx);
  assert.ok(commitIdx > 0 && catchIdx > commitIdx && successIdx > catchIdx);
  const catchBlock = fn.slice(catchIdx, successIdx);
  assert.ok(catchBlock.includes("err.code === 'STORAGE_UNAVAILABLE'"), 'STORAGE_UNAVAILABLE 분기');
  assert.ok(catchBlock.slice(0, catchBlock.indexOf('STORAGE_UNAVAILABLE')).includes('resetSubmitBtn()'), '버튼 다시 활성화');
  const branch = catchBlock.slice(catchBlock.indexOf("err.code === 'STORAGE_UNAVAILABLE'"), catchBlock.indexOf("showToast('저장 실패"));
  assert.ok(branch.includes('checkFormErr.textContent = msg') && branch.includes('checkFormErr.hidden = false'), '모달 내 안내 표시');
  assert.ok(branch.includes('showToast(msg'), '토스트 안내');
  assert.ok(!branch.includes('closeModal('), '모달을 닫지 않는다');
  assert.ok(!branch.includes('로컬 저장됨') && !branch.includes('로컬 저장 완료'), '비내구성 실패에 성공 문구 금지');
  assert.ok(branch.includes('return;'), '성공 경로로 진행하지 않는다');
  assert.ok(!branch.includes('state.records'), '메모리 상태에 기록을 넣지 않는다');
  // 3) 성공 토스트('로컬 저장됨')는 커밋 성공(oncomplete) 뒤에만 존재
  assert.ok(fn.indexOf('로컬 저장됨') > successIdx, '성공 안내는 커밋 성공 뒤');
  // 4) storage.js — 비내구성 경로는 메모리 성공 반환 대신 STORAGE_UNAVAILABLE 로 reject
  const STORAGE_JS = read('js/storage.js');
  assert.ok(!STORAGE_JS.includes('commitMaintenanceCheckMemory_'), '메모리 fallback 성공 반환 경로 제거');
  assert.ok(STORAGE_JS.includes("err.code = 'STORAGE_UNAVAILABLE'"), 'STORAGE_UNAVAILABLE 코드');
  assert.ok(/if \(!db \|\| usingFallback\) \{[\s\S]{0,400}STORAGE_UNAVAILABLE/.test(STORAGE_JS), '비내구성 분기에서 reject');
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

/* -------------------------------------------------------------------------- */
/* G. v25 P1(닷 검수) — 단일 IndexedDB 트랜잭션 원자 커밋·동시 갱신 보존          */
/* -------------------------------------------------------------------------- */

/**
 * Fake IndexedDB (외부 의존성 0) — 단일 트랜잭션 원자성·동시성을 재현한다.
 *  · 트랜잭션은 생성 순서대로 직렬화(IDB 스펙의 트랜잭션 순서 모사)
 *  · working copy 에 모든 쓰기를 모았다가 tx 완료 시에만 실제 store 에 반영
 *  · control.failPut(storeName, value) 이 Error 를 반환하면 그 put 이 실패 →
 *    요청 error → 트랜잭션 abort(working copy 폐기 = 전체 롤백)
 */
function makeFakeIndexedDB() {
  const dbMap = new Map();
  const control = { failPut: null, txLog: [] };

  function createTx(dbRec, storeNames, mode) {
    for (const n of storeNames) {
      if (!dbRec.stores.has(n)) throw new Error(`NotFoundError: ${n}`);
    }
    const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
    control.txLog.push({ stores: [...storeNames], mode });

    const working = new Map();
    const jobs = [];
    let pumping = false;
    let started = false;
    let aborted = false;
    let completed = false;
    let release = null;

    function schedule() {
      if (pumping || aborted || completed || !started) return;
      pumping = true;
      queueMicrotask(pump);
    }
    function pump() {
      pumping = false;
      if (aborted || completed) return;
      if (!jobs.length) { completeTx(); return; }
      const job = jobs.shift();
      try { job(); } catch (err) { abortTx(err); return; }
      if (aborted) return;
      schedule();
    }
    function abortTx(err) {
      if (aborted || completed) return;
      aborted = true;
      tx.error = err || new Error('AbortError');
      queueMicrotask(() => {
        if (typeof tx.onabort === 'function') tx.onabort({ target: tx });
        if (release) release();
      });
    }
    function completeTx() {
      if (aborted || completed) return;
      completed = true;
      if (mode === 'readwrite') {
        for (const [n, map] of working) dbRec.stores.set(n, map);
      }
      queueMicrotask(() => {
        if (typeof tx.oncomplete === 'function') tx.oncomplete({ target: tx });
        if (release) release();
      });
    }
    function addJob(fn) { jobs.push(fn); schedule(); }

    function makeReq(storeName, op) {
      const request = { result: undefined, error: null, onsuccess: null, onerror: null };
      addJob(() => {
        let res;
        try { res = op(working.get(storeName)); } catch (err) {
          request.error = err;
          if (typeof request.onerror === 'function') request.onerror({ target: request });
          throw err;
        }
        request.result = res;
        if (typeof request.onsuccess === 'function') request.onsuccess({ target: request });
      });
      return request;
    }

    tx.abort = () => abortTx(new Error('AbortError'));
    tx.objectStore = (name) => {
      if (!storeNames.includes(name)) throw new Error(`NotFoundError: ${name}`);
      return {
        get: (key) => makeReq(name, (map) => map.get(key)),
        getAll: () => makeReq(name, (map) => Array.from(map.values())),
        put: (value) => makeReq(name, (map) => {
          const err = control.failPut ? control.failPut(name, value) : null;
          if (err) throw err;
          const kp = dbRec.keyPaths.get(name);
          map.set(value[kp], value);
          return value[kp];
        }),
        delete: (key) => makeReq(name, (map) => { map.delete(key); }),
        clear: () => makeReq(name, (map) => { map.clear(); })
      };
    };

    const start = () => {
      started = true;
      for (const n of storeNames) working.set(n, new Map(dbRec.stores.get(n)));
      schedule();
    };
    const prev = dbRec.tail || Promise.resolve();
    dbRec.tail = new Promise((r) => { release = r; });
    prev.then(start);
    return tx;
  }

  const indexedDB = {
    open(name, version) {
      const request = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => {
        let rec = dbMap.get(name);
        const fresh = !rec;
        if (!rec) {
          rec = { version: 0, keyPaths: new Map(), stores: new Map(), tail: Promise.resolve() };
          dbMap.set(name, rec);
        }
        const db = {
          name,
          version,
          objectStoreNames: { contains: (n) => rec.stores.has(n) },
          createObjectStore: (n, opts = {}) => {
            rec.stores.set(n, new Map());
            rec.keyPaths.set(n, opts.keyPath);
            return {};
          },
          transaction: (names, mode = 'readonly') => createTx(rec, Array.isArray(names) ? names : [names], mode)
        };
        request.result = db;
        try {
          if (fresh || rec.version < version) {
            rec.version = version;
            if (typeof request.onupgradeneeded === 'function') request.onupgradeneeded({ target: request });
          }
          if (typeof request.onsuccess === 'function') request.onsuccess({ target: request });
        } catch (err) {
          request.error = err;
          if (typeof request.onerror === 'function') request.onerror({ target: request });
        }
      });
      return request;
    }
  };
  return { indexedDB, control };
}

function installFakeIdb() {
  const fake = makeFakeIndexedDB();
  const prev = globalThis.indexedDB;
  globalThis.indexedDB = fake.indexedDB;
  __resetStorageConnectionForTest();
  fake.restore = () => {
    if (prev === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = prev;
    __resetStorageConnectionForTest();
  };
  return fake;
}

const CYCLE_BASE = {
  part_code: 'ACFILTER', name: '에어컨필터', category: '정비', rule_type: 'RELATIVE',
  interval_km: 15000, interval_months: 12, last_date: '2026-06-29', last_km: 175000,
  updated_at: '2026-06-29T00:00:00.000Z'
};

function maintenancePayload(txId, km, date, id) {
  const record = {
    id: id || `rec_${txId}`, tx_id: txId, date, category: '정비', part_code: 'ACFILTER',
    title: '에어컨필터', amount: 0, odometer_km: km, deleted_at: ''
  };
  const outboxItem = {
    tx_id: txId, action: 'check_maintenance',
    payload: { record, part_code: 'ACFILTER', last_date: date, last_km: km, tx_id: txId },
    status: 'pending', created_at: `${date}T01:00:00.000Z`, retries: 0, last_error: ''
  };
  const cycle = { part_code: 'ACFILTER', last_date: date, last_km: km, updated_at: `${date}T01:00:00.000Z` };
  return { record, outboxItem, cycle };
}

async function seedIdbState({ records = [], cycles = [], odo = null, odoAt = '', outbox = [] } = {}) {
  await clearAllLocalData();
  await saveFullSnapshot({ records, cycles, recalls: [], obdScans: [], meta: {} });
  if (odo !== null) {
    await setSetting(STORAGE_KEYS.CURRENT_ODO_KM, odo);
    await setSetting(STORAGE_KEYS.ODO_UPDATED_AT, odoAt);
  }
  for (const item of outbox) await addOutboxItem(item);
}

async function readIdbState() {
  const snap = await loadSnapshot();
  return {
    records: snap.records,
    cycles: snap.cycles,
    odo: await getSetting(STORAGE_KEYS.CURRENT_ODO_KM, null),
    odoAt: await getSetting(STORAGE_KEYS.ODO_UPDATED_AT, null),
    outbox: await listOutbox()
  };
}

test('G1. commitMaintenanceCheck — records·cycles·settings·outbox 를 단일 readwrite 트랜잭션으로 원자 커밋', async () => {
  const idb = installFakeIdb();
  try {
    await seedIdbState({ records: [], cycles: [CYCLE_BASE], odo: 180000, odoAt: '2026-12-01' });
    assert.equal(isDurableStorage(), true, 'fake IndexedDB 연결 시 영속 저장소');
    idb.control.txLog.length = 0;

    const { record, outboxItem, cycle } = maintenancePayload('v25_atomic_ok_1', 180123, '2026-12-29');
    const res = await commitMaintenanceCheck({ record, cycle, odo: { km: 180123, at: '2026-12-29' }, outboxItem });

    // 단일 트랜잭션: snapshot + settings + outbox 를 한 readwrite tx 로 처리
    assert.equal(idb.control.txLog.length, 1, '단일 트랜잭션이어야 한다');
    assert.deepEqual([...idb.control.txLog[0].stores].sort(), ['outbox', 'settings', 'snapshot']);
    assert.equal(idb.control.txLog[0].mode, 'readwrite');

    const st = await readIdbState();
    assert.equal(st.records.length, 1);
    assert.equal(st.records[0].tx_id, 'v25_atomic_ok_1');
    assert.equal(st.cycles[0].last_date, '2026-12-29');
    assert.equal(st.cycles[0].last_km, 180123);
    assert.equal(st.odo, 180123);
    assert.equal(st.odoAt, '2026-12-29');
    assert.equal(st.outbox.length, 1);
    assert.equal(st.outbox[0].action, 'check_maintenance');
    assert.equal(st.outbox[0].status, 'pending');
    assert.equal(res.recordAdded, true);
    assert.equal(res.cycle.last_km, 180123);
    assert.deepEqual(res.odo, { km: 180123, at: '2026-12-29' });
  } finally {
    idb.restore();
  }
});

test('G2. 트랜잭션 abort/예외 시 부분 저장 0건 — outbox put 실패·마지막 settings put 실패 모두 전체 롤백', async () => {
  const idb = installFakeIdb();
  try {
    const existing = { id: 'rec_existing', tx_id: 'tx_existing', date: '2026-12-01', part_code: 'ACFILTER', title: '기존', odometer_km: 180000, deleted_at: '' };

    // (a) 첫 put(outbox) 실패 → reject, 아무것도 저장되지 않는다
    await seedIdbState({ records: [existing], cycles: [{ ...CYCLE_BASE }], odo: 180000, odoAt: '2026-12-01' });
    idb.control.failPut = (storeName) => (storeName === 'outbox' ? new Error('QuotaExceededError: outbox') : null);
    const a = maintenancePayload('v25_atomic_fail_a', 180123, '2026-12-29');
    await assert.rejects(
      () => commitMaintenanceCheck({ record: a.record, cycle: a.cycle, odo: { km: 180123, at: '2026-12-29' }, outboxItem: a.outboxItem }),
      /QuotaExceededError/
    );
    let st = await readIdbState();
    assert.equal(st.records.length, 1, '기록 추가 0건');
    assert.equal(st.records[0].tx_id, 'tx_existing');
    assert.equal(st.cycles[0].last_km, 175000, '주기 변경 0건');
    assert.equal(st.cycles[0].last_date, '2026-06-29');
    assert.equal(st.odo, 180000, 'ODO 변경 0건');
    assert.equal(st.odoAt, '2026-12-01');
    assert.equal(st.outbox.length, 0, 'outbox 0건');

    // (b) 앞선 puts(records·cycles·outbox·ODO) 뒤 마지막 ODO_UPDATED_AT put 실패 → 같은 트랜잭션이라 전부 롤백
    idb.control.failPut = (storeName, value) =>
      (storeName === 'settings' && value && value.key === STORAGE_KEYS.ODO_UPDATED_AT ? new Error('QuotaExceededError: settings') : null);
    idb.control.txLog.length = 0;
    const b = maintenancePayload('v25_atomic_fail_b', 180123, '2026-12-29');
    await assert.rejects(
      () => commitMaintenanceCheck({ record: b.record, cycle: b.cycle, odo: { km: 180123, at: '2026-12-29' }, outboxItem: b.outboxItem }),
      /QuotaExceededError/
    );
    assert.equal(idb.control.txLog.length, 1, '여전히 단일 트랜잭션');
    st = await readIdbState();
    assert.equal(st.records.length, 1, '부분 저장된 기록 없음');
    assert.equal(st.records[0].tx_id, 'tx_existing');
    assert.equal(st.cycles[0].last_km, 175000, '부분 저장된 주기 없음');
    assert.equal(st.cycles[0].last_date, '2026-06-29');
    assert.equal(st.odo, 180000, '부분 저장된 ODO 없음');
    assert.equal(st.odoAt, '2026-12-01');
    assert.equal(st.outbox.length, 0, '부분 적재된 outbox 없음');
  } finally {
    idb.restore();
  }
});

test('G3. 동시 다른 갱신(ODO 190000/주기 190000) 보존 — 실패·성공 모두 되돌려 덮어쓰지 않는다', async () => {
  const idb = installFakeIdb();
  try {
    const otherRec = { id: 'rec_other_190', tx_id: 'tx_other_190', date: '2026-12-28', part_code: 'ACFILTER', title: '다른 갱신', odometer_km: 190000, deleted_at: '' };
    const newerCycle = { ...CYCLE_BASE, last_date: '2026-12-28', last_km: 190000, updated_at: '2026-12-28T00:00:00.000Z' };
    await seedIdbState({ records: [otherRec], cycles: [newerCycle], odo: 190000, odoAt: '2026-12-28' });

    // (a) 실패한 check_maintenance(180123) → 이전 스냅샷으로 되돌려 쓰지 않는다: 190000 그대로
    idb.control.failPut = (storeName) => (storeName === 'outbox' ? new Error('QuotaExceededError') : null);
    const a = maintenancePayload('v25_stale_fail', 180123, '2026-12-27');
    await assert.rejects(() => commitMaintenanceCheck({
      record: a.record, cycle: a.cycle, odo: { km: 180123, at: '2026-12-27' }, outboxItem: a.outboxItem
    }));
    let st = await readIdbState();
    assert.equal(st.odo, 190000, '최신 ODO 190000 보존');
    assert.equal(st.odoAt, '2026-12-28');
    assert.equal(st.cycles[0].last_km, 190000, '최신 주기 190000 보존');
    assert.equal(st.cycles[0].last_date, '2026-12-28');
    assert.equal(st.records.length, 1, '실패 항목 기록 0건 추가');
    assert.equal(st.outbox.length, 0);
    assert.equal(await isDurableStorage(), true);

    // (b) 성공한 check_maintenance 라도 더 작은(오래된) ODO·주기 값으로 190000 을 뒤로 낮추지 않는다
    idb.control.failPut = null;
    const b = maintenancePayload('v25_stale_ok', 180123, '2026-12-27');
    const res = await commitMaintenanceCheck({
      record: b.record, cycle: b.cycle, odo: { km: 180123, at: '2026-12-27' }, outboxItem: b.outboxItem
    });
    assert.equal(res.cycle.last_km, 190000, '주기 last_km 은 큰 값 유지');
    assert.equal(res.cycle.last_date, '2026-12-28', '주기 last_date 도 뒤로 가지 않는다');
    assert.deepEqual(res.odo, { km: 190000, at: '2026-12-28' }, 'ODO 는 큰 값 유지');
    st = await readIdbState();
    assert.equal(st.odo, 190000);
    assert.equal(st.cycles[0].last_km, 190000);
    assert.equal(st.records.length, 2, '새 기록은 추가됨');
    assert.equal(st.outbox.length, 1);

    // (c) 진짜 동시 실행(Promise.all) — 두 커밋 모두 기록 보존, ODO·주기 최댓값 유지
    await seedIdbState({ records: [], cycles: [{ ...CYCLE_BASE }], odo: 180000, odoAt: '2026-12-01' });
    const c190 = maintenancePayload('v25_conc_190', 190000, '2026-12-28');
    const c180 = maintenancePayload('v25_conc_180', 180500, '2026-12-27');
    await Promise.all([
      commitMaintenanceCheck({ record: c190.record, cycle: c190.cycle, odo: { km: 190000, at: '2026-12-28' }, outboxItem: c190.outboxItem }),
      commitMaintenanceCheck({ record: c180.record, cycle: c180.cycle, odo: { km: 180500, at: '2026-12-27' }, outboxItem: c180.outboxItem })
    ]);
    st = await readIdbState();
    assert.equal(st.records.length, 2, '동시 커밋 어느 순서여도 두 기록 모두 보존');
    assert.ok(st.records.some((r) => r.tx_id === 'v25_conc_190'));
    assert.ok(st.records.some((r) => r.tx_id === 'v25_conc_180'));
    assert.equal(st.odo, 190000, '최댓값 ODO 보존');
    assert.equal(st.cycles[0].last_km, 190000, '최댓값 주기 보존');
    assert.equal(st.outbox.length, 2);
  } finally {
    idb.restore();
  }
});

test('G4. memory fallback(비내구성) 경로 — 완료 체크를 STORAGE_UNAVAILABLE 로 거절하고 아무것도 쓰지 않는다(0/0 유지)', async () => {
  __resetStorageConnectionForTest();
  assert.equal(isDurableStorage(), false, 'IndexedDB 없으면 비내구성 fallback');
  await clearAllLocalData();
  await saveFullSnapshot({ records: [], cycles: [{ ...CYCLE_BASE }], recalls: [], obdScans: [], meta: {} });
  await setSetting(STORAGE_KEYS.CURRENT_ODO_KM, 180000);
  await setSetting(STORAGE_KEYS.ODO_UPDATED_AT, '2026-12-01');

  const p = maintenancePayload('v25_mem_reject', 180123, '2026-12-29');
  await assert.rejects(
    () => commitMaintenanceCheck({ record: p.record, cycle: p.cycle, odo: { km: 180123, at: '2026-12-29' }, outboxItem: p.outboxItem }),
    (err) => err && err.code === 'STORAGE_UNAVAILABLE'
  );
  const snap = await loadSnapshot();
  assert.equal(snap.records.length, 0, '기록 0건 유지 — 비내구성 저장을 성공으로 반환하지 않는다');
  assert.equal(snap.cycles[0].last_km, 175000, '주기 변경 0건');
  assert.equal(snap.cycles[0].last_date, '2026-06-29');
  assert.equal(await getSetting(STORAGE_KEYS.CURRENT_ODO_KM, null), 180000, 'ODO 변경 0건');
  assert.equal(await getSetting(STORAGE_KEYS.ODO_UPDATED_AT, null), '2026-12-01');
  assert.equal((await listOutbox()).length, 0, 'outbox 0건 유지');
  await clearAllLocalData();
});

test('G6. IndexedDB 열기 실패(onerror)·open 예외 — STORAGE_UNAVAILABLE reject · isDurableStorage false · 0/0 유지', async () => {
  const prev = globalThis.indexedDB;
  try {
    // (a) open() 이 onerror 로 실패하는 환경
    globalThis.indexedDB = {
      open() {
        const request = { result: null, error: new Error('SecurityError: IDB open blocked'), onsuccess: null, onerror: null, onupgradeneeded: null };
        queueMicrotask(() => { if (typeof request.onerror === 'function') request.onerror({ target: request }); });
        return request;
      }
    };
    __resetStorageConnectionForTest();
    await clearAllLocalData();
    await saveFullSnapshot({ records: [], cycles: [{ ...CYCLE_BASE }], recalls: [], obdScans: [], meta: {} });
    await setSetting(STORAGE_KEYS.CURRENT_ODO_KM, 180000);
    await setSetting(STORAGE_KEYS.ODO_UPDATED_AT, '2026-12-01');
    const a = maintenancePayload('v25_open_err', 180123, '2026-12-29');
    await assert.rejects(
      () => commitMaintenanceCheck({ record: a.record, cycle: a.cycle, odo: { km: 180123, at: '2026-12-29' }, outboxItem: a.outboxItem }),
      (err) => err && err.code === 'STORAGE_UNAVAILABLE'
    );
    assert.equal(isDurableStorage(), false, '열기 실패 후 비내구성');
    let snap = await loadSnapshot();
    assert.equal(snap.records.length, 0, '기록 0건 유지');
    assert.equal(snap.cycles[0].last_km, 175000, '주기 변경 0건');
    assert.equal(await getSetting(STORAGE_KEYS.CURRENT_ODO_KM, null), 180000, 'ODO 변경 0건');
    assert.equal((await listOutbox()).length, 0, 'outbox 0건 유지');

    // (b) open() 이 동기 예외를 던지는 환경
    globalThis.indexedDB = { open() { throw new Error('InvalidStateError: IDB disabled'); } };
    __resetStorageConnectionForTest();
    await clearAllLocalData();
    const b = maintenancePayload('v25_open_throw', 180123, '2026-12-29');
    await assert.rejects(
      () => commitMaintenanceCheck({ record: b.record, cycle: b.cycle, odo: { km: 180123, at: '2026-12-29' }, outboxItem: b.outboxItem }),
      (err) => err && err.code === 'STORAGE_UNAVAILABLE'
    );
    assert.equal(isDurableStorage(), false);
    snap = await loadSnapshot();
    assert.equal(snap.records.length, 0);
    assert.equal((await listOutbox()).length, 0);
  } finally {
    if (prev === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = prev;
    __resetStorageConnectionForTest();
    await clearAllLocalData();
  }
});

/* -------------------------------------------------------------------------- */
/* H. v25 P2(닷 검수) — flushOutbox 진행 중 신규 pending 적재 시 이어서 처리        */
/* -------------------------------------------------------------------------- */

test('H1. flush 진행 중 신규 pending 적재 + flush 재호출 → 현재 패스 종료 후 자동 재구동되어 모두 업로드', async () => {
  await clearAllLocalData();
  const origFetch = globalThis.fetch;
  const calls = [];
  let markStarted;
  const started = new Promise((r) => { markStarted = r; });
  let openGate;
  const gate = new Promise((r) => { openGate = r; });
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body.payload.tx_id);
    if (body.payload.tx_id === 'v25_p2_A') {
      markStarted();
      await gate;
    }
    return jsonRes({ ok: true, deduped: false, tx_id: body.payload.tx_id });
  };
  try {
    await enqueueAction(SETTINGS, 'append_record', { id: 'a', title: 'A' }, 'v25_p2_A', null, { deferFlush: true });
    const firstFlush = flushOutbox(SETTINGS); // A 전송 시작 → fetch 에서 대기
    await started;

    // 진행 중 새 항목 적재 + 백그라운드 flush 호출(기존 flushingPromise 재사용)
    await enqueueAction(SETTINGS, 'append_record', { id: 'b', title: 'B' }, 'v25_p2_B', null, { deferFlush: true });
    const secondFlush = flushOutbox(SETTINGS);
    openGate();

    const [res1, res2] = await Promise.all([firstFlush, secondFlush]);
    assert.equal(res1, res2, '진행 중 호출은 같은 flush promise 를 공유');
    assert.deepEqual([...calls].sort(), ['v25_p2_A', 'v25_p2_B'], '새 pending 항목까지 업로드');
    assert.equal(res1.flushed, 2);
    assert.equal(res1.uploaded, 2);
    assert.equal(res1.failed, 0);
    assert.equal(res1.remaining, 0);
    assert.equal((await listOutbox()).length, 0, 'outbox 비움');
  } finally {
    globalThis.fetch = origFetch;
    await clearAllLocalData();
  }
});

test('H2. 재구동 패스는 pending 만 — 이미 failed(401) 격리된 항목은 다시 시도하지 않는다', async () => {
  await clearAllLocalData();
  const origFetch = globalThis.fetch;
  const calls = [];
  let markStarted;
  const started = new Promise((r) => { markStarted = r; });
  let openGate;
  const gate = new Promise((r) => { openGate = r; });
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body.payload.tx_id);
    if (body.payload.tx_id === 'v25_p2_A2') {
      markStarted();
      await gate;
    }
    return jsonRes({ ok: true, deduped: false, tx_id: body.payload.tx_id });
  };
  try {
    // 이미 fatal(failed) 로 격리된 항목 1건
    await addOutboxItem({
      tx_id: 'v25_p2_F', action: 'append_record', payload: { tx_id: 'v25_p2_F', id: 'f' },
      status: 'failed', fatal: true, last_error: 'UNAUTHORIZED', retries: 1, created_at: '2026-12-29T00:00:00.000Z'
    });
    await enqueueAction(SETTINGS, 'append_record', { id: 'a2', title: 'A2' }, 'v25_p2_A2', null, { deferFlush: true });
    const firstFlush = flushOutbox(SETTINGS);
    await started;
    await enqueueAction(SETTINGS, 'append_record', { id: 'b2', title: 'B2' }, 'v25_p2_B2', null, { deferFlush: true });
    const secondFlush = flushOutbox(SETTINGS);
    openGate();
    const [res1] = await Promise.all([firstFlush, secondFlush]);

    assert.deepEqual([...calls].sort(), ['v25_p2_A2', 'v25_p2_B2'], 'failed 항목은 fetch 대상 0회');
    assert.equal(res1.flushed, 2);
    assert.equal(res1.failed, 0);
    assert.equal(res1.remaining, 1, 'failed 항목 1건은 그대로 남음');
    const box = await listOutbox();
    assert.equal(box.length, 1);
    assert.equal(box[0].tx_id, 'v25_p2_F');
    assert.equal(box[0].status, 'failed');
  } finally {
    globalThis.fetch = origFetch;
    await clearAllLocalData();
  }
});

test('H3. 패스가 fatal 401 로 중단되면 재구동하지 않는다 — failed 격리 + 신규 pending 은 남고 다음 flush 에서 처리', async () => {
  await clearAllLocalData();
  const origFetch = globalThis.fetch;
  const calls = [];
  let markStarted;
  const started = new Promise((r) => { markStarted = r; });
  let openGate;
  const gate = new Promise((r) => { openGate = r; });
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body.payload.tx_id);
    if (body.payload.tx_id === 'v25_p2_X') {
      markStarted();
      await gate;
      return jsonRes({ ok: false, code: 'UNAUTHORIZED', error: 'Invalid API token' });
    }
    return jsonRes({ ok: true, deduped: false, tx_id: body.payload.tx_id });
  };
  try {
    await enqueueAction(SETTINGS, 'append_record', { id: 'x', title: 'X' }, 'v25_p2_X', null, { deferFlush: true });
    const firstFlush = flushOutbox(SETTINGS);
    await started;
    await enqueueAction(SETTINGS, 'append_record', { id: 'y', title: 'Y' }, 'v25_p2_Y', null, { deferFlush: true });
    const secondFlush = flushOutbox(SETTINGS); // 플래그 세움
    openGate();
    const [res] = await Promise.all([firstFlush, secondFlush]);

    assert.equal(calls.length, 1, '실패로 중단된 패스 뒤에는 재구동 없음 — 401 항목 반복 호출 금지');
    assert.equal(res.failed, 1);
    assert.equal(res.flushed, 0);
    assert.equal(res.remaining, 2);
    const box = await listOutbox();
    const x = box.find((i) => i.tx_id === 'v25_p2_X');
    const y = box.find((i) => i.tx_id === 'v25_p2_Y');
    assert.equal(x.status, 'failed', '401 항목은 failed 로 격리');
    assert.equal(x.fatal, true);
    assert.equal(y.status, 'pending', '신규 pending 은 다음 기회로 보존');

    // 다음 flush: 자동 루프는 failed(X)를 건너뛰고 pending(Y)만 보낸다
    calls.length = 0;
    const res2 = await flushOutbox(SETTINGS);
    assert.deepEqual(calls, ['v25_p2_Y']);
    assert.equal(res2.flushed, 1);
    assert.equal(res2.remaining, 1);
    assert.equal((await listOutbox())[0].tx_id, 'v25_p2_X');
  } finally {
    globalThis.fetch = origFetch;
    await clearAllLocalData();
  }
});

test('H4. network 오류로 중단된 패스도 재구동하지 않는다 — pending 유지·즉시 재호출 없음', async () => {
  await clearAllLocalData();
  const origFetch = globalThis.fetch;
  const calls = [];
  let markStarted;
  const started = new Promise((r) => { markStarted = r; });
  let openGate;
  const gate = new Promise((r) => { openGate = r; });
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body.payload.tx_id);
    if (body.payload.tx_id === 'v25_p2_N') {
      markStarted();
      await gate;
      throw new TypeError('Failed to fetch');
    }
    return jsonRes({ ok: true, deduped: false, tx_id: body.payload.tx_id });
  };
  try {
    await enqueueAction(SETTINGS, 'append_record', { id: 'n', title: 'N' }, 'v25_p2_N', null, { deferFlush: true });
    const firstFlush = flushOutbox(SETTINGS);
    await started;
    await enqueueAction(SETTINGS, 'append_record', { id: 'm', title: 'M' }, 'v25_p2_M', null, { deferFlush: true });
    const secondFlush = flushOutbox(SETTINGS);
    openGate();
    const [res] = await Promise.all([firstFlush, secondFlush]);

    assert.equal(calls.length, 1, 'network 실패 패스 뒤 재구동 없음');
    assert.equal(res.failed, 1);
    assert.equal(res.remaining, 2);
    const box = await listOutbox();
    assert.equal(box.find((i) => i.tx_id === 'v25_p2_N').status, 'pending', 'network 오류는 pending 유지');
    assert.equal(box.find((i) => i.tx_id === 'v25_p2_M').status, 'pending');
  } finally {
    globalThis.fetch = origFetch;
    await clearAllLocalData();
  }
});

test('G5. 저장본 cycles 에 해당 주기가 없으면 cycleFallback 을 끼워 넣어 보존 — 있으면 fallback 은 무시', async () => {
  const idb = installFakeIdb();
  try {
    // 저장본 cycles 가 비어 있는 상태(직전 pull 이 빈 cycles 로 저장본을 덮은 경우)
    await seedIdbState({ records: [], cycles: [], odo: 180000, odoAt: '2026-12-01' });
    const p = maintenancePayload('v25_fallback_1', 180123, '2026-12-29');
    const fb = { ...CYCLE_BASE, last_date: '2026-12-29', last_km: 180123, updated_at: '2026-12-29T01:00:00.000Z' };
    const res = await commitMaintenanceCheck({
      record: p.record, cycle: p.cycle, cycleFallback: fb, odo: { km: 180123, at: '2026-12-29' }, outboxItem: p.outboxItem
    });
    assert.equal(res.cycle.part_code, 'ACFILTER');
    assert.equal(res.cycle.last_date, '2026-12-29');
    let st = await readIdbState();
    assert.equal(st.cycles.length, 1);
    assert.equal(st.cycles[0].last_date, '2026-12-29');
    assert.equal(st.cycles[0].last_km, 180123);

    // 저장본에 주기가 있으면 fallback 값이 아니라 저장본 기준 패치 결과가 이긴다
    const staleFb = { ...CYCLE_BASE, last_date: '2020-01-01', last_km: 1000, updated_at: '2020-01-01T00:00:00.000Z' };
    const p2 = maintenancePayload('v25_fallback_2', 180200, '2026-12-30');
    const res2 = await commitMaintenanceCheck({
      record: p2.record, cycle: p2.cycle, cycleFallback: staleFb, odo: { km: 180200, at: '2026-12-30' }, outboxItem: p2.outboxItem
    });
    assert.equal(res2.cycle.last_date, '2026-12-30');
    assert.equal(res2.cycle.last_km, 180200);
    st = await readIdbState();
    assert.equal(st.cycles.length, 1, 'fallback 중복 추가 없음');
    assert.equal(st.cycles[0].updated_at, '2026-12-30T01:00:00.000Z');
  } finally {
    idb.restore();
  }
});
