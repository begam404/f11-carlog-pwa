import {
  VEHICLE_DEFAULTS,
  DEFAULT_CATEGORIES,
  RULE_TYPES,
  RULE_LABELS,
  RECALL_STATUSES,
  RECORD_COLUMNS,
  CYCLE_COLUMNS,
  RECALL_COLUMNS,
  STORAGE_KEYS
} from './config.js';
import {
  computeFuelMetrics,
  previewFuelEntry,
  findLatestTripFuelHint,
  computeTripFuelEfficiency,
  computePreciseTripKmPerL,
  computeCycleStatuses,
  computeSpendSummary,
  collectCategories,
  detectMaxOdometer,
  formatKRW,
  formatNumber,
  formatKstTimestamp_,
  todayLocalStr,
  parseCsvRecords,
  exportToCsv,
  generateUuid,
  isActiveRecord,
  toNumberOrNull,
  computeRecordPage,
  RECORD_PAGE_STEP,
  sortCyclesWithSnoozeLast,
  buildNotableLogItems
} from './calc.js';
import {
  renderFuelEconomyChart,
  renderFuelPriceChart,
  renderCategorySpendChart
} from './charts.js';
import {
  computeMonthlySpend,
  computeUpcomingBudget,
  renderReportHeadHtml,
  renderMonthlySpendChart,
  renderPerKmHtml,
  renderForecastHtml,
  computeRangeReport,
  resolvePresetRange,
  renderRangeReportHtml,
  renderScheduledSplitHtml,
  RANGE_PRESETS
} from './reports.js';
import { buildSeedData } from './seed.js';
import {
  getSetting,
  setSetting,
  loadSnapshot,
  saveFullSnapshot,
  saveSnapshotPart,
  commitMaintenanceCheck,
  listOutbox,
  addOutboxItem,
  clearAllLocalData,
  upsertQrTrip,
  listQrTrips,
  updateQrTripStatus,
  getQrTrip
} from './storage.js';
import { isGasConfigured, pullAll, flushOutbox, enqueueAction, enqueueMany, retryOutboxItem } from './api.js';
import { ElmBleClient, runOneTapScan, runSimulatedScan } from './obd.js';
import { buildObdPayloadFromTrip, normalizeOdometerKm, r4ExtToObdCols } from './qr-codec.js';
import { QrTripCollector, createQrScanner, decodeQrFromImageFile, formatVideoDiagnostic } from './qr-scanner.js';

const $ = (id) => document.getElementById(id);
/** 화면에 표시하는 앱 버전 (sw.js CACHE_NAME·index.html ?v= 와 같이 올린다) */
const APP_VERSION = 'v32';

const state = {
  settings: {
    gasUrl: '',
    apiToken: '',
    plate: VEHICLE_DEFAULTS.plate,
    vin: '',
    tankCapacityL: VEHICLE_DEFAULTS.tankCapacityL,
    currentOdometerKm: VEHICLE_DEFAULTS.initialOdometerKm,
    odoUpdatedAt: '',
    lastSyncAt: '',
    demoMode: true
  },
  records: [],
  cycles: [],
  cycleOverrides: {},
  recalls: [],
  obdScans: [],
  qrTrips: [],
  activeTab: 'fuel',
  activeSubTab: 'periodic',
  recentLogsExpanded: false, // Tab 3 최근 정비·OBD 로그 접기/펼치기 (기본: 최근 3건)
  obdHistoryExpanded: false, // v28: OBD 탭 최신 스캔 이력 접기/펼치기 (기본: 최근 3건 → 더 보기 10건)
  qrInboxExpanded: false, // v28: iDrive QR 회수 실패·대기 목록 접기/펼치기 (기본: 최근 3건)
  obdAnalysisExpanded: false, // v29: OBD 데이터 분석 핵심만 기본 + 더 보기(세부 항목)
  tripMpgExpanded: false, // v30: 트립별 구간연비 2칸 요약 + 최근 1건 기본 + 더 보기(10구간)
  r4AuxExpanded: false, // v30: R4 진단 스냅샷 기본에 전 항목 노출 + 더 보기 펼침은 전체 진단 데이터
  fuelPriceMode: 'unitPrice', // Tab 1 주유 그래프: 'unitPrice'(원/L, 기본) | 'amount'(원)
  selectedCategory: '전체',
  searchQuery: '',
  recordVisibleCount: RECORD_PAGE_STEP, // v22: 전체 기록 페이지네이션 — 기본 15건, 더 보기마다 +15건
  reportYear: new Date().getFullYear(),  // v22: 1탭 유지비 리포트 연 단위 보기 — 기본 올해
  pendingCount: 0,
  syncStatus: 'demo', // demo | online | pending | syncing | error
  syncError: '',
  lastScan: null,
  obdLogs: [],
  fuelMetrics: null,
  cycleStatuses: null,
  spendSummary: null
};

let elmClient = null;
let toastTimer = null;

/* --- v26: 완료 체크 전역 잠금 · 모달 인스턴스 --- */
const inFlightCheckCodes = new Set(); // 커밋이 진행 중인 part_code — 모달을 닫고 다시 열어도 중복 제출 차단
let modalInstanceSeq = 0;
let activeModalInstanceId = 0; // 지금 열려 있는 모달 인스턴스 id (closeModal 시 0)

/* --- v17 뒤로가기: 모달은 닫기, 메인 화면은 두 번 눌러야 종료 (History API) --- */
const BACK_EXIT_WINDOW_MS = 2000;
const BACK_EXIT_TOAST_MS = 2000;
let lastBackAt = 0;
let modalHistoryPushed = false;    // 현재 모달에 연결된 { f11Modal: true } history 항목이 스택에 있는지
let releaseTimer = null;           // UI 로 모달을 닫을 때 history.back() 예약 타이머
let releasePending = false;        // history.back() 을 호출하고 그 popstate 를 기다리는 중
let ignoreNextPop = false;         // 우리가 부른 history.back() 의 popstate 는 무시
let ignorePopTimer = null;
let pushModalAfterRelease = false; // 릴리스 popstate 직후 다른 모달이 열렸으면 그때 모달 항목을 쌓는다

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg, ms = 2400) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

/* --- v16 시작 화면(화이트 스튜디오 F11) 페이드아웃 --- */
const SPLASH_MIN_MS = 900;
const SPLASH_FADE_MS = 420;

function splashElapsedMs_() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
  return SPLASH_MIN_MS;
}

/** 앱 셸 첫 렌더가 끝나면 시작 화면을 최소 0.9초 보여 준 뒤 부드럽게 걷어 내고 상태바 색을 앱 테마로 되돌린다. */
function dismissSplash_() {
  const el = $('appSplash');
  if (!el || el.dataset.dismissed === '1') return;
  el.dataset.dismissed = '1';
  const wait = Math.max(0, SPLASH_MIN_MS - splashElapsedMs_());
  setTimeout(() => {
    el.classList.add('is-leaving');
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', '#000000');
    setTimeout(() => el.classList.add('hidden'), SPLASH_FADE_MS + 80);
  }, wait);
}

function isModalOpen_() {
  const el = $('modalBackdrop');
  return Boolean(el && !el.classList.contains('hidden'));
}

/** 앱 시작 시 history 에 루트/가드 항목을 한 번만 세팅한다 (뒤로가기 두 번 종료용). */
function initBackGuard_() {
  try {
    const st = history.state;
    if (st && st.f11Guard) { modalHistoryPushed = false; return; }
    if (st && st.f11Modal) {
      // 모달이 열린 항목에서 새로고침된 경우 — 실제 모달은 닫혀 있으니 현재 항목을 가드로 되돌린다
      history.replaceState({ f11Guard: true }, '', location.href);
      modalHistoryPushed = false;
      return;
    }
    if (st && st.f11Root) {
      history.pushState({ f11Guard: true }, '', location.href);
    } else {
      history.replaceState({ f11Root: true }, '', location.href);
      history.pushState({ f11Guard: true }, '', location.href);
    }
    modalHistoryPushed = false;
  } catch { /* History API 사용 불가 환경은 그대로 둔다 */ }
}

function pushModalHistoryEntry_() {
  if (modalHistoryPushed || releasePending) return;
  try {
    history.pushState({ f11Modal: true }, '', location.href);
    modalHistoryPushed = true;
  } catch { /* noop */ }
}

/** 모달을 열 때 history 항목을 하나만 유지한다 (중첩 openModal·모달 전환에서 쌓이지 않게). */
function ensureModalHistoryEntry_() {
  if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; } // 같은 태스크 안 close→open 은 예약 취소
  if (modalHistoryPushed) return;
  if (releasePending) { pushModalAfterRelease = true; return; }
  pushModalHistoryEntry_();
}

/** UI 로 모달을 닫았을 때만 모달 history 항목을 조용히 되돌린다 (popstate 무시). */
function scheduleModalHistoryRelease_() {
  if (!modalHistoryPushed || releasePending) return;
  if (releaseTimer) return;
  releaseTimer = setTimeout(() => {
    releaseTimer = null;
    if (isModalOpen_() || !modalHistoryPushed) return; // 그 사이 다른 모달이 열렸다
    modalHistoryPushed = false;
    releasePending = true;
    ignoreNextPop = true;
    try {
      history.back();
    } catch {
      releasePending = false;
      ignoreNextPop = false;
      return;
    }
    if (ignorePopTimer) clearTimeout(ignorePopTimer);
    ignorePopTimer = setTimeout(() => {
      ignorePopTimer = null;
      if (ignoreNextPop) { ignoreNextPop = false; releasePending = false; }
    }, 800);
  }, 0);
}

/** 뒤로가기(popstate): 모달이 열려 있으면 모달만 닫고, 메인 화면이면 두 번 눌러야 종료한다. */
function handleAppPopState_() {
  if (ignoreNextPop) {
    ignoreNextPop = false;
    releasePending = false;
    if (ignorePopTimer) { clearTimeout(ignorePopTimer); ignorePopTimer = null; }
    if (pushModalAfterRelease) {
      pushModalAfterRelease = false;
      if (isModalOpen_()) pushModalHistoryEntry_();
    }
    return;
  }
  if (isModalOpen_()) {
    // 뒤로가기 한 번 = 모달만 닫기 (앱 종료·종료 토스트 없음). 모달 history 항목은 방금 pop 으로 소비됐다.
    modalHistoryPushed = false;
    releasePending = false;
    pushModalAfterRelease = false;
    closeModal({ fromHistory: true });
    return;
  }
  modalHistoryPushed = false;
  releasePending = false;
  const now = Date.now();
  if (lastBackAt && now - lastBackAt < BACK_EXIT_WINDOW_MS) {
    // 두 번째 뒤로가기 — 가드를 다시 쌓지 않고 그대로 나가게 둔다
    lastBackAt = 0;
    try { history.back(); } catch { /* noop */ }
    return;
  }
  lastBackAt = now;
  try { history.pushState({ f11Guard: true }, '', location.href); } catch { /* noop */ }
  showToast('뒤로가기를 한 번 더 누르면 앱이 종료됩니다', BACK_EXIT_TOAST_MS);
}

function openModal(title, html) {
  activeModalInstanceId = ++modalInstanceSeq; // v26: 모달을 열 때마다 새 인스턴스 id
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = html;
  $('modalBackdrop').classList.remove('hidden');
  // 이전 모달의 스크롤 위치가 남지 않게 항상 맨 위에서 시작 (hidden 해제 후에 해야 반영된다)
  const sheet = $('modalBackdrop').querySelector('.modal-sheet');
  if (sheet) sheet.scrollTop = 0;
  ensureModalHistoryEntry_();
}

function closeModal(opts = {}) {
  const wasOpen = isModalOpen_();
  activeModalInstanceId = 0; // v26: 닫힌 모달은 더 이상 현재 모달 인스턴스가 아니다
  // QR 스캔 모달을 X/백드롭/뒤로가기로 닫을 때도 카메라 스트림(track.stop)을 확실히 정리하고 수신분을 보관한다
  handleQrSessionOnModalClose_();
  $('modalBackdrop').classList.add('hidden');
  $('modalBody').innerHTML = '';
  if (!wasOpen) return;
  if (opts && opts.fromHistory) {
    modalHistoryPushed = false; // pop 으로 이미 항목이 소비됨 — 추가로 history.back() 하지 않는다
    return;
  }
  scheduleModalHistoryRelease_();
}

/** OBD 스캔/QR 주행의 실제 스캔 시각(없으면 ''). new Date("") 를 만들지 않는다. */
function scanStamp_(s) {
  if (!s) return '';
  const raw = (s.scanned_at !== undefined && s.scanned_at !== null && s.scanned_at !== '')
    ? s.scanned_at
    : (s.timestamp !== undefined && s.timestamp !== null ? s.timestamp : '');
  return String(raw || '').trim();
}

/** 표시용 스캔 시각 — 결측('')은 현재 시각·received_at 으로 덮지 않고 '시각 미기록' 폴백만 보여 준다.
 *  UTC ISO(`...Z`)는 Asia/Seoul(KST) 벽시계로 바꿔 보여 준다 (예: 2026-12-26T00:14:39Z → 2026-12-26 09:14). */
function formatScanStamp_(s) {
  const raw = scanStamp_(s);
  if (!raw) return '시각 미기록';
  return formatKstTimestamp_(raw);
}

function formatTripScannedAt_(trip) {
  const raw = trip && typeof trip.scanned_at === 'string' ? trip.scanned_at.trim() : '';
  if (!raw) return '시각 미기록';
  return formatKstTimestamp_(raw);
}

function isOnline_() {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

function showGlobalBanner(msg, type = 'warn') {
  const el = $('globalBanner');
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.className = `banner ${type}`;
  el.innerHTML = `<span>${esc(msg)}</span><button class="btn sm" id="bannerDismiss" style="min-height:28px;padding:0 8px">확인</button>`;
  const btn = $('bannerDismiss');
  if (btn) btn.addEventListener('click', () => el.classList.add('hidden'));
}

function getEffectiveCycles_() {
  const ov = state.cycleOverrides || {};
  return (state.cycles || [])
    .filter((c) => !ov[c.part_code]?.hidden)
    .map((c) => {
      const o = ov[c.part_code] || {};
      return {
        ...c,
        snooze_days: toNumberOrNull(o.snoozeDays) || 0,
        snooze_km: toNumberOrNull(o.snoozeKm) || 0
      };
    });
}

function getLatestObdOdometer_() {
  const rows = (state.obdScans || [])
    .filter((s) => toNumberOrNull(s.odometer_km) > 0)
    .sort((a, b) => scanStamp_(b).localeCompare(scanStamp_(a)));
  const top = rows[0];
  if (!top) return null;
  const ts = scanStamp_(top);
  return { km: Math.round(toNumberOrNull(top.odometer_km)), date: ts.slice(0, 10), timestamp: ts };
}

async function applyLatestObdOdometer_(opts = {}) {
  const latest = getLatestObdOdometer_();
  if (!latest) return { applied: false };
  const cur = toNumberOrNull(state.settings.currentOdometerKm) || 0;
  if (latest.km > cur) {
    state.settings.currentOdometerKm = latest.km;
    state.settings.odoUpdatedAt = latest.date || todayLocalStr();
    await setSetting(STORAGE_KEYS.CURRENT_ODO_KM, latest.km);
    await setSetting(STORAGE_KEYS.ODO_UPDATED_AT, state.settings.odoUpdatedAt);
    if (opts.toast) showToast(`OBD 최신 주행거리 ${formatNumber(latest.km)} km 자동 반영`);
    return { applied: true, km: latest.km, date: state.settings.odoUpdatedAt };
  }
  return { applied: false, km: latest.km };
}

function getOdoLatestDate_() {
  const candidates = [];
  const cur = toNumberOrNull(state.settings.currentOdometerKm) || 0;
  if (state.settings.odoUpdatedAt) candidates.push({ km: cur, date: state.settings.odoUpdatedAt });
  for (const r of state.records || []) {
    if (!isActiveRecord(r)) continue;
    const km = toNumberOrNull(r.odometer_km);
    if (km && km > 0) candidates.push({ km, date: String(r.date || r.updated_at || '').slice(0, 10) });
  }
  for (const s of state.obdScans || []) {
    const km = toNumberOrNull(s.odometer_km);
    if (km && km > 0) candidates.push({ km, date: scanStamp_(s).slice(0, 10) });
  }
  candidates.sort((a, b) => (b.km - a.km) || String(b.date).localeCompare(String(a.date)));
  const top = candidates[0];
  return top && top.date ? top.date : '';
}

function recomputeDerived() {
  const detected = detectMaxOdometer(state.records, state.obdScans, state.settings.currentOdometerKm);
  if (detected > state.settings.currentOdometerKm) {
    // v20: QR/JSON 으로 들어온 주행거리도 max 값이 커지면 state + 설정 저장소(localStorage·IndexedDB)까지 자동 갱신
    state.settings.currentOdometerKm = detected;
    state.settings.odoUpdatedAt = getOdoLatestDate_() || todayLocalStr();
    setSetting(STORAGE_KEYS.CURRENT_ODO_KM, detected).catch(() => {});
    setSetting(STORAGE_KEYS.ODO_UPDATED_AT, state.settings.odoUpdatedAt).catch(() => {});
  }
  state.fuelMetrics = computeFuelMetrics(state.records, state.settings.tankCapacityL);
  state.cycleStatuses = computeCycleStatuses(
    getEffectiveCycles_(),
    state.records,
    state.settings.currentOdometerKm
  );
  state.spendSummary = computeSpendSummary(state.records);
}

function updateSyncPill() {
  const pill = $('syncPill');
  const txt = $('syncText');
  let cls = 'demo';
  let label = '로컬';

  if (isGasConfigured(state.settings)) {
    if (state.syncStatus === 'syncing') {
      cls = 'syncing';
      label = `동기화 중${state.pendingCount ? ` (${state.pendingCount})` : ''}`;
    } else if (state.pendingCount > 0) {
      cls = 'pending';
      label = navigator.onLine ? `대기 ${state.pendingCount}건` : `오프라인 ${state.pendingCount}건`;
    } else if (state.syncStatus === 'error') {
      cls = 'error';
      label = '오류 · 재시도';
    } else if (!navigator.onLine) {
      cls = 'pending';
      label = '오프라인';
    } else {
      cls = 'online';
      label = '시트 연결됨';
    }
  } else if (state.pendingCount > 0) {
    cls = 'demo';
    label = `로컬 (${state.pendingCount})`;
  }

  pill.className = `sync-pill ${cls}`;
  txt.textContent = label;
}

function renderHeader() {
  updateSyncPill();
  const urgentCount = state.cycleStatuses?.urgent?.length || 0;
  const badge = $('navUrgentBadge');
  if (urgentCount > 0) {
    badge.textContent = String(urgentCount);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

const FUEL_PRICE_MODE_LS_KEY = 'f11_fuel_price_mode';
const FUEL_PRICE_MODES = ['unitPrice', 'amount'];

function loadFuelPriceMode_() {
  try {
    const saved = localStorage.getItem(FUEL_PRICE_MODE_LS_KEY);
    return FUEL_PRICE_MODES.includes(saved) ? saved : 'unitPrice';
  } catch {
    return 'unitPrice';
  }
}

function saveFuelPriceMode_(mode) {
  try { localStorage.setItem(FUEL_PRICE_MODE_LS_KEY, mode); } catch { /* 저장소 불가 시 기본값 유지 */ }
}

/** Tab 1 주유단가 ↔ 주유금액 전환 */
function setFuelPriceMode_(mode) {
  const next = FUEL_PRICE_MODES.includes(mode) ? mode : 'unitPrice';
  if (state.fuelPriceMode === next) return;
  state.fuelPriceMode = next;
  saveFuelPriceMode_(next);
  renderFuelPriceCard_();
}

/** Tab 1 단가/금액 그래프 카드만 다시 그린다 (전체 목록 재렌더 없이). */
function renderFuelPriceCard_() {
  const fm = state.fuelMetrics || { points: [] };
  const mode = state.fuelPriceMode === 'amount' ? 'amount' : 'unitPrice';
  const plotted = (fm.points || []).filter((p) => p.unit_price !== null && p.unit_price !== undefined && Number(p.unit_price) > 0).slice(-6);

  $('fuelPriceTitle').textContent = mode === 'amount' ? '최근 주유 금액' : '최근 주유 단가';
  document.querySelectorAll('#fuelPriceToggle [data-price-mode]').forEach((btn) => {
    const active = btn.dataset.priceMode === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });

  if (plotted.length === 0) {
    $('priceRangeSub').textContent = '-';
  } else if (mode === 'amount') {
    const total = plotted.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    $('priceRangeSub').textContent = `최근 ${plotted.length}회 · 합계 ${formatKRW(total)}`;
  } else {
    const prices = plotted.map((p) => Number(p.unit_price));
    $('priceRangeSub').textContent = `최근 ${plotted.length}회 · ${formatNumber(Math.min(...prices))} ~ ${formatNumber(Math.max(...prices))}원/L`;
  }

  renderFuelPriceChart($('unitPriceChart'), fm.points || [], mode);
}

/* -------------------------------------------------------------------------- */
/* v14: 고속도로 주행 기록 (통행료 · 하이패스)                                  */
/*   Muse 주 1회 자동 수집 행: category '통행료', part_code 'TOLL',             */
/*   tx_id 'hipass-YYYYMMDDHHMM-입구-출구-요금', place '출구'                   */
/* -------------------------------------------------------------------------- */

const TOLL_CATEGORY = '통행료';
const TOLL_PART_CODE = 'TOLL';
const TOLL_RECENT_LIMIT = 3;
const TOLL_EMPTY_MSG = '아직 등록된 고속도로·하이패스 내역이 없습니다. (주 1회 자동 수집 예정)';

function isTollRecord_(r) {
  if (!r || !isActiveRecord(r)) return false;
  return String(r.category || '').trim() === TOLL_CATEGORY
    || String(r.part_code || '').trim().toUpperCase() === TOLL_PART_CODE;
}

function tollSort_(a, b) {
  return String(b.date || '').localeCompare(String(a.date || ''))
    || String(b.created_at || '').localeCompare(String(a.created_at || ''))
    || String(b.tx_id || '').localeCompare(String(a.tx_id || ''));
}

function getTollRecords_() {
  return (state.records || []).filter(isTollRecord_).sort(tollSort_);
}

function tollAmount_(r) {
  return Math.max(0, toNumberOrNull(r.amount) || 0);
}

/** 통행료 행 보조 줄: date + memo(출구일시) — 메모가 없으면 place(출구) */
function tollSubline_(r) {
  const parts = [];
  const date = String(r.date || '').trim();
  if (date) parts.push(date);
  const memo = String(r.memo || '').trim();
  const place = String(r.place || r.vendor || '').trim();
  if (memo) parts.push(memo);
  else if (place) parts.push(place);
  return parts.join(' · ');
}

function tollSummary_(records) {
  const monthPrefix = todayLocalStr().slice(0, 7); // YYYY-MM (로컬 기준 이번 달)
  let totalAmount = 0;
  let monthAmount = 0;
  let monthCount = 0;
  for (const r of records) {
    const amt = tollAmount_(r);
    totalAmount += amt;
    if (String(r.date || '').slice(0, 7) === monthPrefix) {
      monthAmount += amt;
      monthCount += 1;
    }
  }
  return { totalAmount, totalCount: records.length, monthAmount, monthCount, monthPrefix };
}

function tollRowHtml_(r, attr, index) {
  const title = r.title || '통행료';
  const amount = formatKRW(tollAmount_(r));
  return `
    <div class="record-item tappable" role="button" tabindex="0" ${attr}="${index}" aria-label="${esc(title)} ${esc(amount)} 통행료 기록 보기">
      <div class="record-top">
        <div class="record-title">${esc(title)}</div>
        <div class="record-side">
          <div class="record-amount">${esc(amount)}</div>
          ${ICON_CHEVRON}
        </div>
      </div>
      <div class="record-meta toll-meta">${esc(tollSubline_(r))}</div>
    </div>`;
}

function bindTollRowTaps_(root, rows, attr) {
  root.querySelectorAll(`[${attr}]`).forEach((el) => {
    const rec = rows[Number(el.getAttribute(attr))];
    if (!rec) return;
    const open = () => openRecordModal(rec); // 기존 기록 수정/삭제 모달 재사용
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  });
}

function renderTollCard_() {
  const tolls = getTollRecords_();
  const sum = tollSummary_(tolls);
  $('tollCount').textContent = `${tolls.length}건`;
  $('tollStatGrid').innerHTML = `
    <div class="toll-stat">
      <div class="toll-stat-label">누적 통행료</div>
      <div class="toll-stat-val num">${formatKRW(sum.totalAmount)}</div>
      <div class="toll-stat-meta num">${sum.totalCount}건</div>
    </div>
    <div class="toll-stat">
      <div class="toll-stat-label">이번 달</div>
      <div class="toll-stat-val num">${formatKRW(sum.monthAmount)}</div>
      <div class="toll-stat-meta num">${sum.monthCount}건</div>
    </div>`;

  if (tolls.length === 0) {
    $('tollRecentList').innerHTML = `<div class="empty-state">${esc(TOLL_EMPTY_MSG)}</div>`;
    return;
  }
  const recent = tolls.slice(0, TOLL_RECENT_LIMIT);
  $('tollRecentList').innerHTML = recent.map((r, i) => tollRowHtml_(r, 'data-toll-row', i)).join('');
  bindTollRowTaps_($('tollRecentList'), recent, 'data-toll-row');
}

let tollModalFilter_ = 'all'; // 'all' | 'month'

function renderTollModalRows_() {
  const listEl = $('tollModalList');
  if (!listEl) return;
  const all = getTollRecords_();
  const sum = tollSummary_(all);
  const filtered = tollModalFilter_ === 'month'
    ? all.filter((r) => String(r.date || '').slice(0, 7) === sum.monthPrefix)
    : all;
  $('tollModalCount').textContent = `${filtered.length}건 표시 중`;
  $('tollModalSummary').textContent = `전체 ${sum.totalCount}건 · 누적 ${formatKRW(sum.totalAmount)} · 이번 달 ${formatKRW(sum.monthAmount)} (${sum.monthCount}건)`;
  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="empty-state">${esc(tollModalFilter_ === 'month' ? '이번 달 등록된 통행료 내역이 없습니다.' : TOLL_EMPTY_MSG)}</div>`;
    return;
  }
  listEl.innerHTML = filtered.map((r, i) => tollRowHtml_(r, 'data-toll-modal-row', i)).join('');
  bindTollRowTaps_(listEl, filtered, 'data-toll-modal-row');
}

function openTollModal_(filter = 'all') {
  tollModalFilter_ = filter === 'month' ? 'month' : 'all';
  const chip = (key, label) => `<button type="button" class="chip${tollModalFilter_ === key ? ' active' : ''}" role="tab" aria-selected="${tollModalFilter_ === key ? 'true' : 'false'}" data-toll-filter="${key}">${label}</button>`;
  const html = `
    <div class="all-data-bar">
      <div class="chip-row all-data-chips" role="tablist" aria-label="통행료 기간 필터">
        ${chip('all', '전체')}${chip('month', '이번 달')}
      </div>
      <span class="all-data-count num" id="tollModalCount"></span>
    </div>
    <div class="all-data-summary num" id="tollModalSummary"></div>
    <div id="tollModalList" class="list"></div>
  `;
  openModal('고속도로 주행 기록', html);
  $('modalBody').querySelectorAll('[data-toll-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      tollModalFilter_ = btn.dataset.tollFilter === 'month' ? 'month' : 'all';
      $('modalBody').querySelectorAll('[data-toll-filter]').forEach((b) => {
        const on = b.dataset.tollFilter === tollModalFilter_;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      renderTollModalRows_();
      const sheet = $('modalBackdrop').querySelector('.modal-sheet');
      if (sheet) sheet.scrollTop = 0;
    });
  });
  renderTollModalRows_();
}

/* v22: 유지비 리포트 상세 모달 상태 (시작일~종료일 · 빠른 프리셋) */
let reportDetailState = { start: '', end: '', preset: 'thisYear' };

function renderTabFuel() {
  const fm = state.fuelMetrics;
  const sp = state.spendSummary;

  $('kpiConfirmedEff').textContent = fm.summary.avgConfirmedKmL !== null
    ? `${fm.summary.avgConfirmedKmL.toFixed(2)} km/L`
    : '-';
  $('kpiConfirmedMeta').textContent = fm.summary.avgConfirmedKmL !== null
    ? `주유 ${fm.summary.confirmedCount}회 기준`
    : '주유 기록 2건 이상 필요';

  $('kpiLatestEff').textContent = fm.summary.latestKmL !== null
    ? `${fm.summary.latestKmL.toFixed(2)} km/L`
    : '-';
  const lastEffPoint = [...fm.points].reverse().find((p) => p.kmPerL !== null);
  $('kpiLatestEffMeta').textContent = lastEffPoint
    ? `${String(lastEffPoint.date || '').slice(5).replace('-', '.')} 주유${lastEffPoint.isEstimated ? ' · 주유량 보정' : ''}`
    : '최근 주유 기록 대기';

  $('kpiLatestPrice').textContent = fm.summary.latestPrice !== null
    ? `${formatNumber(fm.summary.latestPrice)}원`
    : '-';
  $('kpiAvgPriceMeta').textContent = fm.summary.avgPrice !== null
    ? `평균 ${formatNumber(fm.summary.avgPrice)}원/L`
    : '평균 -';

  $('kpiTotalOdo').textContent = `${formatNumber(state.settings.currentOdometerKm)} km`;
  const odoDate = getOdoLatestDate_();
  $('kpiTotalOdoMeta').textContent = odoDate ? `최근 입력 ${odoDate}` : `주유 ${fm.summary.count}건`;

  $('spendTotalSub').textContent = `총 ${formatKRW(sp.totalAmount)} · ${sp.recordCount}건`;
  const effCount = fm.points.filter((p) => p.kmPerL !== null).length;
  $('fuelFormulaSub').textContent = effCount ? `최근 ${Math.min(6, effCount)}회 주유` : '-';

  $('zeroCostNote').textContent = sp.zeroCostCount ? `무상/리콜 0원 ${sp.zeroCostCount}건 포함` : '';

  renderFuelEconomyChart($('fuelEconomyChart'), fm.points);
  renderFuelPriceCard_();
  renderCategorySpendChart($('categorySpendChart'), sp);
  // v14: 카테고리별 지출의 '통행료' 행 탭 → 고속도로 주행 기록 모달
  const tollSpendRow = $('categorySpendChart').querySelector('[data-spend-cat="통행료"]');
  if (tollSpendRow) {
    const openToll = () => openTollModal_();
    tollSpendRow.addEventListener('click', openToll);
    tollSpendRow.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openToll(); }
    });
  }
  renderTollCard_();
  renderSpendReport_();

  // Category filter chips (dynamic categories from Sheet supported)
  const cats = ['전체', ...collectCategories(DEFAULT_CATEGORIES, state.records)];
  $('categoryChips').innerHTML = cats.map((cat) =>
    `<button class="chip ${state.selectedCategory === cat ? 'active' : ''}" data-cat="${esc(cat)}">${esc(cat)}</button>`
  ).join('');
  $('categoryChips').querySelectorAll('.chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedCategory = btn.dataset.cat;
      state.recordVisibleCount = RECORD_PAGE_STEP; // v22: 필터가 바뀌면 15건부터 다시
      renderTabFuel();
    });
  });

  renderRecordList_();
}

/* v22: 전체 기록 목록 — 필터(카테고리·검색) 적용 후 최근순, 기본 15건 + '더 보기' 15건씩 추가 */
function renderRecordList_() {
  const fm = state.fuelMetrics;
  const q = state.searchQuery.trim().toLowerCase();
  const active = state.records
    .filter(isActiveRecord)
    .filter((r) => state.selectedCategory === '전체' || r.category === state.selectedCategory)
    .filter((r) => {
      if (!q) return true;
      return `${r.title} ${r.category} ${r.vendor} ${r.memo} ${r.part_code}`.toLowerCase().includes(q);
    })
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || String(b.created_at || '').localeCompare(String(a.created_at || '')));

  $('filteredCount').textContent = `${active.length}건`;

  if (active.length === 0) {
    $('recordList').innerHTML = '<div class="empty-state">조건에 맞는 기록이 없습니다.</div>';
    return;
  }

  const page = computeRecordPage(active, state.recordVisibleCount, RECORD_PAGE_STEP);
  const rowsHtml = page.shown.map((r) => {
    const fp = fm.byId[r.id || r.tx_id];
    const badges = [`<span class="badge blue">${esc(r.category)}</span>`];
    if (r.part_code) badges.push(`<span class="badge violet">${esc(r.part_code)}</span>`);
    if (r.recall_id) badges.push(`<span class="badge emerald">리콜 ${esc(r.recall_id)}</span>`);
    if (r.source && r.source.startsWith('ai_')) badges.push(`<span class="badge amber">${esc(r.source)}</span>`);
    if (r.category === '주유') {
      if (fp?.missingOdo) {
        badges.push('<span class="badge rose">주행거리 미입력</span>');
      } else if (fp?.kmPerL !== null && fp?.kmPerL !== undefined) {
        badges.push(`<span class="badge ${fp.isEstimated ? 'sky' : 'emerald'}">${fp.kmPerL.toFixed(2)} km/L${fp.isEstimated ? ' 추정' : ''}</span>`);
      } else if (fp?.chainBreak) {
        badges.push(`<span class="badge rose">단절</span>`);
      }
      if (r.is_full) badges.push('<span class="badge">가득</span>');
      else if (r.after_pct !== null && r.after_pct !== undefined && r.after_pct !== '') {
        badges.push(`<span class="badge">후 ${r.after_pct}%</span>`);
      }
    }

    const detailParts = [r.date];
    if (r.odometer_km) detailParts.push(`${formatNumber(r.odometer_km)}km`);
    if (r.liters) detailParts.push(`${r.liters}L`);
    if (r.unit_price) detailParts.push(`${formatNumber(r.unit_price)}원/L`);
    if (r.vendor) detailParts.push(r.vendor);

    return `
      <div class="record-item" data-rec-id="${esc(r.id)}">
        <div class="record-top">
          <div class="record-title">${esc(r.title)}</div>
          <div class="record-amount">${formatKRW(r.amount)}</div>
        </div>
        <div class="record-meta">${esc(detailParts.join(' · '))}</div>
        <div class="record-meta">${badges.join('')}</div>
      </div>
    `;
  }).join('');

  const moreHtml = page.hasMore ? `
    <button type="button" class="log-toggle record-more-btn" id="recordListMore" aria-label="기록 더 보기, 다음 ${page.nextCount}건">
      <span>더 보기</span>
      <svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>
    </button>
    <div class="record-more-count num" id="recordListMoreCount">${page.visible} / ${page.total}건 표시</div>` : '';

  $('recordList').innerHTML = rowsHtml + moreHtml;

  $('recordList').querySelectorAll('.record-item').forEach((el) => {
    el.addEventListener('click', () => {
      const rec = state.records.find((r) => r.id === el.dataset.recId);
      if (rec) openRecordModal(rec);
    });
  });
  const moreBtn = $('recordListMore');
  if (moreBtn) {
    moreBtn.addEventListener('click', () => {
      state.recordVisibleCount = page.nextVisible; // +15건 (마지막이면 남은 만큼)
      renderRecordList_();
    });
  }
}

/* v18: 유지비 리포트 카드 → v22: 연 단위 보기(연도 이전/다음) + 전체 보기(구간 상세 모달) */
function reportYearBounds_() {
  const curYear = new Date().getFullYear();
  const years = (state.records || [])
    .filter(isActiveRecord)
    .map((r) => Number(String(r.date || '').slice(0, 4)))
    .filter((y) => Number.isFinite(y) && y >= 1990 && y <= curYear);
  const minYear = years.length ? Math.min(...years) : curYear;
  return { minYear, maxYear: curYear };
}

function renderSpendReport_() {
  if (!$('reportCard')) return;
  const bounds = reportYearBounds_();
  const year = Math.min(bounds.maxYear, Math.max(bounds.minYear, Number(state.reportYear) || bounds.maxYear));
  state.reportYear = year;
  const monthly = computeMonthlySpend(state.records, 12, new Date(year, 11, 15, 12, 0, 0));
  const range = computeRangeReport(state.records, `${year}-01-01`, `${year}-12-31`);
  const costPerKm = {
    spanKm: range.spanKm,
    totalPerKm: range.totalPerKm,
    fuelPerKm: range.fuelPerKm,
    maintPerKm: range.maintPerKm
  };
  const budget = computeUpcomingBudget(state.cycleStatuses, state.records);

  const label = $('reportYearLabel');
  if (label) label.textContent = `${year}년`;
  const prev = $('reportYearPrev');
  if (prev) prev.disabled = year <= bounds.minYear;
  const next = $('reportYearNext');
  if (next) next.disabled = year >= bounds.maxYear;

  const head = $('reportHead');
  if (head) head.innerHTML = renderReportHeadHtml(monthly, { kicker: `${year}년 유지비` }) + renderScheduledSplitHtml(range, { id: 'reportHeadScheduledSplit' });
  renderMonthlySpendChart($('monthlySpendChart'), monthly, {
    ariaLabel: `${year}년 월별 유지비 막대 그래프`,
    emptyText: `${year}년 지출 기록이 없습니다.`
  });
  const perKm = $('reportPerKm');
  if (perKm) perKm.innerHTML = renderPerKmHtml(costPerKm);
  const forecast = $('reportForecast');
  if (forecast) forecast.innerHTML = renderForecastHtml(budget);
}

/* v22: 유지비 리포트 상세 모달 — 시작일~종료일 날짜 선택 + 빠른 프리셋(올해·작년·최근 3개월·전체) */
function reportDetailShellHtml_(st) {
  return `
    <div class="range-presets" role="group" aria-label="빠른 구간 선택">
      ${RANGE_PRESETS.map((p) => `<button type="button" class="chip${st.preset === p.key ? ' active' : ''}" data-range-preset="${esc(p.key)}">${esc(p.label)}</button>`).join('')}
    </div>
    <div class="range-date-row">
      <label class="field range-field"><span>시작일</span><input type="date" id="reportFrom" value="${esc(st.start)}" aria-label="시작일"></label>
      <span class="range-date-sep" aria-hidden="true">~</span>
      <label class="field range-field"><span>종료일</span><input type="date" id="reportTo" value="${esc(st.end)}" aria-label="종료일"></label>
    </div>
    <div id="reportRangeBody"></div>
  `;
}

function renderReportDetailBody_() {
  const body = $('reportRangeBody');
  if (!body) return;
  const rep = computeRangeReport(state.records, reportDetailState.start, reportDetailState.end, todayLocalStr());
  body.innerHTML = renderRangeReportHtml(rep);
}

function openReportDetailModal_() {
  const cur = new Date().getFullYear();
  const y = Number(state.reportYear) || cur;
  const preset = y === cur ? 'thisYear' : (y === cur - 1 ? 'lastYear' : '');
  reportDetailState = { start: `${y}-01-01`, end: `${y}-12-31`, preset };
  openModal('유지비 리포트 상세', reportDetailShellHtml_(reportDetailState));
  const body = $('modalBody');
  body.querySelectorAll('[data-range-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const r = resolvePresetRange(btn.dataset.rangePreset, state.records, todayLocalStr());
      reportDetailState = { start: r.start, end: r.end, preset: btn.dataset.rangePreset };
      $('reportFrom').value = r.start;
      $('reportTo').value = r.end;
      body.querySelectorAll('[data-range-preset]').forEach((b) => b.classList.toggle('active', b === btn));
      renderReportDetailBody_();
    });
  });
  // 시작일을 종료일보다 뒤로 바꾸면 종료일을 시작일에 맞추고, 종료일을 시작일보다 앞으로 바꾸면
  // 시작일을 종료일에 맞춘다(다른 날짜를 사용자가 입력한 값을 덮어쓰지 않고 한쪽만 당김).
  const onDateChange = (which) => {
    let s = $('reportFrom').value || reportDetailState.start;
    let e = $('reportTo').value || reportDetailState.end;
    if (s > e) {
      if (which === 'from') { e = s; $('reportTo').value = e; } else { s = e; $('reportFrom').value = s; }
    }
    reportDetailState.start = s;
    reportDetailState.end = e;
    reportDetailState.preset = '';
    body.querySelectorAll('[data-range-preset]').forEach((b) => b.classList.remove('active'));
    renderReportDetailBody_();
  };
  $('reportFrom').addEventListener('change', () => onDateChange('from'));
  $('reportTo').addEventListener('change', () => onDateChange('to'));
  renderReportDetailBody_();
}

function isCriticalCycle(item) {
  return item.rule_type === RULE_TYPES.FIXED_ANNUAL || item.rule_type === RULE_TYPES.WINDOW_BIENNIAL;
}

function gaugeColorClass(pct, overdue = false, critical = false) {
  if (critical) {
    if (overdue || pct >= 95) return 'rose';
    if (pct >= 80) return 'amber';
    return '';
  }
  if (overdue || pct >= 95) return 'amber';
  if (pct >= 80) return 'sky';
  return '';
}

function buildCycleCardHtml(item, { showCheck = true, compact = false } = {}) {
  const critical = isCriticalCycle(item);
  const badges = [];
  if (item.overdue) {
    if (critical) badges.push('<span class="badge rose">기한 초과</span>');
    else badges.push('<span class="badge amber">확인 권장</span>');
  } else if (item.windowState === 'open') {
    badges.push('<span class="badge amber">수검 기간중</span>');
  } else if (item.bucket === 'urgent') {
    if (critical) badges.push('<span class="badge amber">3개월 이내</span>');
    else badges.push('<span class="badge slate">곧 확인</span>');
  } else if (item.bucket === 'upcoming') {
    badges.push('<span class="badge slate">여유</span>');
  }
  if (item.snooze_days || item.snooze_km) {
    const parts = [];
    if (item.snooze_days) parts.push(`+${Math.round(item.snooze_days / 30)}개월`);
    if (item.snooze_km) parts.push(`+${formatNumber(item.snooze_km)}km`);
    badges.push(`<span class="badge violet">미룸 ${parts.join(' ')}</span>`);
  }
  if (item.rule_type !== RULE_TYPES.RELATIVE && item.rule_type !== RULE_TYPES.NONE) {
    badges.push(`<span class="badge sky">${RULE_LABELS[item.rule_type]}</span>`);
  }
  if (item.sourceIsRecord) badges.push('<span class="badge emerald">기록 연동</span>');

  let bars = '';
  if (item.rule_type === RULE_TYPES.RELATIVE) {
    if (item.interval_km && item.kmPct !== null) {
      const w = Math.max(2, Math.min(100, item.kmPct));
      const remTxt = item.kmRemaining >= 0
        ? `잔여 ${formatNumber(item.kmRemaining)} km`
        : `${formatNumber(Math.abs(item.kmRemaining))} km 초과`;
      bars += `
        <div class="gauge-row">
          <div class="gauge-label"><span>거리 ${formatNumber(item.kmElapsed)} / ${formatNumber(item.interval_km + (item.snooze_km || 0))} km</span><span>${remTxt} (${item.kmPct}%)</span></div>
          <div class="progress"><div class="progress-fill ${gaugeColorClass(item.kmPct, item.kmRemaining < 0, false)}" style="width:${w}%"></div></div>
        </div>
      `;
    }
    if (item.interval_months && item.timePct !== null) {
      const w = Math.max(2, Math.min(100, item.timePct));
      const remTxt = item.daysRemaining >= 0
        ? `D-${item.daysRemaining}`
        : `D+${Math.abs(item.daysRemaining)}`;
      bars += `
        <div class="gauge-row">
          <div class="gauge-label"><span>기간 목표 ${item.nextDueDate || '-'}</span><span>${remTxt} (${item.timePct}%)</span></div>
          <div class="progress"><div class="progress-fill ${gaugeColorClass(item.timePct, item.daysRemaining < 0, false)}" style="width:${w}%"></div></div>
        </div>
      `;
    }
  } else if (item.rule_type === RULE_TYPES.FIXED_ANNUAL) {
    const w = Math.max(2, Math.min(100, item.timePct || 0));
    const remTxt = item.daysRemaining >= 0 ? `D-${item.daysRemaining}` : `D+${Math.abs(item.daysRemaining)}`;
    bars += `
      <div class="gauge-row">
        <div class="gauge-label"><span>다음 기한 ${item.nextDueDate} (매년 ${item.fixed_mmdd})</span><span>${remTxt}</span></div>
        <div class="progress"><div class="progress-fill ${gaugeColorClass(item.timePct, item.overdue, true)}" style="width:${w}%"></div></div>
      </div>
    `;
  } else if (item.rule_type === RULE_TYPES.WINDOW_BIENNIAL) {
    const w = Math.max(2, Math.min(100, item.timePct || 0));
    const statusTxt = item.windowState === 'open'
      ? `진행 중 (마감 D-${item.daysRemaining})`
      : (item.windowState === 'overdue' ? `마감 초과 (D+${Math.abs(item.daysRemaining)})` : `예정 ${item.windowStartDate} ~ ${item.windowEndDate}`);
    bars += `
      <div class="gauge-row">
        <div class="gauge-label"><span>2년 유효기간 창</span><span>${statusTxt}</span></div>
        <div class="progress"><div class="progress-fill ${item.windowState === 'open' ? 'amber' : gaugeColorClass(item.timePct, item.overdue, true)}" style="width:${w}%"></div></div>
      </div>
    `;
  }

  const lastInfo = [
    item.last_date ? `최근 ${item.last_date}` : '이력 없음',
    item.last_km ? `${formatNumber(item.last_km)}km` : ''
  ].filter(Boolean).join(' · ');

  const cardTone = (item.overdue && critical) ? 'critical' : (item.bucket === 'urgent' ? 'attn' : (item.bucket === 'upcoming' ? 'upcoming' : ''));
  const canSnooze = item.rule_type === RULE_TYPES.RELATIVE || item.rule_type === RULE_TYPES.FIXED_ANNUAL;

  return `
    <div class="gauge-card ${cardTone}">
      <div class="gauge-head">
        <div>
          <div class="gauge-name">${esc(item.name)}</div>
          <div class="gauge-sub">${esc(lastInfo)}${item.note && !compact ? ` · ${esc(item.note)}` : ''}</div>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:4px;justify-content:flex-end">${badges.join('')}</div>
      </div>
      ${bars}
      <div class="gauge-actions">
        ${canSnooze ? `<button class="btn sm" data-snooze-cycle="${esc(item.part_code)}">미루기</button>` : ''}
        <button class="btn sm" data-edit-cycle="${esc(item.part_code)}">수정</button>
        ${showCheck ? `<button class="btn sm emerald" data-check-cycle="${esc(item.part_code)}">완료</button>` : ''}
        <button class="btn sm danger" data-delete-cycle="${esc(item.part_code)}">삭제</button>
      </div>
    </div>
  `;
}

async function saveCycleOverride(partCode, patch) {
  const next = { ...(state.cycleOverrides[partCode] || {}), ...patch };
  if (!next.snoozeDays) delete next.snoozeDays;
  if (!next.snoozeKm) delete next.snoozeKm;
  if (!next.hidden) delete next.hidden;
  if (Object.keys(next).length === 0) delete state.cycleOverrides[partCode];
  else state.cycleOverrides[partCode] = next;
  await setSetting(STORAGE_KEYS.CYCLE_OVERRIDES, state.cycleOverrides);
}

function openSnoozeModal(item) {
  const hasSnooze = Boolean(item.snooze_days || item.snooze_km);
  openModal(`미루기 · ${item.name}`, `
    <div class="field-hint" style="margin-bottom:12px">다음 확인 시기만 늦춥니다. 정비 이력과 교환주기 원본은 그대로 유지됩니다.</div>
    <div class="snooze-grid">
      <button type="button" class="btn" data-snooze-days="30">+1개월</button>
      <button type="button" class="btn" data-snooze-days="90">+3개월</button>
      <button type="button" class="btn" data-snooze-km="5000">+5,000km</button>
    </div>
    ${hasSnooze ? '<button type="button" id="btnClearSnooze" class="btn danger full">미루기 취소</button>' : ''}
  `);
  $('modalBody').querySelectorAll('[data-snooze-days]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const add = Number(btn.dataset.snoozeDays) || 0;
      const cur = state.cycleOverrides[item.part_code] || {};
      await saveCycleOverride(item.part_code, { snoozeDays: (Number(cur.snoozeDays) || 0) + add });
      closeModal();
      renderAll();
      showToast(`${item.name} · ${add / 30}개월 미룸`);
    });
  });
  $('modalBody').querySelectorAll('[data-snooze-km]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const add = Number(btn.dataset.snoozeKm) || 0;
      const cur = state.cycleOverrides[item.part_code] || {};
      await saveCycleOverride(item.part_code, { snoozeKm: (Number(cur.snoozeKm) || 0) + add });
      closeModal();
      renderAll();
      showToast(`${item.name} · ${formatNumber(add)} km 미룸`);
    });
  });
  if ($('btnClearSnooze')) {
    $('btnClearSnooze').addEventListener('click', async () => {
      await saveCycleOverride(item.part_code, { snoozeDays: 0, snoozeKm: 0 });
      closeModal();
      renderAll();
      showToast(`${item.name} · 미루기 취소`);
    });
  }
}

async function hideCycleItem(item) {
  if (!confirm(`'${item.name}' 항목을 할 일·교환주기 목록에서 숨길까요?`)) return;
  await saveCycleOverride(item.part_code, { hidden: true });
  renderAll();
  showToast(`${item.name} · 목록에서 숨김`);
}

function bindCycleCardActions(root) {
  root.querySelectorAll('[data-check-cycle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = state.cycleStatuses.all.find((c) => c.part_code === btn.dataset.checkCycle);
      if (item) openCheckModal(item);
    });
  });
  root.querySelectorAll('[data-edit-cycle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = state.cycles.find((c) => c.part_code === btn.dataset.editCycle);
      if (item) openCycleModal(item);
    });
  });
  root.querySelectorAll('[data-snooze-cycle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = state.cycleStatuses.all.find((c) => c.part_code === btn.dataset.snoozeCycle);
      if (item) openSnoozeModal(item);
    });
  });
  root.querySelectorAll('[data-delete-cycle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = state.cycleStatuses.all.find((c) => c.part_code === btn.dataset.deleteCycle);
      if (item) hideCycleItem(item);
    });
  });
}

function renderTabHome() {
  const cs = state.cycleStatuses;
  $('homeOdoVal').textContent = `${formatNumber(state.settings.currentOdometerKm)} km`;
  const odoDate = getOdoLatestDate_();
  $('homeOdoDate').textContent = `최근 입력: ${odoDate || '-'}`;
  $('kpiUrgentCount').textContent = String(cs.urgent.length);
  $('kpiUpcomingCount').textContent = String(cs.upcoming.length);
  const openRecalls = state.recalls.filter((r) => r.status === '미완료' || r.status === '예약').length;
  $('kpiOpenRecalls').textContent = String(openRecalls);
  $('kpiRecallMeta').textContent = `총 ${state.recalls.length}건 중`;

  $('urgentList').innerHTML = cs.urgent.length
    ? cs.urgent.map((i) => buildCycleCardHtml(i, { compact: true })).join('')
    : '<div class="empty-state">3개월 이내 항목이 없습니다.</div>';

  $('upcomingList').innerHTML = cs.upcoming.length
    ? cs.upcoming.map((i) => buildCycleCardHtml(i, { compact: true })).join('')
    : '<div class="empty-state">4~6개월 내 예정된 항목이 없습니다.</div>';

  const adminItems = cs.all.filter((i) =>
    i.rule_type === RULE_TYPES.FIXED_ANNUAL || i.rule_type === RULE_TYPES.WINDOW_BIENNIAL
  );
  $('adminSummaryList').innerHTML = adminItems.length
    ? adminItems.map((i) => buildCycleCardHtml(i, { compact: true })).join('')
    : '<div class="empty-state">등록된 행정 일정이 없습니다.</div>';

  bindCycleCardActions($('tab-home'));
}

const ICON_CHECK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" aria-hidden="true"><path d="M4 12l5 5L20 6"/></svg>';

function scanFlags_(scan) {
  const flags = [];
  const dtcStored = String(scan.dtc_stored || '').split(',').map((s) => s.trim()).filter(Boolean);
  const dtcPending = String(scan.dtc_pending || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (dtcStored.length || dtcPending.length) {
    flags.push({ level: 'danger', text: `DTC ${[...dtcStored, ...dtcPending].join(', ')}` });
  }
  const battVals = [toNumberOrNull(scan.battery_v), toNumberOrNull(scan.min_batt_v)].filter((v) => v !== null);
  const lowestBatt = battVals.length ? Math.min(...battVals) : null;
  if (lowestBatt !== null && lowestBatt < 12.0) {
    flags.push({ level: lowestBatt < 11.8 ? 'danger' : 'warn', text: `배터리 저전압 ${lowestBatt} V` });
  }
  const cltVals = [toNumberOrNull(scan.coolant_c), toNumberOrNull(scan.max_clt_c)].filter((v) => v !== null);
  const maxClt = cltVals.length ? Math.max(...cltVals) : null;
  if (maxClt !== null && maxClt > 104) flags.push({ level: 'warn', text: `냉각수 고온 ${maxClt} °C` });
  const oilVals = [toNumberOrNull(scan.engine_oil_c), toNumberOrNull(scan.max_eoil_c)].filter((v) => v !== null);
  const maxOil = oilVals.length ? Math.max(...oilVals) : null;
  if (maxOil !== null && maxOil > 130) flags.push({ level: 'warn', text: `엔진오일 고온 ${maxOil} °C` });
  const atfVals = [toNumberOrNull(scan.egs_oil_c), toNumberOrNull(scan.max_atf_c)].filter((v) => v !== null);
  const maxAtf = atfVals.length ? Math.max(...atfVals) : null;
  if (maxAtf !== null && maxAtf > 110) flags.push({ level: 'warn', text: `미션오일 고온 ${maxAtf} °C` });
  const regenInt = scan.dpf_regen_interrupted === true || String(scan.dpf_regen_interrupted).toUpperCase() === 'TRUE' || String(scan.dpf_regen_interrupted) === '1';
  if (regenInt) flags.push({ level: 'warn', text: 'DPF 재생 중단' });
  const soot = toNumberOrNull(scan.dpf_soot_g);
  if (soot !== null && soot >= 30) flags.push({ level: 'warn', text: `DPF 수트 ${soot} g` });
  return flags;
}

/* v22: 눈에 띄는 로그 각 항목 → 탭/Enter 로 해당 OBD 스캔 스냅샷 상세 모달(기존 OBD 상세 모달 재사용)을 연다.
   미완료 리콜 항목은 리콜 수정(상세) 모달로 연결. 우측 '>' 꺾쇠 포함. */
const NOTABLE_LOG_LIMIT = 5;

function renderNotableLogs() {
  const items = buildNotableLogItems(state.obdScans, state.recalls, {
    flags: scanFlags_,
    limit: NOTABLE_LOG_LIMIT
  });
  $('notableCount').textContent = items.length ? `${items.length}건` : '';
  if (!items.length) {
    $('notableLogs').innerHTML = `<div class="calm-note">${ICON_CHECK}<span>이상 징후 없음</span></div>`;
    return;
  }
  $('notableLogs').innerHTML = items.map((it) => {
    const isObd = it.kind === 'obd';
    const attrs = isObd
      ? `data-notable-obd="${it.scanIndex}" data-scan-id="${esc(it.scanId)}"`
      : `data-notable-recall="${esc(it.recallId)}"`;
    const aria = isObd
      ? `${it.title} OBD 스캔 상세 보기`
      : `${it.title} 리콜 상세 보기`;
    return `
    <div class="record-item notable-item tappable ${it.level}" role="button" tabindex="0" ${attrs} aria-label="${esc(aria)}">
      <div class="record-top">
        <div class="record-title wrap">${esc(it.title)}</div>
        <div class="record-side">
          <span class="badge ${it.level === 'danger' ? 'rose' : 'amber'}">${esc(it.label)}</span>
          ${ICON_CHEVRON}
        </div>
      </div>
      <div class="record-meta">${esc(it.meta)}</div>
    </div>
  `;
  }).join('');
  const root = $('notableLogs');
  const bindOpen = (el, open) => {
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  };
  root.querySelectorAll('[data-notable-obd]').forEach((el) => {
    const scan = (state.obdScans || [])[Number(el.dataset.notableObd)];
    if (!scan) return;
    bindOpen(el, () => openObdScanDetailModal_(scan));
  });
  root.querySelectorAll('[data-notable-recall]').forEach((el) => {
    const rc = (state.recalls || []).find((r) => String(r.recall_id) === el.dataset.notableRecall);
    if (!rc) return;
    bindOpen(el, () => openRecallModal(rc));
  });
}

/* -------------------------------------------------------------------------- */
/* OBD 데이터 분석 (Tab 4) — 실주행 기준 자동 진단 (v12)                         */
/*   - 시동 전 대기/ACC(저전압·부스트 0·온도 변화 0) 행은 분석에서 자동 제외      */
/*   - 배터리 · DPF 재생 · 온도 이상치 3행 + 제외 노이즈 요약                     */
/*   - 0 이모지 · 기존 토큰/배지 · 행 탭 → 해당 스캔 상세 모달                    */
/* -------------------------------------------------------------------------- */

function scanRawObj_(scan) {
  if (!scan) return {};
  if (scan.raw && typeof scan.raw === 'object') return scan.raw;
  const rj = scan.raw_json;
  if (!rj) return {};
  if (typeof rj === 'object') return rj;
  try {
    const parsed = JSON.parse(String(rj));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** 스캔 행(문자열·숫자)과 raw_json 보존 필드에서 수치를 찾는다. */
function scanNum_(scan, keys) {
  if (!scan) return null;
  for (const k of keys) {
    const v = scan[k];
    if (v !== undefined && v !== null && v !== '') {
      const n = toNumberOrNull(v);
      if (n !== null) return n;
    }
  }
  const raw = scanRawObj_(scan);
  for (const k of keys) {
    const v = raw[k];
    if (v !== undefined && v !== null && v !== '') {
      const n = toNumberOrNull(v);
      if (n !== null) return n;
    }
  }
  return null;
}

/** KST 정규화 'YYYY-MM-DD HH:MM' (정렬·비교용 — '8:19' 같은 한 자리 시각도 정규화) */
function kstStamp_(scan) {
  return formatKstTimestamp_(scanStamp_(scan));
}

/** '2026-12-25 17:28' → '12.25 17:28' */
function shortKst_(stamp) {
  const m = /^\d{4}-(\d{2})-(\d{2}) (\d{2}:\d{2})$/.exec(String(stamp || ''));
  return m ? `${m[1]}.${m[2]} ${m[3]}` : (stamp || '시각 미기록');
}

function fmtTempNum_(n) {
  return String(Math.round(n * 10) / 10);
}

/**
 * 시동 전 대기/ACC 기록 판별 (엔진 정지·충전 전 저전압, 부스트·온도·배기온 변화 없음).
 * battery_v < 12.7V · boost_bar <= 0.03 bar · (냉각수 - 시작냉각수) <= 2°C · 배기온 <= 30°C(또는 결측).
 */
function isIdleAccScan_(scan) {
  const bv = scanNum_(scan, ['battery_v', 'avg_batt_v']);
  const boost = scanNum_(scan, ['boost_bar', 'max_boost_bar', 'last_boost_bar']);
  if (bv === null || boost === null) return false;
  const clt = scanNum_(scan, ['coolant_c', 'max_clt_c']);
  const startClt = scanNum_(scan, ['start_clt_c']);
  const cltDelta = (clt !== null && startClt !== null) ? clt - startClt : 0;
  const egt = scanNum_(scan, ['max_egt_c', 'egt_pre_dpf_c']);
  const egtQuiet = egt === null || egt <= 30;
  return bv < 12.7 && boost <= 0.03 && cltDelta <= 2 && egtQuiet;
}

function findScanByTx_(tx) {
  const key = String(tx || '');
  if (!key) return null;
  return (state.obdScans || []).find((s) => String(s.tx_id || s.scan_id || '') === key) || null;
}

const OBD_INSIGHT_STATUS = {
  ok: { label: '정상', cls: 'emerald' },
  watch: { label: '관찰', cls: 'amber' },
  check: { label: '확인', cls: 'rose' }
};

/** OBD 스캔 → 배터리 · DPF 재생 · 온도 이상치 + 제외 노이즈 요약 */
function analyzeObdScans_(allScans) {
  const entries = (allScans || []).filter(Boolean)
    .map((s) => ({ s, ts: kstStamp_(s) }))
    .sort((a, b) => a.ts.localeCompare(b.ts));
  const driving = [];
  const idle = [];
  for (const e of entries) (isIdleAccScan_(e.s) ? idle : driving).push(e);

  // ── 배터리 ───────────────────────────────────────────────────────────────
  const battVals = [];
  let lowBatt = null; // { e, minV, soc }
  for (const e of driving) {
    const bv = scanNum_(e.s, ['battery_v', 'avg_batt_v']);
    if (bv !== null) battVals.push(bv);
    const mb = scanNum_(e.s, ['min_batt_v']);
    const minV = mb !== null ? mb : bv;
    if (minV !== null && (!lowBatt || minV < lowBatt.minV)) {
      lowBatt = { e, minV, soc: scanNum_(e.s, ['battery_soc_pct']) };
    }
  }
  const battAvg = battVals.length ? battVals.reduce((a, b) => a + b, 0) / battVals.length : null;
  let battStatus = 'ok';
  if (lowBatt) {
    const lowSoc = lowBatt.soc;
    if (lowBatt.minV < 10.0 || (lowSoc !== null && lowSoc < 60)) battStatus = 'check';
    else if (lowBatt.minV < 11.0 || (lowSoc !== null && lowSoc < 80)) battStatus = 'watch';
  }
  const battValue = driving.length
    ? ([
      battAvg !== null ? `평균 ${battAvg.toFixed(1)}V` : null,
      lowBatt ? `최저 ${lowBatt.minV.toFixed(1)}V` : null
    ].filter(Boolean).join(' · ') || '-')
    : '실주행 기록 없음';
  const battSub = lowBatt
    ? `${shortKst_(lowBatt.e.ts)}${lowBatt.soc !== null ? ` · SOC ${lowBatt.soc}%` : ''}${lowBatt.minV < 11.0 ? ' · 시동 강하' : ''}`
    : '';

  // ── DPF 재생 ─────────────────────────────────────────────────────────────
  let latestSoot = null; // { soot, e }
  let prevSoot = null;
  let regen = null; // { from, to, egt, e }
  let latestAsh = null;
  let latestIdleDiffp = null;
  let negDiffpCount = 0;
  for (const e of entries) {
    const soot = scanNum_(e.s, ['dpf_soot_g', 'dpf_soot']);
    if (soot !== null) {
      if (prevSoot && prevSoot.soot - soot >= 5) {
        const egt = scanNum_(e.s, ['max_egt_c', 'egt_pre_dpf_c']);
        if ((egt !== null && egt >= 450) || prevSoot.soot >= 25) {
          regen = { from: prevSoot.soot, to: soot, egt, e };
        }
      }
      prevSoot = { soot, e };
      latestSoot = { soot, e };
    }
    const ash = scanNum_(e.s, ['dpf_ash_g']);
    if (ash !== null) latestAsh = ash;
    const idleDiffp = scanNum_(e.s, ['diffp_idle_hpa']);
    if (idleDiffp !== null) latestIdleDiffp = idleDiffp;
  }
  for (const e of driving) {
    const idleDiffp = scanNum_(e.s, ['diffp_idle_hpa']);
    if (idleDiffp !== null && idleDiffp < -1) negDiffpCount += 1;
  }
  let dpfStatus = 'ok';
  if (latestSoot) {
    if (latestSoot.soot >= 35) dpfStatus = 'check';
    else if (latestSoot.soot >= 30) dpfStatus = 'watch';
  }
  const dpfValue = latestSoot
    ? `수트 ${latestSoot.soot.toFixed(2)}g${latestAsh !== null ? ` · 애쉬 ${latestAsh.toFixed(2)}g` : ''}`
    : 'DPF 수트 데이터 없음';
  let dpfSub = '';
  if (regen) {
    dpfSub = `재생 감지 · ${regen.from.toFixed(2)} → ${regen.to.toFixed(2)}g${regen.egt !== null ? ` · ${Math.round(regen.egt)}°C` : ''} · ${shortKst_(regen.e.ts)}`;
  } else if (latestSoot) {
    dpfSub = `최신 측정 ${shortKst_(latestSoot.e.ts)}${latestSoot.soot >= 30 ? ' · 재생 대기' : ''}`;
  }
  const dpfNote = latestIdleDiffp !== null
    ? `공회전 차압 ${latestIdleDiffp} hPa${latestIdleDiffp < 0 ? ' · 음수 = 센서 오프셋' : ''}`
    : '';
  const dpfScan = regen ? regen.e.s : (latestSoot ? latestSoot.e.s : null);

  // ── 온도 이상치 (실주행 기준) ──────────────────────────────────────────────
  const tempEvents = [];
  let peakTemp = { clt: null, oil: null, atf: null };
  const bump = (cur, v) => (v !== null && (cur === null || v > cur) ? v : cur);
  for (const e of driving) {
    const clt = scanNum_(e.s, ['max_clt_c', 'coolant_c']);
    const oil = scanNum_(e.s, ['max_eoil_c', 'engine_oil_c', 'oil_c']);
    const atf = scanNum_(e.s, ['max_atf_c', 'atf_c', 'egs_oil_c']);
    peakTemp = { clt: bump(peakTemp.clt, clt), oil: bump(peakTemp.oil, oil), atf: bump(peakTemp.atf, atf) };
    const hits = [clt, oil, atf].filter((v) => v !== null && v >= 100);
    if (hits.length) tempEvents.push({ e, clt, oil, atf, peak: Math.max(...hits) });
  }
  const peakEvent = tempEvents.reduce((acc, ev) => (!acc || ev.peak > acc.peak ? ev : acc), null);
  let tempStatus = 'ok';
  if (peakEvent) tempStatus = peakEvent.peak >= 110 ? 'check' : 'watch';
  const tempValue = peakEvent
    ? `100°C 돌파 ${tempEvents.length}건`
    : (driving.length ? '100°C 돌파 없음' : '실주행 기록 없음');
  const tempParts = (o) => [
    o.clt !== null ? `냉각 ${fmtTempNum_(o.clt)}` : null,
    o.oil !== null ? `오일 ${fmtTempNum_(o.oil)}` : null,
    o.atf !== null ? `ATF ${fmtTempNum_(o.atf)}` : null
  ].filter(Boolean).join(' / ');
  let tempSub = '';
  if (peakEvent) tempSub = `${shortKst_(peakEvent.e.ts)} · ${tempParts(peakEvent)}°C`;
  else if (driving.length && (peakTemp.clt !== null || peakTemp.oil !== null || peakTemp.atf !== null)) {
    tempSub = `최고 ${tempParts(peakTemp)}°C`;
  }
  const tempScan = peakEvent ? peakEvent.e.s : null;

  const insights = [
    {
      key: 'battery',
      title: '배터리',
      status: battStatus,
      value: battValue,
      sub: battSub,
      scan: lowBatt ? lowBatt.e.s : null
    },
    {
      key: 'dpf',
      title: 'DPF 재생',
      status: dpfStatus,
      value: dpfValue,
      sub: dpfSub,
      note: dpfNote,
      scan: dpfScan
    },
    {
      key: 'temp',
      title: '온도 이상치',
      status: tempStatus,
      value: tempValue,
      sub: tempSub,
      scan: tempScan
    }
  ];

  const noiseNote = negDiffpCount > 0
    ? `음수 차압 ${negDiffpCount}건은 센서 오프셋으로 분석에서 자동 제외`
    : '';

  return {
    total: entries.length,
    drivingCount: driving.length,
    idleCount: idle.length,
    negDiffpCount,
    insights,
    noiseNote
  };
}

function renderObdAnalysisSummary() {
  const all = state.obdScans || [];
  if (!all.length) {
    $('obdAnalysisMeta').textContent = '0건';
    $('obdAnalysisSummary').innerHTML = '<div class="empty-state">OBD 로그가 쌓이면 실주행 기준으로 자동 분석됩니다.</div>';
    return;
  }
  const a = analyzeObdScans_(all);
  $('obdAnalysisMeta').textContent = `전체 ${a.total}건`;
  const expanded = Boolean(state.obdAnalysisExpanded);
  const hasSub = a.insights.some((it) => Boolean(it.sub));
  const rowsHtml = a.insights.map((it) => {
    const tx = it.scan ? String(it.scan.tx_id || it.scan.scan_id || '') : '';
    const st = OBD_INSIGHT_STATUS[it.status] || OBD_INSIGHT_STATUS.ok;
    const cls = tx ? 'obd-insight tappable' : 'obd-insight';
    const tapAttrs = tx
      ? ` role="button" tabindex="0" data-insight-tx="${esc(tx)}" aria-label="${esc(it.title)} 상세 보기"`
      : '';
    return `
      <div class="${cls}"${tapAttrs}>
        <div class="obd-insight-head">
          <span class="obd-insight-title">${esc(it.title)}</span>
          <span class="obd-insight-side">
            <span class="badge ${st.cls}">${esc(st.label)}</span>
            ${tx ? ICON_CHEVRON : ''}
          </span>
        </div>
        <div class="obd-insight-val num">${esc(it.value)}</div>
        ${expanded && it.sub ? `<div class="obd-insight-sub num">${esc(it.sub)}</div>` : ''}
      </div>`;
  }).join('');
  // v29: 설명 문구(analysis-note · insight note · analysis-noise) 전부 제거 — 핵심 3항목 기본, 세부(sub)는 더 보기
  const toggleHtml = hasSub ? moreToggleHtml_('obdAnalysisToggle', 'obdAnalysisSummary', expanded) : '';
  $('obdAnalysisSummary').innerHTML = `
    <div class="obd-insight-list">${rowsHtml}</div>
    ${toggleHtml}
  `;
  $('obdAnalysisSummary').querySelectorAll('.obd-insight[data-insight-tx]').forEach((el) => {
    const scan = findScanByTx_(el.dataset.insightTx);
    if (!scan) return;
    const open = () => openObdScanDetailModal_(scan);
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  });
  const toggle = $('obdAnalysisToggle');
  if (toggle) {
    toggle.addEventListener('click', () => {
      state.obdAnalysisExpanded = !state.obdAnalysisExpanded;
      renderObdAnalysisSummary();
    });
  }
}
/* v13: Tab 3 최근 정비·OBD 로그 — 기본 최근 3건 접힘, OBD 행 탭 → 스캔 상세 모달, 더보기/접기 토글 */
const RECENT_LOGS_COLLAPSED_COUNT = 3;

function renderRecentLogs() {
  const items = [];
  for (const r of state.records || []) {
    if (!isActiveRecord(r)) continue;
    if (String(r.category || '').trim() === '주유') continue;
    if (isTollRecord_(r)) continue; // v14: 통행료는 1탭 '고속도로 주행 기록' 전담
    items.push({
      ts: `${r.date || ''} 00:00`,
      kind: 'record',
      title: r.title || r.category || '기록',
      badge: r.category || '기타',
      meta: [r.date, r.odometer_km ? `${formatNumber(r.odometer_km)} km` : '', r.vendor, r.amount !== undefined && r.amount !== null ? formatKRW(r.amount) : ''].filter(Boolean).join(' · ')
    });
  }
  const scans = state.obdScans || [];
  for (let i = 0; i < scans.length; i++) {
    const s = scans[i];
    const flags = scanFlags_(s);
    const parts = [];
    if (flags.length) parts.push(flags.map((f) => f.text).join(', '));
    if (s.odometer_km) parts.push(`${formatNumber(s.odometer_km)} km`);
    const bv = scanNum_(s, ['battery_v', 'avg_batt_v']);
    if (bv !== null && !flags.some((f) => /배터리|전압/.test(f.text))) parts.push(`${bv} V`);
    const clt = scanNum_(s, ['coolant_c', 'max_clt_c']);
    if (clt !== null) parts.push(`냉각 ${clt} °C`);
    const rlTripFuel = scanTripFuelL_(s);
    if (rlTripFuel !== null) parts.push(`소모 ${fmtTripFuelL_(rlTripFuel)}L`);
    items.push({
      ts: scanStamp_(s) ? kstStamp_(s) : '', // KST 정규화 정렬 키 (시각 결측은 맨 뒤)
      kind: 'obd',
      obdIndex: i,
      timeTxt: formatScanStamp_(s), // UTC ISO Z → KST 벽시계
      isTrip: isTripScan_(s),
      flags,
      meta: parts.join(' · ') || (s.adapter || '-')
    });
  }
  items.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  const expanded = Boolean(state.recentLogsExpanded);
  const shown = expanded ? items : items.slice(0, RECENT_LOGS_COLLAPSED_COUNT);
  $('recentLogsCount').textContent = `${items.length}건`;
  if (!items.length) {
    $('recentLogsList').innerHTML = '<div class="empty-state">정비·OBD 기록이 없습니다.</div>';
    return;
  }
  const rowsHtml = shown.map((it) => {
    if (it.kind === 'obd') {
      const statusCls = it.flags.length ? (it.flags[0].level === 'danger' ? 'rose' : 'amber') : 'emerald';
      return `
        <div class="record-item tappable" role="button" tabindex="0" data-recent-obd="${it.obdIndex}" aria-label="${esc(it.timeTxt)} ${it.isTrip ? '주행요약' : 'OBD 스캔'} 상세 보기">
          <div class="record-top">
            <div class="record-title num">${esc(it.timeTxt)}</div>
            <div class="record-side">
              <span class="badge ${it.isTrip ? 'sky' : 'slate'}">${it.isTrip ? '주행요약' : 'OBD'}</span>
              <span class="badge ${statusCls}">${it.flags.length ? '확인' : '정상'}</span>
              ${ICON_CHEVRON}
            </div>
          </div>
          <div class="record-meta">${esc(it.meta)}</div>
        </div>`;
    }
    return `
      <div class="record-item">
        <div class="record-top">
          <div class="record-title wrap">${esc(it.title)}</div>
          <span class="badge blue">${esc(it.badge)}</span>
        </div>
        <div class="record-meta">${esc(it.meta)}</div>
      </div>`;
  }).join('');
  const toggleHtml = items.length > RECENT_LOGS_COLLAPSED_COUNT ? `
    <button type="button" class="log-toggle" id="recentLogsToggle" aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="recentLogsList">
      <span>${expanded ? '접기' : '더 보기'}</span>
      <svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>
    </button>` : '';
  $('recentLogsList').innerHTML = rowsHtml + toggleHtml;
  $('recentLogsList').querySelectorAll('[data-recent-obd]').forEach((el) => {
    const scan = (state.obdScans || [])[Number(el.dataset.recentObd)];
    if (!scan) return;
    const open = () => openObdScanDetailModal_(scan);
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  });
  const toggle = $('recentLogsToggle');
  if (toggle) {
    toggle.addEventListener('click', () => {
      state.recentLogsExpanded = !state.recentLogsExpanded;
      renderRecentLogs();
    });
  }
}

function renderTabCycles() {
  renderNotableLogs();
  renderRecentLogs();
  const cs = state.cycleStatuses;
  document.querySelectorAll('[data-subtab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.subtab === state.activeSubTab);
  });
  $('subtab-periodic').classList.toggle('hidden', state.activeSubTab !== 'periodic');
  $('subtab-none').classList.toggle('hidden', state.activeSubTab !== 'none');
  $('subtab-recalls').classList.toggle('hidden', state.activeSubTab !== 'recalls');

  // v22: 미루기 처리된 항목은 정렬 시 목록 맨 아래로 (임박/교체필요 → 정상 → 미루기)
  const periodic = sortCyclesWithSnoozeLast([...cs.urgent, ...cs.upcoming, ...cs.ok]);
  $('cyclePeriodicList').innerHTML = periodic.length
    ? periodic.map((i) => buildCycleCardHtml(i)).join('')
    : '<div class="empty-state">등록된 교환주기가 없습니다.</div>';

  $('cycleNoneList').innerHTML = cs.none.length
    ? cs.none.map((i) => buildCycleCardHtml(i, { showCheck: false })).join('')
    : '<div class="empty-state">주기없음 항목이 없습니다.</div>';

  bindCycleCardActions($('subtab-periodic'));
  bindCycleCardActions($('subtab-none'));

  // Recalls
  $('recallList').innerHTML = state.recalls.length
    ? state.recalls.map((rc) => {
      const badgeCls = rc.status === '완료' ? 'emerald' : (rc.status === '예약' ? 'amber' : (rc.status === '해당없음' ? '' : 'rose'));
      const meta = [rc.recall_id, rc.campaign_no && rc.campaign_no !== '미입력' ? rc.campaign_no : '', rc.completed_date ? `완료 ${rc.completed_date}` : '', rc.completed_km ? `${formatNumber(rc.completed_km)}km` : ''].filter(Boolean).join(' · ');
      return `
        <div class="gauge-card">
          <div class="gauge-head">
            <div>
              <div class="gauge-name">${esc(rc.title)}</div>
              <div class="gauge-sub">${esc(meta || rc.recall_id)}${rc.memo ? ` · ${esc(rc.memo)}` : ''}</div>
            </div>
            <span class="badge ${badgeCls}">${esc(rc.status)}</span>
          </div>
          <div class="gauge-actions">
            <button class="btn sm" data-edit-recall="${esc(rc.recall_id)}">수정</button>
            ${rc.status !== '완료' ? `<button class="btn sm emerald" data-complete-recall="${esc(rc.recall_id)}">0원 완료 기록</button>` : ''}
          </div>
        </div>
      `;
    }).join('')
    : '<div class="empty-state">등록된 리콜 항목이 없습니다.</div>';

  $('recallList').querySelectorAll('[data-edit-recall]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rc = state.recalls.find((r) => r.recall_id === btn.dataset.editRecall);
      if (rc) openRecallModal(rc);
    });
  });
  $('recallList').querySelectorAll('[data-complete-recall]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rc = state.recalls.find((r) => r.recall_id === btn.dataset.completeRecall);
      if (rc) completeRecall(rc);
    });
  });
}

function renderObdResult(scan) {
  if (!scan) {
    $('obdResultCard').classList.add('hidden');
    return;
  }
  $('obdResultCard').classList.remove('hidden');
  $('obdResultTime').textContent = `${scan.adapter || 'OBD'} · ${formatScanStamp_(scan)}`;

  const cells = [
    ['주행거리 (KOMBI)', scan.odometer_km ? `${formatNumber(scan.odometer_km)} km` : (scan.odometer_raw_hex || '-')],
    ['배터리 (ATRV)', scan.battery_v !== null ? `${scan.battery_v} V` : '-'],
    ['모듈 전압 (01 42)', scan.module_v !== null ? `${scan.module_v} V` : '-'],
    ['RPM', scan.rpm !== null ? `${formatNumber(scan.rpm)}` : '-'],
    ['냉각수온', scan.coolant_c !== null ? `${scan.coolant_c} °C` : '-'],
    ['흡기온', scan.iat_c !== null ? `${scan.iat_c} °C` : '-'],
    ['부스트(게이지)', scan.boost_bar !== null ? `${scan.boost_bar >= 0 ? '+' : ''}${scan.boost_bar} bar` : '-'],
    ['DPF 전단 EGT', scan.egt_pre_dpf_c !== null ? `${scan.egt_pre_dpf_c} °C` : '-'],
    ...(scan.fuel_level_pct !== null && scan.fuel_level_pct !== undefined
      ? [['연료레벨 (01 2F)', `${scan.fuel_level_pct}%`]] : []),
    ['미션오일 (EGS)', scan.egs_oil_c !== null ? `${scan.egs_oil_c} °C` : '-'],
    ['xDrive 전륜 토크', scan.vtg_front_nm !== null ? `${scan.vtg_front_nm} Nm` : '-'],
    ['VIN', scan.vin || '-']
  ];
  if (scan.engine_oil_c !== null) cells.push(['엔진오일 (F303)', `${scan.engine_oil_c} °C`]);
  if (scan.post_ic_c !== null) cells.push(['인터쿨러 후단', `${scan.post_ic_c} °C`]);
  if (scan.dpf_soot_g !== null) cells.push(['DPF 수트', `${scan.dpf_soot_g} g`]);
  if (scan.dpf_ash_g !== null) cells.push(['DPF 애쉬', `${scan.dpf_ash_g} g`]);
  if (scan.dpf_diff_bar !== null) cells.push(['DPF 차압', `${scan.dpf_diff_bar} bar`]);
  if (scan.dpf_dist_since_km !== null) cells.push(['재생 후 거리', `${formatNumber(scan.dpf_dist_since_km)} km`]);

  $('obdMetricsGrid').innerHTML = cells.map(([l, v]) =>
    `<div class="metric-cell"><div class="m-label">${esc(l)}</div><div class="m-val" style="font-size:${String(v).length > 12 ? '12px' : '15px'}">${esc(v)}</div></div>`
  ).join('');

  const stored = scan.dtc_stored || [];
  const pending = scan.dtc_pending || [];
  if (stored.length === 0 && pending.length === 0) {
    $('obdDtcBox').innerHTML = '<div class="banner ok" style="padding:8px 10px">DTC 고장코드 없음 (Stored 0 / Pending 0)</div>';
  } else {
    $('obdDtcBox').innerHTML = `
      <div class="banner danger" style="padding:8px 10px;display:block">
        <strong>DTC 감지</strong><br>
        Stored: ${stored.length ? stored.join(', ') : '없음'}<br>
        Pending: ${pending.length ? pending.join(', ') : '없음'}
      </div>
    `;
  }
}

/* --- v20: NEXT6 R4 진단 스냅샷 카드 (F11QR v2 — 인젝터 4실린더·8HP 클러치·VTG·IBS·EGR) --- */
function hasVal_(v) {
  return v !== null && v !== undefined && v !== '';
}

function injClass_(v) {
  const n = Math.abs(Number(v));
  if (!Number.isFinite(n)) return '';
  if (n < 1.0) return 'emerald';
  if (n < 2.5) return 'amber';
  return 'rose';
}

/** v28: 개별 레코드의 최상위 필드에 R4 진단 값이 있는지 검사한다. */
function r4HasFields_(rec) {
  if (!rec || typeof rec !== 'object') return false;
  return (
    Number(rec.qr_version) === 2 ||
    hasVal_(rec.inj_c1_mg) || hasVal_(rec.inj_c2_mg) || hasVal_(rec.inj_c3_mg) || hasVal_(rec.inj_c4_mg) ||
    hasVal_(rec.inj_max_dev_mg) || hasVal_(rec.oil_level_mm) || hasVal_(rec.egr_pct) ||
    hasVal_(rec.ibs_v) || hasVal_(rec.ibs_current_a) || hasVal_(rec.batt_temp_c) || hasVal_(rec.alt_max_a) ||
    hasVal_(rec.max_fuel_temp_c) || hasVal_(rec.rail_max_dev_bar) || hasVal_(rec.boost_max_dev_bar) ||
    hasVal_(rec.idle_maf_kgh) || hasVal_(rec.clutch_a_fill_mbar) || Array.isArray(rec.clutch_fill_mbar) ||
    hasVal_(rec.clutch_a_adapt_mbar) || Array.isArray(rec.clutch_adapt_mbar) ||
    hasVal_(rec.clutch_a_adapt_ms) || Array.isArray(rec.clutch_adapt_ms) ||
    hasVal_(rec.vtg_oil_age) || hasVal_(rec.vtg_wear) || hasVal_(rec.trip_fuel_l)
  );
}

/* v31: bit21 8HP 클러치 적응값 — 평면 키(clutch_a..e_adapt_mbar/ms) 우선, 없으면 배열(clutch_adapt_mbar/ms) */
function clutchAdaptVal_(rec, ch, kind) {
  if (!rec || typeof rec !== 'object') return null;
  const flat = rec[`clutch_${ch}_adapt_${kind}`];
  if (hasVal_(flat)) return flat;
  const arr = rec[`clutch_adapt_${kind}`];
  if (Array.isArray(arr)) {
    const idx = ['a', 'b', 'c', 'd', 'e'].indexOf(ch);
    if (idx >= 0 && hasVal_(arr[idx])) return arr[idx];
  }
  return null;
}

function clutchAdaptText_(v) {
  if (!hasVal_(v)) return '-';
  const n = Number(v);
  return Number.isFinite(n) ? formatNumber(Number.isInteger(n) ? n : Math.round(n * 10) / 10, Number.isInteger(n) ? 0 : 1) : String(v);
}

/**
 * v28: 라이브 `OBD스캔` 28열 행은 R4 컬럼이 없어 값이 `raw_json`(전체 payload JSON) 안에만 있다.
 * raw_json 을 안전하게 파싱해 최상위 값 우선으로 병합한 사본을 돌려준다(원본 불변, 파싱 실패는 원본 그대로).
 */
function mergeScanRawFallback_(rec) {
  if (!rec || typeof rec !== 'object') return rec;
  const raw = scanRawObj_(rec);
  const keys = raw && typeof raw === 'object' ? Object.keys(raw) : [];
  if (!keys.length) return rec;
  const merged = { ...raw };
  for (const [k, v] of Object.entries(rec)) {
    if (v !== undefined && v !== null && v !== '') merged[k] = v;
  }
  return merged;
}

function hasR4Data_(rec) {
  if (!rec || typeof rec !== 'object') return false;
  if (r4HasFields_(rec)) return true;
  return r4HasFields_(mergeScanRawFallback_(rec));
}

function pickLatestR4Record_() {
  const candidates = [];
  for (const s of state.obdScans || []) {
    if (hasR4Data_(s)) candidates.push({ ts: String(s.timestamp || s.scanned_at || ''), rec: mergeScanRawFallback_(s) });
  }
  for (const entry of state.qrTrips || []) {
    const t = entry && entry.payload;
    if (hasR4Data_(t)) {
      candidates.push({
        ts: String(t.scanned_at || entry.received_at || ''),
        rec: { ...r4ExtToObdCols(t), ...mergeScanRawFallback_(t), dtc_stored: Array.isArray(t.dtc_codes) ? t.dtc_codes.join(',') : (t.dtc_codes || '') }
      });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.ts.localeCompare(a.ts));
  return candidates[0];
}

/* v30: R4 전체 진단 데이터(펼침) — 한글 라벨 우선(없으면 키명) · 단위 · 플래그 */
function r4DiagSpec_(key) {
  switch (key) {
    case 'odometer_km': return ['주행거리', 'km'];
    case 'samples': return ['샘플 수', ''];
    case 'trip_km': return ['트립 거리', 'km'];
    case 'trip_min': return ['트립 시간', '분'];
    case 'cold_start': return ['냉간 시동', 'flag'];
    case 'dpf_regen_interrupted': return ['DPF 재생 중단', 'flag'];
    case 'dpf_valid': return ['DPF 유효', 'flag'];
    case 'has_batt_cnt': return ['배터리 카운트', 'flag'];
    case 'avg_batt_v': return ['평균 배터리 전압', 'V'];
    case 'ambient_temp_c': return ['외기 온도', '°C'];
    case 'fuel_l': return ['연료량', 'L'];
    case 'fuel_pct': return ['연료 잔량', '%'];
    case 'range_km': return ['주행 가능 거리', 'km'];
    case 'battery_soc_pct': return ['배터리 SOC', '%'];
    case 'avg_cons_l100': return ['평균 소비', 'L/100km'];
    case 'battery_v': return ['배터리 전압', 'V'];
    case 'min_batt_v': return ['최저 배터리 전압', 'V'];
    case 'coolant_c': return ['냉각수 온도', '°C'];
    case 'oil_c': return ['오일 온도', '°C'];
    case 'intake_c': return ['흡기 온도', '°C'];
    case 'atf_c': return ['ATF 온도', '°C'];
    case 'max_boost_bar': return ['최대 부스트', 'bar'];
    case 'last_boost_bar': return ['최근 부스트', 'bar'];
    case 'boost_bar': return ['부스트', 'bar'];
    case 'start_clt_c': return ['시동 냉각수 온도', '°C'];
    case 'warmup_to_75c_s': return ['75°C 도달', '초'];
    case 'max_clt_c': return ['최고 냉각수 온도', '°C'];
    case 'max_eoil_c': return ['최고 엔진오일 온도', '°C'];
    case 'max_atf_c': return ['최고 ATF 온도', '°C'];
    case 'max_egt_c': return ['최고 EGT', '°C'];
    case 'diffp_load_hpa': return ['부하 차압', 'hPa'];
    case 'dpf_soot_g': return ['DPF 수트', 'g'];
    case 'dpf_ash_g': return ['DPF 애쉬', 'g'];
    case 'dpf_regen_active': return ['DPF 재생 중', 'flag'];
    case 'dtc_pending': return ['DTC Pending', ''];
    case 'rpm': return ['RPM', ''];
    case 'module_v': return ['모듈 전압', 'V'];
    case 'accel_pct': return ['가속 페달', '%'];
    case 'egs_oil_c': return ['미션오일 온도', '°C'];
    case 'vtg_front_nm': return ['전륜 토크', 'Nm'];
    case 'vtg_target_nm': return ['전륜 목표 토크', 'Nm'];
    case 'engine_oil_c': return ['엔진오일 온도', '°C'];
    case 'post_ic_c': return ['인터쿨러 후단', '°C'];
    case 'fuel_level_pct': return ['연료레벨', '%'];
    case 'vin': return ['VIN', ''];
    case 'clutch_a_adapt_mbar': return ['8HP 적응값 A 압력', 'mbar'];
    case 'clutch_b_adapt_mbar': return ['8HP 적응값 B 압력', 'mbar'];
    case 'clutch_c_adapt_mbar': return ['8HP 적응값 C 압력', 'mbar'];
    case 'clutch_d_adapt_mbar': return ['8HP 적응값 D 압력', 'mbar'];
    case 'clutch_e_adapt_mbar': return ['8HP 적응값 E 압력', 'mbar'];
    case 'clutch_a_adapt_ms': return ['8HP 적응값 A 시간', 'ms'];
    case 'clutch_b_adapt_ms': return ['8HP 적응값 B 시간', 'ms'];
    case 'clutch_c_adapt_ms': return ['8HP 적응값 C 시간', 'ms'];
    case 'clutch_d_adapt_ms': return ['8HP 적응값 D 시간', 'ms'];
    case 'clutch_e_adapt_ms': return ['8HP 적응값 E 시간', 'ms'];
    default: return null;
  }
}

/** 기본 화면(카드·인젝터·클러치 표)에 이미 보이는 키 — 펼침 중복 방지 */
function r4DefaultShownKeys_() {
  return new Set([
    'inj_c1_mg', 'inj_c2_mg', 'inj_c3_mg', 'inj_c4_mg',
    'inj_max_dev_mg', 'rail_max_dev_bar', 'boost_max_dev_bar', 'oil_level_mm',
    'ibs_v', 'alt_max_a', 'vtg_oil_age', 'vtg_wear',
    'diffp_idle_hpa', 'dpf_diff_bar', 'dpf_avg_regen_km', 'dpf_dist_since_km',
    'max_fuel_temp_c', 'egr_pct', 'idle_maf_kgh', 'ibs_current_a', 'batt_temp_c', 'trip_fuel_l',
    'clutch_fill_mbar', 'clutch_fast_ms',
    'clutch_a_fill_mbar', 'clutch_b_fill_mbar', 'clutch_c_fill_mbar', 'clutch_d_fill_mbar', 'clutch_e_fill_mbar',
    'clutch_a_fast_ms', 'clutch_b_fast_ms', 'clutch_c_fast_ms', 'clutch_d_fast_ms', 'clutch_e_fast_ms',
    'clutch_adapt_mbar', 'clutch_adapt_ms',
    'clutch_a_adapt_mbar', 'clutch_b_adapt_mbar', 'clutch_c_adapt_mbar', 'clutch_d_adapt_mbar', 'clutch_e_adapt_mbar',
    'clutch_a_adapt_ms', 'clutch_b_adapt_ms', 'clutch_c_adapt_ms', 'clutch_d_adapt_ms', 'clutch_e_adapt_ms'
  ]);
}

/** 메타·컨테이너 키 — 진단 데이터 표에는 넣지 않는다 */
function r4IsMetaKey_(key) {
  switch (key) {
    case 'raw_json': case 'raw': case 'memo': case 'tx_id': case 'scan_id': case 'id':
    case 'source': case 'adapter': case 'qr_version': case 'timestamp': case 'scanned_at':
    case 'received_at': case 'batch_id': case 'status': case 'retries': case 'last_error':
    case 'synced': case 'created_at': case 'updated_at': case 'dtc_codes': case 'dtc_stored':
      return true;
    default:
      return false;
  }
}

/** raw_json 시절 축약 키 → 표준 키 별칭 */
function r4DiagCanonicalKey_(key) {
  switch (key) {
    case 'dpf_soot': return 'dpf_soot_g';
    case 'dpf_since_km': return 'dpf_dist_since_km';
    case 'dpf_avg_km': return 'dpf_avg_regen_km';
    case 'egt_pre_dpf_c': return 'max_egt_c';
    default: return key;
  }
}

/** 펼침용 진단 데이터 순서 (앞에 나가는 v1 필드 순) */
function r4DiagOrder_() {
  return [
    'odometer_km', 'trip_km', 'trip_min', 'avg_cons_l100', 'samples',
    'fuel_l', 'fuel_pct', 'range_km', 'battery_soc_pct', 'battery_v', 'avg_batt_v', 'min_batt_v',
    'coolant_c', 'oil_c', 'intake_c', 'atf_c', 'start_clt_c', 'warmup_to_75c_s',
    'max_clt_c', 'max_eoil_c', 'max_atf_c', 'max_egt_c',
    'max_boost_bar', 'boost_bar', 'last_boost_bar', 'diffp_load_hpa',
    'dpf_soot_g', 'dpf_ash_g', 'dpf_regen_interrupted', 'dpf_valid', 'has_batt_cnt', 'cold_start',
    'dpf_regen_active', 'dtc_pending', 'rpm', 'module_v', 'accel_pct', 'egs_oil_c',
    'vtg_front_nm', 'vtg_target_nm', 'engine_oil_c', 'post_ic_c', 'fuel_level_pct', 'vin'
  ];
}

/** raw_json 중첩 문자열·객체 파싱 + 별칭 정규화 (원본 불변, 중복 키는 먼저 값 우선) */
function r4FlattenDiag_(rec) {
  const out = {};
  const put = (k, v) => { if (out[k] === undefined || out[k] === null || out[k] === '') out[k] = v; };
  const walk = (obj, depth) => {
    if (!obj || typeof obj !== 'object' || depth > 4) return;
    for (const [rawKey, rawVal] of Object.entries(obj)) {
      if (rawKey === 'raw_json' || rawKey === 'raw') {
        let parsed = rawVal;
        if (typeof parsed === 'string') {
          try { parsed = JSON.parse(parsed); } catch { parsed = null; }
        }
        if (parsed && typeof parsed === 'object') { walk(parsed, depth + 1); continue; }
      }
      if (!hasVal_(rawVal)) continue;
      const key = r4DiagCanonicalKey_(rawKey);
      if (typeof rawVal === 'string') {
        const t = rawVal.trim();
        if (/^[\[{]/.test(t)) {
          let parsed = null;
          try { parsed = JSON.parse(t); } catch { parsed = null; }
          if (parsed && typeof parsed === 'object') {
            if (Array.isArray(parsed)) { put(key, parsed.join(', ')); continue; }
            for (const [sk, sv] of Object.entries(parsed)) {
              if (!hasVal_(sv) || (typeof sv === 'object' && sv !== null)) continue;
              put(`${key}.${sk}`, sv);
            }
            continue;
          }
        }
        put(key, rawVal);
        continue;
      }
      if (Array.isArray(rawVal)) { put(key, rawVal.join(', ')); continue; }
      if (typeof rawVal === 'object') {
        for (const [sk, sv] of Object.entries(rawVal)) {
          if (!hasVal_(sv) || (typeof sv === 'object' && sv !== null)) continue;
          put(`${key}.${sk}`, sv);
        }
        continue;
      }
      put(key, rawVal);
    }
  };
  walk(rec, 0);
  return out;
}

function r4DiagValueText_(key, v) {
  const spec = r4DiagSpec_(key);
  const unit = spec ? spec[1] : '';
  if (unit === 'flag') {
    if (v === true || v === false) return v ? '예' : '아니오';
    const n = Number(v);
    return Number.isFinite(n) ? (n ? '예' : '아니오') : String(v);
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    const txt = Number.isInteger(v) ? formatNumber(v) : String(v);
    if (!unit) return txt;
    if (unit === '%' || unit === '°C') return `${txt}${unit}`;
    return `${txt} ${unit}`;
  }
  return String(v);
}

/** 펼침 상태에 보여줄 [라벨, 값] 목록 — 기본 화면에 없는 나머지 진단 데이터 전부 */
function r4DiagRows_(rec) {
  const flat = r4FlattenDiag_(rec);
  const shown = r4DefaultShownKeys_();
  const order = r4DiagOrder_();
  const idx = new Map(order.map((k, i) => [k, i]));
  const keys = Object.keys(flat).filter((k) => !shown.has(k) && !r4IsMetaKey_(k) && hasVal_(flat[k]));
  keys.sort((a, b) => {
    const ia = idx.has(a) ? idx.get(a) : 9999;
    const ib = idx.has(b) ? idx.get(b) : 9999;
    return ia - ib || a.localeCompare(b);
  });
  return keys.map((k) => {
    const spec = r4DiagSpec_(k);
    return [spec ? spec[0] : k, r4DiagValueText_(k, flat[k])];
  });
}

function renderR4SnapshotCard_() {
  const el = $('r4SnapshotBody');
  const sub = $('r4SnapshotSub');
  if (!el) return;
  const picked = pickLatestR4Record_();
  if (!picked) {
    if (sub) sub.textContent = '대기 중';
    el.innerHTML = '<div class="empty-state">R4 데이터 없음 (NBT v2 인코더 대기)</div>';
    return;
  }
  const r = picked.rec;
  if (sub) sub.textContent = picked.ts ? formatKstTimestamp_(picked.ts) : '최신';

  // 인젝터 보정량 C1~C4 컴팩트 4칸 (기본 노출)
  const injBoxes = [1, 2, 3, 4].map((n) => {
    const val = r[`inj_c${n}_mg`];
    const cls = hasVal_(val) ? injClass_(val) : '';
    const txt = hasVal_(val) ? `${Number(val) > 0 ? '+' : ''}${Number(val).toFixed(2)}` : '-';
    return `
      <div class="inj-box ${cls}">
        <div class="inj-label">C${n}</div>
        <div class="inj-val">${esc(txt)}</div>
      </div>
    `;
  }).join('');

  const dtcRaw = r.dtc_stored || r.dtc_codes || '';
  const dtcStr = Array.isArray(dtcRaw) ? dtcRaw.join(', ') : String(dtcRaw).trim();
  const dtcHtml = dtcStr
    ? `<span class="badge rose r4-dtc">DTC ${esc(dtcStr)}</span>`
    : `<span class="badge emerald r4-dtc">DTC 없음</span>`;

  // v30: 기본 화면 = v29 핵심 9칸 + v29에서 접어 두었던 보조 6칸 + 8HP 클러치 표 전부
  const dpfDiffText = hasVal_(r.diffp_idle_hpa)
    ? `${r.diffp_idle_hpa} hPa`
    : (hasVal_(r.dpf_diff_bar) ? `${r.dpf_diff_bar} bar` : '-');
  const regenCycleText = hasVal_(r.dpf_avg_regen_km)
    ? `${formatNumber(r.dpf_avg_regen_km)} km`
    : (hasVal_(r.dpf_dist_since_km) ? `${formatNumber(r.dpf_dist_since_km)} km` : '-');
  const dpfParts = [dpfDiffText, regenCycleText].filter((v) => v !== '-');
  const dpfSummaryText = dpfParts.length ? dpfParts.join(' · ') : '-';
  const defaultMetrics = [
    ['인젝터 편차', hasVal_(r.inj_max_dev_mg) ? `${r.inj_max_dev_mg} mg` : '-'],
    ['레일 최대편차', hasVal_(r.rail_max_dev_bar) ? `${r.rail_max_dev_bar} bar` : '-'],
    ['부스트 최대편차', hasVal_(r.boost_max_dev_bar) ? `${r.boost_max_dev_bar} bar` : '-'],
    ['오일레벨', hasVal_(r.oil_level_mm) ? `${r.oil_level_mm} mm` : '-'],
    ['IBS 전압', hasVal_(r.ibs_v) ? `${r.ibs_v} V` : '-'],
    ['발전기 최대', hasVal_(r.alt_max_a) ? `${r.alt_max_a} A` : '-'],
    ['TC 오일 열화도', hasVal_(r.vtg_oil_age) ? formatNumber(r.vtg_oil_age) : '-'],
    ['TC 클러치 마모도', hasVal_(r.vtg_wear) ? formatNumber(r.vtg_wear) : '-'],
    ['DPF 차압 / 재생 주기', dpfSummaryText],
    ['최고 연료온', hasVal_(r.max_fuel_temp_c) ? `${r.max_fuel_temp_c}°C` : '-'],
    ['EGR 개도율', hasVal_(r.egr_pct) ? `${r.egr_pct}%` : '-'],
    ['공회전 MAF', hasVal_(r.idle_maf_kgh) ? `${r.idle_maf_kgh} kg/h` : '-'],
    ['IBS 전류', hasVal_(r.ibs_current_a) ? `${r.ibs_current_a} A` : '-'],
    ['배터리 온도', hasVal_(r.batt_temp_c) ? `${r.batt_temp_c}°C` : '-'],
    ['트립 연료소모', hasVal_(r.trip_fuel_l) ? `${fmtTripFuelL_(r.trip_fuel_l)} L` : '-']
  ];
  const metricHtml_ = (list) => list.map(([label, val]) => `
    <div class="metric-cell">
      <div class="m-label${label.length > 12 ? ' r4-label-wrap' : ''}">${esc(label)}</div>
      <div class="m-val" style="font-size:${String(val).length > 12 ? '11px' : '13.5px'}">${esc(val)}</div>
    </div>
  `).join('');

  const ext = r4ExtToObdCols(r);
  const hasClutch = ['a', 'b', 'c', 'd', 'e'].some((ch) => hasVal_(ext[`clutch_${ch}_fill_mbar`]) || hasVal_(ext[`clutch_${ch}_fast_ms`]));
  const clutchHtml = hasClutch ? `
    <table class="clutch-table">
      <thead><tr><th>8HP 클러치</th><th>충진압력 (mbar)</th><th>급속충진 (ms)</th></tr></thead>
      <tbody>
        ${['a', 'b', 'c', 'd', 'e'].map((ch, idx) => `
          <tr>
            <td>Clutch ${['A', 'B', 'C', 'D', 'E'][idx]}</td>
            <td>${esc(hasVal_(ext[`clutch_${ch}_fill_mbar`]) ? ext[`clutch_${ch}_fill_mbar`] : '-')}</td>
            <td>${esc(hasVal_(ext[`clutch_${ch}_fast_ms`]) ? ext[`clutch_${ch}_fast_ms`] : '-')}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  ` : '';
  // v31: bit21 8HP 클러치 적응값 (mbar / ms) — 값이 하나라도 있을 때만 표시, 없으면 기존과 동일
  const hasAdapt = ['a', 'b', 'c', 'd', 'e'].some((ch) => hasVal_(clutchAdaptVal_(r, ch, 'mbar')) || hasVal_(clutchAdaptVal_(r, ch, 'ms')));
  const adaptHtml = hasAdapt ? `
    <table class="clutch-table clutch-adapt-table">
      <thead><tr><th>8HP 적응값 (mbar / ms)</th><th>압력 (mbar)</th><th>시간 (ms)</th></tr></thead>
      <tbody>
        ${['a', 'b', 'c', 'd', 'e'].map((ch, idx) => `
          <tr>
            <td>Clutch ${['A', 'B', 'C', 'D', 'E'][idx]}</td>
            <td>${esc(clutchAdaptText_(clutchAdaptVal_(r, ch, 'mbar')))}</td>
            <td>${esc(clutchAdaptText_(clutchAdaptVal_(r, ch, 'ms')))}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  ` : '';

  // v30: 더 보기 펼침 = 그 레코드의 모든 진단 데이터(기본 화면 제외 나머지 v1·v2 필드 + raw_json 중첩) — 없으면 토글 숨김
  const expanded = Boolean(state.r4AuxExpanded);
  const diagRows = r4DiagRows_(r);
  const diagHtml = diagRows.length
    ? `<div id="r4AllBody" class="r4-aux${expanded ? '' : ' hidden'}">
        <div class="r4-metric-grid r4-diag-grid">${metricHtml_(diagRows)}</div>
      </div>
      ${moreToggleHtml_('r4MoreToggle', 'r4AllBody', expanded)}`
    : '';
  el.innerHTML = `
    <div class="r4-core-head">
      <div class="inj-label">인젝터 보정량 (mg/hub)</div>
      ${dtcHtml}
    </div>
    <div class="inj-grid">${injBoxes}</div>
    <div class="r4-metric-grid r4-core-grid">${metricHtml_(defaultMetrics)}</div>
    ${clutchHtml ? `<div class="r4-clutch">${clutchHtml}</div>` : ''}
    ${adaptHtml ? `<div class="r4-clutch r4-clutch-adapt">${adaptHtml}</div>` : ''}
    ${diagHtml}
  `;
  const toggle = $('r4MoreToggle');
  if (toggle) {
    toggle.addEventListener('click', () => {
      state.r4AuxExpanded = !state.r4AuxExpanded;
      renderR4SnapshotCard_();
    });
  }
}
/* --- v21: 트립별 구간연비 (OBD스캔 odometer_km/trip_km + fuel_l, 0 이모지·기존 card/metric-grid 톤) --- */
function fmtTripQty_(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '-';
  return formatNumber(v, Math.abs(v - Math.round(v)) < 1e-9 ? 0 : 1);
}

function fmtTripMpg_(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(1) : '-';
}

/* v24: trip_fuel_l(0.01 L 단위 실측 트립 연료) 표시 — 최대 소수 2자리, 불필요한 0 제거 */
function fmtTripFuelL_(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '-';
  return String(Math.round(v * 100) / 100);
}

/* v24: 스캔 행의 유효 trip_fuel_l (>= 0.05 L) — 직접 필드 우선, 없으면 raw_json 안에서 찾는다. */
function scanTripFuelL_(scan) {
  if (!scan || typeof scan !== 'object') return null;
  let v = toNumberOrNull(scan.trip_fuel_l);
  if ((v === null || v < 0.05) && scan.raw_json) {
    try {
      const o = typeof scan.raw_json === 'object' ? scan.raw_json : JSON.parse(scan.raw_json);
      v = toNumberOrNull(o && o.trip_fuel_l);
    } catch (_e) { /* raw_json 파싱 실패는 무시 */ }
  }
  return v !== null && v >= 0.05 ? v : null;
}

/* v21: 최신 스캔 이력 행(tx_id = 계산 row key)별 구간거리·구간연비 힌트 맵. */
function buildTripSegHintMap_(res) {
  const map = new Map();
  const put = (key, hint) => {
    if (!key || map.has(key)) return;
    map.set(key, hint);
  };
  for (const seg of (res && res.segments) || []) {
    put(seg.toKey, seg.precise
      ? { kind: 'precise', distanceKm: seg.distanceKm, fuelL: seg.fuelL, kmPerL: seg.kmPerL }
      : { kind: 'segment', distanceKm: seg.distanceKm, kmPerL: seg.kmPerL });
  }
  const sk = (res && res.skipped) || {};
  for (const s of sk.short || []) {
    if (Number(s.dKm) > 0) put(s.key, { kind: 'short', dKm: s.dKm });
  }
  for (const s of sk.refuel || []) put(s.key, { kind: 'refuel' });
  for (const s of sk.reset || []) put(s.key, { kind: 'reset' });
  return map;
}

function tripSegHintText_(hint) {
  if (!hint) return '';
  if (hint.kind === 'precise') return `+${fmtTripQty_(hint.distanceKm)} km · 소모 ${fmtTripFuelL_(hint.fuelL)}L · ${fmtTripMpg_(hint.kmPerL)} km/L`;
  if (hint.kind === 'segment') return `+${fmtTripQty_(hint.distanceKm)} km · ${fmtTripMpg_(hint.kmPerL)} km/L`;
  if (hint.kind === 'short') return `+${fmtTripQty_(hint.dKm)} km · 누적 중`;
  if (hint.kind === 'refuel') return '주유리셋';
  if (hint.kind === 'reset') return '기준 리셋';
  return '';
}

/* v32: 요약·목록 서브 1줄용 짧은 표기 — `+`·`소모 ` 제거, 단위 밀착(25km / 1.25L) */
function tripSegDeltaText_(s) {
  return s.precise
    ? `${fmtTripQty_(s.distanceKm)}km / ${fmtTripFuelL_(s.fuelL)}L`
    : `${fmtTripQty_(s.distanceKm)}km / -${fmtTripQty_(s.fuelL)}L`;
}

/* v32: 요약 카드 좌측 서브용 날짜 — MM.DD 만 (시간·연도 생략) */
function tripMpgDate_(stamp) {
  const m = /^\d{4}-(\d{2})-(\d{2})(?: |$)/.exec(String(stamp || ''));
  return m ? `${m[1]}.${m[2]}` : shortKst_(stamp);
}

function tripMpgRowHtml_(s) {
  return `
    <div class="trip-mpg-row">
      <div class="trip-mpg-row-main">
        <div class="trip-mpg-row-ts num">${esc(shortKst_(s.ts))}</div>
        <div class="trip-mpg-row-delta num">${esc(tripSegDeltaText_(s))}</div>
      </div>
      <div class="trip-mpg-row-val num">${fmtTripMpg_(s.kmPerL)}<span class="trip-mpg-unit"> km/L</span></div>
    </div>
  `;
}

/* v32b: 좌우 2칸 큰 카드 요약(최근 구간 · 평균) — 카드·전체 보기 모달 공용, 수식·중복 문구 0 */
function tripMpgSummaryHtml_(res) {
  const latest = res.latest;
  if (!latest) return '';
  return `
    <div class="metric-grid trip-mpg-summary">
      <div class="metric-cell">
        <div class="m-label">최근 구간</div>
        <div class="m-val">${fmtTripMpg_(latest.kmPerL)}<span class="trip-mpg-unit"> km/L</span></div>
        <div class="trip-mpg-cell-sub num">${esc(tripMpgDate_(latest.ts))} · ${esc(tripSegDeltaText_(latest))}</div>
      </div>
      <div class="metric-cell">
        <div class="m-label">평균</div>
        <div class="m-val">${fmtTripMpg_(res.weightedAvgKmPerL)}<span class="trip-mpg-unit"> km/L</span></div>
        <div class="trip-mpg-cell-sub num">${fmtTripQty_(res.totalDistanceKm)}km / ${fmtTripQty_(res.totalFuelL)}L</div>
      </div>
    </div>`;
}

function renderTripMpgCard_() {
  const body = $('tripMpgBody');
  const meta = $('tripMpgMeta');
  if (!body) return;
  const res = computeTripFuelEfficiency(state.obdScans || []);
  if (meta) meta.textContent = res.segmentCount ? `${res.segmentCount}구간` : '0구간';
  if (!res.segmentCount) {
    body.innerHTML = '<div class="empty-state">구간연비를 계산할 주행요약이 아직 없습니다.</div>';
    return;
  }
  // v32: 상단 좌우 2칸 큰 카드(최근 구간 · 평균) → 접힘은 중복 행 없이 `더 보기`만 → 펼침은 최근 10구간 → 전체 보기 + 접기
  const all = res.segments.slice().reverse();
  const expanded = Boolean(state.tripMpgExpanded);
  const shown = expanded ? collapseRecentRows_(all, true, TRIP_MPG_COLLAPSED_COUNT) : [];
  const rowsHtml = shown.map(tripMpgRowHtml_).join('');
  const listHtml = expanded ? `<div class="trip-mpg-list" id="tripMpgList">${rowsHtml}</div>` : '';
  const allBtnHtml = expanded && all.length > OBD_EXPANDED_LIMIT
    ? allMoreBtnHtml_('tripMpgAllMore', all.length)
    : '';
  const toggleHtml = recentToggleHtml_('tripMpgToggle', 'tripMpgList', expanded, all.length, TRIP_MPG_COLLAPSED_COUNT);
  body.innerHTML = `
    ${tripMpgSummaryHtml_(res)}
    ${listHtml}
    ${allBtnHtml}
    ${toggleHtml}
  `;
  const toggle = $('tripMpgToggle');
  if (toggle) {
    toggle.addEventListener('click', () => {
      state.tripMpgExpanded = !state.tripMpgExpanded;
      renderTripMpgCard_();
    });
  }
  const allBtn = $('tripMpgAllMore');
  if (allBtn) allBtn.addEventListener('click', openTripMpgAllModal_);
}

function openTripMpgAllModal_() {
  const res = computeTripFuelEfficiency(state.obdScans || []);
  if (!res.segmentCount) {
    openModal('트립별 구간연비 전체', '<div class="empty-state">구간연비를 계산할 주행요약이 아직 없습니다.</div>');
    return;
  }
  const rowsHtml = res.segments.slice().reverse().map(tripMpgRowHtml_).join('');
  openModal(`트립별 구간연비 전체 (${res.segmentCount}구간)`, `
    <div style="margin-bottom:10px">${tripMpgSummaryHtml_(res)}</div>
    <div class="trip-mpg-list">${rowsHtml}</div>
  `);
}

/* v28/v29: OBD 탭 접기 — 최신 스캔 이력 · iDrive QR 회수 · 트립별 구간연비 공용 */
const OBD_RECENT_COLLAPSED_COUNT = 3;
const OBD_EXPANDED_LIMIT = 10; // v29: 더 보기 펼침은 최근 10건까지
const TRIP_MPG_COLLAPSED_COUNT = 1; // v29: 트립별 구간연비는 최근 1건만 기본 표시

/** 접힌 상태면 최근 limit건만, 펼치면 최근 expandedLimit(기본 10)건을 돌려준다. */
function collapseRecentRows_(items, expanded, limit = OBD_RECENT_COLLAPSED_COUNT, expandedLimit = OBD_EXPANDED_LIMIT) {
  const list = Array.isArray(items) ? items : [];
  const lim = Math.max(1, Math.round(Number(limit) || OBD_RECENT_COLLAPSED_COUNT));
  const expLim = Math.max(lim, Math.round(Number(expandedLimit) || OBD_EXPANDED_LIMIT));
  return expanded ? list.slice(0, expLim) : list.slice(0, lim);
}

/** 1탭 `더 보기` 와 같은 .log-toggle 토글 — 접힘 `더 보기` ↔ 펼침 `접기` (v30: 괄호 설명·건수 전부 제거 · 1.5px 선형 SVG) */
function recentToggleHtml_(id, controls, expanded, total, limit = OBD_RECENT_COLLAPSED_COUNT) {
  const n = Number(total) || 0;
  const lim = Math.max(1, Math.round(Number(limit) || OBD_RECENT_COLLAPSED_COUNT));
  if (!id || n <= lim) return '';
  return `
    <button type="button" class="log-toggle record-more-btn" id="${esc(id)}" aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="${esc(controls || '')}">
      <span>${expanded ? '접기' : '더 보기'}</span>
      <svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>
    </button>`;
}

/** v29/v30: 펼친 목록이 10건을 넘을 때 맨 아래 `전체 보기` 버튼 (기존 전체 모달 연결, 괄호 설명 없음) */
function allMoreBtnHtml_(id, total) {
  const n = Number(total) || 0;
  if (!id || n <= OBD_EXPANDED_LIMIT) return '';
  return `
    <button type="button" class="log-toggle record-more-btn record-all-btn" id="${esc(id)}" aria-haspopup="dialog">
      <span>전체 보기</span>
      <svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>
    </button>`;
}

/** v29/v30: 라벨을 지정하는 범용 .log-toggle (더 보기 ↔ 접기) — R4 전체 진단 데이터 · OBD 데이터 분석 세부 항목 */
function moreToggleHtml_(id, controls, expanded, expandLabel = '더 보기', collapseLabel = '접기') {
  return `
    <button type="button" class="log-toggle record-more-btn" id="${esc(id)}" aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="${esc(controls || '')}">
      <span>${esc(expanded ? collapseLabel : expandLabel)}</span>
      <svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>
    </button>`;
}

function renderTabObd() {
  renderObdAnalysisSummary();
  renderObdResult(state.lastScan);
  renderR4SnapshotCard_();
  renderTripMpgCard_();
  $('obdHistoryCount').textContent = `${state.obdScans.length}건`;
  const scanList = state.obdScans || [];
  const tripSegHints = buildTripSegHintMap_(computeTripFuelEfficiency(scanList));
  const list = [...scanList].sort((a, b) => scanStamp_(b).localeCompare(scanStamp_(a)));
  const histExpanded = Boolean(state.obdHistoryExpanded);
  // v28: 1탭처럼 기본은 최근 3건만 보이고 나머지는 .log-toggle 로 접힘
  const shown = collapseRecentRows_(list, histExpanded);
  const histToggleHtml = recentToggleHtml_('obdHistoryToggle', 'obdHistoryList', histExpanded, list.length);
  // v29: 펼친 10건 아래 전체 보기(>10건) → 기존 전체 회수 데이터 모달
  const histAllBtnHtml = histExpanded && list.length > OBD_EXPANDED_LIMIT
    ? allMoreBtnHtml_('obdHistoryAllMore', list.length)
    : '';
  $('obdHistoryList').innerHTML = shown.length
    ? shown.map((s, idx) => {
      const flags = scanFlags_(s);
      const isTrip = isTripScan_(s);
      const timeTxt = formatScanStamp_(s);
      const meta = [];
      if (s.odometer_km) meta.push(`${formatNumber(s.odometer_km)} km`);
      if (s.battery_v !== '' && s.battery_v !== null && s.battery_v !== undefined) meta.push(`${s.battery_v} V`);
      if (s.coolant_c !== '' && s.coolant_c !== null && s.coolant_c !== undefined) meta.push(`냉각 ${s.coolant_c}°C`);
      else if (s.max_clt_c !== '' && s.max_clt_c !== null && s.max_clt_c !== undefined) meta.push(`최고 ${s.max_clt_c}°C`);
      // v24: 실측 트립 연료(trip_fuel_l) — 정밀 구간 힌트에 이미 있으면 힌트에, 아직 구간이 있지 않으면 메타에 작게 표시 (예: 소모 4.25L)
      const rowKey = String(s.tx_id || s.scan_id || '').trim() || `__anon_${scanList.indexOf(s)}`;
      const segHintObj = tripSegHints.get(rowKey);
      const segHint = tripSegHintText_(segHintObj);
      const tripFuelL = scanTripFuelL_(s);
      if (tripFuelL !== null && !(segHintObj && segHintObj.kind === 'precise')) meta.push(`소모 ${fmtTripFuelL_(tripFuelL)}L`);
      // v21: 행 보조 줄에 구간거리 · 구간연비를 수온 · 전압과 함께 인라인으로 (0 이모지)
      // v24: 정밀 트립 힌트(`+60 km · 소모 4.25L · 14.1 km/L`)는 길어서 힌트 자체 줄로 표시(앞에 끊긴 ` · ` 방지)
      const hintIsBlock = Boolean(segHintObj && segHintObj.kind === 'precise');
      const metaHtml = meta.length || segHint
        ? esc(meta.join(' · '))
          + (segHint
            ? (hintIsBlock
              ? `<span class="obd-seg-hint obd-seg-hint-block num">${esc(segHint)}</span>`
              : `${meta.length ? ' · ' : ''}<span class="obd-seg-hint num">${esc(segHint)}</span>`)
            : '')
        : esc(s.adapter || '-');
      return `
        <div class="record-item tappable" role="button" tabindex="0" data-obd-row="${idx}" aria-label="${esc(timeTxt)} 데이터 요약 보기">
          <div class="record-top">
            <div class="record-title num">${esc(timeTxt)}</div>
            <div class="record-side">
              <span class="badge ${isTrip ? 'sky' : 'slate'}">${isTrip ? '주행요약' : 'OBD'}</span>
              <span class="badge ${flags.length ? (flags[0].level === 'danger' ? 'rose' : 'amber') : 'emerald'}">${flags.length ? '확인' : '정상'}</span>
              ${ICON_CHEVRON}
            </div>
          </div>
          <div class="record-meta">${metaHtml}</div>
        </div>
      `;
    }).join('') + histAllBtnHtml + histToggleHtml
    : '<div class="empty-state">저장된 OBD 스캔 이력이 없습니다.</div>';

  $('obdHistoryList').querySelectorAll('[data-obd-row]').forEach((el) => {
    const open = () => openObdScanDetailModal_(shown[Number(el.dataset.obdRow)]);
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  });
  const histToggle = $('obdHistoryToggle');
  if (histToggle) {
    histToggle.addEventListener('click', () => {
      state.obdHistoryExpanded = !state.obdHistoryExpanded;
      renderTabObd();
    });
  }
  const histAllBtn = $('obdHistoryAllMore');
  if (histAllBtn) histAllBtn.addEventListener('click', () => openAllCollectedDataModal_('all'));
  renderQrInbox();
}

/* -------------------------------------------------------------------------- */
/* OBD 스캔 · 주행요약 데이터 요약 상세 모달 (v11)                              */
/*   - 목록 .record-item 클릭/키보드(Enter·Space)로 열린다.                      */
/*   - 0 이모지 · 1.5px 선형 SVG · 기존 토큰/클래스만 사용 (Tesla minimal)       */
/*   - 시각은 formatKstTimestamp_ 로 KST 표기 (결측은 '시각 미기록')             */
/* -------------------------------------------------------------------------- */

const ICON_CHEVRON = '<svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>';
const DETAIL_MISSING = '미기록';

function isTripScan_(scan) {
  if (!scan) return false;
  if (scan.source === 'nbt_most2_trip') return true;
  return /^nbt_\d{8}_\d{6}_\d{1,7}$/.test(String(scan.tx_id || '').trim());
}

function detailFirst_(...vals) {
  for (const v of vals) {
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return null;
}

function detailNum_(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).replace(/,/g, '').trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function detailStr_(v) {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

function detailList_(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  const s = detailStr_(v);
  return s ? s.split(',').map((x) => x.trim()).filter(Boolean) : [];
}

function detailFlag01_(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v === true || v === 1) return 1;
  if (v === false || v === 0) return 0;
  const s = String(v).trim().toUpperCase();
  if (s === 'TRUE' || s === '1') return 1;
  if (s === 'FALSE' || s === '0') return 0;
  return null;
}

/** OBD스캔시트 행과 F11QR 복원 trip(payload)을 같은 필드 모델로 읽는다. */
function detailFieldsFromScan_(scan) {
  const s = scan || {};
  let rawObj = null;
  if (s.raw_json) {
    if (typeof s.raw_json === 'object') rawObj = s.raw_json;
    else if (typeof s.raw_json === 'string') {
      try { const o = JSON.parse(s.raw_json); rawObj = o && typeof o === 'object' ? o : null; } catch (_e) { rawObj = null; }
    }
  }
  return {
    isTrip: isTripScan_(s),
    flags: scanFlags_(s),
    timestamp: scanStamp_(s),
    source: detailStr_(s.source),
    adapter: detailStr_(s.adapter),
    txId: detailStr_(s.tx_id),
    samples: detailNum_(s.samples),
    odometer: detailNum_(s.odometer_km),
    tripKm: detailNum_(detailFirst_(s.trip_km, rawObj && rawObj.trip_km)),
    tripMin: detailNum_(s.trip_min),
    tripFuelL: detailNum_(detailFirst_(s.trip_fuel_l, rawObj && rawObj.trip_fuel_l)),
    coldStart: detailFlag01_(s.cold_start),
    ambient: detailNum_(s.ambient_temp_c),
    coolant: detailNum_(s.coolant_c),
    startClt: detailNum_(s.start_clt_c),
    maxClt: detailNum_(s.max_clt_c),
    oil: detailNum_(detailFirst_(s.engine_oil_c, s.oil_c)),
    maxOil: detailNum_(s.max_eoil_c),
    atf: detailNum_(detailFirst_(s.egs_oil_c, s.atf_c)),
    maxAtf: detailNum_(s.max_atf_c),
    intake: detailNum_(detailFirst_(s.iat_c, s.intake_c)),
    postIc: detailNum_(s.post_ic_c),
    battery: detailNum_(detailFirst_(s.battery_v, s.avg_batt_v)),
    minBatt: detailNum_(s.min_batt_v),
    soc: detailNum_(s.battery_soc_pct),
    fuelL: detailNum_(s.fuel_l),
    fuelPct: detailNum_(detailFirst_(s.fuel_pct, s.fuel_level_pct)),
    rangeKm: detailNum_(s.range_km),
    soot: detailNum_(detailFirst_(s.dpf_soot_g, s.dpf_soot)),
    ash: detailNum_(s.dpf_ash_g),
    distSince: detailNum_(s.dpf_dist_since_km),
    avgRegen: detailNum_(s.dpf_avg_regen_km),
    maxEgt: detailNum_(detailFirst_(s.max_egt_c, s.egt_pre_dpf_c)),
    diffpIdle: detailNum_(s.diffp_idle_hpa),
    diffpLoad: detailNum_(s.diffp_load_hpa),
    regenInterrupted: detailFlag01_(s.dpf_regen_interrupted),
    boost: detailNum_(detailFirst_(s.boost_bar, s.max_boost_bar, s.last_boost_bar)),
    rpm: detailNum_(s.rpm),
    dtcStored: detailList_(detailFirst_(s.dtc_stored, s.dtc_codes, '')),
    dtcPending: detailList_(s.dtc_pending),
    memo: detailStr_(s.memo),
    qr: null
  };
}

function detailUnit_(n, unit, digits) {
  if (n === null) return DETAIL_MISSING;
  const txt = digits === undefined || digits === null ? String(n) : Number(n).toFixed(digits);
  return unit === '%' ? `${txt}%` : `${txt} ${unit}`;
}

function detailRow_(label, value, cls = '') {
  const missing = value === DETAIL_MISSING;
  return { label, value, cls: [missing ? 'missing' : '', cls].filter(Boolean).join(' ') };
}

function detailCoolant_(f) {
  const { coolant: cur, maxClt: max, startClt: start } = f;
  if (cur === null && max === null && start === null) return DETAIL_MISSING;
  const parts = [];
  if (start !== null && cur !== null) parts.push(`시작 ${start} → 현재 ${cur} °C`);
  else if (cur !== null) parts.push(`현재 ${cur} °C`);
  else if (start !== null) parts.push(`시작 ${start} °C`);
  if (max !== null && max !== cur) parts.push(`최고 ${max} °C`);
  return parts.join(' · ');
}

function detailTempCurMax_(cur, max) {
  if (cur === null && max === null) return DETAIL_MISSING;
  const parts = [];
  if (cur !== null) parts.push(`현재 ${cur} °C`);
  if (max !== null && max !== cur) parts.push(`최고 ${max} °C`);
  return parts.join(' · ');
}

function detailTripLine_(f) {
  const parts = [];
  if (f.tripKm !== null) parts.push(`트립 ${formatNumber(f.tripKm)} km`);
  if (f.tripMin !== null) parts.push(`${f.tripMin}분`);
  if (f.coldStart === 1) parts.push('냉간 시동');
  else if (f.coldStart === 0) parts.push('예열 후');
  return parts.length ? parts.join(' · ') : DETAIL_MISSING;
}

function detailFuel_(f) {
  const parts = [];
  if (f.fuelL !== null) parts.push(`${f.fuelL} L`);
  if (f.fuelPct !== null) parts.push(`${f.fuelPct}%`);
  return parts.length ? parts.join(' · ') : DETAIL_MISSING;
}

/** v24: 트립 연료소모(trip_fuel_l) — 있으면 L 와 정밀 연비(km/L)까지 함께 */
function detailTripFuel_(f) {
  if (f.tripFuelL === null || f.tripFuelL === undefined) return DETAIL_MISSING;
  const liters = `${fmtTripFuelL_(f.tripFuelL)} L`;
  const kmPerL = computePreciseTripKmPerL(f.tripKm, f.tripFuelL);
  return kmPerL !== null ? `${liters} · ${kmPerL.toFixed(1)} km/L` : liters;
}

function detailDpfDist_(f) {
  const { distSince: d, avgRegen: a } = f;
  if (d === null && a === null) return DETAIL_MISSING;
  if (d !== null && a !== null) return `${formatNumber(d)} / ${formatNumber(a)} km`;
  if (d !== null) return `${formatNumber(d)} km`;
  return `평균 ${formatNumber(a)} km`;
}

function detailDiffp_(f) {
  const parts = [];
  if (f.diffpIdle !== null) parts.push(`공회전 ${f.diffpIdle} hPa`);
  if (f.diffpLoad !== null) parts.push(`부하 ${f.diffpLoad} hPa`);
  return parts.length ? parts.join(' · ') : DETAIL_MISSING;
}

function detailDtc_(f) {
  if (!f.dtcStored.length && !f.dtcPending.length) return '없음';
  const parts = [];
  if (f.dtcStored.length) parts.push(f.dtcStored.join(', '));
  if (f.dtcPending.length) parts.push(`Pending ${f.dtcPending.join(', ')}`);
  return parts.join(' · ');
}

function detailBadge_(text, cls) {
  return `<span class="badge ${cls}">${esc(text)}</span>`;
}

/** 핵심 수치 KPI — 결측 셀은 빼고 최대 6개(3열 그리드)만 고른다. */
function buildDetailKpis_(f) {
  const cand = [];
  const push = (label, value, cls = '') => {
    if (value !== null && value !== undefined && value !== '') cand.push({ label, value, cls });
  };
  const battCls = (v) => (v === null ? '' : (v < 11.8 ? 'rose' : (v < 12 ? 'amber' : '')));
  if (f.isTrip) {
    push('냉각수', detailUnit_(f.coolant, '°C'), f.coolant !== null && f.coolant > 104 ? 'amber' : '');
    push('평균 전압', detailUnit_(f.battery, 'V'), f.battery !== null && f.battery < 12 ? 'amber' : '');
    push('최저 전압', detailUnit_(f.minBatt, 'V'), battCls(f.minBatt));
    push('트립 연료', f.tripFuelL !== null ? `${fmtTripFuelL_(f.tripFuelL)} L` : null);
    push('DPF 수트', detailUnit_(f.soot, 'g'), f.soot !== null && f.soot >= 30 ? 'amber' : '');
    push('연료', f.fuelL !== null ? `${f.fuelL} L` : null);
    push('최고 배기온', detailUnit_(f.maxEgt, '°C'));
    push('주행거리', f.odometer !== null ? `${formatNumber(f.odometer)} km` : null);
    push('부스트', detailUnit_(f.boost, 'bar'));
    push('배터리 SOC', detailUnit_(f.soc, '%'));
    push('재생 후 거리', f.distSince !== null ? `${formatNumber(f.distSince)} km` : null);
  } else {
    push('주행거리', f.odometer !== null ? `${formatNumber(f.odometer)} km` : null);
    push('배터리', detailUnit_(f.battery, 'V'), f.battery !== null && f.battery < 12 ? 'amber' : '');
    push('냉각수', detailUnit_(f.coolant, '°C'), f.coolant !== null && f.coolant > 104 ? 'amber' : '');
    push('흡기', detailUnit_(f.intake, '°C'));
    push('부스트', detailUnit_(f.boost, 'bar'));
    push('최고 배기온', detailUnit_(f.maxEgt, '°C'));
    push('DPF 수트', detailUnit_(f.soot, 'g'));
    push('RPM', f.rpm !== null ? formatNumber(f.rpm) : null);
  }
  return cand.slice(0, 6);
}

function buildDetailSections_(f) {
  const basic = [
    detailRow_('소스', f.source || DETAIL_MISSING, f.source ? 'mono' : ''),
    detailRow_('어댑터', f.adapter || DETAIL_MISSING),
    detailRow_('tx_id', f.txId || DETAIL_MISSING, 'mono'),
    detailRow_('샘플 수', f.samples !== null ? formatNumber(f.samples) : DETAIL_MISSING)
  ];
  if (f.rpm !== null) basic.push(detailRow_('RPM', formatNumber(f.rpm)));
  basic.push(detailRow_('주행거리', f.odometer !== null ? `${formatNumber(f.odometer)} km` : DETAIL_MISSING));
  basic.push(detailRow_('트립 · 예열', detailTripLine_(f)));
  if (f.qr) {
    const q = f.qr;
    const recv = formatKstTimestamp_(q.received_at);
    basic.push(detailRow_('수신 시각', recv === '시각 미기록' ? DETAIL_MISSING : `${recv} KST`));
    if (q.batch_id !== undefined && q.batch_id !== null) basic.push(detailRow_('배치', String(q.batch_id)));
    if (q.retries) basic.push(detailRow_('재전송 시도', `${q.retries}회`));
    if (q.last_error) basic.push(detailRow_('마지막 오류', String(q.last_error), 'rose'));
  }

  const temp = [
    detailRow_('외기', detailUnit_(f.ambient, '°C')),
    detailRow_('냉각수', detailCoolant_(f)),
    detailRow_('엔진오일', detailTempCurMax_(f.oil, f.maxOil)),
    detailRow_('미션오일', detailTempCurMax_(f.atf, f.maxAtf)),
    detailRow_('흡기', detailUnit_(f.intake, '°C'))
  ];
  if (f.postIc !== null) temp.push(detailRow_('인터쿨러 후단', detailUnit_(f.postIc, '°C')));

  const volt = [
    detailRow_(f.isTrip ? '평균 전압' : '배터리 전압', detailUnit_(f.battery, 'V'), f.battery !== null && f.battery < 12 ? 'amber' : ''),
    detailRow_('최저 전압', detailUnit_(f.minBatt, 'V'), f.minBatt === null ? '' : (f.minBatt < 11.8 ? 'rose' : (f.minBatt < 12 ? 'amber' : ''))),
    detailRow_('배터리 SOC', detailUnit_(f.soc, '%')),
    detailRow_('연료', detailFuel_(f)),
    ...(f.tripFuelL !== null ? [detailRow_('트립 연료소모', detailTripFuel_(f))] : []),
    detailRow_('주행가능 거리', f.rangeKm !== null ? `${formatNumber(f.rangeKm)} km` : DETAIL_MISSING)
  ];

  const dpf = [
    detailRow_('DPF 수트', detailUnit_(f.soot, 'g'), f.soot !== null && f.soot >= 30 ? 'amber' : ''),
    detailRow_('DPF 애쉬', detailUnit_(f.ash, 'g')),
    detailRow_('재생 후 거리 / 평균', detailDpfDist_(f)),
    detailRow_('최고 배기온', detailUnit_(f.maxEgt, '°C')),
    detailRow_('차압', detailDiffp_(f)),
    detailRow_('재생 중단', f.regenInterrupted === null ? DETAIL_MISSING : (f.regenInterrupted === 1 ? '중단됨' : '없음'), f.regenInterrupted === 1 ? 'amber' : ''),
    detailRow_('부스트 최대', detailUnit_(f.boost, 'bar'))
  ];

  const diag = [
    detailRow_('DTC 코드', detailDtc_(f), f.dtcStored.length || f.dtcPending.length ? 'rose' : ''),
    detailRow_('메모', f.memo || DETAIL_MISSING)
  ];

  return [
    { title: '기본 정보', rows: basic },
    { title: '온도', rows: temp },
    { title: '전압·연료', rows: volt },
    { title: 'DPF·부스트', rows: dpf },
    { title: '진단·메모', rows: diag }
  ];
}

function buildDetailModalHtml_(f) {
  const timeTxt = formatKstTimestamp_(f.timestamp);
  const hasTime = timeTxt !== '시각 미기록';
  const badges = [
    detailBadge_(f.isTrip ? '주행요약' : 'OBD', f.isTrip ? 'sky' : 'slate')
  ];
  if (f.qr) badges.push(qrStatusBadge_(f.qr.status));
  const flags = f.flags || [];
  badges.push(detailBadge_(
    flags.length ? '확인' : '정상',
    flags.length ? (flags[0].level === 'danger' ? 'rose' : 'amber') : 'emerald'
  ));
  const kpis = buildDetailKpis_(f);
  const sections = buildDetailSections_(f);
  return `
    <div class="detail-head">
      <div class="detail-time num ${hasTime ? '' : 'muted'}">${esc(timeTxt)}${hasTime ? ' <span class="detail-tz">KST</span>' : ''}</div>
      <div class="detail-badges">${badges.join('')}</div>
    </div>
    ${kpis.length ? `<div class="detail-kpi-grid">${kpis.map((k) => `
      <div class="detail-kpi">
        <div class="detail-kpi-label">${esc(k.label)}</div>
        <div class="detail-kpi-val num ${k.cls}">${esc(k.value)}</div>
      </div>`).join('')}
    </div>` : ''}
    ${sections.map((sec) => `
      <div class="detail-section">
        <h4 class="detail-section-title">${esc(sec.title)}</h4>
        <div class="detail-rows">
          ${sec.rows.map((r) => `
            <div class="detail-row">
              <span class="detail-k">${esc(r.label)}</span>
              <span class="detail-v ${r.cls}">${esc(r.value)}</span>
            </div>`).join('')}
        </div>
      </div>`).join('')}
  `;
}

function detailBackHtml_(opts) {
  if (!opts || !opts.fromAllData) return '';
  return `<button type="button" class="detail-back-btn" id="detailBackBtn">
      <svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>
      <span>전체 목록</span>
    </button>`;
}

function bindDetailBack_(opts) {
  const btn = $('detailBackBtn');
  if (!btn || !opts || !opts.fromAllData) return;
  btn.addEventListener('click', () => {
    openAllCollectedDataModal_(opts.filter || 'all', opts.scrollTop || 0);
  });
}

function openObdScanDetailModal_(scan, opts = null) {
  if (!scan) return;
  const f = detailFieldsFromScan_(scan);
  openModal(f.isTrip ? '주행요약 상세' : 'OBD 스캔 상세', detailBackHtml_(opts) + buildDetailModalHtml_(f));
  bindDetailBack_(opts);
}

function openQrTripDetailModal_(rec, opts = null) {
  if (!rec) return;
  const payload = rec.payload || {};
  const f = detailFieldsFromScan_({ ...payload, tx_id: rec.tx_id || payload.tx_id });
  f.qr = rec;
  openModal('주행요약 상세', detailBackHtml_(opts) + buildDetailModalHtml_(f));
  bindDetailBack_(opts);
}

/* -------------------------------------------------------------------------- */
/* v13: 전체 회수 데이터 모달 — OBD 스캔 전체 + QR 회수함(qr_trips) 미중복분        */
/*   필터: 전체 · 실주행 · 대기·ACC(동일 isIdleAccScan_) · QR(isTripScan_/qr_trips)  */
/*   행 탭 → 상세 모달(← 전체 목록으로 필터·스크롤 유지 복귀)                        */
/* -------------------------------------------------------------------------- */

const ALL_DATA_FILTERS = [
  { key: 'all', label: '전체' },
  { key: 'driving', label: '실주행' },
  { key: 'idle', label: '대기·ACC' },
  { key: 'qr', label: 'QR' }
];
let allDataFilter_ = 'all';

/** QR 회수함 레코드의 표시용 KST 시각 — payload.scanned_at 우선, 없으면 received_at */
function qrTripStamp_(rec) {
  const p = (rec && rec.payload) || {};
  const raw = (p.scanned_at && String(p.scanned_at).trim())
    || (p.timestamp && String(p.timestamp).trim())
    || (rec && rec.received_at) || '';
  return raw ? formatKstTimestamp_(raw) : '시각 미기록';
}

/** OBD 스캔 전체 + qr_trips 미중복분을 합쳐 최신순으로 돌려준다 (잘라내기 없음) */
function collectAllCollectedRows_() {
  const rows = [];
  const seenTx = new Set();
  const scans = state.obdScans || [];
  for (let i = 0; i < scans.length; i++) {
    const s = scans[i];
    const tx = String(s.tx_id || s.scan_id || '');
    if (tx) seenTx.add(tx);
    rows.push({ kind: 'scan', scan: s, index: i, ts: kstStamp_(s), qr: isTripScan_(s), idle: isIdleAccScan_(s) });
  }
  for (const rec of state.qrTrips || []) {
    const tx = String((rec && rec.tx_id) || '');
    if (tx && seenTx.has(tx)) continue; // 이미 OBD 스캔에 올라간 건은 제외 (tx_id 중복 제거)
    const payload = (rec && rec.payload) || {};
    rows.push({ kind: 'qr', rec, ts: qrTripStamp_(rec), qr: true, idle: isIdleAccScan_(payload) });
  }
  rows.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  return rows;
}

function allDataMatches_(row, filter) {
  if (filter === 'driving') return !row.idle;
  if (filter === 'idle') return row.idle;
  if (filter === 'qr') return row.qr;
  return true;
}

function allDataRowMeta_(s) {
  const batt = scanNum_(s, ['battery_v', 'avg_batt_v']);
  const clt = scanNum_(s, ['coolant_c', 'max_clt_c']);
  const soot = scanNum_(s, ['dpf_soot_g', 'dpf_soot']);
  const samples = scanNum_(s, ['samples']);
  return [
    batt !== null ? `${batt} V` : '전압 -',
    clt !== null ? `냉각 ${clt}°C` : '냉각 -',
    soot !== null ? `수트 ${soot}g` : '수트 -',
    samples !== null ? `샘플 ${formatNumber(samples)}` : '샘플 -'
  ].join(' · ');
}

function renderAllDataRows_() {
  const listEl = $('allDataList');
  const countEl = $('allDataCount');
  const summaryEl = $('allDataSummary');
  if (!listEl) return;
  const rows = collectAllCollectedRows_();
  const filtered = rows.filter((r) => allDataMatches_(r, allDataFilter_));
  if (countEl) countEl.textContent = `${filtered.length}건 표시 중`;
  if (summaryEl) {
    const c = { all: rows.length, driving: 0, idle: 0, qr: 0 };
    for (const r of rows) {
      if (r.idle) c.idle += 1; else c.driving += 1;
      if (r.qr) c.qr += 1;
    }
    summaryEl.textContent = `전체 ${c.all}건 · 실주행 ${c.driving}건 · 대기·ACC ${c.idle}건 · QR ${c.qr}건`;
  }
  if (!filtered.length) {
    listEl.innerHTML = '<div class="empty-state">조건에 맞는 회수 데이터가 없습니다.</div>';
    return;
  }
  listEl.innerHTML = filtered.map((row, i) => {
    const s = row.kind === 'scan' ? row.scan : (row.rec.payload || {});
    const flags = scanFlags_(s);
    const badge = row.idle
      ? { text: '대기·ACC', cls: 'violet' }
      : (row.qr ? { text: '주행요약', cls: 'sky' } : { text: 'OBD', cls: 'slate' });
    const statusCls = flags.length ? (flags[0].level === 'danger' ? 'rose' : 'amber') : 'emerald';
    return `
      <div class="record-item tappable" role="button" tabindex="0" data-all-row="${i}" aria-label="${esc(row.ts)} ${esc(badge.text)} 데이터 요약 보기">
        <div class="record-top">
          <div class="record-title num">${esc(row.ts)}</div>
          <div class="record-side">
            <span class="badge ${badge.cls}">${esc(badge.text)}</span>
            <span class="badge ${statusCls}">${flags.length ? '확인' : '정상'}</span>
            ${ICON_CHEVRON}
          </div>
        </div>
        <div class="record-meta num">${esc(allDataRowMeta_(s))}</div>
      </div>`;
  }).join('');
  listEl.querySelectorAll('[data-all-row]').forEach((el) => {
    const row = filtered[Number(el.dataset.allRow)];
    if (!row) return;
    const open = () => {
      const sheet = $('modalBackdrop').querySelector('.modal-sheet');
      const opts = { fromAllData: true, filter: allDataFilter_, scrollTop: sheet ? sheet.scrollTop : 0 };
      if (row.kind === 'qr') openQrTripDetailModal_(row.rec, opts);
      else openObdScanDetailModal_(row.scan, opts);
    };
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  });
}

function openAllCollectedDataModal_(filter = 'all', restoreScroll = 0) {
  allDataFilter_ = ALL_DATA_FILTERS.some((f) => f.key === filter) ? filter : 'all';
  const html = `
    <div class="all-data-bar">
      <div class="chip-row all-data-chips" role="tablist" aria-label="회수 데이터 필터">
        ${ALL_DATA_FILTERS.map((f) => `<button type="button" class="chip${f.key === allDataFilter_ ? ' active' : ''}" role="tab" aria-selected="${f.key === allDataFilter_ ? 'true' : 'false'}" data-all-filter="${f.key}">${esc(f.label)}</button>`).join('')}
      </div>
      <span class="all-data-count num" id="allDataCount"></span>
    </div>
    <div class="all-data-summary num" id="allDataSummary"></div>
    <div id="allDataList" class="list"></div>
  `;
  openModal('전체 회수 데이터', html);
  $('modalBody').querySelectorAll('[data-all-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      allDataFilter_ = btn.dataset.allFilter;
      $('modalBody').querySelectorAll('[data-all-filter]').forEach((b) => {
        const on = b.dataset.allFilter === allDataFilter_;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      renderAllDataRows_();
      const sheet = $('modalBackdrop').querySelector('.modal-sheet');
      if (sheet) sheet.scrollTop = 0;
    });
  });
  renderAllDataRows_();
  if (restoreScroll > 0) {
    const sheet = $('modalBackdrop').querySelector('.modal-sheet');
    if (sheet) sheet.scrollTop = restoreScroll;
  }
}

// --- iDrive QR 주행요약 회수 (F11QR v1/v2) ---

const QR_STATUS_BADGE = { RECEIVED: 'slate', QUEUED: 'amber', UPLOADED: 'emerald', DUPLICATE: 'violet', FAILED: 'rose' };
let qrSession = null;

function flushOutboxTracked_(options = {}) {
  return flushOutbox(state.settings, onSyncProgress, { onItemResult: onOutboxItemResult_, ...options });
}

function enqueueTracked_(action, payload, txId, onProgress = onSyncProgress, extraOptions = {}) {
  return enqueueAction(state.settings, action, payload, txId, onProgress, { onItemResult: onOutboxItemResult_, ...extraOptions });
}

/**
 * v25: 저장 직후 시트 동기화(네트워크 flush)를 백그라운드로 돌린다.
 * - 호출 시점에 UI(모달 닫기·렌더·토스트)는 이미 로컬 저장 결과로 갱신돼 있다.
 * - 아웃박스에 적재된 변이는 실패·오프라인에서도 보존되며 기존 자동 재시도·배너·대기 건수로 정합성을 유지한다.
 * - 성공 시 doneLabel 토스트, fatal/실패·대기 시에는 오류·대기 토스트로 명확히 구분 안내한다.
 */
function syncAfterSaveInBackground_(doneLabel = '') {
  flushOutboxTracked_()
    .then(async (res) => {
      state.pendingCount = res.remaining ?? (await listOutbox()).length;
      updateSyncPill();
      if (!isGasConfigured(state.settings)) return;
      if (res.failed > 0) {
        showToast('로컬 저장됨 · 시트 동기화 실패 — 설정·재전송 확인 필요', 3200);
      } else if (res.remaining > 0) {
        showToast(`로컬 저장됨 · 시트 동기화 대기 ${res.remaining}건`, 3200);
      } else if (doneLabel) {
        showToast(doneLabel);
      }
    })
    .catch(() => { updateSyncPill(); });
}

/** QR 복원 trip -> 로컬 OBD 이력용 행. v20: odometer_km 는 유효 양수만 보존(없으면 null), scanned_at "" 은 그대로 두고 표시만 '시각 미기록'. */
function tripToLocalObdRow_(trip, fallbackIdx = 0) {
  const p = buildObdPayloadFromTrip(trip);
  return {
    scan_id: `trip_qr_${Date.now()}_${fallbackIdx}`,
    tx_id: p.tx_id,
    timestamp: p.scanned_at || '',
    scanned_at: p.scanned_at || '',
    odometer_km: p.odometer_km ?? null,
    trip_km: p.trip_km ?? '',
    adapter: p.adapter,
    vin: '',
    rpm: '',
    coolant_c: p.coolant_c ?? '',
    iat_c: p.intake_c ?? '',
    boost_bar: p.boost_bar ?? '',
    egt_pre_dpf_c: p.max_egt_c ?? '',
    battery_v: p.battery_v ?? '',
    module_v: '',
    fuel_level_pct: p.fuel_pct ?? '',
    accel_pct: '',
    egs_oil_c: p.atf_c ?? '',
    vtg_front_nm: '',
    vtg_target_nm: '',
    engine_oil_c: p.oil_c ?? '',
    post_ic_c: '',
    dpf_soot_g: p.dpf_soot_g ?? '',
    dpf_ash_g: p.dpf_ash_g ?? '',
    dpf_diff_bar: '',
    dpf_regen_active: '',
    dpf_dist_since_km: p.dpf_dist_since_km ?? '',
    dpf_avg_regen_km: p.dpf_avg_regen_km ?? '',
    fuel_l: p.fuel_l ?? '',
    range_km: p.range_km ?? '',
    battery_soc_pct: p.battery_soc_pct ?? '',
    ambient_temp_c: p.ambient_temp_c ?? '',
    start_clt_c: p.start_clt_c ?? '',
    warmup_to_75c_s: p.warmup_to_75c_s ?? '',
    min_batt_v: p.min_batt_v ?? '',
    max_clt_c: p.max_clt_c ?? '',
    max_eoil_c: p.max_eoil_c ?? '',
    max_atf_c: p.max_atf_c ?? '',
    diffp_idle_hpa: p.diffp_idle_hpa ?? '',
    diffp_load_hpa: p.diffp_load_hpa ?? '',
    // QR 복원 trip 은 flags bit1 이 항상 0/1 — 결측(null)만 '' 로 둔다
    dpf_regen_interrupted: p.dpf_regen_interrupted === null || p.dpf_regen_interrupted === undefined
      ? '' : (p.dpf_regen_interrupted ? 'TRUE' : 'FALSE'),
    dtc_stored: p.dtc_codes || '',
    dtc_pending: '',
    raw_json: p.raw_json,
    memo: p.memo,
    source: p.source,
    ...r4ExtToObdCols({ ...trip, qr_version: p.qr_version })
  };
}

function buildOutboxItemForTrip_(trip, offsetMs = 0) {
  const payload = buildObdPayloadFromTrip(trip);
  return {
    tx_id: trip.tx_id,
    action: 'append_obd',
    payload: { ...payload, tx_id: trip.tx_id },
    status: 'pending',
    created_at: new Date(Date.now() + offsetMs).toISOString(),
    retries: 0,
    last_error: ''
  };
}

/**
 * v20 `odometer_km` 계약: 받은 주행 중 유효한 양수 최대값이 현재 총 주행거리보다 크면
 * state.settings.currentOdometerKm · localStorage/IndexedDB 설정까지 자동 갱신한다.
 */
async function applyOdometerFromTrips_(trips) {
  let best = null;
  for (const t of trips || []) {
    const km = normalizeOdometerKm(t && t.odometer_km);
    if (km === null) continue;
    const ts = String((t && (t.scanned_at || t.timestamp)) || '');
    if (!best || km > best.km) best = { km, date: ts ? ts.slice(0, 10) : '' };
  }
  if (!best) return { applied: false, km: null };
  const cur = toNumberOrNull(state.settings.currentOdometerKm) || 0;
  if (best.km > cur) {
    state.settings.currentOdometerKm = best.km;
    state.settings.odoUpdatedAt = best.date || todayLocalStr();
    await setSetting(STORAGE_KEYS.CURRENT_ODO_KM, best.km);
    await setSetting(STORAGE_KEYS.ODO_UPDATED_AT, state.settings.odoUpdatedAt);
    return { applied: true, km: best.km };
  }
  return { applied: false, km: best.km };
}

async function addQrTripToLocalObdScans_(trip, txId) {
  if (!trip || !txId) return;
  if ((state.obdScans || []).some((s) => String(s.tx_id || '') === txId)) return;
  try {
    state.obdScans.push(tripToLocalObdRow_(trip, state.obdScans.length));
    await saveSnapshotPart('obdScans', state.obdScans);
    await applyLatestObdOdometer_();
  } catch { /* 표시용 로컬 행 생성 실패는 무시 */ }
}

/** flushOutbox 항목별 결과 → qr_trips 상태 반영 (UPLOADED / DUPLICATE / FAILED / QUEUED) */
async function onOutboxItemResult_(info) {
  if (!info || info.action !== 'append_obd') return;
  const txId = info.tx_id;
  const existing = await getQrTrip(txId);
  if (!existing) return;
  if (info.ok) {
    const status = info.deduped ? 'DUPLICATE' : 'UPLOADED';
    await updateQrTripStatus(txId, status, { last_error: '' });
    await addQrTripToLocalObdScans_(existing.payload, txId);
  } else if (info.fatal) {
    await updateQrTripStatus(txId, 'FAILED', {
      last_error: (info.error && info.error.message) || '전송 실패',
      retries: info.retries ?? ((existing.retries || 0) + 1)
    });
  } else {
    await updateQrTripStatus(txId, 'QUEUED', {
      last_error: (info.error && info.error.message) || '네트워크 오류',
      retries: info.retries ?? ((existing.retries || 0) + 1)
    });
  }
  state.qrTrips = await listQrTrips();
  renderAll();
}

function qrStatusBadge_(status) {
  const s = String(status || 'RECEIVED');
  return `<span class="badge ${QR_STATUS_BADGE[s] || 'slate'}">${esc(s)}</span>`;
}

function qrTripMetaParts_(trip) {
  const t = trip || {};
  const parts = [];
  const tkm = toNumberOrNull(t.trip_km);
  const tmin = toNumberOrNull(t.trip_min);
  const cons = toNumberOrNull(t.avg_cons_l100);
  const fuelL = toNumberOrNull(t.fuel_l);
  const egt = toNumberOrNull(t.max_egt_c);
  const odo = normalizeOdometerKm(t.odometer_km);
  if (odo !== null) parts.push(`${formatNumber(odo)} km`);
  if (Number(t.qr_version) === 2) parts.push('v2');
  if (tkm !== null) parts.push(`${formatNumber(tkm)} km`);
  if (tmin !== null) parts.push(`${tmin}분`);
  if (cons !== null) parts.push(`${cons.toFixed(1)} L/100km`);
  if (fuelL !== null) parts.push(`연료 ${fuelL}L`);
  const tripFuelL = toNumberOrNull(t.trip_fuel_l);
  if (tripFuelL !== null && tripFuelL >= 0.05) parts.push(`소모 ${fmtTripFuelL_(tripFuelL)}L`);
  if (egt !== null) parts.push(`EGT ${egt}°C`);
  return parts;
}

/** v29: QR 회수함에서 목록에 보여줄 상태 — 업로드 실패/대기(FAILED · QUEUED · RECEIVED)만. UPLOADED·DUPLICATE 성공 건 제외 */
function isQrPendingStatus_(status) {
  return status === 'FAILED' || status === 'QUEUED' || status === 'RECEIVED';
}

function renderQrInbox() {
  const listEl = $('qrInboxList');
  const metaEl = $('qrInboxMeta');
  const retryBtn = $('btnQrRetryAll');
  if (!listEl || !metaEl) return;
  const all = [...(state.qrTrips || [])].sort((a, b) =>
    String(b.received_at || '').localeCompare(String(a.received_at || '')) || String(a.tx_id || '').localeCompare(String(b.tx_id || '')));
  // v29: 목록에는 업로드 실패/대기 건만 표시 — UPLOADED·DUPLICATE 성공 건은 제외
  const list = all.filter((r) => isQrPendingStatus_(r.status));
  if (metaEl) {
    metaEl.textContent = list.length ? `대기/실패 ${list.length}건` : '';
    if (metaEl.classList) metaEl.classList.toggle('hidden', list.length === 0);
  }
  if (!list.length) {
    // 실패/대기 0건이면 목록 비움·숨김 (깔끔한 카드 유지), 재전송 버튼도 숨김
    listEl.innerHTML = '';
    if (listEl.classList) listEl.classList.add('hidden');
    if (retryBtn) {
      retryBtn.classList.add('hidden');
      retryBtn.textContent = '';
    }
    return;
  }
  if (listEl.classList) listEl.classList.remove('hidden');
  // v28: 1탭처럼 기본은 최근 3건만 보이고 나머지는 .log-toggle 로 접힘 (v29: 펼치면 10건 → 전체 보기)
  const expanded = Boolean(state.qrInboxExpanded);
  const shown = collapseRecentRows_(list, expanded);
  const rowsHtml = shown.map((rec, idx) => {
    const t = rec.payload || {};
    const timeTxt = formatTripScannedAt_(t);
    const metaLine = [`batch ${rec.batch_id ?? '-'}`, ...qrTripMetaParts_(t)].join(' · ');
    const vBadge = Number(t.qr_version) === 2 ? '<span class="badge amber">v2</span>' : '';
    return `
      <div class="record-item tappable" role="button" tabindex="0" data-qr-row="${idx}" aria-label="${esc(timeTxt)} 데이터 요약 보기">
        <div class="record-top">
          <div class="record-title num">${esc(timeTxt)}</div>
          <div class="record-side">
            ${vBadge}
            ${qrStatusBadge_(rec.status)}
            <button type="button" class="btn sm" data-qr-retry="${esc(rec.tx_id)}">재전송</button>
            ${ICON_CHEVRON}
          </div>
        </div>
        <div class="record-meta">${esc(metaLine)}${rec.retries ? ` · 시도 ${rec.retries}회` : ''}</div>
        ${rec.last_error ? `<div class="record-meta qr-err">${esc(rec.last_error)}</div>` : ''}
      </div>
    `;
  }).join('');
  const allBtnHtml = expanded && list.length > OBD_EXPANDED_LIMIT
    ? allMoreBtnHtml_('qrInboxAllMore', list.length)
    : '';
  listEl.innerHTML = rowsHtml + allBtnHtml + recentToggleHtml_('qrInboxToggle', 'qrInboxList', expanded, list.length);
  if (retryBtn) {
    retryBtn.classList.toggle('hidden', false);
    retryBtn.textContent = `실패·대기 ${list.length}건 재전송`;
  }
  listEl.querySelectorAll('[data-qr-row]').forEach((el) => {
    const open = () => openQrTripDetailModal_(shown[Number(el.dataset.qrRow)]);
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => {
      if (e.target && e.target.closest && e.target.closest('button')) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  });
  const toggle = $('qrInboxToggle');
  if (toggle) {
    toggle.addEventListener('click', () => {
      state.qrInboxExpanded = !state.qrInboxExpanded;
      renderQrInbox();
    });
  }
  const allBtn = $('qrInboxAllMore');
  if (allBtn) allBtn.addEventListener('click', () => openAllCollectedDataModal_('qr'));
  // 재전송 버튼 클릭은 상세 모달을 열지 않는다 (stopPropagation)
  listEl.querySelectorAll('[data-qr-retry]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      retryQrTrip_(btn.dataset.qrRetry);
    });
  });
}

/** QR 로 수신한 주행들을 qr_trips + outbox 에 접수하고 (설정·온라인이면) 즉시 업로드한다. */
async function processQrCollectedTrips_(collector) {
  const trips = collector.trips || [];
  const result = { total: trips.length, added: 0, duplicates: 0, uploaded: 0, deduped: 0, queued: 0, failed: 0, errors: [] };
  if (!trips.length) return result;
  const existingQr = new Map((await listQrTrips()).map((r) => [r.tx_id, r]));
  const existingScanTx = new Set((state.obdScans || []).map((s) => String(s.tx_id || '')).filter(Boolean));
  const receivedAt = new Date().toISOString();
  const toQueue = [];

  for (const trip of trips) {
    const txId = trip.tx_id;
    const batchId = collector.getBatchIdForTrip(txId) ?? collector.batchId ?? 0;
    try {
      if (existingQr.has(txId)) {
        // 이미 회수함에 있는 tx_id — 중복 표시만 하고 불필요한 재전송을 하지 않는다
        result.duplicates++;
        continue;
      }
      if (existingScanTx.has(txId)) {
        await upsertQrTrip({ tx_id: txId, batch_id: batchId, received_at: receivedAt, status: 'DUPLICATE', last_error: '', retries: 0, payload: trip });
        existingQr.set(txId, { tx_id: txId });
        result.duplicates++;
        continue;
      }
      // 1) 수신 즉시 RECEIVED 로 보관 → 2) outbox 접수 후 QUEUED → 3) flush 결과로 UPLOADED/DUPLICATE/FAILED
      await upsertQrTrip({ tx_id: txId, batch_id: batchId, received_at: receivedAt, status: 'RECEIVED', last_error: '', retries: 0, payload: trip });
      await addOutboxItem(buildOutboxItemForTrip_(trip, toQueue.length));
      await updateQrTripStatus(txId, 'QUEUED', { last_error: '' });
      toQueue.push(txId);
      result.added++;
    } catch (err) {
      result.errors.push(`${txId}: ${err.message || err}`);
      await upsertQrTrip({ tx_id: txId, batch_id: batchId, received_at: receivedAt, status: 'FAILED', last_error: err.message || 'payload 생성 실패', retries: 0, payload: trip }).catch(() => {});
    }
  }

  state.qrTrips = await listQrTrips();
  // v20: QR 에 유효한 주행거리(odometer_km > 0)가 있으면 업로드 성공 여부와 무관하게 총 주행거리 자동 갱신
  const odoRes = await applyOdometerFromTrips_(trips);
  result.odometerKm = odoRes.km;
  result.odometerApplied = odoRes.applied;
  if (toQueue.length > 0 && isGasConfigured(state.settings) && isOnline_()) {
    await flushOutboxTracked_({ onlyTxIds: toQueue });
  }
  state.pendingCount = (await listOutbox()).length;
  updateSyncPill();
  state.qrTrips = await listQrTrips();
  const byId = new Map(state.qrTrips.map((r) => [r.tx_id, r]));
  for (const id of toQueue) {
    const st = byId.get(id)?.status;
    if (st === 'UPLOADED') result.uploaded++;
    else if (st === 'DUPLICATE') result.deduped++;
    else if (st === 'FAILED') result.failed++;
    else result.queued++;
  }
  renderAll();
  return result;
}

async function retryQrTrip_(txId) {
  if (!isGasConfigured(state.settings)) {
    showToast('먼저 설정에서 시트 연동을 입력하세요.');
    openSettingsModal();
    return;
  }
  if (!isOnline_()) {
    showToast('오프라인 상태입니다. 연결되면 자동 재시도됩니다.');
    return;
  }
  const rec = await getQrTrip(txId);
  if (!rec) return;
  const outbox = await listOutbox();
  if (!outbox.some((o) => o.tx_id === txId)) {
    try { await addOutboxItem(buildOutboxItemForTrip_(rec.payload)); }
    catch (err) { showToast(`재전송 준비 실패: ${err.message}`); return; }
  }
  try {
    const res = await retryOutboxItem(state.settings, txId, { onProgress: onSyncProgress, onItemResult: onOutboxItemResult_ });
    state.pendingCount = (await listOutbox()).length;
    state.qrTrips = await listQrTrips();
    updateSyncPill();
    renderAll();
    if (res.ok) showToast(res.deduped ? '이미 시트에 있는 주행입니다 (DUPLICATE)' : '시트 업로드 완료 (UPLOADED)');
    else showToast(`재전송 실패: ${(res.error && res.error.message) || '오류'}`);
  } catch (err) {
    showToast(`재전송 실패: ${err.message}`);
    state.qrTrips = await listQrTrips();
    renderAll();
  }
}

async function retryQrPendingTrips_() {
  const targets = (state.qrTrips || []).filter((r) => r.status === 'FAILED' || r.status === 'QUEUED' || r.status === 'RECEIVED');
  if (!targets.length) { showToast('재전송할 건이 없습니다.'); return; }
  if (!isGasConfigured(state.settings)) {
    showToast('먼저 설정에서 시트 연동을 입력하세요.');
    openSettingsModal();
    return;
  }
  const outbox = await listOutbox();
  const have = new Set(outbox.map((o) => o.tx_id));
  for (const rec of targets) {
    if (!have.has(rec.tx_id)) await addOutboxItem(buildOutboxItemForTrip_(rec.payload));
    if (rec.status === 'FAILED') await updateQrTripStatus(rec.tx_id, 'QUEUED', { last_error: rec.last_error || '' });
  }
  state.qrTrips = await listQrTrips();
  if (!isOnline_()) {
    showToast('오프라인 상태입니다. 연결되면 자동 재시도됩니다.');
    renderAll();
    return;
  }
  const res = await flushOutboxTracked_({ includeFailed: true, onlyTxIds: targets.map((t) => t.tx_id) });
  state.pendingCount = (await listOutbox()).length;
  state.qrTrips = await listQrTrips();
  updateSyncPill();
  renderAll();
  showToast(res.failed > 0
    ? `재전송 실패 ${res.failed}건`
    : `재전송 완료 (UPLOADED ${res.uploaded} · DUPLICATE ${res.deduped})`);
}

/** v27: 카메라 오류 배너용 상세 한 줄 — 시도한 렌즈 라벨 + code · name · message (짧게). */
function qrCamErrorDetail_(err, { skipMessage = false } = {}) {
  const e = err || {};
  const bits = [];
  const lens = String(e.lensShortLabel || e.lensLabel || '').trim();
  if (lens) bits.push(`렌즈 ${lens}`);
  if (e.code) bits.push(`code=${e.code}`);
  if (e.name) bits.push(`name=${e.name}`);
  if (!skipMessage && e.message) {
    const msg = String(e.message).replace(/\s+/g, ' ').trim();
    if (msg) bits.push(`message=${msg.length > 96 ? `${msg.slice(0, 95)}…` : msg}`);
  }
  return bits.join(' · ');
}

function qrCamErrorMessage_(err) {
  const code = err && err.code;
  const name = err && err.name;
  const withDetail = (msg, opts) => {
    const detail = qrCamErrorDetail_(err, opts);
    return detail ? `${msg} (${detail})` : msg;
  };
  if (code === 'UNSUPPORTED') return '카메라는 HTTPS(또는 localhost) + getUserMedia 지원 브라우저에서만 동작합니다. 아래 QR 텍스트 붙여넣기를 사용하세요.';
  if (name === 'NotAllowedError' || name === 'SecurityError') return withDetail('카메라 권한이 거부되었습니다. 주소창의 카메라 권한을 허용하거나 아래 QR 텍스트 붙여넣기를 사용하세요.');
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return withDetail('후면 카메라를 찾을 수 없습니다.');
  if (name === 'NotReadableError' || name === 'TrackStartError') return withDetail('카메라가 다른 앱에서 사용 중입니다.');
  if (code === 'TRACK_ENDED') return withDetail('카메라 스트림이 종료되었습니다. 다른 렌즈를 고르거나 사진첩에서 불러오세요.');
  if (code === 'LENS_BLACK_FRAME') return withDetail(`선택한 렌즈에서 검은 화면만 나옵니다${err && err.diagnostic ? ` (${formatVideoDiagnostic(err.diagnostic)})` : ''}. 다른 렌즈를 고르거나 사진첩에서 불러오세요.`);
  if (code === 'VIDEO_TIMEOUT') return withDetail('카메라 영상 초기화 시간이 초과되었습니다.');
  if (code === 'VIDEO_STALLED') return withDetail(`카메라 영상이 멈췄습니다 (${formatVideoDiagnostic(err.diagnostic)}). '렌즈 전환'으로 다른 렌즈를 시도하거나 카메라를 껐다 켜거나 '사진첩에서 불러오기'를 쓰거나 브라우저에서 새로고침 후 다시 시도해 주세요.`, { skipMessage: true });
  if (code === 'VIDEO_NO_FRAMES') return withDetail(`카메라 영상이 들어오지 않습니다 (${formatVideoDiagnostic(err.diagnostic)}${err.diagnostic && err.diagnostic.blackFrame ? ' · 검은 화면' : ''}). '렌즈 전환'으로 다른 렌즈를 시도하거나 '사진첩에서 불러오기'를 쓰거나 브라우저에서 새로고침 후 다시 시도해 주세요.`, { skipMessage: true });
  if (code === 'GUM_ERROR' && err && err.message) return withDetail(`카메라를 시작할 수 없습니다: ${err.message}`);
  return withDetail(`카메라 시작 실패: ${(err && err.message) || err}`);
}

function stopQrCamera_(session = qrSession) {
  if (!session) return;
  try { session.scanner?.stop?.(); } catch { /* noop */ }
  session.scanner = null;
  if (session === qrSession) setQrCamButtons_(false);
}

/** 카메라 상태에 맞춰 '카메라 끄기' ↔ '카메라 켜기' 버튼을 바꾼다. */
function setQrCamButtons_(running) {
  const stopBtn = $('btnQrStopCam');
  const startBtn = $('btnQrStartCam');
  if (stopBtn) stopBtn.classList.toggle('hidden', !running);
  if (startBtn) startBtn.classList.toggle('hidden', running);
}

/** v27: 스캐너 onError(트랙 종료·영상 멈춤 등) 공통 처리 — 배너 상세 표시 + 멈춘 경우 버튼·상태줄 복구. */
function handleQrCamError_(session, err) {
  if (!session || qrSession !== session || session.processed) return;
  const scanner = session.scanner;
  const running = Boolean(scanner && scanner.isRunning);
  session.pendingDeviceId = '';
  const box = $('qrCamError');
  if (box) {
    box.dataset.camDiag = '1';
    box.textContent = qrCamErrorMessage_(err);
    box.classList.remove('hidden');
  }
  if (!running) {
    setQrCamButtons_(false);
    const attemptedId = (err && err.deviceId) || '';
    const cameras = (scanner && typeof scanner.getCameras === 'function' ? scanner.getCameras() : null) || session.cameraInfo?.cameras || [];
    if (attemptedId) {
      renderQrLensUi_(session, {
        ...(session.cameraInfo || {}),
        cameras,
        deviceId: attemptedId,
        pendingDeviceId: ''
      });
    }
    const st = $('qrScanStatus');
    if (st) st.textContent = '카메라가 중단되었습니다 — 렌즈를 바꾸거나 사진첩에서 불러오세요.';
  }
}

/** 모달 닫기/페이지 이탈 시: 카메라 정지 후 이미 수신한 독립 페이지 주행이 있으면 유실 없이 접수한다. */
function handleQrSessionOnModalClose_() {
  const session = qrSession;
  if (!session) return;
  stopQrCamera_(session);
  qrSession = null;
  if (session.processed) return;
  session.processed = true;
  if (session.collector && session.collector.totalTrips > 0) {
    processQrCollectedTrips_(session.collector).then((result) => {
      showToast(result.added > 0 ? `QR 주행요약 ${result.added}건 접수·저장됨` : (result.duplicates ? 'QR 주행요약 중복만 수신됨' : '수신된 주행 없음'));
    }).catch(() => {});
  }
}

function renderQrScanSnapshot_(snap) {
  const pct = snap.totalPages ? Math.round((snap.receivedCount / snap.totalPages) * 100) : 0;
  const bar = $('qrProgressBar');
  if (bar) bar.style.width = `${pct}%`;
  const pctEl = $('qrScanPercent');
  if (pctEl) pctEl.textContent = `${pct}%`;
  const st = $('qrScanStatus');
  if (st) {
    st.textContent = snap.totalPages === 0
      ? 'iDrive 화면의 주행요약 QR을 비춰 주세요'
      : (snap.complete ? '전체 페이지 수신 완료' : `페이지 수신 중 (${snap.receivedCount}/${snap.totalPages})`);
  }
  const meta = $('qrScanMeta');
  if (meta) {
    const miss = snap.missingPages && snap.missingPages.length ? ` · 누락 ${snap.missingPages.map((i) => i + 1).join(', ')}` : '';
    meta.textContent = `수신 ${snap.receivedCount}/${snap.totalPages || '?'} 페이지 · 주행 ${snap.totalTrips}건${miss}`;
  }
  const list = $('qrReceivedList');
  if (list) {
    const trips = snap.trips.slice(-6).reverse();
    list.innerHTML = trips.length ? trips.map((t) => {
      const parts = qrTripMetaParts_(t);
      return `<div class="qr-result-row"><span class="num">${esc(formatTripScannedAt_(t))}</span><span class="muted">${esc(parts.join(' · ') || t.tx_id)}</span></div>`;
    }).join('') : '<div class="qr-received-empty">수신된 주행 없음</div>';
  }
}

function handleQrDetectedText_(text) {
  const session = qrSession;
  if (!session || session.processed) return;
  const errEl = $('qrCamError');
  let res = null;
  let lastErr = null;
  // Base45 알파벳에는 공백(' ')이 실제 문자로 들어가므로 원문을 먼저 시도한다.
  // (줄바꿈·앞뒤 공백이 섞여 들어온 경우에만 대체 후보를 순서대로 재시도)
  const candidates = [text];
  if (typeof text === 'string') {
    const noNewline = text.replace(/[\r\n]+/g, '');
    if (noNewline !== text) candidates.push(noNewline);
    const trimmed = noNewline.replace(/^[ \t]+|[ \t]+$/g, '');
    if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed);
  }
  for (const cand of candidates) {
    try { res = session.collector.addPage(cand); lastErr = null; break; }
    catch (err) { lastErr = err; }
  }
  if (!res) {
    if (errEl) {
      errEl.textContent = `QR 무시됨: ${(lastErr && lastErr.message) || lastErr}`;
      errEl.classList.remove('hidden');
    }
    return;
  }
  if (res.accepted) {
    if (typeof navigator !== 'undefined' && navigator.vibrate) { try { navigator.vibrate(30); } catch { /* noop */ } }
    if (errEl) errEl.classList.add('hidden');
  } else if (res.duplicate) {
    if (errEl) {
      errEl.textContent = res.conflict ? '중복 페이지 수신 (내용 불일치)' : '이미 수신한 페이지입니다';
      errEl.classList.remove('hidden');
    }
  }
}

async function finishQrScan_({ manual = true } = {}) {
  const session = qrSession;
  if (!session || session.processed) return;
  session.processed = true;
  stopQrCamera_(session);
  const snap = session.collector.snapshot();
  qrSession = null;
  if (snap.totalTrips > 0 && typeof navigator !== 'undefined' && navigator.vibrate) { try { navigator.vibrate(80); } catch { /* noop */ } }
  closeModal();
  if (!snap.totalTrips) {
    showToast('수신된 QR 주행요약이 없습니다.');
    return;
  }
  const result = await processQrCollectedTrips_(session.collector);
  openQrResultModal_(snap, result, { manual });
}

function openQrResultModal_(snap, result, { manual } = {}) {
  const miss = snap.missingPages && snap.missingPages.length
    ? `누락 페이지: ${snap.missingPages.map((i) => i + 1).join(', ')}`
    : '전체 페이지 수신';
  const tripsHtml = (snap.trips || []).slice(0, 20).map((t) => {
    const parts = qrTripMetaParts_(t);
    return `<div class="qr-result-row"><span class="num">${esc(formatTripScannedAt_(t))}</span><span class="muted">${esc(parts.join(' · ') || t.tx_id)}</span></div>`;
  }).join('');
  const errHtml = result.errors && result.errors.length
    ? `<div class="banner danger" style="margin-top:8px;display:block">${result.errors.map((e) => esc(e)).join('<br>')}</div>` : '';
  const odoLine = result.odometerKm
    ? `<br>주행거리 <strong>${formatNumber(result.odometerKm)} km</strong>${result.odometerApplied ? ' 반영' : ' (기존 최신값 유지)'}` : '';
  openModal('iDrive QR 수신 결과', `
    <div class="preview-box">
      페이지 <strong>${snap.receivedCount}/${snap.totalPages}</strong> · ${esc(miss)}<br>
      주행 <strong>${snap.totalTrips}건</strong> 수신 · 신규 <strong>${result.added}건</strong> · 중복 제외 <strong>${result.duplicates}건</strong><br>
      전송 상태 · UPLOADED <strong>${result.uploaded}</strong> · DUPLICATE <strong>${result.deduped}</strong> · QUEUED <strong>${result.queued}</strong> · FAILED <strong>${result.failed}</strong>${odoLine}
    </div>
    ${tripsHtml ? `<div class="qr-result-list">${tripsHtml}</div>` : ''}
    ${errHtml}
    <div class="field-hint" style="margin:8px 0 12px">시각이 비어 있는 주행(nbt_boot_*)은 scanned_at 을 빈 값 그대로 보존하며 표시만 ‘시각 미기록’으로 처리합니다. 주행거리(odometer_km)는 QR에 양수 값이 있으면 그대로 업로드·총 주행거리에 반영하고, 없거나 0 이하이면 빈 칸(null)으로 유지합니다.</div>
    <button type="button" id="btnQrResultOk" class="btn primary full">확인</button>
  `);
  const ok = $('btnQrResultOk');
  if (ok) ok.addEventListener('click', () => closeModal());
  if (result.queued > 0 || result.failed > 0) showToast('대기·실패 건은 QR 회수함에서 재전송할 수 있습니다.', 3200);
}

function openQrScanModal(opts = {}) {
  const autoStartCamera = !(opts && opts.autoStartCamera === false);
  if (qrSession) {
    // 이전 세션 정리 (수신분은 유실 없이 접수)
    const prev = qrSession;
    stopQrCamera_(prev);
    qrSession = null;
    if (!prev.processed && prev.collector.totalTrips > 0) {
      prev.processed = true;
      processQrCollectedTrips_(prev.collector).catch(() => {});
    }
  }
  // 보안: location.hash(#qr=) 등 URL 주입 경로는 읽지 않는다 — 카메라 프레임/사진첩 이미지/직접 붙여넣기만 허용
  const collector = new QrTripCollector({
    onUpdate: (snap) => {
      renderQrScanSnapshot_(snap);
      if (snap.complete && qrSession && !qrSession.processed) finishQrScan_({ manual: false });
    }
  });
  const session = { collector, scanner: null, processed: false, cameraInfo: null, switching: false, pendingDeviceId: '' };
  qrSession = session;

  openModal('iDrive QR 스캔', `
    <div class="qr-cam-wrap">
      <video id="qrVideo" class="qr-video" playsinline webkit-playsinline muted autoplay></video>
    </div>
    <div class="qr-lens-bar">
      <button type="button" id="btnQrSwitchLens" class="btn sm qr-lens-switch" aria-label="다음 카메라 렌즈로 전환">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true"><path d="M4 8h13l-3-3M20 16H7l3 3"/></svg>
        <span>렌즈 전환</span>
      </button>
      <select id="qrCamSelect" class="qr-cam-select hidden" aria-label="카메라 렌즈 선택"></select>
      <span id="qrLensMeta" class="qr-lens-meta num">${esc(APP_VERSION)}</span>
    </div>
    <div id="qrCamError" class="banner danger hidden" style="margin-bottom:10px"></div>
    <div class="qr-gallery-pick" style="margin:0 0 8px">
      <label for="qrGalleryFile" class="btn full" id="qrGalleryModalPick">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" aria-hidden="true"><rect x="3" y="4" width="18" height="16"/><path d="M3 16l5-5 4 4 3-3 6 6"/><circle cx="9" cy="9" r="1.4"/></svg>
        <span>사진첩에서 불러오기</span>
      </label>
      <div class="field-hint" style="margin-top:6px">iDrive 화면 캡처·사진에 QR이 보이면 사진첩에서 골라 같은 검증·수신 경로(F11QR v1/v2)로 읽습니다.</div>
    </div>
    <div class="qr-status-box">
      <div class="qr-status-top">
        <span id="qrScanStatus">카메라 준비 중…</span>
        <span id="qrScanPercent" class="num">0%</span>
      </div>
      <div class="progress"><div id="qrProgressBar" class="progress-fill info" style="width:0%"></div></div>
      <div class="qr-status-meta" id="qrScanMeta">수신 0/? 페이지 · 주행 0건</div>
    </div>
    <div id="qrReceivedList" class="qr-result-list"></div>
    <div class="btn-row" style="margin-top:10px">
      <button type="button" id="btnQrManualEnd" class="btn amber">수동 종료</button>
      <button type="button" id="btnQrStopCam" class="btn">카메라 끄기</button>
      <button type="button" id="btnQrStartCam" class="btn hidden">카메라 켜기</button>
    </div>
    <hr class="divider">
    <div class="field">
      <label>QR 텍스트 직접 붙여넣기 (보조 입력)</label>
      <div class="qr-paste-row">
        <input type="text" id="qrPasteInput" class="search-input" placeholder="F11:1:… / F11:2:…" autocomplete="off" spellcheck="false">
        <button type="button" id="btnQrPasteApply" class="btn sm">수신</button>
      </div>
      <div class="field-hint">카메라·사진첩을 쓸 수 없을 때 QR 문자열을 직접 붙여넣어 같은 디코더·검증 경로로 수신합니다.</div>
    </div>
  `);

  $('btnQrManualEnd').addEventListener('click', () => finishQrScan_({ manual: true }));
  $('btnQrStopCam').addEventListener('click', () => {
    stopQrCamera_(session);
    setQrCamButtons_(false);
    const box = $('qrCamError');
    if (box && box.dataset.camDiag === '1') { box.classList.add('hidden'); box.textContent = ''; delete box.dataset.camDiag; }
    const st = $('qrScanStatus');
    if (st) st.textContent = '카메라 꺼짐 · 사진첩에서 불러오기 또는 QR 텍스트 붙여넣기로 계속 수신 가능';
  });
  $('btnQrStartCam').addEventListener('click', () => startQrCamera_(session));
  $('btnQrSwitchLens').addEventListener('click', () => switchQrLens_(session));
  $('qrCamSelect').addEventListener('change', (e) => selectQrLens_(session, e.target.value));
  renderQrLensUi_(session, null);
  const pasteApply = () => {
    const input = $('qrPasteInput');
    const val = input?.value || '';
    if (!val.trim()) return;
    handleQrDetectedText_(val);
    input.value = '';
  };
  $('btnQrPasteApply').addEventListener('click', pasteApply);
  $('qrPasteInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); pasteApply(); }
  });

  renderQrScanSnapshot_(collector.snapshot());

  if (autoStartCamera) {
    startQrCamera_(session);
  } else {
    setQrCamButtons_(false);
    const st = $('qrScanStatus');
    if (st) st.textContent = '사진첩에서 QR 사진을 선택하거나 카메라 켜기를 누르세요';
  }
}

/** QR 스캔 모달의 후면 카메라를 시작한다 (모달 열기·'카메라 켜기'·수동 선택 렌즈 재시작 공용). */
function startQrCamera_(session = qrSession, { pinDeviceId = '' } = {}) {
  if (!session || session.processed) return;
  if (session.scanner && session.scanner.isRunning) return;
  const video = $('qrVideo');
  if (!video) return;
  stopQrCamera_(session);
  const box0 = $('qrCamError');
  if (box0 && box0.dataset.camDiag === '1') { box0.classList.add('hidden'); box0.textContent = ''; delete box0.dataset.camDiag; }
  const pinId = String(pinDeviceId || '').trim();
  session.pendingDeviceId = pinId;
  const scanner = createQrScanner({
    video,
    onDetect: (text) => handleQrDetectedText_(text),
    onStatus: (info) => handleQrScannerStatus_(session, info),
    onError: (err) => handleQrCamError_(session, err)
  });
  session.scanner = scanner;
  setQrCamButtons_(true);
  const st = $('qrScanStatus');
  if (st && session.collector.totalPages === 0) st.textContent = pinId ? '선택한 렌즈로 카메라 준비 중…' : '카메라 준비 중…';
  const startPromise = pinId ? scanner.start({ pinDeviceId: pinId }) : scanner.start();
  startPromise.then(() => {
    if (qrSession !== session) return;
    session.pendingDeviceId = '';
    if (!scanner.isRunning) return; // onError(트랙 종료 등)가 이미 상태를 처리했다
    if (session.collector.totalPages === 0) {
      const st2 = $('qrScanStatus');
      if (st2) st2.textContent = 'iDrive 화면의 주행요약 QR을 비춰 주세요';
    }
  }).catch((err) => {
    if (qrSession !== session) return;
    session.pendingDeviceId = '';
    setQrCamButtons_(false);
    const attemptedId = (err && err.deviceId) || pinId || '';
    const cameras = (scanner.getCameras ? scanner.getCameras() : null) || session.cameraInfo?.cameras || [];
    if (attemptedId) {
      renderQrLensUi_(session, { ...(session.cameraInfo || {}), cameras, deviceId: attemptedId, pendingDeviceId: '' });
    }
    const box = $('qrCamError');
    if (box) { box.dataset.camDiag = '1'; box.textContent = qrCamErrorMessage_(err); box.classList.remove('hidden'); }
    const st2 = $('qrScanStatus');
    if (st2 && session.collector.totalPages === 0) {
      st2.textContent = pinId
        ? '카메라가 중단되었습니다 — 렌즈를 바꾸거나 사진첩에서 불러오세요.'
        : '카메라 영상 없음 · 사진첩에서 불러오기 또는 QR 텍스트 붙여넣기 사용';
    }
  });
}

/** 스캐너가 알리는 실제 카메라 상태(렌즈 목록·재시도·재생 시작·멈춤/복구)를 상태줄과 진단 배너에 반영한다. */
function handleQrScannerStatus_(session, info) {
  if (qrSession !== session || session.processed || !info) return;
  const st = $('qrScanStatus');
  const box = $('qrCamError');
  const phase = info.phase;
  if (phase === 'cameras') {
    renderQrLensUi_(session, {
      ...(session.cameraInfo || {}),
      cameras: info.cameras || [],
      pendingDeviceId: session.pendingDeviceId || '',
      deviceId: session.pendingDeviceId || info.activeDeviceId || session.cameraInfo?.deviceId || ''
    });
    return;
  }
  if (phase === 'retrying') {
    const black = info.reason === 'black-frame';
    const ended = info.reason === 'track-ended';
    const lensPrefix = info.lensShortLabel ? `${info.lensShortLabel} · ` : '';
    if (st && session.collector.totalPages === 0) {
      st.textContent = black
        ? `${lensPrefix}이 렌즈는 검은 화면이라 다음 렌즈로 자동 전환 중 (${info.attempt}/${info.attempts})…`
        : (ended
          ? `${lensPrefix}카메라 스트림이 종료되어 다음 렌즈로 자동 전환 중 (${info.attempt}/${info.attempts})…`
          : `카메라 영상이 들어오지 않아 다른 설정·렌즈로 다시 시도 중 (${info.attempt}/${info.attempts})…`);
    }
    if (box) {
      if (info.diagnostic) {
        box.dataset.camDiag = '1';
        box.textContent = black
          ? `${lensPrefix}카메라 영상이 검게만 나옵니다 (${formatVideoDiagnostic(info.diagnostic)}) — 다음 렌즈로 자동 전환합니다.`
          : (ended
            ? `${lensPrefix}카메라 스트림이 종료되었습니다 (${formatVideoDiagnostic(info.diagnostic)}) — 다음 렌즈로 자동 전환합니다.`
            : `카메라 영상 대기 중 (${formatVideoDiagnostic(info.diagnostic)}) — 다른 설정·렌즈로 다시 시도합니다.`);
        box.classList.remove('hidden');
      } else if (info.error) {
        box.dataset.camDiag = '1';
        box.textContent = `카메라 설정 재시도 중 (${info.error.name}${info.error.message ? `: ${info.error.message}` : ''}) — 다른 설정·렌즈로 다시 시도합니다.`;
        box.classList.remove('hidden');
      }
    }
    return;
  }
  if (phase === 'playing' || phase === 'recovered') {
    if (st && session.collector.totalPages === 0) st.textContent = 'iDrive 화면의 주행요약 QR을 비춰 주세요';
    if (box && box.dataset.camDiag === '1') {
      box.classList.add('hidden');
      box.textContent = '';
      delete box.dataset.camDiag;
    }
    if (phase === 'playing') {
      session.pendingDeviceId = '';
      renderQrLensUi_(session, {
        deviceId: info.deviceId || '',
        label: info.label || '',
        shortLabel: info.shortLabel || '',
        cameraIndex: info.cameraIndex,
        cameraCount: info.cameraCount,
        cameras: info.cameras || session.cameraInfo?.cameras || [],
        pendingDeviceId: ''
      });
    }
    return;
  }
  if (phase === 'stalled') {
    if (st && session.collector.totalPages === 0) st.textContent = '카메라 영상이 멈췄습니다 · 카메라를 껐다 켜거나 사진첩에서 불러오기';
    if (box) {
      box.dataset.camDiag = '1';
      box.textContent = `카메라 영상이 멈췄습니다 (${formatVideoDiagnostic(info.diagnostic)}). '렌즈 전환'으로 다른 렌즈를 시도하거나 카메라를 껐다 켜거나 '사진첩에서 불러오기'를 쓰세요.`;
      box.classList.remove('hidden');
    }
  }
}

/** QR 스캔 모달의 렌즈 상태 줄(v19 · 렌즈 2/4 · 후면 2)과 렌즈 선택 목록(>=2개)을 갱신한다. */
function renderQrLensUi_(session, patch) {
  if (!session) return;
  if (patch) session.cameraInfo = { ...(session.cameraInfo || {}), ...patch };
  const info = session.cameraInfo || {};
  const cameras = Array.isArray(info.cameras) ? info.cameras : [];
  // v27: 전환 중에는 pendingDeviceId(사용자가 고른 렌즈)를 우선 표시해, 이전 렌즈로 되돌아가 보이지 않게 한다
  const pendingId = info.pendingDeviceId || '';
  const desiredId = pendingId || info.deviceId || '';
  let idx = desiredId ? cameras.findIndex((c) => c.deviceId === desiredId) : -1;
  if (idx < 0 && !desiredId && typeof info.cameraIndex === 'number') idx = info.cameraIndex;
  const activeCam = idx >= 0 ? cameras[idx] : null;
  const shortLabel = (activeCam && activeCam.shortLabel) || info.shortLabel || '';
  const meta = $('qrLensMeta');
  if (meta) {
    const lens = cameras.length
      ? ` · 렌즈 ${idx >= 0 ? idx + 1 : '-'}/${cameras.length}${shortLabel ? ` · ${shortLabel}` : ''}`
      : '';
    meta.textContent = `${APP_VERSION}${lens}`;
  }
  const sel = $('qrCamSelect');
  if (sel) {
    if (cameras.length >= 2) {
      sel.classList.remove('hidden');
      const sig = cameras.map((c) => `${c.deviceId}|${c.shortLabel}`).join('\n');
      if (sel.dataset.sig !== sig) {
        sel.innerHTML = cameras.map((c, i) => `<option value="${esc(c.deviceId)}">렌즈 ${i + 1} · ${esc(c.shortLabel || c.label || `카메라 ${i + 1}`)}</option>`).join('');
        sel.dataset.sig = sig;
        sel.selectedIndex = -1; // v27: 새 목록에서 장치가 정해지기 전까지 렌즈 1 로 단정하지 않는다
      }
      if (desiredId && idx >= 0) {
        if (sel.value !== desiredId) sel.value = desiredId;
        if (sel.selectedIndex !== idx) sel.selectedIndex = idx;
      } else if (desiredId) {
        // desiredId 가 목록에 없으면(장치 ID 불일치) 임의로 렌즈 1 을 고른 것처럼 보이지 않게 선택을 비운다
        if (sel.selectedIndex >= 0) sel.selectedIndex = -1;
      } else if (sel.selectedIndex < 0) {
        sel.selectedIndex = 0;
      }
    } else {
      sel.classList.add('hidden');
      sel.innerHTML = '';
      delete sel.dataset.sig;
    }
  }
}

/** [렌즈 전환] — 지금 렌즈의 다음 videoinput 카메라로 넘어가 스캐너를 다시 시작한다 (성공한 렌즈는 localStorage 저장).
 *  v27: 수동 선택이므로 그 렌즈만 시도하고 실패 시 다른 렌즈로 자동 점프하지 않는다. */
async function switchQrLens_(session = qrSession) {
  if (!session || session.processed) return;
  if (session.switching) return;
  const scanner = session.scanner;
  const cameras = (scanner && typeof scanner.getCameras === 'function' && scanner.getCameras().length
    ? scanner.getCameras()
    : (session.cameraInfo?.cameras || []));
  const curId = (scanner && scanner.activeDeviceId) || session.cameraInfo?.deviceId || '';
  const curIdx = cameras.findIndex((c) => c.deviceId === curId);
  const next = cameras.length ? cameras[(curIdx + 1) % cameras.length] : null;
  const nextId = next ? next.deviceId : '';
  if (!scanner || !scanner.isRunning) {
    startQrCamera_(session, nextId ? { pinDeviceId: nextId } : {});
    return;
  }
  session.switching = true;
  session.pendingDeviceId = nextId;
  if (nextId) {
    renderQrLensUi_(session, { ...(session.cameraInfo || {}), cameras, pendingDeviceId: nextId, deviceId: nextId });
  }
  const box0 = $('qrCamError');
  if (box0 && box0.dataset.camDiag === '1') { box0.classList.add('hidden'); box0.textContent = ''; delete box0.dataset.camDiag; }
  const btn = $('btnQrSwitchLens');
  if (btn) btn.disabled = true;
  const st = $('qrScanStatus');
  if (st && session.collector.totalPages === 0) st.textContent = '다른 렌즈로 전환 중…';
  try {
    const info = await scanner.switchCamera();
    if (qrSession !== session) return;
    session.pendingDeviceId = '';
    if (info) {
      renderQrLensUi_(session, { ...info, cameras: info.cameras || session.cameraInfo?.cameras || [], pendingDeviceId: '' });
      const box = $('qrCamError');
      if (box && box.dataset.camDiag === '1') { box.classList.add('hidden'); box.textContent = ''; delete box.dataset.camDiag; }
      if (session.collector.totalPages === 0) {
        const st2 = $('qrScanStatus');
        if (st2) st2.textContent = 'iDrive 화면의 주행요약 QR을 비춰 주세요';
      }
    }
  } catch (err) {
    if (qrSession !== session) return;
    session.pendingDeviceId = '';
    setQrCamButtons_(false);
    const attemptedId = (err && err.deviceId) || nextId || curId;
    const camsNow = (scanner.getCameras ? scanner.getCameras() : null) || cameras;
    if (attemptedId) {
      renderQrLensUi_(session, { ...(session.cameraInfo || {}), cameras: camsNow, deviceId: attemptedId, pendingDeviceId: '' });
    }
    const box = $('qrCamError');
    if (box) { box.dataset.camDiag = '1'; box.textContent = qrCamErrorMessage_(err); box.classList.remove('hidden'); }
    const st2 = $('qrScanStatus');
    if (st2 && session.collector.totalPages === 0) st2.textContent = '렌즈 전환 실패 · 다른 렌즈를 선택하거나 사진첩에서 불러오기';
  } finally {
    session.switching = false;
    const b = $('btnQrSwitchLens');
    if (b) b.disabled = false;
  }
}

/** <select id="qrCamSelect"> — 사용자가 고른 렌즈로 바로 전환한다.
 *  v27: 그 렌즈만 시도(자동 우회 없음)하고, 스캐너가 꺼져 있으면 같은 렌즈로 다시 시작한다. */
async function selectQrLens_(session, deviceId) {
  if (!session || session.processed || !deviceId) return;
  if (session.switching) return;
  const scanner = session.scanner;
  if (!scanner || !scanner.isRunning) {
    startQrCamera_(session, { pinDeviceId: deviceId });
    return;
  }
  session.switching = true;
  session.pendingDeviceId = deviceId;
  const cameras = (scanner.getCameras ? scanner.getCameras() : null) || session.cameraInfo?.cameras || [];
  renderQrLensUi_(session, { ...(session.cameraInfo || {}), cameras, pendingDeviceId: deviceId, deviceId });
  const box0 = $('qrCamError');
  if (box0 && box0.dataset.camDiag === '1') { box0.classList.add('hidden'); box0.textContent = ''; delete box0.dataset.camDiag; }
  const btn = $('btnQrSwitchLens');
  if (btn) btn.disabled = true;
  const st = $('qrScanStatus');
  if (st && session.collector.totalPages === 0) st.textContent = '선택한 렌즈로 전환 중…';
  try {
    const info = await scanner.selectCamera(deviceId);
    if (qrSession !== session) return;
    session.pendingDeviceId = '';
    if (info) renderQrLensUi_(session, { ...info, cameras: info.cameras || session.cameraInfo?.cameras || [], pendingDeviceId: '' });
    const box = $('qrCamError');
    if (box && box.dataset.camDiag === '1') { box.classList.add('hidden'); box.textContent = ''; delete box.dataset.camDiag; }
    if (session.collector.totalPages === 0) {
      const st2 = $('qrScanStatus');
      if (st2) st2.textContent = 'iDrive 화면의 주행요약 QR을 비춰 주세요';
    }
  } catch (err) {
    if (qrSession !== session) return;
    session.pendingDeviceId = '';
    setQrCamButtons_(false);
    const attemptedId = (err && err.deviceId) || deviceId;
    const camsNow = (scanner.getCameras ? scanner.getCameras() : null) || cameras;
    renderQrLensUi_(session, { ...(session.cameraInfo || {}), cameras: camsNow, deviceId: attemptedId, pendingDeviceId: '' });
    const box = $('qrCamError');
    if (box) { box.dataset.camDiag = '1'; box.textContent = qrCamErrorMessage_(err); box.classList.remove('hidden'); }
    const st2 = $('qrScanStatus');
    if (st2 && session.collector.totalPages === 0) st2.textContent = '카메라가 중단되었습니다 — 렌즈를 바꾸거나 사진첩에서 불러오세요.';
  } finally {
    session.switching = false;
    const b = $('btnQrSwitchLens');
    if (b) b.disabled = false;
  }
}

/** 사진첩에서 고른 QR 이미지 파일들을 카메라 감지와 같은 수집기(collector)로 수신한다. */
async function processQrGalleryFiles_(files) {
  const list = Array.from(files || []);
  if (!list.length) return;
  let session = qrSession;
  if (!session || session.processed) {
    openQrScanModal({ autoStartCamera: false });
    session = qrSession;
  }
  if (!session) return;
  stopQrCamera_(session); // 사진 해독 동안 카메라는 꺼 둔다
  const errEl = $('qrCamError');
  const st = $('qrScanStatus');
  if (errEl) errEl.classList.add('hidden');
  if (st) st.textContent = list.length > 1 ? `사진 ${list.length}장에서 QR 확인 중…` : '사진에서 QR 확인 중…';

  let decoded = 0;
  let missed = 0;
  let openFailed = 0;
  for (const file of list) {
    if (qrSession !== session || session.processed) break;
    try {
      const hit = await decodeQrFromImageFile(file);
      if (!hit || !hit.text) { missed++; continue; }
      decoded++;
      handleQrDetectedText_(hit.text); // 카메라 감지와 같은 F11QR v1/v2 검증 + 다중 페이지 수집 경로
    } catch {
      openFailed++;
    }
  }
  if (qrSession !== session || session.processed) return; // 전체 페이지 수신 완료 → finishQrScan_ 이 이미 종료 처리

  const snap = session.collector.snapshot();
  if (decoded === 0) {
    if (errEl) {
      errEl.textContent = openFailed > 0 && missed === 0
        ? '사진을 열 수 없습니다. 다른 형식(JPG·PNG)의 사진을 선택하세요.'
        : '사진에서 QR을 찾지 못했습니다. QR이 화면에 크게·선명하게 보이는 사진을 선택하세요.';
      errEl.classList.remove('hidden');
    }
    if (st && snap.totalPages === 0) st.textContent = '사진에서 QR을 찾지 못했습니다 · 다른 사진을 선택하거나 카메라를 켜세요';
    return;
  }
  renderQrScanSnapshot_(snap);
  if (st && snap.totalTrips === 0) st.textContent = 'QR은 읽었지만 F11QR v1/v2 주행요약이 아닙니다';
}

async function onQrGalleryFileChange_(e) {
  const input = e && e.target;
  const files = Array.from((input && input.files) || []);
  if (input) input.value = ''; // 같은 사진을 다시 골라도 change 가 오도록 초기화
  if (!files.length) return;
  try { await processQrGalleryFiles_(files); }
  catch (err) {
    const box = $('qrCamError');
    if (box) { box.textContent = `사진 해독 실패: ${(err && err.message) || err}`; box.classList.remove('hidden'); }
  }
}

function renderAll() {
  recomputeDerived();
  renderHeader();
  renderTabFuel();
  renderTabHome();
  renderTabCycles();
  renderTabObd();
}

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });
  document.querySelectorAll('.nav-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  window.scrollTo({ top: 0, behavior: 'instant' });
}

// --- Modals ---

/** v21: 신규 기록 모달의 주행거리 자동 프리필 값 — 현재 총 주행거리 또는 기록·OBD의 최신 양수 최대값 */
function resolveOdoPrefill_() {
  const cur = Math.round(toNumberOrNull(state.settings.currentOdometerKm) || 0);
  const detected = Math.round(toNumberOrNull(detectMaxOdometer(state.records, state.obdScans, cur)) || 0);
  const km = Math.max(cur, detected);
  return km > 0 ? km : null;
}

function openRecordModal(existing = null) {
  const isEdit = Boolean(existing);
  // v21: 신규 작성에만 최신 주행거리 자동 프리필. 기존 기록 수정 시에는 절대 덮어쓰지 않는다.
  const odoPrefill = isEdit ? null : resolveOdoPrefill_();
  const cats = collectCategories(DEFAULT_CATEGORIES, state.records);
  const rec = existing || {
    date: todayLocalStr(),
    category: state.activeTab === 'fuel' ? '주유' : '정비',
    part_code: '',
    title: '',
    amount: '',
    odometer_km: odoPrefill !== null ? odoPrefill : '',
    liters: '',
    unit_price: state.fuelMetrics?.summary?.latestPrice || '',
    after_pct: 100,
    is_full: true,
    vendor: '',
    memo: '',
    recall_id: ''
  };
  // v18: 새 주유 기록이면 직전 QR 주행요약의 잔량(fuel_l / fuel_pct)을 힌트로 제안한다 (사용자가 누를 때만 적용)
  const tripFuelHint = isEdit ? null : findLatestTripFuelHint(state.obdScans, state.qrTrips, state.settings.tankCapacityL);

  const catOptions = cats.map((c) => `<option value="${esc(c)}" ${c === rec.category ? 'selected' : ''}>${esc(c)}</option>`).join('');
  // 교환주기에 없는 기존 part_code(예: Muse 수집품 'TOLL')는 수정 저장 시 유실되지 않게 그대로 보존한다
  const cycleCodes = new Set(state.cycles.map((c) => c.part_code));
  const orphanPartOption = rec.part_code && !cycleCodes.has(rec.part_code)
    ? `<option value="${esc(rec.part_code)}" selected>${esc(rec.part_code)} (연결된 주기 없음)</option>`
    : '';
  const partOptions = ['<option value="">(연결 없음)</option>', orphanPartOption, ...state.cycles.map((c) =>
    `<option value="${esc(c.part_code)}" ${c.part_code === rec.part_code ? 'selected' : ''}>${esc(c.name)} (${esc(c.part_code)})</option>`
  )].join('');

  openModal(isEdit ? '기록 수정' : '새 기록 추가', `
    <form id="recForm">
      <div class="form-row">
        <div class="field">
          <label>날짜</label>
          <input type="date" id="fDate" value="${esc(rec.date)}" required>
        </div>
        <div class="field">
          <label>카테고리</label>
          <select id="fCategory">${catOptions}<option value="__custom__">+ 직접 입력</option></select>
        </div>
      </div>
      <div class="field hidden" id="fCustomCatWrap">
        <label>새 카테고리명</label>
        <input type="text" id="fCustomCat" placeholder="예: 튜닝, 액세서리">
      </div>
      <div class="field">
        <label>항목 / 제목</label>
        <input type="text" id="fTitle" value="${esc(rec.title)}" placeholder="예: 경유 주유, 엔진오일 교환" required>
      </div>
      <div class="form-row">
        <div class="field">
          <label>금액 (원 · 리콜/무상은 0 허용)</label>
          <input type="number" id="fAmount" min="0" step="1" value="${rec.amount === '' || rec.amount === null ? '' : esc(rec.amount)}" required>
        </div>
        <div class="field">
          <label for="fOdo">주행거리 (km · 모르면 비움)</label>
          <input type="number" id="fOdo" min="0" step="1" value="${rec.odometer_km ? esc(rec.odometer_km) : ''}" placeholder="비우면 누락 처리">
          <div id="fOdoAutoHint" class="field-auto-hint${odoPrefill !== null ? '' : ' hidden'}">최신 OBD/주행거리 자동 입력</div>
        </div>
      </div>

      <div id="fuelFieldsWrap" class="${rec.category === '주유' ? '' : 'hidden'}">
        <div class="form-row">
          <div class="field">
            <label>주유량 (L)</label>
            <input type="number" id="fLiters" min="0" step="0.01" value="${rec.liters ?? ''}">
          </div>
          <div class="field">
            <label>단가 (원/L)</label>
            <input type="number" id="fUnitPrice" min="0" step="1" value="${rec.unit_price ?? ''}">
          </div>
        </div>
        <div class="form-row">
          <div class="field">
            <label>주유 후 잔량 (%)</label>
            <input type="number" id="fAfterPct" min="0" max="100" step="1" value="${rec.after_pct ?? (rec.is_full ? 100 : '')}">
          </div>
          <div class="field" style="justify-content:flex-end">
            <label class="check-row" style="margin:0;height:44px">
              <input type="checkbox" id="fIsFull" ${rec.is_full ? 'checked' : ''}>
              <span>가득 채움</span>
            </label>
          </div>
        </div>
        <div id="fuelHintRow" class="fuel-hint hidden" role="status"></div>
        <div id="fuelPreviewBox" class="preview-box">
          잔량%를 직접 입력하거나 '가득 채움'을 체크.
        </div>
      </div>

      <div class="field">
        <label>교환주기 연결 (선택)</label>
        <select id="fPartCode">${partOptions}</select>
      </div>
      <div class="form-row">
        <div class="field">
          <label>업체 / 주유소</label>
          <input type="text" id="fVendor" value="${esc(rec.vendor || '')}">
        </div>
        <div class="field">
          <label>리콜 ID (선택)</label>
          <input type="text" id="fRecallId" value="${esc(rec.recall_id || '')}" placeholder="예: RC-01">
        </div>
      </div>
      <div class="field">
        <label>메모</label>
        <textarea id="fMemo">${esc(rec.memo || '')}</textarea>
      </div>
      <div class="btn-row">
        ${isEdit ? `<button type="button" id="btnDeleteRec" class="btn danger">삭제</button>` : ''}
        <button type="submit" class="btn primary">${isEdit ? '수정 저장' : '기록 저장'}</button>
      </div>
    </form>
  `);

  // v21: 자동 프리필 힌트 — 신규 작성에서 값이 프리필 값 그대로일 때만 조용히 표시(사용자가 고치거나 지우면 숨김)
  const updateOdoPrefillHint_ = () => {
    const hint = $('fOdoAutoHint');
    if (!hint) return;
    const odoInput = $('fOdo');
    const same = !isEdit && odoPrefill !== null && odoInput && String(odoInput.value).trim() === String(odoPrefill);
    hint.classList.toggle('hidden', !same);
  };
  if ($('fOdo')) $('fOdo').addEventListener('input', updateOdoPrefillHint_);
  updateOdoPrefillHint_();

  const updateFuelVisibility = () => {
    const isCustom = $('fCategory').value === '__custom__';
    $('fCustomCatWrap').classList.toggle('hidden', !isCustom);
    $('fuelFieldsWrap').classList.toggle('hidden', $('fCategory').value !== '주유');
    renderFuelHint();
  };

  // v18: 직전 주행요약 잔량 제안 — 값은 절대 자동으로 덮어쓰지 않고 [잔량 적용]을 누를 때만 반영한다
  const renderFuelHint = () => {
    const row = $('fuelHintRow');
    if (!row) return;
    if (!tripFuelHint || $('fCategory').value !== '주유') {
      row.classList.add('hidden');
      return;
    }
    const parts = [];
    if (tripFuelHint.fuelL !== null) parts.push(`${tripFuelHint.fuelL}L`);
    if (tripFuelHint.pct !== null) parts.push(`${tripFuelHint.pct}%`);
    row.innerHTML = `
      <div class="fuel-hint-main">
        <div class="fuel-hint-top">
          <span class="fuel-hint-label">직전 주행요약 잔량</span>
          <span class="fuel-hint-stamp num">${esc(tripFuelHint.dateLabel)}</span>
        </div>
        <div class="fuel-hint-value num">${esc(parts.join(' · ') || '-')}${tripFuelHint.litersToFull !== null ? `<span class="fuel-hint-tofull"> · 가득까지 약 ${tripFuelHint.litersToFull}L</span>` : ''}</div>
      </div>
      ${tripFuelHint.pct !== null ? '<button type="button" class="pill-btn" id="btnApplyFuelHint">잔량 적용</button>' : ''}
    `;
    row.classList.remove('hidden');
    const applyBtn = $('btnApplyFuelHint');
    if (applyBtn) {
      applyBtn.addEventListener('click', () => {
        const applyPct = Math.max(0, Math.min(100, Math.round(tripFuelHint.pct)));
        $('fAfterPct').value = String(applyPct);
        $('fIsFull').checked = applyPct >= 98;
        applyBtn.textContent = '적용됨';
        applyBtn.disabled = true;
        updateAutoCalc('hint');
      });
    }
  };

  const updateAutoCalc = (changed) => {
    const liters = toNumberOrNull($('fLiters').value);
    const unit = toNumberOrNull($('fUnitPrice').value);
    const amt = toNumberOrNull($('fAmount').value);
    if (changed === 'unit' || changed === 'liters') {
      if (liters && unit) $('fAmount').value = String(Math.round(liters * unit));
    } else if (changed === 'amount') {
      if (amt && unit && !liters) $('fLiters').value = (amt / unit).toFixed(2);
      else if (amt && liters && !unit) $('fUnitPrice').value = String(Math.round(amt / liters));
    }
    if ($('fCategory').value === '주유') {
      const prev = previewFuelEntry({
        id: existing?.id,
        date: $('fDate').value,
        odometer_km: toNumberOrNull($('fOdo').value),
        liters: toNumberOrNull($('fLiters').value),
        after_pct: toNumberOrNull($('fAfterPct').value),
        is_full: $('fIsFull').checked
      }, state.records, state.settings.tankCapacityL);
      if (prev && prev.kmPerL !== null) {
        $('fuelPreviewBox').innerHTML = `예상 연비: <strong>${prev.kmPerL.toFixed(2)} km/L</strong> (${prev.deltaKm} km / 보정 ${prev.consumedL} L · ${prev.isEstimated ? '주유량 보정' : '가득 주유 기준'})`;
      } else if (prev?.chainBreak) {
        $('fuelPreviewBox').innerHTML = `연비 계산 보류: <strong>${esc(prev.breakReason)}</strong>`;
      } else {
        $('fuelPreviewBox').textContent = '이전 주유 기준점이 있으면 보정연비를 미리 계산합니다.';
      }
    }
  };

  $('fCategory').addEventListener('change', () => {
    updateFuelVisibility();
    if ($('fCategory').value === '주유' && !$('fTitle').value) $('fTitle').value = '경유 주유';
    updateAutoCalc('cat');
  });
  $('fIsFull').addEventListener('change', () => {
    if ($('fIsFull').checked) $('fAfterPct').value = '100';
    updateAutoCalc('full');
  });
  ['fLiters', 'fUnitPrice', 'fAmount', 'fOdo', 'fAfterPct', 'fDate'].forEach((id) => {
    $(id).addEventListener('input', () => updateAutoCalc(id === 'fAmount' ? 'amount' : (id === 'fLiters' ? 'liters' : 'unit')));
  });
  updateAutoCalc('init');
  renderFuelHint();

  if (isEdit) {
    $('btnDeleteRec').addEventListener('click', async () => {
      if (!confirm('이 기록을 삭제(숨김)할까요?')) return;
      const now = new Date().toISOString();
      existing.deleted_at = now;
      existing.updated_at = now;
      await saveSnapshotPart('records', state.records);
      await enqueueTracked_('delete_record', { id: existing.id, deleted_at: now }, generateUuid(), onSyncProgress);
      state.pendingCount = (await listOutbox()).length;
      closeModal();
      renderAll();
      showToast('기록이 삭제되었습니다.');
    });
  }

  $('recForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const cat = $('fCategory').value === '__custom__'
      ? ($('fCustomCat').value.trim() || '기타')
      : $('fCategory').value;
    const odoVal = toNumberOrNull($('fOdo').value);
    const now = new Date().toISOString();
    const txId = existing?.tx_id || generateUuid();
    const payload = {
      id: existing?.id || `rec_${Date.now()}`,
      tx_id: txId,
      date: $('fDate').value,
      category: cat,
      part_code: $('fPartCode').value,
      title: $('fTitle').value.trim() || cat,
      amount: Math.max(0, toNumberOrNull($('fAmount').value) || 0),
      odometer_km: odoVal !== null && odoVal > 0 ? Math.round(odoVal) : null,
      liters: cat === '주유' ? toNumberOrNull($('fLiters').value) : null,
      unit_price: cat === '주유' ? toNumberOrNull($('fUnitPrice').value) : null,
      after_pct: cat === '주유' ? toNumberOrNull($('fAfterPct').value) : null,
      is_full: cat === '주유' ? $('fIsFull').checked : false,
      vendor: $('fVendor').value.trim(),
      place: existing?.place || '', // 통행료 출구 등 시트 부가 필드 보존 (GAS 기록 열에는 없음)
      memo: $('fMemo').value.trim(),
      source: existing?.source || 'pwa',
      recall_id: $('fRecallId').value.trim(),
      created_at: existing?.created_at || now,
      updated_at: now,
      deleted_at: ''
    };

    if (isEdit) {
      const idx = state.records.findIndex((r) => r.id === existing.id);
      if (idx >= 0) state.records[idx] = payload;
    } else {
      state.records.push(payload);
    }

    if (payload.odometer_km && payload.odometer_km > state.settings.currentOdometerKm) {
      state.settings.currentOdometerKm = payload.odometer_km;
      state.settings.odoUpdatedAt = payload.date || todayLocalStr();
      await setSetting(STORAGE_KEYS.CURRENT_ODO_KM, payload.odometer_km);
      await setSetting(STORAGE_KEYS.ODO_UPDATED_AT, state.settings.odoUpdatedAt);
    }

    await saveSnapshotPart('records', state.records);
    const syncRes = await enqueueTracked_(
      isEdit ? 'update_record' : 'append_record',
      payload,
      txId,
      onSyncProgress
    );
    state.pendingCount = syncRes.remaining ?? (await listOutbox()).length;
    closeModal();
    renderAll();
    showToast(syncRes.synced ? '시트에 저장 완료' : (isGasConfigured(state.settings) ? '로컬 저장됨 (온라인 복귀 시 자동 동기화)' : '로컬 저장 완료'));
  });
}

// v25 잔여 P1(닷 검수): IndexedDB 를 쓸 수 없는(비내구성) 환경에서 완료 체크 저장을 거절할 때의 모달·토스트 안내 문구
const CHECK_STORAGE_UNAVAILABLE_MSG_ = '이 브라우저에서는 안전한 오프라인 저장소를 사용할 수 없어 저장하지 않았어요. 브라우저 저장공간/시크릿 모드를 확인해 주세요.';

function openCheckModal(cycleItem) {
  openModal(`완료 체크 · ${cycleItem.name}`, `
    <form id="checkForm">
      <div class="field-hint" style="margin-bottom:10px">
        체크하면 <strong>기록</strong> 탭에 추가되고 <strong>${esc(cycleItem.part_code)}</strong> 다음 주기가 자동 재계산됩니다.
      </div>
      <div class="form-row">
        <div class="field">
          <label>완료일</label>
          <input type="date" id="cDate" value="${todayLocalStr()}" required>
        </div>
        <div class="field">
          <label>완료 시 주행거리 (km)</label>
          <input type="number" id="cKm" min="0" value="${esc(state.settings.currentOdometerKm || '')}">
        </div>
      </div>
      <div class="form-row">
        <div class="field">
          <label>비용 (원)</label>
          <input type="number" id="cAmount" min="0" value="0" required>
        </div>
        <div class="field">
          <label>업체</label>
          <input type="text" id="cVendor" placeholder="예: BMW 서비스/카센터">
        </div>
      </div>
      <div class="field">
        <label>메모</label>
        <input type="text" id="cMemo" placeholder="오일 브랜드, 부품명 등">
      </div>
      <div id="checkFormError" class="form-error" role="alert" hidden></div>
      <button type="submit" class="btn emerald full">기록 저장 + 다음 주기 재계산</button>
    </form>
  `);

  const modalInstanceId = activeModalInstanceId; // v26: 이 모달 인스턴스 — 늦게 끝난 커밋이 다른 모달을 닫지 않게
  const checkForm = $('checkForm');
  const checkFormBtn = checkForm.querySelector('button[type="submit"]');
  const checkFormErr = $('checkFormError');
  checkForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    // v26: 전역 part_code 잠금 — 모달을 닫았다가 같은 카드를 다시 열어도 커밋이 끝나기 전에는 중복 제출을 막는다
    if (inFlightCheckCodes.has(cycleItem.part_code)) {
      showToast('이미 저장 중이에요…');
      return;
    }
    // v25: 제출 즉시 잠금 — 응답 대기 중 더블탭·재제출로 서로 다른 tx_id 가 2건 생기는 것 방지
    if (checkForm.dataset.submitting === '1') return;
    checkForm.dataset.submitting = '1';
    inFlightCheckCodes.add(cycleItem.part_code);
    const resetSubmitBtn = () => {
      delete checkForm.dataset.submitting;
      if (checkFormBtn) {
        checkFormBtn.disabled = false;
        checkFormBtn.textContent = '기록 저장 + 다음 주기 재계산';
      }
    };
    if (checkFormBtn) {
      checkFormBtn.disabled = true;
      checkFormBtn.textContent = '저장 중…'; // 탭 즉시(0ms) 시각 피드백
    }
    // 이전 시도의 실패 안내는 새 시도에서 지운다
    if (checkFormErr) {
      checkFormErr.hidden = true;
      checkFormErr.textContent = '';
    }
    const now = new Date().toISOString();
    const txId = generateUuid();
    const km = toNumberOrNull($('cKm').value);
    const date = $('cDate').value;
    const rec = {
      id: `rec_${Date.now()}`,
      tx_id: txId,
      date,
      category: cycleItem.category || '정비',
      part_code: cycleItem.part_code,
      title: cycleItem.name,
      amount: Math.max(0, toNumberOrNull($('cAmount').value) || 0),
      odometer_km: km !== null && km > 0 ? Math.round(km) : null,
      liters: null,
      unit_price: null,
      after_pct: null,
      is_full: false,
      vendor: $('cVendor').value.trim(),
      memo: $('cMemo').value.trim(),
      source: 'pwa',
      recall_id: '',
      created_at: now,
      updated_at: now,
      deleted_at: ''
    };

    const cyc = state.cycles.find((c) => c.part_code === cycleItem.part_code);
    const prevOdoKm = toNumberOrNull(state.settings.currentOdometerKm) || 0;
    const odoMoved = Boolean(rec.odometer_km && rec.odometer_km > prevOdoKm);

    // v25 P1: 기록·주기·ODO·아웃박스를 단일 IndexedDB 트랜잭션으로 원자 커밋한다.
    //   - enqueue 직전 종료·트랜잭션 abort 시 부분 저장이 디스크에 남지 않는다(전체 롤백).
    //   - 메모리 상태는 커밋(oncomplete) 성공 뒤에만 반영한다 → 실패 시 되돌릴 것이 없고,
    //     동시에 저장된 다른 갱신(더 큰 ODO·주기)을 되돌려 덮어쓰지 않는다.
    const outboxItem = {
      tx_id: txId,
      action: 'check_maintenance',
      payload: {
        record: rec,
        part_code: cycleItem.part_code,
        last_date: date,
        last_km: rec.odometer_km,
        tx_id: txId
      },
      status: 'pending',
      created_at: now,
      retries: 0,
      last_error: ''
    };

    // v26: 전역 part_code 잠금은 이 제출 시도 전체(성공·실패·조기 반환 모두)가 끝난 뒤 finally 에서만 해제한다
    let committed = null;
    try {
      try {
        // 저장본 cycles 에 이 주기가 없을 때만 끼워 넣을 메모리 쪽 주기(직전 pull 이 빈 cycles 로 저장본을 덮은 경우 보존)
        const cycleFallback = cyc
          ? { ...cyc, last_date: date, ...(rec.odometer_km ? { last_km: rec.odometer_km } : {}), updated_at: now }
          : null;
        committed = await commitMaintenanceCheck({
          record: rec,
          cycle: {
            part_code: cycleItem.part_code,
            last_date: date,
            last_km: rec.odometer_km,
            updated_at: now
          },
          cycleFallback,
          odo: odoMoved ? { km: rec.odometer_km, at: date || todayLocalStr() } : null,
          outboxItem
        });
      } catch (err) {
        // 트랜잭션 abort/예외 → IndexedDB 가 전체를 롤백한다(부분 저장 0건). 메모리 상태도 아직 바꾸지 않았다.
        resetSubmitBtn();
        if (err && err.code === 'STORAGE_UNAVAILABLE') {
          // v25 잔여 P1(닷 검수): IndexedDB 미지원/열기 실패(비내구성) → 영속 저장을 거절하고 모달·입력 폼을 유지한 채 안내한다.
          //   비내구성 저장은 새 실행 시 사라지므로 여기서는 성공 안내 문구를 절대 표시하지 않는다.
          const msg = CHECK_STORAGE_UNAVAILABLE_MSG_;
          if (checkFormErr) {
            checkFormErr.textContent = msg;
            checkFormErr.hidden = false;
          }
          showToast(msg, 4200);
          return;
        }
        showToast('저장 실패 — 다시 시도해 주세요');
        return;
      }

      // --- 커밋 성공(oncomplete) 뒤: 커밋된 결과만 메모리 상태에 반영(다른 동시 갱신 보존) ---
      if (!state.records.some((r) => String(r.tx_id || '') === txId || String(r.id || '') === String(rec.id))) {
        state.records.push(rec);
      }
      if (cyc && committed.cycle) {
        cyc.last_date = committed.cycle.last_date;
        if (committed.cycle.last_km !== undefined) cyc.last_km = committed.cycle.last_km;
        cyc.updated_at = committed.cycle.updated_at;
      }
      if (committed.odo && committed.odo.km > (toNumberOrNull(state.settings.currentOdometerKm) || 0)) {
        state.settings.currentOdometerKm = committed.odo.km;
        state.settings.odoUpdatedAt = committed.odo.at || '';
      }

      // v26: 모달 닫기·렌더·토스트를 먼저 즉시 실행 — 아웃박스 건수(listOutbox)를 기다리느라 모달 닫기가 늦어지지 않는다.
      //   늦게 끝난 커밋이 그 사이 새로 열린 다른 모달을 닫지 않도록, 이 커밋을 시작한 모달 인스턴스가 아직 열려 있을 때만 닫는다.
      if (isModalOpen_() && activeModalInstanceId === modalInstanceId) closeModal();
      renderAll();
      updateSyncPill();
      // v25: 즉시 반영된 것은 로컬 저장분임을 정직하게 안내하고, 시트 반영은 백그라운드 완료 후 따로 알린다
      const willSync = isGasConfigured(state.settings) && isOnline_();
      showToast(willSync
        ? `${cycleItem.name} 완료 · 로컬 저장됨 · 시트 동기화 중`
        : `${cycleItem.name} 완료 · 로컬 저장됨`);
      // v26: 아웃박스 대기 건수 갱신은 비동기로 분리(모달 닫힘·렌더·토스트를 막지 않는다)
      listOutbox().then((box) => {
        state.pendingCount = Array.isArray(box) ? box.length : 0;
        updateSyncPill();
      }).catch(() => {});
      if (willSync) syncAfterSaveInBackground_(`${cycleItem.name} 완료 · 시트 반영 완료`);
    } finally {
      // v26: 커밋 시도가 끝났으니(성공·실패 무관) 전역 part_code 잠금 해제
      inFlightCheckCodes.delete(cycleItem.part_code);
    }
  });
}

function openCycleModal(existing = null) {
  const isEdit = Boolean(existing);
  const c = existing || {
    part_code: '',
    name: '',
    category: '정비',
    rule_type: RULE_TYPES.RELATIVE,
    interval_km: 10000,
    interval_months: 12,
    fixed_mmdd: '',
    window_start_mmdd: '',
    window_end_mmdd: '',
    base_year: '',
    last_date: todayLocalStr(),
    last_km: state.settings.currentOdometerKm,
    note: ''
  };

  // v26: 기본 목록에 없는 기존 카테고리(예: '행정')도 선택값을 잃지 않게 옵션에 보존한다
  const cycleCategory = String(c.category || '').trim();
  const cycleCats = (cycleCategory && !DEFAULT_CATEGORIES.includes(cycleCategory))
    ? [...DEFAULT_CATEGORIES, cycleCategory]
    : DEFAULT_CATEGORIES;

  openModal(isEdit ? '교환주기 수정' : '교환주기 추가', `
    <form id="cycleForm">
      <div class="form-row">
        <div class="field">
          <label>부품 코드 (고유 키)</label>
          <input type="text" id="cyCode" value="${esc(c.part_code)}" ${isEdit ? 'readonly' : ''} placeholder="예: ENG_OIL" required>
        </div>
        <div class="field">
          <label>규칙 유형</label>
          <select id="cyRule">
            <option value="RELATIVE" ${c.rule_type === 'RELATIVE' ? 'selected' : ''}>주행거리·기간</option>
            <option value="FIXED_ANNUAL" ${c.rule_type === 'FIXED_ANNUAL' ? 'selected' : ''}>매년 고정일</option>
            <option value="WINDOW_BIENNIAL" ${c.rule_type === 'WINDOW_BIENNIAL' ? 'selected' : ''}>2년 유효기간 창</option>
            <option value="NONE" ${c.rule_type === 'NONE' ? 'selected' : ''}>주기없음</option>
          </select>
        </div>
      </div>
      <div class="field">
        <label>항목명</label>
        <input type="text" id="cyName" value="${esc(c.name)}" required>
      </div>
      <div class="form-row">
        <div class="field">
          <label>카테고리</label>
          <select id="cyCat">${cycleCats.map((cat) => `<option value="${esc(cat)}" ${cat === c.category ? 'selected' : ''}>${esc(cat)}</option>`).join('')}</select>
        </div>
        <div class="field">
          <label>고정일 (MM-DD)</label>
          <input type="text" id="cyFixed" value="${esc(c.fixed_mmdd || '')}" placeholder="01-31">
        </div>
      </div>
      <div class="form-row">
        <div class="field">
          <label>거리 주기 (km)</label>
          <input type="number" id="cyKmInt" value="${esc(c.interval_km ?? '')}">
        </div>
        <div class="field">
          <label>기간 주기 (개월)</label>
          <input type="number" id="cyMoInt" value="${esc(c.interval_months ?? '')}">
        </div>
      </div>
      <div class="form-row">
        <div class="field">
          <label>유효기간 시작 (MM-DD)</label>
          <input type="text" id="cyWinS" value="${esc(c.window_start_mmdd || '')}" placeholder="06-01">
        </div>
        <div class="field">
          <label>유효기간 종료 (MM-DD)</label>
          <input type="text" id="cyWinE" value="${esc(c.window_end_mmdd || '')}" placeholder="10-31">
        </div>
      </div>
      <div class="form-row">
        <div class="field">
          <label>최근 교환/납부일</label>
          <input type="date" id="cyLastDate" value="${esc(c.last_date || '')}">
        </div>
        <div class="field">
          <label>최근 주행거리 (km)</label>
          <input type="number" id="cyLastKm" value="${esc(c.last_km ?? '')}">
        </div>
      </div>
      <div class="field">
        <label>메모</label>
        <input type="text" id="cyNote" value="${esc(c.note || '')}">
      </div>
      <button type="submit" class="btn primary full">저장</button>
    </form>
  `);

  $('cycleForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const now = new Date().toISOString();
    const obj = {
      part_code: $('cyCode').value.trim().toUpperCase(),
      name: $('cyName').value.trim(),
      category: $('cyCat').value,
      rule_type: $('cyRule').value,
      interval_km: toNumberOrNull($('cyKmInt').value) ?? '',
      interval_months: toNumberOrNull($('cyMoInt').value) ?? '',
      fixed_mmdd: $('cyFixed').value.trim(),
      window_start_mmdd: $('cyWinS').value.trim(),
      window_end_mmdd: $('cyWinE').value.trim(),
      base_year: c.base_year || '',
      last_date: $('cyLastDate').value,
      last_km: toNumberOrNull($('cyLastKm').value) ?? '',
      note: $('cyNote').value.trim(),
      updated_at: now
    };
    const idx = state.cycles.findIndex((x) => x.part_code === obj.part_code);
    if (idx >= 0) state.cycles[idx] = obj;
    else state.cycles.push(obj);
    await saveSnapshotPart('cycles', state.cycles);
    await enqueueTracked_('upsert_cycle', obj, generateUuid(), onSyncProgress);
    state.pendingCount = (await listOutbox()).length;
    closeModal();
    renderAll();
    showToast('교환주기가 저장되었습니다.');
  });
}

function openRecallModal(existing = null) {
  const isEdit = Boolean(existing);
  const rc = existing || {
    recall_id: `RC-${String(state.recalls.length + 1).padStart(2, '0')}`,
    title: '',
    campaign_no: '',
    issued_date: '',
    status: '미완료',
    completed_date: '',
    completed_km: '',
    memo: ''
  };
  openModal(isEdit ? `리콜 수정 · ${rc.recall_id}` : '리콜 추가', `
    <form id="recallForm">
      <div class="form-row">
        <div class="field">
          <label>리콜 ID</label>
          <input type="text" id="rcId" value="${esc(rc.recall_id)}" ${isEdit ? 'readonly' : ''} required>
        </div>
        <div class="field">
          <label>상태</label>
          <select id="rcStatus">${RECALL_STATUSES.map((s) => `<option value="${s}" ${s === rc.status ? 'selected' : ''}>${s}</option>`).join('')}</select>
        </div>
      </div>
      <div class="field">
        <label>리콜명</label>
        <input type="text" id="rcTitle" value="${esc(rc.title)}" required>
      </div>
      <div class="form-row">
        <div class="field">
          <label>캠페인 번호</label>
          <input type="text" id="rcCamp" value="${esc(rc.campaign_no || '')}">
        </div>
        <div class="field">
          <label>완료일</label>
          <input type="date" id="rcDoneDate" value="${esc(rc.completed_date || '')}">
        </div>
      </div>
      <div class="field">
        <label>메모</label>
        <input type="text" id="rcMemo" value="${esc(rc.memo || '')}">
      </div>
      <button type="submit" class="btn primary full">저장</button>
    </form>
  `);

  $('recallForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const now = new Date().toISOString();
    const obj = {
      recall_id: $('rcId').value.trim(),
      title: $('rcTitle').value.trim(),
      campaign_no: $('rcCamp').value.trim(),
      issued_date: rc.issued_date || '',
      status: $('rcStatus').value,
      completed_date: $('rcDoneDate').value,
      completed_km: rc.completed_km || '',
      memo: $('rcMemo').value.trim(),
      updated_at: now
    };
    const idx = state.recalls.findIndex((r) => r.recall_id === obj.recall_id);
    if (idx >= 0) state.recalls[idx] = obj;
    else state.recalls.push(obj);
    await saveSnapshotPart('recalls', state.recalls);
    await enqueueTracked_('update_recall', obj, generateUuid(), onSyncProgress);
    state.pendingCount = (await listOutbox()).length;
    closeModal();
    renderAll();
    showToast('리콜 정보가 저장되었습니다.');
  });
}

async function completeRecall(rc) {
  const today = todayLocalStr();
  const now = new Date().toISOString();
  rc.status = '완료';
  rc.completed_date = today;
  rc.completed_km = state.settings.currentOdometerKm;
  rc.updated_at = now;

  const txId = generateUuid();
  const rec = {
    id: `rec_${Date.now()}`,
    tx_id: txId,
    date: today,
    category: '정비',
    part_code: '',
    title: `[리콜 완료] ${rc.title}`,
    amount: 0,
    odometer_km: state.settings.currentOdometerKm,
    liters: null,
    unit_price: null,
    after_pct: null,
    is_full: false,
    vendor: 'BMW 서비스센터',
    memo: rc.campaign_no || '',
    source: 'pwa',
    recall_id: rc.recall_id,
    created_at: now,
    updated_at: now,
    deleted_at: ''
  };
  state.records.push(rec);
  await saveSnapshotPart('recalls', state.recalls);
  await saveSnapshotPart('records', state.records);
  await enqueueTracked_('update_recall', rc, generateUuid(), onSyncProgress);
  await enqueueTracked_('append_record', rec, txId, onSyncProgress);
  state.pendingCount = (await listOutbox()).length;
  renderAll();
  showToast('리콜 완료 (0원 기록 추가)');
}

function openEditOdoModal() {
  const cur = Math.round(toNumberOrNull(state.settings.currentOdometerKm) || 0);
  const latestObd = getLatestObdOdometer_();
  openModal('현재 주행거리 수정', `
    <form id="odoForm" novalidate>
      <div class="field">
        <label>누적 주행거리 (km)</label>
        <div class="field-hint">기존 주행거리 <strong class="ghost-val">${formatNumber(cur)} km</strong></div>
        <input type="number" id="odoInput" class="odo-input" min="1" step="1" inputmode="numeric" placeholder="${formatNumber(cur)}" autocomplete="off" required>
        ${latestObd ? `<div class="field-hint">OBD 최신값 ${formatNumber(latestObd.km)} km (${esc(latestObd.date)})</div>` : ''}
        <div id="odoWarn" class="warn-line hidden"></div>
      </div>
      ${latestObd ? `<button type="button" id="btnUseObdOdo" class="btn full" style="margin-bottom:8px">OBD 최신값 불러오기 (${formatNumber(latestObd.km)} km)</button>` : ''}
      <button type="submit" class="btn primary full">적용</button>
    </form>
  `);
  const input = $('odoInput');
  const warn = $('odoWarn');
  const validate = () => {
    const val = toNumberOrNull(input.value);
    if (val !== null && val > 0 && val < cur) {
      warn.textContent = `이전 주행거리(${formatNumber(cur)} km)보다 짧습니다. 다시 확인해 주세요.`;
      warn.classList.remove('hidden');
      input.classList.add('input-warn');
      return false;
    }
    warn.classList.add('hidden');
    warn.textContent = '';
    input.classList.remove('input-warn');
    return true;
  };
  input.addEventListener('input', validate);
  if ($('btnUseObdOdo')) {
    $('btnUseObdOdo').addEventListener('click', () => {
      input.value = latestObd.km;
      validate();
      input.focus();
    });
  }
  $('odoForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!validate()) return;
    const val = toNumberOrNull(input.value);
    if (!val || val <= 0) return;
    state.settings.currentOdometerKm = Math.round(val);
    state.settings.odoUpdatedAt = todayLocalStr();
    await setSetting(STORAGE_KEYS.CURRENT_ODO_KM, state.settings.currentOdometerKm);
    await setSetting(STORAGE_KEYS.ODO_UPDATED_AT, state.settings.odoUpdatedAt);
    closeModal();
    renderAll();
    showToast(`주행거리 ${formatNumber(state.settings.currentOdometerKm)} km 반영`);
  });
}

function openSettingsModal() {
  openModal('설정 · 시트 연동 · 데이터 가져오기', `
    <form id="settingsForm">
      <div class="field">
        <label>Google Apps Script Web App URL (https://...)</label>
        <input type="url" id="sGasUrl" value="${esc(state.settings.gasUrl)}" placeholder="https://script.google.com/macros/s/.../exec">
      </div>
      <div class="field">
        <label>API 토큰 (로컬 기기에만 저장, 코드 미포함)</label>
        <input type="password" id="sApiToken" value="${esc(state.settings.apiToken)}" placeholder="Apps Script PropertiesService 토큰">
      </div>
      <div class="form-row">
        <div class="field">
          <label>차량번호 (로컬 표시용)</label>
          <input type="text" id="sPlate" value="${esc(state.settings.plate || '')}" placeholder="예: 12가3456">
        </div>
        <div class="field">
          <label>차대번호 VIN (선택 · 로컬)</label>
          <input type="text" id="sVin" value="${esc(state.settings.vin || '')}" placeholder="17자리 VIN">
        </div>
      </div>
      <div class="form-row">
        <div class="field">
          <label>연료탱크 용량 (L)</label>
          <input type="number" id="sTank" min="30" max="120" step="1" value="${esc(state.settings.tankCapacityL)}">
          <div class="field-hint">F11 525d 실측 만충 기준: 67L (공칭 70L)</div>
        </div>
        <div class="field">
          <label>현재 주행거리 (km)</label>
          <input type="number" id="sOdo" min="0" step="1" value="${esc(state.settings.currentOdometerKm)}">
        </div>
      </div>
      <div class="btn-row">
        <button type="submit" class="btn primary">설정 저장</button>
        <button type="button" id="btnPullSheet" class="btn emerald">시트에서 불러오기</button>
      </div>
    </form>

    <hr class="divider">
    <h4 style="margin:0 0 8px">초기 데이터 가져오기 (CSV / JSON)</h4>
    <div class="field">
      <input type="file" id="importFile" accept=".csv,.json,text/csv,application/json">
      <div class="field-hint">CSV 한글/영문 헤더 자동 인식 (날짜, 카테고리, 항목, 금액, 주행거리, 주유량, 단가, 잔량후%, 가득 여부)</div>
    </div>
    <div id="importPreview" class="preview-box hidden"></div>
    <div class="btn-row">
      <button type="button" id="btnApplyImport" class="btn primary hidden">가져오기 확정</button>
    </div>

    <hr class="divider">
    <h4 style="margin:0 0 8px">내보내기 &amp; 초기화</h4>
    <div class="btn-row">
      <button type="button" id="btnExportCsv" class="btn sm">기록 CSV</button>
      <button type="button" id="btnExportJson" class="btn sm">전체 JSON 백업</button>
      <button type="button" id="btnResetDemo" class="btn sm danger">데모 초기화</button>
    </div>
  `);

  $('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    state.settings.gasUrl = $('sGasUrl').value.trim();
    state.settings.apiToken = $('sApiToken').value.trim();
    state.settings.plate = $('sPlate').value.trim() || VEHICLE_DEFAULTS.plate;
    state.settings.vin = $('sVin').value.trim().toUpperCase();
    state.settings.tankCapacityL = toNumberOrNull($('sTank').value) || VEHICLE_DEFAULTS.tankCapacityL;
    const prevOdo = state.settings.currentOdometerKm;
    state.settings.currentOdometerKm = toNumberOrNull($('sOdo').value) || state.settings.currentOdometerKm;
    if (state.settings.currentOdometerKm !== prevOdo) state.settings.odoUpdatedAt = todayLocalStr();

    await setSetting(STORAGE_KEYS.GAS_URL, state.settings.gasUrl);
    await setSetting(STORAGE_KEYS.API_TOKEN, state.settings.apiToken);
    await setSetting(STORAGE_KEYS.VEHICLE_PLATE, state.settings.plate);
    await setSetting(STORAGE_KEYS.VEHICLE_VIN, state.settings.vin);
    await setSetting(STORAGE_KEYS.TANK_CAPACITY_L, state.settings.tankCapacityL);
    await setSetting(STORAGE_KEYS.CURRENT_ODO_KM, state.settings.currentOdometerKm);
    await setSetting(STORAGE_KEYS.ODO_UPDATED_AT, state.settings.odoUpdatedAt);
    state.syncStatus = isGasConfigured(state.settings) ? 'online' : 'demo';
    renderAll();
    showToast('설정이 저장되었습니다.');
  });

  $('btnPullSheet').addEventListener('click', async () => {
    state.settings.gasUrl = $('sGasUrl').value.trim();
    state.settings.apiToken = $('sApiToken').value.trim();
    if (!isGasConfigured(state.settings)) {
      showToast('먼저 GAS Web App URL을 입력하세요.');
      return;
    }
    try {
      state.syncStatus = 'syncing';
      updateSyncPill();
      await flushOutboxTracked_();
      const snap = await pullAll(state.settings);
      state.records = snap.records;
      state.cycles = snap.cycles.length ? snap.cycles : state.cycles;
      state.recalls = snap.recalls.length ? snap.recalls : state.recalls;
      state.obdScans = snap.obdScans;
      await applyLatestObdOdometer_();
      state.pendingCount = (await listOutbox()).length;
      state.syncStatus = state.pendingCount ? 'pending' : 'online';
      await setSetting(STORAGE_KEYS.GAS_URL, state.settings.gasUrl);
      await setSetting(STORAGE_KEYS.API_TOKEN, state.settings.apiToken);
      closeModal();
      renderAll();
      showToast(`시트 동기화 완료 (기록 ${state.records.length}건)`);
    } catch (err) {
      state.syncStatus = 'error';
      updateSyncPill();
      showGlobalBanner(`시트 불러오기 실패: ${err.message}`, 'danger');
    }
  });

  // Bulk CSV / JSON import with preview count + total KRW check
  let stagedImport = null;
  $('importFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    try {
      if (file.name.toLowerCase().endsWith('.json')) {
        const data = JSON.parse(text);
        if (Array.isArray(data)) {
          stagedImport = { records: data, cycles: null, recalls: null };
        } else {
          stagedImport = {
            records: Array.isArray(data.records) ? data.records : [],
            cycles: Array.isArray(data.cycles) ? data.cycles : null,
            recalls: Array.isArray(data.recalls) ? data.recalls : null
          };
        }
      } else {
        stagedImport = { records: parseCsvRecords(text), cycles: null, recalls: null };
      }
      const sumAmt = stagedImport.records.reduce((s, r) => s + (toNumberOrNull(r.amount) || 0), 0);
      $('importPreview').classList.remove('hidden');
      $('importPreview').innerHTML = `
        미리보기: 기록 <strong>${stagedImport.records.length}건</strong> / 합계 <strong>${formatKRW(sumAmt)}</strong>
        ${stagedImport.cycles ? `<br>교환주기: ${stagedImport.cycles.length}건` : ''}
        ${stagedImport.recalls ? `<br>리콜: ${stagedImport.recalls.length}건` : ''}
      `;
      $('btnApplyImport').classList.remove('hidden');
    } catch (err) {
      $('importPreview').classList.remove('hidden');
      $('importPreview').textContent = `파일 파싱 실패: ${err.message}`;
      $('btnApplyImport').classList.add('hidden');
    }
  });

  $('btnApplyImport').addEventListener('click', async () => {
    if (!stagedImport) return;
    const replace = confirm('기존 로컬 데모 데이터를 덮어쓰고 가져오기 데이터를 적용할까요? (취소 = 기존에 추가)');
    if (replace) {
      state.records = stagedImport.records;
      if (stagedImport.cycles) state.cycles = stagedImport.cycles;
      if (stagedImport.recalls) state.recalls = stagedImport.recalls;
    } else {
      state.records = [...state.records, ...stagedImport.records];
      if (stagedImport.cycles) state.cycles = [...state.cycles, ...stagedImport.cycles];
      if (stagedImport.recalls) state.recalls = [...state.recalls, ...stagedImport.recalls];
    }
    await saveFullSnapshot({
      records: state.records,
      cycles: state.cycles,
      recalls: state.recalls,
      obdScans: state.obdScans,
      meta: {}
    });
    if (isGasConfigured(state.settings)) {
      await enqueueTracked_('bulk_import', stagedImport, generateUuid(), onSyncProgress);
    }
    state.pendingCount = (await listOutbox()).length;
    closeModal();
    renderAll();
    showToast(`가져오기 완료 (${stagedImport.records.length}건)`);
  });

  $('btnExportCsv').addEventListener('click', () => {
    downloadText(`f11-records-${todayLocalStr()}.csv`, exportToCsv(state.records.filter(isActiveRecord), RECORD_COLUMNS), 'text/csv;charset=utf-8');
  });
  $('btnExportJson').addEventListener('click', () => {
    downloadText(
      `f11-backup-${todayLocalStr()}.json`,
      JSON.stringify({ exported_at: new Date().toISOString(), records: state.records, cycles: state.cycles, recalls: state.recalls, obdScans: state.obdScans }, null, 2),
      'application/json'
    );
  });
  $('btnResetDemo').addEventListener('click', async () => {
    if (!confirm('로컬 캐시와 아웃박스를 데모 데이터로 초기화할까요? (Google Sheets 원본은 영향 없음)')) return;
    await clearAllLocalData();
    const seed = buildSeedData();
    Object.assign(state, seed);
    state.pendingCount = 0;
    await saveFullSnapshot({ ...seed, meta: {} });
    closeModal();
    renderAll();
    showToast('데모 데이터로 초기화되었습니다.');
  });
}

function downloadText(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// --- OBD ---

function appendObdLog(line) {
  const ts = new Date().toTimeString().slice(0, 8);
  state.obdLogs.push(`[${ts}] ${line}`);
  if (state.obdLogs.length > 300) state.obdLogs.shift();
  const box = $('obdLogBox');
  if (box) {
    box.textContent = state.obdLogs.join('\n');
    box.scrollTop = box.scrollHeight;
  }
}

function ensureElmClient() {
  if (!elmClient) {
    elmClient = new ElmBleClient(appendObdLog, () => {
      $('obdConnBadge').textContent = '연결 해제';
      $('obdConnBadge').className = 'badge rose';
      $('btnObdDisconnect').classList.add('hidden');
    });
  }
  return elmClient;
}

async function handleObdRealScan() {
  if (!ElmBleClient.isSupported()) {
    showToast('Android Chrome Web Bluetooth 환경이 필요합니다.');
    appendObdLog('ERR: navigator.bluetooth 미지원');
    return;
  }
  const client = ensureElmClient();
  const scanBtn = $('btnObdScan');
  const simBtn = $('btnObdSim');
  const pw = $('obdProgressWrap');
  if (scanBtn) scanBtn.disabled = true;
  if (simBtn) simBtn.disabled = true;
  if (pw) pw.classList.remove('hidden');
  try {
    if (!client.connected) {
      $('obdConnBadge').textContent = '연결 중';
      $('obdConnBadge').className = 'badge amber';
      const info = await client.connect();
      $('obdConnBadge').textContent = info.name;
      $('obdConnBadge').className = 'badge emerald';
      $('btnObdDisconnect').classList.remove('hidden');
      if (scanBtn) scanBtn.textContent = '다시 스캔';
    }

    const res = await runOneTapScan(
      client,
      { includeBmwStatic: true, includeDdeDynamic: false },
      ({ pct }) => {
        const bar = $('obdProgressBar');
        if (bar) bar.style.width = `${pct}%`;
      }
    );
    state.lastScan = res;
    renderObdResult(res);
    showToast('OBD 스캔 완료');
  } catch (err) {
    appendObdLog(`SCAN ERR: ${err.message}`);
    showToast(`스캔 실패: ${err.message}`);
  } finally {
    if (scanBtn) scanBtn.disabled = false;
    if (simBtn) simBtn.disabled = false;
    if (pw) pw.classList.add('hidden');
  }
}

async function handleObdSimScan() {
  const scanBtn = $('btnObdScan');
  const simBtn = $('btnObdSim');
  if (scanBtn) scanBtn.disabled = true;
  if (simBtn) simBtn.disabled = true;
  try {
    const res = await runSimulatedScan(({ pct, msg }) => {
      const bar = $('obdProgressBar');
      if (bar) bar.style.width = `${pct}%`;
      appendObdLog(msg);
    });
    state.lastScan = res;
    renderObdResult(res);
    showToast('시뮬레이션 스캔 완료');
  } finally {
    if (scanBtn) scanBtn.disabled = false;
    if (simBtn) simBtn.disabled = false;
  }
}

async function saveCurrentObdScan() {
  if (!state.lastScan) return;
  const s = state.lastScan;
  const txId = generateUuid();
  const row = {
    scan_id: `obd_${Date.now()}`,
    tx_id: txId,
    timestamp: s.timestamp,
    odometer_km: s.odometer_km ?? state.settings.currentOdometerKm,
    adapter: s.adapter,
    vin: s.vin || '',
    rpm: s.rpm ?? '',
    coolant_c: s.coolant_c ?? '',
    iat_c: s.iat_c ?? '',
    boost_bar: s.boost_bar ?? '',
    egt_pre_dpf_c: s.egt_pre_dpf_c ?? '',
    battery_v: s.battery_v ?? '',
    module_v: s.module_v ?? '',
    fuel_level_pct: s.fuel_level_pct ?? '',
    accel_pct: s.accel_pct ?? '',
    egs_oil_c: s.egs_oil_c ?? '',
    vtg_front_nm: s.vtg_front_nm ?? '',
    vtg_target_nm: s.vtg_target_nm ?? '',
    engine_oil_c: s.engine_oil_c ?? '',
    post_ic_c: s.post_ic_c ?? '',
    dpf_soot_g: s.dpf_soot_g ?? '',
    dpf_ash_g: s.dpf_ash_g ?? '',
    dpf_diff_bar: s.dpf_diff_bar ?? '',
    dpf_regen_active: s.dpf_regen_active === null ? '' : (s.dpf_regen_active ? 'TRUE' : 'FALSE'),
    dpf_dist_since_km: s.dpf_dist_since_km ?? '',
    dpf_avg_regen_km: s.dpf_avg_regen_km ?? '',
    fuel_l: s.fuel_l ?? '',
    range_km: s.range_km ?? '',
    battery_soc_pct: s.battery_soc_pct ?? '',
    ambient_temp_c: s.ambient_temp_c ?? '',
    start_clt_c: s.start_clt_c ?? '',
    warmup_to_75c_s: s.warmup_to_75c_s ?? '',
    min_batt_v: s.min_batt_v ?? '',
    max_clt_c: s.max_clt_c ?? '',
    max_eoil_c: s.max_eoil_c ?? '',
    max_atf_c: s.max_atf_c ?? '',
    diffp_idle_hpa: s.diffp_idle_hpa ?? '',
    diffp_load_hpa: s.diffp_load_hpa ?? '',
    dpf_regen_interrupted: s.dpf_regen_interrupted ?? '',
    dtc_stored: (s.dtc_stored || []).join(','),
    dtc_pending: (s.dtc_pending || []).join(','),
    raw_json: JSON.stringify(s.raw || {}),
    memo: '',
    source: s.raw?.simulated ? 'sim' : 'pwa_ble'
  };

  state.obdScans.push(row);
  await saveSnapshotPart('obdScans', state.obdScans);
  const res = await enqueueTracked_('append_obd', row, txId, onSyncProgress);
  state.pendingCount = res.remaining ?? (await listOutbox()).length;
  await applyLatestObdOdometer_();
  renderAll();
  showToast(res.synced ? 'OBD스캔 시트 저장 완료' : 'OBD스캔 로컬 저장 완료');
}

// --- Sync Triggers ---

function onSyncProgress(info) {
  state.syncStatus = info.state;
  state.pendingCount = info.pending ?? state.pendingCount;
  if (info.errors && info.errors.length) {
    state.syncError = info.errors[0];
    showGlobalBanner(`동기화 지연: ${state.syncError}`, 'warn');
  } else if (info.state === 'online') {
    showGlobalBanner('');
  }
  updateSyncPill();
}

async function triggerManualOrAutoSync() {
  if (!isGasConfigured(state.settings)) {
    openSettingsModal();
    return;
  }
  if (!navigator.onLine) {
    showToast('오프라인 상태입니다. 연결 복귀 시 자동 동기화됩니다.');
    return;
  }
  state.syncStatus = 'syncing';
  updateSyncPill();
  const res = await flushOutboxTracked_();
  if (res.flushed > 0) showToast(`대기 중이던 ${res.flushed}건 동기화 완료`);
  try {
    const snap = await pullAll(state.settings);
    state.records = snap.records;
    state.cycles = snap.cycles.length ? snap.cycles : state.cycles;
    state.recalls = snap.recalls.length ? snap.recalls : state.recalls;
    state.obdScans = snap.obdScans;
    await applyLatestObdOdometer_();
    state.syncStatus = 'online';
    renderAll();
  } catch (err) {
    state.syncStatus = res.remaining > 0 ? 'pending' : 'error';
    updateSyncPill();
  }
}

// --- Boot ---

async function boot() {
  // Load settings
  state.settings.gasUrl = await getSetting(STORAGE_KEYS.GAS_URL, '');
  state.settings.apiToken = await getSetting(STORAGE_KEYS.API_TOKEN, '');
  state.settings.plate = await getSetting(STORAGE_KEYS.VEHICLE_PLATE, VEHICLE_DEFAULTS.plate);
  state.settings.vin = await getSetting(STORAGE_KEYS.VEHICLE_VIN, '');
  state.settings.tankCapacityL = Number(await getSetting(STORAGE_KEYS.TANK_CAPACITY_L, VEHICLE_DEFAULTS.tankCapacityL)) || VEHICLE_DEFAULTS.tankCapacityL;
  state.settings.currentOdometerKm = Number(await getSetting(STORAGE_KEYS.CURRENT_ODO_KM, VEHICLE_DEFAULTS.initialOdometerKm)) || VEHICLE_DEFAULTS.initialOdometerKm;
  state.settings.odoUpdatedAt = await getSetting(STORAGE_KEYS.ODO_UPDATED_AT, '');
  const rawOverrides = await getSetting(STORAGE_KEYS.CYCLE_OVERRIDES, {});
  state.cycleOverrides = (rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)) ? rawOverrides : {};

  // Load local snapshot (seed demo data if brand new)
  const snap = await loadSnapshot();
  if ((!snap.records || snap.records.length === 0) && (!snap.cycles || snap.cycles.length === 0)) {
    const seed = buildSeedData();
    Object.assign(state, seed);
    await saveFullSnapshot({ ...seed, meta: {} });
  } else {
    state.records = snap.records || [];
    state.cycles = snap.cycles || [];
    state.recalls = snap.recalls || [];
    state.obdScans = snap.obdScans || [];
  }

  state.qrTrips = await listQrTrips();
  state.pendingCount = (await listOutbox()).length;
  state.syncStatus = isGasConfigured(state.settings)
    ? (state.pendingCount > 0 ? 'pending' : 'online')
    : 'demo';

  // Tab 1 주유단가 ↔ 주유금액 전환 (localStorage 기억, 기본 주유단가)
  state.fuelPriceMode = loadFuelPriceMode_();
  document.querySelectorAll('#fuelPriceToggle [data-price-mode]').forEach((btn) => {
    btn.addEventListener('click', () => setFuelPriceMode_(btn.dataset.priceMode));
  });
  if ($('btnAllCollectedData')) {
    $('btnAllCollectedData').addEventListener('click', () => openAllCollectedDataModal_('all'));
  }
  if ($('btnQrAll')) {
    $('btnQrAll').addEventListener('click', () => openAllCollectedDataModal_('qr'));
  }
  if ($('btnAllTolls')) {
    $('btnAllTolls').addEventListener('click', () => openTollModal_('all'));
  }

  // Wire navigation & global controls
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  document.querySelectorAll('[data-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeSubTab = btn.dataset.subtab;
      renderTabCycles();
    });
  });

  $('fabAdd').addEventListener('click', () => openRecordModal());
  $('btnSettings').addEventListener('click', openSettingsModal);
  $('syncPill').addEventListener('click', triggerManualOrAutoSync);
  $('btnEditOdo').addEventListener('click', openEditOdoModal);
  $('btnAddCycle').addEventListener('click', () => openCycleModal());
  $('btnAddRecall').addEventListener('click', () => openRecallModal());
  $('recordSearch').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    state.recordVisibleCount = RECORD_PAGE_STEP; // v22: 검색어가 바뀌면 15건부터 다시
    renderTabFuel();
  });

  // v22: 1탭 유지비 리포트 연도 이전/다음 · 전체 보기(구간 상세 모달)
  if ($('reportYearPrev')) {
    $('reportYearPrev').addEventListener('click', () => {
      state.reportYear = (Number(state.reportYear) || new Date().getFullYear()) - 1;
      renderSpendReport_();
    });
  }
  if ($('reportYearNext')) {
    $('reportYearNext').addEventListener('click', () => {
      state.reportYear = (Number(state.reportYear) || new Date().getFullYear()) + 1;
      renderSpendReport_();
    });
  }
  if ($('btnReportDetail')) $('btnReportDetail').addEventListener('click', openReportDetailModal_);
  if ($('reportHead')) {
    $('reportHead').addEventListener('click', openReportDetailModal_);
    $('reportHead').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openReportDetailModal_(); }
    });
  }

  $('modalClose').addEventListener('click', () => closeModal());
  $('modalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('modalBackdrop')) closeModal();
  });
  window.addEventListener('popstate', handleAppPopState_);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isModalOpen_()) { e.preventDefault(); closeModal(); }
  });

  $('btnObdScan').addEventListener('click', handleObdRealScan);
  if ($('btnObdSim')) $('btnObdSim').addEventListener('click', handleObdSimScan);
  $('btnObdDisconnect').addEventListener('click', async () => {
    if (elmClient) await elmClient.disconnect();
    $('obdConnBadge').textContent = '미연결';
    $('obdConnBadge').className = 'badge';
    $('btnObdDisconnect').classList.add('hidden');
    $('btnObdScan').textContent = 'BLE 스캔';
  });
  if ($('btnClearObdLog')) {
    $('btnClearObdLog').addEventListener('click', () => {
      state.obdLogs = [];
      if ($('obdLogBox')) $('obdLogBox').textContent = '';
    });
  }
  $('btnSaveObd').addEventListener('click', saveCurrentObdScan);
  if ($('btnQrScan')) $('btnQrScan').addEventListener('click', openQrScanModal);
  if ($('btnQrGallery')) $('btnQrGallery').addEventListener('click', () => {
    // 모달(사진첩 모드)을 먼저 연 뒤 같은 클릭 제스처 안에서 파일 선택기를 띄운다
    openQrScanModal({ autoStartCamera: false });
    const input = $('qrGalleryFile');
    if (input) { input.value = ''; input.click(); }
  });
  if ($('qrGalleryFile')) $('qrGalleryFile').addEventListener('change', onQrGalleryFileChange_);
  if ($('btnQrRetryAll')) $('btnQrRetryAll').addEventListener('click', retryQrPendingTrips_);
  let stagedTrips = [];
  const normalizeTripToObdRow = (t, fallbackIdx) => {
    const txId = String(t.tx_id || '').trim() || generateUuid();
    const regenRaw = t.dpf_regen_interrupted;
    const regenBlank = regenRaw === undefined || regenRaw === null || regenRaw === '';
    const regenInt = regenRaw === true || regenRaw === 1 ||
      String(regenRaw).toUpperCase() === 'TRUE' || String(regenRaw) === '1';
    const rawStr = typeof t.raw_json === 'string' && t.raw_json
      ? t.raw_json
      : JSON.stringify(t);
    const memoStr = t.memo || `주행요약 (${t.trip_km ?? 0}km, ${t.trip_min ?? 0}분)`;
    // v20 `odometer_km` 계약: 유효한 양수(>0)만 Math.round 정수 보존, 없으면/0 이하 null
    const odo = normalizeOdometerKm(t.odometer_km);
    const qrVerRaw = t.qr_version;
    const qrVer = Number(qrVerRaw) === 2 ? 2 : (qrVerRaw === undefined || qrVerRaw === null || qrVerRaw === '' ? '' : Number(qrVerRaw));
    return {
      scan_id: `trip_${Date.now()}_${fallbackIdx}`,
      tx_id: txId,
      timestamp: t.scanned_at || t.timestamp || '',
      odometer_km: odo, // v20: QR/JSON 에 양수 주행거리가 있으면 그대로 업로드·총 주행거리 갱신, 없을 때만 null
      adapter: t.adapter || (qrVer === 2 ? 'HU_NBT F11QR v2' : 'HU_NBT MOST2 + CDS'),
      vin: t.vin || state.settings.vin || '',
      rpm: t.rpm ?? '',
      coolant_c: t.coolant_c ?? '',
      iat_c: t.intake_c ?? t.iat_c ?? '',
      boost_bar: t.boost_bar ?? t.max_boost_bar ?? '',
      egt_pre_dpf_c: t.max_egt_c ?? t.egt_pre_dpf_c ?? '',
      battery_v: t.battery_v ?? t.avg_batt_v ?? '',
      module_v: t.module_v ?? '',
      fuel_level_pct: t.fuel_pct ?? t.fuel_level_pct ?? '',
      accel_pct: t.accel_pct ?? '',
      egs_oil_c: t.atf_c ?? t.egs_oil_c ?? t.max_atf_c ?? '',
      vtg_front_nm: t.vtg_front_nm ?? '',
      vtg_target_nm: t.vtg_target_nm ?? '',
      engine_oil_c: t.oil_c ?? t.engine_oil_c ?? t.max_eoil_c ?? '',
      post_ic_c: t.post_ic_c ?? '',
      dpf_soot_g: t.dpf_soot ?? t.dpf_soot_g ?? '',
      dpf_ash_g: t.dpf_ash_g ?? '',
      dpf_diff_bar: t.dpf_diff_bar ?? '',
      dpf_regen_active: t.dpf_regen_active ?? '',
      dpf_dist_since_km: t.dpf_dist_since_km ?? '',
      dpf_avg_regen_km: t.dpf_avg_regen_km ?? '',
      fuel_l: t.fuel_l ?? '',
      range_km: t.range_km ?? '',
      battery_soc_pct: t.battery_soc_pct ?? '',
      ambient_temp_c: t.ambient_temp_c ?? '',
      start_clt_c: t.start_clt_c ?? '',
      warmup_to_75c_s: t.warmup_to_75c_s ?? '',
      min_batt_v: t.min_batt_v ?? '',
      max_clt_c: t.max_clt_c ?? '',
      max_eoil_c: t.max_eoil_c ?? '',
      max_atf_c: t.max_atf_c ?? '',
      diffp_idle_hpa: t.diffp_idle_hpa ?? '',
      diffp_load_hpa: t.diffp_load_hpa ?? '',
      // 결측(null/undefined)은 FALSE 로 강제 변환하지 않고 빈 칸으로 둔다 (0/false 와 엄격 구분)
      dpf_regen_interrupted: regenBlank ? '' : (regenInt ? 'TRUE' : 'FALSE'),
      dtc_stored: Array.isArray(t.dtc_codes) ? t.dtc_codes.join(',') : (t.dtc_codes ?? t.dtc_stored ?? ''),
      dtc_pending: Array.isArray(t.dtc_pending) ? t.dtc_pending.join(',') : (t.dtc_pending ?? ''),
      raw_json: rawStr,
      memo: memoStr,
      source: t.source || 'nbt_most2_trip',
      ...r4ExtToObdCols({ ...t, qr_version: qrVer }),
      _samples: t.samples ?? 0
    };
  };
  $('tripJsonFile').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    $('tripFileName').textContent = files.length === 1 ? files[0].name : `${files[0].name} 외 ${files.length - 1}개`;
    stagedTrips = [];
    const existingTx = new Set(state.obdScans.map((s) => String(s.tx_id || '')).filter(Boolean));
    const batchTx = new Set();
    let dupCount = 0;
    let errCount = 0;
    let idx = 0;
    for (const file of files) {
      try {
        const parsed = JSON.parse(await file.text());
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          const row = normalizeTripToObdRow(item, idx++);
          if (item.tx_id && (existingTx.has(row.tx_id) || batchTx.has(row.tx_id))) {
            dupCount++;
            continue;
          }
          batchTx.add(row.tx_id);
          stagedTrips.push(row);
        }
      } catch {
        errCount++;
      }
    }
    $('tripImportPreview').classList.remove('hidden');
    if (stagedTrips.length === 0) {
      $('tripImportPreview').innerHTML =
        `선택 파일 <strong>${files.length}개</strong> · 신규 <strong>0건</strong>` +
        `${dupCount ? ` · 중복 제외 <strong>${dupCount}건</strong>` : ''}` +
        `${errCount ? ` · 파싱 오류 <strong>${errCount}개</strong>` : ''}`;
      $('btnSaveTripJson').classList.add('hidden');
      return;
    }
    const latest = stagedTrips[stagedTrips.length - 1];
    $('tripImportPreview').innerHTML =
      `파일 <strong>${files.length}개</strong> · 신규 <strong>${stagedTrips.length}건</strong>` +
      `${dupCount ? ` · 중복 제외 <strong>${dupCount}건</strong>` : ''}` +
      `${errCount ? ` · 오류 <strong>${errCount}개</strong>` : ''}<br>` +
      `최근: 주행거리 <strong>${latest.odometer_km !== null && latest.odometer_km !== '' ? `${formatNumber(latest.odometer_km)} km` : '-'}</strong> · ` +
      `연료 <strong>${esc(latest.fuel_l !== '' ? latest.fuel_l : '-')}L</strong> · ` +
      `주행가능 <strong>${esc(latest.range_km !== '' ? latest.range_km : '-')}km</strong> · ` +
      `SOC <strong>${esc(latest.battery_soc_pct !== '' ? latest.battery_soc_pct : '-')}%</strong> · ` +
      `외기 <strong>${esc(latest.ambient_temp_c !== '' ? latest.ambient_temp_c : '-')}°C</strong><br>` +
      `최저전압 <strong>${esc(latest.min_batt_v !== '' ? latest.min_batt_v : '-')}V</strong> · ` +
      `차압(I/L) <strong>${esc(latest.diffp_idle_hpa !== '' ? latest.diffp_idle_hpa : '-')}/${esc(latest.diffp_load_hpa !== '' ? latest.diffp_load_hpa : '-')} hPa</strong> · ` +
      `재생중단 <strong>${latest.dpf_regen_interrupted === 'TRUE' ? '있음' : '없음'}</strong>`;
    $('btnSaveTripJson').textContent = stagedTrips.length === 1
      ? '주행요약 1행 시트 저장'
      : `주행요약 ${stagedTrips.length}건 시트 일괄 저장`;
    $('btnSaveTripJson').classList.remove('hidden');
  });
  $('btnSaveTripJson').addEventListener('click', async () => {
    if (!stagedTrips.length) return;
    const toSave = stagedTrips.map((r) => {
      const copy = { ...r };
      delete copy._samples;
      return copy;
    });
    state.obdScans.push(...toSave);
    await saveSnapshotPart('obdScans', state.obdScans);
    // 846a22c 이식: 건별 flush 대신 한 번에 큐 적재 → 1회 flush (created_at 1ms 순차)
    const lastRes = await enqueueMany(
      state.settings,
      toSave.map((row) => ({ action: 'append_obd', payload: row, txId: row.tx_id })),
      onSyncProgress,
      { onItemResult: onOutboxItemResult_ }
    );
    state.pendingCount = lastRes.remaining ?? (await listOutbox()).length;
    const count = toSave.length;
    stagedTrips = [];
    $('btnSaveTripJson').classList.add('hidden');
    $('tripImportPreview').classList.add('hidden');
    $('tripJsonFile').value = '';
    $('tripFileName').textContent = '선택된 파일 없음';
    await applyLatestObdOdometer_();
    renderAll();
    showToast(lastRes.synced
      ? `주행요약 ${count}건 시트 저장 완료`
      : `주행요약 ${count}건 로컬 저장 완료`);
  });
  $('btnApplyObdOdo').addEventListener('click', async () => {
    const km = state.lastScan?.odometer_km;
    if (!km) {
      showToast('스캔 결과에 유효한 주행거리가 없습니다.');
      return;
    }
    state.settings.currentOdometerKm = km;
    state.settings.odoUpdatedAt = String(state.lastScan?.timestamp || '').slice(0, 10) || todayLocalStr();
    await setSetting(STORAGE_KEYS.CURRENT_ODO_KM, km);
    await setSetting(STORAGE_KEYS.ODO_UPDATED_AT, state.settings.odoUpdatedAt);
    renderAll();
    showToast(`주행거리 ${formatNumber(km)} km 반영됨`);
  });

  // 3-way sync flush triggers (Android power saving safe)
  window.addEventListener('online', () => {
    updateSyncPill();
    if (isGasConfigured(state.settings)) flushOutboxTracked_();
  });
  window.addEventListener('offline', updateSyncPill);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      stopQrCamera_(); // 백그라운드 전환 시 카메라 스트림 즉시 정지
      return;
    }
    if (document.visibilityState === 'visible' && isGasConfigured(state.settings) && navigator.onLine) {
      flushOutboxTracked_();
    }
  });
  // 페이지 이탈(언마운트) 시에도 카메라 track.stop() 보장
  window.addEventListener('pagehide', () => { handleQrSessionOnModalClose_(); });
  window.addEventListener('beforeunload', () => { stopQrCamera_(); });

  // Register Service Worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js?v=32').catch(() => {});
  }

  await applyLatestObdOdometer_();
  renderAll();
  initBackGuard_();
  dismissSplash_();

  // Opportunistic background pull when online & configured
  if (isGasConfigured(state.settings) && navigator.onLine) {
    flushOutboxTracked_().then(() => {
      pullAll(state.settings).then(async (fresh) => {
        state.records = fresh.records;
        state.cycles = fresh.cycles.length ? fresh.cycles : state.cycles;
        state.recalls = fresh.recalls.length ? fresh.recalls : state.recalls;
        state.obdScans = fresh.obdScans;
        state.pendingCount = (await listOutbox()).length;
        await applyLatestObdOdometer_();
        state.syncStatus = state.pendingCount > 0 ? 'pending' : 'online';
        renderAll();
      }).catch(() => {});
    });
  }
}

boot();
