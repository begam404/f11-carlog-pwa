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
  computeCycleStatuses,
  computeSpendSummary,
  collectCategories,
  detectMaxOdometer,
  formatKRW,
  formatNumber,
  todayLocalStr,
  parseCsvRecords,
  exportToCsv,
  generateUuid,
  isActiveRecord,
  toNumberOrNull
} from './calc.js';
import {
  renderFuelEconomyChart,
  renderUnitPriceChart,
  renderCategorySpendChart
} from './charts.js';
import { buildSeedData } from './seed.js';
import {
  getSetting,
  setSetting,
  loadSnapshot,
  saveFullSnapshot,
  saveSnapshotPart,
  listOutbox,
  clearAllLocalData
} from './storage.js';
import { isGasConfigured, pullAll, flushOutbox, enqueueAction } from './api.js';
import { ElmBleClient, runOneTapScan, runSimulatedScan } from './obd.js';

const $ = (id) => document.getElementById(id);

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
  activeTab: 'fuel',
  activeSubTab: 'periodic',
  selectedCategory: '전체',
  searchQuery: '',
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

function openModal(title, html) {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = html;
  $('modalBackdrop').classList.remove('hidden');
}

function closeModal() {
  $('modalBackdrop').classList.add('hidden');
  $('modalBody').innerHTML = '';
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
    .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
  const top = rows[0];
  if (!top) return null;
  const ts = String(top.timestamp || '');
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
    if (km && km > 0) candidates.push({ km, date: String(s.timestamp || '').slice(0, 10) });
  }
  candidates.sort((a, b) => (b.km - a.km) || String(b.date).localeCompare(String(a.date)));
  const top = candidates[0];
  return top && top.date ? top.date : '';
}

function recomputeDerived() {
  const detected = detectMaxOdometer(state.records, state.obdScans, state.settings.currentOdometerKm);
  if (detected > state.settings.currentOdometerKm) {
    state.settings.currentOdometerKm = detected;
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

  $('priceRangeSub').textContent = fm.summary.minPrice !== null
    ? `${formatNumber(fm.summary.minPrice)} ~ ${formatNumber(fm.summary.maxPrice)}원/L`
    : '-';
  $('zeroCostNote').textContent = sp.zeroCostCount ? `무상/리콜 0원 ${sp.zeroCostCount}건 포함` : '';

  renderFuelEconomyChart($('fuelEconomyChart'), fm.points);
  renderUnitPriceChart($('unitPriceChart'), fm.points);
  renderCategorySpendChart($('categorySpendChart'), sp);

  // Category filter chips (dynamic categories from Sheet supported)
  const cats = ['전체', ...collectCategories(DEFAULT_CATEGORIES, state.records)];
  $('categoryChips').innerHTML = cats.map((cat) =>
    `<button class="chip ${state.selectedCategory === cat ? 'active' : ''}" data-cat="${esc(cat)}">${esc(cat)}</button>`
  ).join('');
  $('categoryChips').querySelectorAll('.chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedCategory = btn.dataset.cat;
      renderTabFuel();
    });
  });

  // Record list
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

  $('recordList').innerHTML = active.map((r) => {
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

  $('recordList').querySelectorAll('.record-item').forEach((el) => {
    el.addEventListener('click', () => {
      const rec = state.records.find((r) => r.id === el.dataset.recId);
      if (rec) openRecordModal(rec);
    });
  });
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

function renderNotableLogs() {
  const items = [];
  for (const s of state.obdScans || []) {
    const flags = scanFlags_(s);
    if (!flags.length) continue;
    const top = flags.find((f) => f.level === 'danger') || flags[0];
    items.push({
      ts: String(s.timestamp || ''),
      level: top.level,
      title: flags.map((f) => f.text).join(' · '),
      label: top.level === 'danger' ? '주의' : '확인',
      meta: `OBD 스캔 · ${String(s.timestamp || '').replace('T', ' ').slice(0, 16)}${s.odometer_km ? ` · ${formatNumber(s.odometer_km)} km` : ''}`
    });
  }
  for (const rc of state.recalls || []) {
    if (rc.status === '완료' || rc.status === '해당없음') continue;
    items.push({
      ts: `${rc.issued_date || '9999-12-31'}T00:00`,
      level: 'warn',
      title: `미완료 리콜 · ${rc.title}`,
      label: '리콜',
      meta: [rc.recall_id, rc.status, rc.campaign_no && rc.campaign_no !== '미입력' ? rc.campaign_no : ''].filter(Boolean).join(' · ')
    });
  }
  items.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  const shown = items.slice(0, 5);
  $('notableCount').textContent = shown.length ? `${shown.length}건` : '';
  if (!shown.length) {
    $('notableLogs').innerHTML = `<div class="calm-note">${ICON_CHECK}<span>이상 징후 없음</span></div>`;
    return;
  }
  $('notableLogs').innerHTML = shown.map((it) => `
    <div class="record-item notable-item ${it.level}">
      <div class="record-top">
        <div class="record-title wrap">${esc(it.title)}</div>
        <span class="badge ${it.level === 'danger' ? 'rose' : 'amber'}'>${esc(it.label)}</span>
      </div>
      <div class="record-meta">${esc(it.meta)}</div>
    </div>
  `).join('');
}

function renderObdAnalysisSummary() {
  const scans = [...(state.obdScans || [])].sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
  if (!scans.length) {
    $('obdAnalysisMeta').textContent = '0건';
    $('obdAnalysisSummary').innerHTML = '<div class="empty-state">OBD 로그가 쌓이면 자동 분석됩니다.</div>';
    return;
  }
  const batt = [];
  const clt = [];
  const oil = [];
  const atf = [];
  const battSeq = [];
  let dtcCodes = 0;
  for (const s of scans) {
    const bv = toNumberOrNull(s.battery_v);
    const mbv = toNumberOrNull(s.min_batt_v);
    if (bv !== null) batt.push(bv);
    if (mbv !== null) batt.push(mbv);
    if (bv !== null || mbv !== null) battSeq.push(bv ?? mbv);
    const cv = [toNumberOrNull(s.coolant_c), toNumberOrNull(s.max_clt_c)].filter((v) => v !== null);
    if (cv.length) clt.push(Math.max(...cv));
    const ov = [toNumberOrNull(s.engine_oil_c), toNumberOrNull(s.max_eoil_c)].filter((v) => v !== null);
    if (ov.length) oil.push(Math.max(...ov));
    const av = [toNumberOrNull(s.egs_oil_c), toNumberOrNull(s.max_atf_c)].filter((v) => v !== null);
    if (av.length) atf.push(Math.max(...av));
    dtcCodes += String(s.dtc_stored || '').split(',').filter((x) => x.trim()).length;
    dtcCodes += String(s.dtc_pending || '').split(',').filter((x) => x.trim()).length;
  }
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const max = (arr) => (arr.length ? Math.max(...arr) : null);
  const battAvg = avg(batt);
  const cltMax = max(clt);
  const oilMax = max(oil);
  const atfMax = max(atf);
  const cells = [
    ['평균 배터리', battAvg !== null ? `${battAvg.toFixed(1)} V` : '-', battAvg !== null && battAvg < 12.0 ? 'amber' : 'emerald'],
    ['최고 냉각수', cltMax !== null ? `${cltMax} °C` : '-', cltMax !== null && cltMax > 104 ? 'amber' : ''],
    ['최고 엔진오일', oilMax !== null ? `${oilMax} °C` : '-', oilMax !== null && oilMax > 130 ? 'amber' : ''],
    ['최고 미션오일', atfMax !== null ? `${atfMax} °C` : '-', atfMax !== null && atfMax > 110 ? 'amber' : ''],
    ['DTC', dtcCodes ? `${dtcCodes}건` : '0건', dtcCodes ? 'rose' : 'emerald'],
    ['분석 스캔', `${scans.length}건`, '']
  ];
  let trend = 'OBD 자동 집계';
  if (battSeq.length >= 2) {
    const diff = battSeq[0] - battSeq[1];
    trend = `배터리 전압 ${diff >= 0 ? '상승' : '하락'} (${battSeq[1].toFixed(1)} → ${battSeq[0].toFixed(1)} V)`;
  }
  const latest = String(scans[0].timestamp || '');
  $('obdAnalysisMeta').textContent = `최근 ${latest.slice(5, 10).replace('-', '.')} · ${scans.length}건`;
  $('obdAnalysisSummary').innerHTML = `
    <div class="analysis-grid">
      ${cells.map(([l, v, cls]) => `
        <div class="analysis-cell">
          <div class="analysis-label">${esc(l)}</div>
          <div class="analysis-val ${cls}">${esc(v)}</div>
        </div>
      `).join('')}
    </div>
    <div class="analysis-trend">${esc(trend)}</div>
  `;
}

function renderRecentLogs() {
  const items = [];
  for (const r of state.records || []) {
    if (!isActiveRecord(r)) continue;
    if (String(r.category || '').trim() === '주유') continue;
    items.push({
      ts: `${r.date || ''}T00:00:00`,
      kind: 'record',
      title: r.title || r.category || '기록',
      badge: r.category || '기타',
      meta: [r.date, r.odometer_km ? `${formatNumber(r.odometer_km)} km` : '', r.vendor, r.amount !== undefined && r.amount !== null ? formatKRW(r.amount) : ''].filter(Boolean).join(' · ')
    });
  }
  for (const s of state.obdScans || []) {
    const flags = scanFlags_(s);
    const parts = [];
    if (s.odometer_km) parts.push(`${formatNumber(s.odometer_km)} km`);
    if (s.battery_v !== '' && s.battery_v !== null && s.battery_v !== undefined) parts.push(`${s.battery_v} V`);
    if (s.coolant_c !== '' && s.coolant_c !== null && s.coolant_c !== undefined) parts.push(`${s.coolant_c} °C`);
    else if (s.max_clt_c !== '' && s.max_clt_c !== null && s.max_clt_c !== undefined) parts.push(`최고 ${s.max_clt_c} °C`);
    items.push({
      ts: String(s.timestamp || ''),
      kind: 'obd',
      title: flags.length ? `OBD 스캔 · ${flags.map((f) => f.text).join(', ')}` : 'OBD 스캔',
      badge: s.source === 'nbt_most2_trip' ? '주행요약' : 'OBD',
      meta: [String(s.timestamp || '').replace('T', ' ').slice(0, 16), ...parts].join(' · ')
    });
  }
  items.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  const shown = items.slice(0, 10);
  $('recentLogsCount').textContent = `${shown.length}건`;
  $('recentLogsList').innerHTML = shown.length ? shown.map((it) => `
    <div class="record-item">
      <div class="record-top">
        <div class="record-title wrap">${esc(it.title)}</div>
        <span class="badge ${it.kind === 'obd' ? 'sky' : 'blue'}">${esc(it.badge)}</span>
      </div>
      <div class="record-meta">${esc(it.meta)}</div>
    </div>
  `).join('') : '<div class="empty-state">정비·OBD 기록이 없습니다.</div>';
}

function renderTabCycles() {
  renderNotableLogs();
  renderObdAnalysisSummary();
  renderRecentLogs();
  const cs = state.cycleStatuses;
  document.querySelectorAll('[data-subtab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.subtab === state.activeSubTab);
  });
  $('subtab-periodic').classList.toggle('hidden', state.activeSubTab !== 'periodic');
  $('subtab-none').classList.toggle('hidden', state.activeSubTab !== 'none');
  $('subtab-recalls').classList.toggle('hidden', state.activeSubTab !== 'recalls');

  const periodic = [...cs.urgent, ...cs.upcoming, ...cs.ok];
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
  $('obdResultTime').textContent = `${scan.adapter} · ${String(scan.timestamp).replace('T', ' ').slice(0, 16)}`;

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

function renderTabObd() {
  renderObdResult(state.lastScan);
  $('obdHistoryCount').textContent = `${state.obdScans.length}건`;
  const list = [...state.obdScans].sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
  $('obdHistoryList').innerHTML = list.length
    ? list.slice(0, 20).map((s) => {
      const flags = scanFlags_(s);
      const isTrip = s.source === 'nbt_most2_trip';
      const meta = [];
      if (s.odometer_km) meta.push(`${formatNumber(s.odometer_km)} km`);
      if (s.battery_v !== '' && s.battery_v !== null && s.battery_v !== undefined) meta.push(`${s.battery_v} V`);
      if (s.coolant_c !== '' && s.coolant_c !== null && s.coolant_c !== undefined) meta.push(`냉각 ${s.coolant_c}°C`);
      else if (s.max_clt_c !== '' && s.max_clt_c !== null && s.max_clt_c !== undefined) meta.push(`최고 ${s.max_clt_c}°C`);
      return `
        <div class="record-item">
          <div class="record-top">
            <div class="record-title num">${esc(String(s.timestamp || '').replace('T', ' ').slice(0, 16))}</div>
            <div style="display:flex;gap:4px">
              <span class="badge ${isTrip ? 'sky' : 'slate'}">${isTrip ? '주행요약' : 'OBD'}</span>
              <span class="badge ${flags.length ? (flags[0].level === 'danger' ? 'rose' : 'amber') : 'emerald'}">${flags.length ? '확인' : '정상'}</span>
            </div>
          </div>
          <div class="record-meta">${esc(meta.join(' · ') || s.adapter || '-')}</div>
        </div>
      `;
    }).join('')
    : '<div class="empty-state">저장된 OBD 스캔 이력이 없습니다.</div>';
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

function openRecordModal(existing = null) {
  const isEdit = Boolean(existing);
  const cats = collectCategories(DEFAULT_CATEGORIES, state.records);
  const rec = existing || {
    date: todayLocalStr(),
    category: state.activeTab === 'fuel' ? '주유' : '정비',
    part_code: '',
    title: '',
    amount: '',
    odometer_km: state.settings.currentOdometerKm || '',
    liters: '',
    unit_price: state.fuelMetrics?.summary?.latestPrice || '',
    after_pct: 100,
    is_full: true,
    vendor: '',
    memo: '',
    recall_id: ''
  };

  const catOptions = cats.map((c) => `<option value="${esc(c)}" ${c === rec.category ? 'selected' : ''}>${esc(c)}</option>`).join('');
  const partOptions = ['<option value="">(연결 없음)</option>', ...state.cycles.map((c) =>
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
          <label>주행거리 (km · 모르면 비움)</label>
          <input type="number" id="fOdo" min="0" step="1" value="${rec.odometer_km ? esc(rec.odometer_km) : ''}" placeholder="비우면 누락 처리">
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

  const updateFuelVisibility = () => {
    const isCustom = $('fCategory').value === '__custom__';
    $('fCustomCatWrap').classList.toggle('hidden', !isCustom);
    $('fuelFieldsWrap').classList.toggle('hidden', $('fCategory').value !== '주유');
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

  if (isEdit) {
    $('btnDeleteRec').addEventListener('click', async () => {
      if (!confirm('이 기록을 삭제(숨김)할까요?')) return;
      const now = new Date().toISOString();
      existing.deleted_at = now;
      existing.updated_at = now;
      await saveSnapshotPart('records', state.records);
      await enqueueAction(state.settings, 'delete_record', { id: existing.id, deleted_at: now }, generateUuid(), onSyncProgress);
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
    const syncRes = await enqueueAction(
      state.settings,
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
      <button type="submit" class="btn emerald full">기록 저장 + 다음 주기 재계산</button>
    </form>
  `);

  $('checkForm').addEventListener('submit', async (e) => {
    e.preventDefault();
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
    state.records.push(rec);

    const cyc = state.cycles.find((c) => c.part_code === cycleItem.part_code);
    if (cyc) {
      cyc.last_date = date;
      if (rec.odometer_km) cyc.last_km = rec.odometer_km;
      cyc.updated_at = now;
    }

    if (rec.odometer_km && rec.odometer_km > state.settings.currentOdometerKm) {
      state.settings.currentOdometerKm = rec.odometer_km;
      state.settings.odoUpdatedAt = date || todayLocalStr();
      await setSetting(STORAGE_KEYS.CURRENT_ODO_KM, rec.odometer_km);
      await setSetting(STORAGE_KEYS.ODO_UPDATED_AT, state.settings.odoUpdatedAt);
    }

    await saveSnapshotPart('records', state.records);
    await saveSnapshotPart('cycles', state.cycles);
    const syncRes = await enqueueAction(
      state.settings,
      'check_maintenance',
      { record: rec, part_code: cycleItem.part_code, last_date: date, last_km: rec.odometer_km },
      txId,
      onSyncProgress
    );
    state.pendingCount = syncRes.remaining ?? (await listOutbox()).length;
    closeModal();
    renderAll();
    showToast(`${cycleItem.name} 완료 · 다음 주기 갱신됨`);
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
          <select id="cyCat">${DEFAULT_CATEGORIES.map((cat) => `<option value="${esc(cat)}" ${cat === c.category ? 'selected' : ''}>${esc(cat)}</option>`).join('')}</select>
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
    await enqueueAction(state.settings, 'upsert_cycle', obj, generateUuid(), onSyncProgress);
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
    await enqueueAction(state.settings, 'update_recall', obj, generateUuid(), onSyncProgress);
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
  await enqueueAction(state.settings, 'update_recall', rc, generateUuid(), onSyncProgress);
  await enqueueAction(state.settings, 'append_record', rec, txId, onSyncProgress);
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
          <div class="field-hint">F11 525d 표준: 70L</div>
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
    state.settings.tankCapacityL = toNumberOrNull($('sTank').value) || 70;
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
      await flushOutbox(state.settings, onSyncProgress);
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
      await enqueueAction(state.settings, 'bulk_import', stagedImport, generateUuid(), onSyncProgress);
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
  const res = await enqueueAction(state.settings, 'append_obd', row, txId, onSyncProgress);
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
  const res = await flushOutbox(state.settings, onSyncProgress);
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

  state.pendingCount = (await listOutbox()).length;
  state.syncStatus = isGasConfigured(state.settings)
    ? (state.pendingCount > 0 ? 'pending' : 'online')
    : 'demo';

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
    renderTabFuel();
  });

  $('modalClose').addEventListener('click', closeModal);
  $('modalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('modalBackdrop')) closeModal();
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
  let stagedTrips = [];
  const normalizeTripToObdRow = (t, fallbackIdx) => {
    const txId = String(t.tx_id || '').trim() || generateUuid();
    const regenInt = t.dpf_regen_interrupted === true || t.dpf_regen_interrupted === 1 ||
      String(t.dpf_regen_interrupted).toUpperCase() === 'TRUE' || String(t.dpf_regen_interrupted) === '1';
    const rawStr = typeof t.raw_json === 'string' && t.raw_json
      ? t.raw_json
      : JSON.stringify(t);
    const memoStr = t.memo || `주행요약 (${t.trip_km ?? 0}km, ${t.trip_min ?? 0}분)`;
    const odo = toNumberOrNull(t.odometer_km);
    return {
      scan_id: `trip_${Date.now()}_${fallbackIdx}`,
      tx_id: txId,
      timestamp: t.scanned_at || t.timestamp || new Date().toISOString(),
      odometer_km: odo !== null ? odo : state.settings.currentOdometerKm,
      adapter: t.adapter || 'HU_NBT MOST2 + CDS',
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
      dpf_regen_interrupted: regenInt ? 'TRUE' : 'FALSE',
      dtc_stored: Array.isArray(t.dtc_codes) ? t.dtc_codes.join(',') : (t.dtc_codes ?? t.dtc_stored ?? ''),
      dtc_pending: Array.isArray(t.dtc_pending) ? t.dtc_pending.join(',') : (t.dtc_pending ?? ''),
      raw_json: rawStr,
      memo: memoStr,
      source: t.source || 'nbt_most2_trip',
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
      `최근: 연료 <strong>${esc(latest.fuel_l !== '' ? latest.fuel_l : '-')}L</strong> · ` +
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
    let lastRes = { synced: false, remaining: 0 };
    for (const row of toSave) {
      lastRes = await enqueueAction(state.settings, 'append_obd', row, row.tx_id, onSyncProgress);
    }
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
    if (isGasConfigured(state.settings)) flushOutbox(state.settings, onSyncProgress);
  });
  window.addEventListener('offline', updateSyncPill);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isGasConfigured(state.settings) && navigator.onLine) {
      flushOutbox(state.settings, onSyncProgress);
    }
  });

  // Register Service Worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  await applyLatestObdOdometer_();
  renderAll();

  // Opportunistic background pull when online & configured
  if (isGasConfigured(state.settings) && navigator.onLine) {
    flushOutbox(state.settings, onSyncProgress).then(() => {
      pullAll(state.settings).then(async (fresh) => {
        state.records = fresh.records;
        state.cycles = fresh.cycles.length ? fresh.cycles : state.cycles;
        state.recalls = fresh.recalls.length ? fresh.recalls : state.recalls;
        state.obdScans = fresh.obdScans;
        await applyLatestObdOdometer_();
        state.syncStatus = 'online';
        renderAll();
      }).catch(() => {});
    });
  }
}

boot();
