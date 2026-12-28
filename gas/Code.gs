/**
 * BMW F11 525d xDrive Car Logbook · Maintenance Cycle · OBD Scanner Backend
 * Google Apps Script Web App API (Token + LockService + Idempotent tx_id)
 *
 * Setup:
 * 1. Open Google Sheet -> Extensions -> Apps Script -> paste this file.
 * 2. Project Settings -> Script Properties -> add `API_TOKEN` (strong random secret).
 *    (Optional: add `SHEET_ID` if running as standalone script.)
 * 3. Run `setupSheets()` once to create & format the 4 tabs.
 *    (Upgrading an existing 28-col template sheet: run `migrateObdHeaders()` once —
 *     it only backfills missing template headers and refuses mismatched schemas like live v2.0 28-col.)
 * 4. Deploy -> New deployment -> Web app -> Execute as: Me, Who has access: Anyone.
 * 5. Enter the Web App URL and `API_TOKEN` into the PWA Settings modal.
 *
 * Read-only AI summary: POST { token, action: 'get_health_summary' }
 * (v18: merged from Antigravity 71f7cdf — repo template only, not the live v2.0 Apps Script.)
 */

var TABS = {
  RECORDS: '기록',
  CYCLES: '교환주기',
  RECALLS: '리콜',
  OBD: 'OBD스캔'
};

var HEADERS = {
  '기록': [
    'id', 'tx_id', 'date', 'category', 'part_code', 'title', 'amount',
    'odometer_km', 'liters', 'unit_price', 'after_pct', 'is_full',
    'vendor', 'memo', 'source', 'recall_id', 'created_at', 'updated_at', 'deleted_at'
  ],
  '교환주기': [
    'part_code', 'name', 'category', 'rule_type', 'interval_km', 'interval_months',
    'fixed_mmdd', 'window_start_mmdd', 'window_end_mmdd', 'base_year',
    'last_date', 'last_km', 'note', 'updated_at'
  ],
  '리콜': [
    'recall_id', 'title', 'campaign_no', 'issued_date', 'status',
    'completed_date', 'completed_km', 'memo', 'updated_at'
  ],
  'OBD스캔': [
    'scan_id', 'tx_id', 'timestamp', 'odometer_km', 'adapter', 'vin',
    'rpm', 'coolant_c', 'iat_c', 'boost_bar', 'egt_pre_dpf_c', 'battery_v',
    'module_v', 'fuel_level_pct', 'accel_pct', 'egs_oil_c', 'vtg_front_nm',
    'vtg_target_nm', 'engine_oil_c', 'post_ic_c', 'dpf_soot_g', 'dpf_ash_g',
    'dpf_diff_bar', 'dpf_regen_active', 'dpf_dist_since_km', 'dpf_avg_regen_km',
    'fuel_l', 'range_km', 'battery_soc_pct', 'ambient_temp_c', 'start_clt_c',
    'warmup_to_75c_s', 'min_batt_v', 'max_clt_c', 'max_eoil_c', 'max_atf_c',
    'diffp_idle_hpa', 'diffp_load_hpa', 'dpf_regen_interrupted',
    'dtc_stored', 'dtc_pending', 'raw_json', 'memo', 'source',
    'qr_version', 'inj_c1_mg', 'inj_c2_mg', 'inj_c3_mg', 'inj_c4_mg',
    'inj_max_dev_mg', 'oil_level_mm', 'max_fuel_temp_c', 'rail_max_dev_bar',
    'boost_max_dev_bar', 'idle_maf_kgh', 'ibs_v', 'ibs_current_a', 'batt_temp_c',
    'alt_max_a', 'egr_pct',
    'clutch_a_fill_mbar', 'clutch_b_fill_mbar', 'clutch_c_fill_mbar', 'clutch_d_fill_mbar', 'clutch_e_fill_mbar',
    'clutch_a_fast_ms', 'clutch_b_fast_ms', 'clutch_c_fast_ms', 'clutch_d_fast_ms', 'clutch_e_fast_ms',
    'vtg_oil_age', 'vtg_wear', 'trip_fuel_l'
  ]
};

function getSpreadsheet_() {
  var sheetId = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
  if (sheetId) return SpreadsheetApp.openById(sheetId);
  return SpreadsheetApp.getActiveSpreadsheet();
}

/** 시트 그리드 열 수가 템플릿 열 수보다 적으면 부족한 만큼 열을 늘린다 (헤더·데이터는 그대로). */
function ensureMaxColumns_(sh, minCols) {
  if (!sh || typeof sh.getMaxColumns !== 'function' || typeof sh.insertColumnsAfter !== 'function') return;
  var maxCols = sh.getMaxColumns();
  if (maxCols < minCols) {
    sh.insertColumnsAfter(maxCols, minCols - maxCols);
  }
}

/**
 * Run once manually from the Apps Script editor to initialize all 4 tabs.
 */
function setupSheets() {
  var ss = getSpreadsheet_();
  Object.keys(HEADERS).forEach(function(tabName) {
    var cols = HEADERS[tabName];
    var sh = ss.getSheetByName(tabName);
    if (!sh) {
      sh = ss.insertSheet(tabName);
    }
    ensureMaxColumns_(sh, cols.length);
    var firstRow = sh.getRange(1, 1, 1, cols.length).getValues()[0];
    var isEmpty = firstRow.every(function(c) { return c === '' || c === null; });
    if (isEmpty) {
      sh.getRange(1, 1, 1, cols.length).setValues([cols]);
    }
    sh.getRange(1, 1, 1, cols.length)
      .setBackground('#0b111b')
      .setFontColor('#f1f5f9')
      .setFontWeight('bold');
    sh.setFrozenRows(1);
  });
  migrateObdHeaders_();
  return { ok: true, message: '4 tabs initialized' };
}

/**
 * Safely backfill missing OBD스캔 header columns (e.g. upgrading a 44-col template sheet
 * to this file's 73-col template with NEXT6 R4 + trip_fuel_l columns) without altering any existing data rows.
 *
 * Safety guard: every non-blank header already in row 1 must match the template column at
 * the same index. The live v2.0 sheet uses a different canonical 28-col schema
 * (`tx_id`, `scanned_at`, `source`, ... — see SHEET_SCHEMA.md §1), so running this against
 * it returns { ok:false, skipped:true, code:'SCHEMA_MISMATCH' } and changes nothing.
 */
function migrateObdHeaders() {
  return migrateObdHeaders_();
}

function setObdSchemaProp_(colCount) {
  try {
    var props = PropertiesService.getScriptProperties();
    if (props && typeof props.setProperty === 'function') {
      props.setProperty('OBD_SCHEMA_COLS', String(colCount));
    }
  } catch (e) { /* Script Properties 사용 불가 환경은 무시 */ }
}

function migrateObdHeaders_() {
  var ss = getSpreadsheet_();
  var sh = ss.getSheetByName(TABS.OBD);
  if (!sh) return { ok: false, error: 'OBD스캔 sheet not found' };
  var cols = HEADERS[TABS.OBD];
  // 헤더 판정은 현재 시트의 열 범위만 읽는다 — SCHEMA_MISMATCH 시트는 그리드 열조차 건드리지 않는다
  var curCols = sh.getLastColumn();
  var firstRow = curCols > 0 ? sh.getRange(1, 1, 1, curCols).getValues()[0] : [];

  var hasHeader = false;
  var j;
  for (j = 0; j < firstRow.length; j++) {
    if (!isBlankVal_(firstRow[j])) { hasHeader = true; break; }
  }
  if (!hasHeader) {
    ensureMaxColumns_(sh, cols.length);
    sh.getRange(1, 1, 1, cols.length).setValues([cols]);
    formatObdHeaderRow_(sh, cols.length);
    setObdSchemaProp_(cols.length);
    return { ok: true, added: cols.length, totalCols: cols.length };
  }

  for (j = 0; j < firstRow.length; j++) {
    var h = String(firstRow[j] === null || firstRow[j] === undefined ? '' : firstRow[j]).trim();
    if (!h) continue;
    if (j >= cols.length || h !== cols[j]) {
      return {
        ok: false,
        skipped: true,
        code: 'SCHEMA_MISMATCH',
        error: 'OBD스캔 헤더가 73열 템플릿과 다릅니다(예: 라이브 v2.0 28열). 덮어쓰지 않고 건너뜁니다.',
        column: j + 1,
        found: h,
        expected: j < cols.length ? cols[j] : ''
      };
    }
  }

  // 헤더가 템플릿 접두와 일치할 때만 그리드 열을 넓히고 누락 헤더를 보충한다
  ensureMaxColumns_(sh, cols.length);
  var added = 0;
  for (var i = 0; i < cols.length; i++) {
    if (isBlankVal_(firstRow[i])) {
      sh.getRange(1, i + 1).setValue(cols[i]);
      added++;
    }
  }
  if (added > 0) formatObdHeaderRow_(sh, cols.length);
  setObdSchemaProp_(cols.length);
  return { ok: true, added: added, totalCols: cols.length };
}

function formatObdHeaderRow_(sh, colCount) {
  sh.getRange(1, 1, 1, colCount)
    .setBackground('#0b111b')
    .setFontColor('#f1f5f9')
    .setFontWeight('bold');
  sh.setFrozenRows(1);
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Constant-time string comparison to avoid timing leaks on API token check.
 */
function timingSafeEqual_(a, b) {
  var sa = String(a || '');
  var sb = String(b || '');
  if (!sa || !sb || sa.length !== sb.length) return false;
  var diff = 0;
  for (var i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function verifyToken_(token) {
  var expected = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
  if (!expected) {
    return { ok: false, error: 'Script Property API_TOKEN is not configured' };
  }
  if (!timingSafeEqual_(token, expected)) {
    return { ok: false, error: 'Invalid API token' };
  }
  return { ok: true };
}

function readHeaderRow_(sh, colCount) {
  var n = colCount || sh.getLastColumn();
  if (!n || n < 1) return [];
  var row = sh.getRange(1, 1, 1, n).getValues()[0] || [];
  var out = [];
  for (var i = 0; i < n; i++) {
    var v = i < row.length ? row[i] : '';
    out.push(v === null || v === undefined ? '' : String(v).trim());
  }
  return out;
}

function readSheetObjects_(ss, tabName) {
  var sh = ss.getSheetByName(tabName);
  if (!sh) return [];
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return [];
  var lastCol = sh.getLastColumn();
  if (lastCol < 1) return [];
  var headers = readHeaderRow_(sh, lastCol);
  var values = sh.getRange(2, 1, lastRow - 1, lastCol).getValues();
  var tz = ss.getSpreadsheetTimeZone() || 'Asia/Seoul';
  return values.map(function(row) {
    var obj = {};
    for (var i = 0; i < headers.length; i++) {
      var col = headers[i];
      if (!col) continue;
      var v = row[i];
      if (v instanceof Date) {
        obj[col] = Utilities.formatDate(v, tz, 'yyyy-MM-dd');
      } else {
        obj[col] = v;
      }
    }
    return obj;
  });
}

function objectToRow_(tabName, obj) {
  var cols = HEADERS[tabName];
  return cols.map(function(c) {
    var v = obj[c];
    if (v === null || v === undefined) return '';
    return v;
  });
}

function findRowIndexByColumn_(sh, colName, tabName, targetVal) {
  if (!targetVal) return -1;
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return -1;
  var colIdx = HEADERS[tabName].indexOf(colName);
  if (colIdx < 0) return -1;
  var vals = sh.getRange(2, colIdx + 1, lastRow - 1, 1).getValues();
  var needle = String(targetVal);
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][0]) === needle) return i + 2;
  }
  return -1;
}

function doGet() {
  return jsonResponse_({
    ok: true,
    service: 'F11 525d CarLog API',
    serverTime: new Date().toISOString()
  });
}

function doPost(e) {
  try {
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var req = JSON.parse(raw);
    var auth = verifyToken_(req.token);
    if (!auth.ok) {
      return jsonResponse_({ ok: false, code: 'UNAUTHORIZED', error: auth.error });
    }

    var action = String(req.action || '');
    var payload = req.payload || {};
    var ss = getSpreadsheet_();

    // Read-only action does not require write lock
    if (action === 'sync_all') {
      return jsonResponse_({
        ok: true,
        serverTime: new Date().toISOString(),
        records: readSheetObjects_(ss, TABS.RECORDS),
        cycles: readSheetObjects_(ss, TABS.CYCLES),
        recalls: readSheetObjects_(ss, TABS.RECALLS),
        obdScans: readSheetObjects_(ss, TABS.OBD)
      });
    }
    if (action === 'get_health_summary') {
      return jsonResponse_(buildHealthSummary_(ss));
    }

    // All mutations run under ScriptLock
    var lock = LockService.getScriptLock();
    if (!lock.tryLock(10000)) {
      return jsonResponse_({ ok: false, code: 'LOCK_TIMEOUT', error: 'Sheet busy; retry shortly' });
    }

    try {
      switch (action) {
        case 'append_record':
          return jsonResponse_(handleAppendRecord_(ss, payload));
        case 'update_record':
          return jsonResponse_(handleUpdateRecord_(ss, payload));
        case 'delete_record':
          return jsonResponse_(handleDeleteRecord_(ss, payload));
        case 'check_maintenance':
          return jsonResponse_(handleCheckMaintenance_(ss, payload));
        case 'upsert_cycle':
          return jsonResponse_(handleUpsertCycle_(ss, payload));
        case 'update_recall':
          return jsonResponse_(handleUpdateRecall_(ss, payload));
        case 'append_obd':
          return jsonResponse_(handleAppendObd_(ss, payload));
        case 'bulk_import':
          return jsonResponse_(handleBulkImport_(ss, payload));
        default:
          return jsonResponse_({ ok: false, code: 'BAD_REQUEST', error: 'Unknown action: ' + action });
      }
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return jsonResponse_({ ok: false, code: 'SERVER_ERROR', error: String(err && err.message || err) });
  }
}

function handleAppendRecord_(ss, rec) {
  var sh = ss.getSheetByName(TABS.RECORDS);
  var txId = rec.tx_id || '';
  if (txId && findRowIndexByColumn_(sh, 'tx_id', TABS.RECORDS, txId) > 0) {
    return { ok: true, deduped: true, tx_id: txId };
  }
  if (!rec.id) rec.id = 'rec_' + new Date().getTime();
  if (!rec.created_at) rec.created_at = new Date().toISOString();
  rec.updated_at = new Date().toISOString();
  sh.appendRow(objectToRow_(TABS.RECORDS, rec));
  return { ok: true, deduped: false, id: rec.id, tx_id: txId };
}

function handleUpdateRecord_(ss, rec) {
  var sh = ss.getSheetByName(TABS.RECORDS);
  var rowIdx = findRowIndexByColumn_(sh, 'id', TABS.RECORDS, rec.id);
  if (rowIdx < 0 && rec.tx_id) {
    rowIdx = findRowIndexByColumn_(sh, 'tx_id', TABS.RECORDS, rec.tx_id);
  }
  if (rowIdx < 0) {
    return handleAppendRecord_(ss, rec);
  }
  rec.updated_at = new Date().toISOString();
  sh.getRange(rowIdx, 1, 1, HEADERS[TABS.RECORDS].length).setValues([objectToRow_(TABS.RECORDS, rec)]);
  return { ok: true, updated: true, id: rec.id };
}

function handleDeleteRecord_(ss, payload) {
  var sh = ss.getSheetByName(TABS.RECORDS);
  var rowIdx = findRowIndexByColumn_(sh, 'id', TABS.RECORDS, payload.id);
  if (rowIdx < 0) return { ok: true, notFound: true };
  var delCol = HEADERS[TABS.RECORDS].indexOf('deleted_at') + 1;
  var updCol = HEADERS[TABS.RECORDS].indexOf('updated_at') + 1;
  var now = payload.deleted_at || new Date().toISOString();
  sh.getRange(rowIdx, delCol).setValue(now);
  sh.getRange(rowIdx, updCol).setValue(now);
  return { ok: true, deleted: true, id: payload.id };
}

function handleCheckMaintenance_(ss, payload) {
  var rec = payload.record || {};
  if (payload.tx_id && !rec.tx_id) rec.tx_id = payload.tx_id;
  var appendRes = handleAppendRecord_(ss, rec);

  var partCode = payload.part_code || rec.part_code;
  if (partCode) {
    var sh = ss.getSheetByName(TABS.CYCLES);
    var rowIdx = findRowIndexByColumn_(sh, 'part_code', TABS.CYCLES, partCode);
    if (rowIdx > 0) {
      var cols = HEADERS[TABS.CYCLES];
      if (payload.last_date) sh.getRange(rowIdx, cols.indexOf('last_date') + 1).setValue(payload.last_date);
      if (payload.last_km) sh.getRange(rowIdx, cols.indexOf('last_km') + 1).setValue(payload.last_km);
      sh.getRange(rowIdx, cols.indexOf('updated_at') + 1).setValue(new Date().toISOString());
    }
  }
  return { ok: true, deduped: appendRes.deduped, part_code: partCode };
}

function handleUpsertCycle_(ss, cyc) {
  var sh = ss.getSheetByName(TABS.CYCLES);
  cyc.updated_at = new Date().toISOString();
  var rowIdx = findRowIndexByColumn_(sh, 'part_code', TABS.CYCLES, cyc.part_code);
  var rowVals = objectToRow_(TABS.CYCLES, cyc);
  if (rowIdx > 0) {
    sh.getRange(rowIdx, 1, 1, rowVals.length).setValues([rowVals]);
  } else {
    sh.appendRow(rowVals);
  }
  return { ok: true, part_code: cyc.part_code };
}

function handleUpdateRecall_(ss, rc) {
  var sh = ss.getSheetByName(TABS.RECALLS);
  rc.updated_at = new Date().toISOString();
  var rowIdx = findRowIndexByColumn_(sh, 'recall_id', TABS.RECALLS, rc.recall_id);
  var rowVals = objectToRow_(TABS.RECALLS, rc);
  if (rowIdx > 0) {
    sh.getRange(rowIdx, 1, 1, rowVals.length).setValues([rowVals]);
  } else {
    sh.appendRow(rowVals);
  }
  return { ok: true, recall_id: rc.recall_id };
}

function isBlankVal_(v) {
  return v === undefined || v === null || v === '';
}

function normalizeObdPayload_(scan) {
  var out = {};
  var k;
  for (k in scan) {
    if (Object.prototype.hasOwnProperty.call(scan, k)) {
      out[k] = scan[k];
    }
  }
  if (isBlankVal_(out.timestamp) && !isBlankVal_(out.scanned_at)) out.timestamp = out.scanned_at;
  if (isBlankVal_(out.engine_oil_c) && !isBlankVal_(out.oil_c)) out.engine_oil_c = out.oil_c;
  if (isBlankVal_(out.iat_c) && !isBlankVal_(out.intake_c)) out.iat_c = out.intake_c;
  if (isBlankVal_(out.fuel_level_pct) && !isBlankVal_(out.fuel_pct)) out.fuel_level_pct = out.fuel_pct;
  if (isBlankVal_(out.egs_oil_c) && !isBlankVal_(out.atf_c)) out.egs_oil_c = out.atf_c;
  if (isBlankVal_(out.dpf_soot_g) && !isBlankVal_(out.dpf_soot)) out.dpf_soot_g = out.dpf_soot;
  if (isBlankVal_(out.egt_pre_dpf_c) && !isBlankVal_(out.max_egt_c)) out.egt_pre_dpf_c = out.max_egt_c;
  if (isBlankVal_(out.boost_bar) && !isBlankVal_(out.max_boost_bar)) out.boost_bar = out.max_boost_bar;
  if (isBlankVal_(out.battery_v) && !isBlankVal_(out.avg_batt_v)) out.battery_v = out.avg_batt_v;
  if (isBlankVal_(out.dtc_stored) && !isBlankVal_(out.dtc_codes)) out.dtc_stored = out.dtc_codes;
  var clutchLetters = ['a', 'b', 'c', 'd', 'e'];
  if (Array.isArray(out.clutch_fill_mbar)) {
    for (var ci = 0; ci < 5; ci++) {
      var fk = 'clutch_' + clutchLetters[ci] + '_fill_mbar';
      if (isBlankVal_(out[fk]) && !isBlankVal_(out.clutch_fill_mbar[ci])) out[fk] = out.clutch_fill_mbar[ci];
    }
  }
  if (Array.isArray(out.clutch_fast_ms)) {
    for (var cj = 0; cj < 5; cj++) {
      var sk = 'clutch_' + clutchLetters[cj] + '_fast_ms';
      if (isBlankVal_(out[sk]) && !isBlankVal_(out.clutch_fast_ms[cj])) out[sk] = out.clutch_fast_ms[cj];
    }
  }
  if (isBlankVal_(out.adapter) && Number(out.qr_version) === 2) {
    out.adapter = 'HU_NBT F11QR v2';
  } else if (isBlankVal_(out.adapter) && out.source === 'nbt_most2_trip') {
    out.adapter = 'HU_NBT MOST2 + CDS';
  }
  if (!isBlankVal_(out.dpf_regen_interrupted)) {
    var ri = out.dpf_regen_interrupted;
    if (ri === true || ri === 1 || String(ri).toUpperCase() === 'TRUE' || String(ri) === '1') {
      out.dpf_regen_interrupted = 'TRUE';
    } else if (ri === false || ri === 0 || String(ri).toUpperCase() === 'FALSE' || String(ri) === '0') {
      out.dpf_regen_interrupted = 'FALSE';
    }
  }
  return out;
}

/**
 * OBD스캔 시트 스키마 확인: 73열 템플릿이면 자동 보충(migrateObdHeaders_)을 시도한다.
 * (v24: OBD_SCHEMA_COLS 가 '73' 이 아니면 — 예: 구 72열 템플릿 — migrateObdHeaders_ 가
 *  헤더 접두 일치를 확인한 뒤 부족한 trip_fuel_l 열만 보충하고 '73' 으로 기록한다.)
 * 라이브 v2.0 28열처럼 헤더가 다른 시트는 SCHEMA_MISMATCH 로 거부하고 헤더를 건드리지 않는다.
 */
function ensureObdSchema_(sh) {
  var targetCols = String(HEADERS[TABS.OBD].length);
  var props = PropertiesService.getScriptProperties();
  if (props && props.getProperty('OBD_SCHEMA_COLS') === targetCols) {
    return { ok: true, mode: 'template' };
  }
  var res = migrateObdHeaders_();
  if (res && res.ok) return { ok: true, mode: 'template' };
  return { ok: false, mode: 'header-driven', result: res || {} };
}

function findRowIndexByHeaderCol_(sh, colIdx, targetVal) {
  if (!targetVal || colIdx < 0) return -1;
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return -1;
  var vals = sh.getRange(2, colIdx + 1, lastRow - 1, 1).getValues();
  var needle = String(targetVal);
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][0]) === needle) return i + 2;
  }
  return -1;
}

var OBD_HEADER_ALIASES_ = {
  scanned_at: ['scanned_at', 'timestamp'],
  timestamp: ['timestamp', 'scanned_at'],
  oil_c: ['oil_c', 'engine_oil_c'],
  engine_oil_c: ['engine_oil_c', 'oil_c'],
  intake_c: ['intake_c', 'iat_c'],
  iat_c: ['iat_c', 'intake_c'],
  fuel_pct: ['fuel_pct', 'fuel_level_pct'],
  fuel_level_pct: ['fuel_level_pct', 'fuel_pct'],
  atf_c: ['atf_c', 'egs_oil_c'],
  egs_oil_c: ['egs_oil_c', 'atf_c'],
  dpf_soot: ['dpf_soot', 'dpf_soot_g'],
  dpf_soot_g: ['dpf_soot_g', 'dpf_soot'],
  dtc_codes: ['dtc_codes', 'dtc_stored'],
  dtc_stored: ['dtc_stored', 'dtc_codes']
};

/** SCHEMA_MISMATCH 시트에서는 실제 헤더 이름으로만 값을 매핑한다 (모르는 헤더는 빈 값). */
function headerValueForScan_(scan, header) {
  if (!header) return '';
  var keys = OBD_HEADER_ALIASES_[header] || [header];
  for (var i = 0; i < keys.length; i++) {
    var v = scan[keys[i]];
    if (!isBlankVal_(v)) return v;
  }
  return '';
}

function handleAppendObd_(ss, rawScan) {
  var scan = normalizeObdPayload_(rawScan || {});
  var sh = ss.getSheetByName(TABS.OBD);
  if (!sh) return { ok: false, code: 'BAD_REQUEST', error: 'OBD스캔 sheet not found' };
  var txId = scan.tx_id || '';
  if (!scan.scan_id) scan.scan_id = 'obd_' + new Date().getTime();

  var schema = ensureObdSchema_(sh);
  if (!schema.ok) {
    // 라이브 v2.0 28열 등 다른 스키마 — 헤더를 덮어쓰지 않고 실제 헤더 이름으로 안전하게 append
    var headers = readHeaderRow_(sh, sh.getLastColumn());
    if (!headers.length) {
      return { ok: false, code: 'SCHEMA_MISMATCH', error: 'OBD스캔 헤더가 비어 있습니다' };
    }
    if (txId) {
      var txCol = headers.indexOf('tx_id');
      if (txCol >= 0 && findRowIndexByHeaderCol_(sh, txCol, txId) > 0) {
        return { ok: true, deduped: true, tx_id: txId };
      }
    }
    var row = headers.map(function(h) { return headerValueForScan_(scan, h); });
    sh.appendRow(row);
    return { ok: true, deduped: false, scan_id: scan.scan_id, tx_id: txId, schema: 'header-driven' };
  }

  if (txId && findRowIndexByColumn_(sh, 'tx_id', TABS.OBD, txId) > 0) {
    return { ok: true, deduped: true, tx_id: txId };
  }
  sh.appendRow(objectToRow_(TABS.OBD, scan));
  return { ok: true, deduped: false, scan_id: scan.scan_id, tx_id: txId, schema: 'template-73' };
}

function handleBulkImport_(ss, payload) {
  var inserted = { records: 0, cycles: 0, recalls: 0 };

  if (Array.isArray(payload.records) && payload.records.length > 0) {
    var recSh = ss.getSheetByName(TABS.RECORDS);
    var existingTx = {};
    var lastRow = recSh.getLastRow();
    if (lastRow >= 2) {
      var txCol = HEADERS[TABS.RECORDS].indexOf('tx_id') + 1;
      recSh.getRange(2, txCol, lastRow - 1, 1).getValues().forEach(function(r) {
        if (r[0]) existingTx[String(r[0])] = true;
      });
    }
    var toInsert = [];
    payload.records.forEach(function(r) {
      if (r.tx_id && existingTx[String(r.tx_id)]) return;
      toInsert.push(objectToRow_(TABS.RECORDS, r));
    });
    if (toInsert.length > 0) {
      recSh.getRange(recSh.getLastRow() + 1, 1, toInsert.length, HEADERS[TABS.RECORDS].length).setValues(toInsert);
      inserted.records = toInsert.length;
    }
  }

  if (Array.isArray(payload.cycles)) {
    payload.cycles.forEach(function(c) {
      handleUpsertCycle_(ss, c);
      inserted.cycles++;
    });
  }

  if (Array.isArray(payload.recalls)) {
    payload.recalls.forEach(function(rc) {
      handleUpdateRecall_(ss, rc);
      inserted.recalls++;
    });
  }

  return { ok: true, inserted: inserted };
}

/**
 * Lightweight read-only summary for AI assistants (피클·뮤즈).
 * Aggregates recent 10 scans, DPF/battery health, fuel prices, total spend, and open recalls
 * (merged from Antigravity 71f7cdf; works on this file's 4-tab template schema).
 */
function toNumOrNull_(v) {
  if (isBlankVal_(v)) return null;
  var n = Number(v);
  return isNaN(n) ? null : n;
}

function buildHealthSummary_(ss) {
  var records = readSheetObjects_(ss, TABS.RECORDS).filter(function(r) { return !r.deleted_at; });
  var cycles = readSheetObjects_(ss, TABS.CYCLES);
  var recalls = readSheetObjects_(ss, TABS.RECALLS);
  var scans = readSheetObjects_(ss, TABS.OBD);

  var maxOdo = 0;
  var totalSpend = 0;
  var fuelPrices = [];
  records.sort(function(a, b) { return String(b.date || '').localeCompare(String(a.date || '')); });
  records.forEach(function(r) {
    var odo = toNumOrNull_(r.odometer_km);
    if (odo !== null && odo > maxOdo) maxOdo = odo;
    var amt = toNumOrNull_(r.amount);
    if (amt !== null && amt > 0) totalSpend += amt;
    if (String(r.category || '') === '주유') {
      var up = toNumOrNull_(r.unit_price);
      if (up !== null && up > 0) fuelPrices.push(up);
    }
  });
  var avgPrice = fuelPrices.length
    ? Math.round(fuelPrices.reduce(function(s, p) { return s + p; }, 0) / fuelPrices.length)
    : null;

  var recentScans = scans.slice().sort(function(a, b) {
    return String(b.timestamp || '').localeCompare(String(a.timestamp || ''));
  }).slice(0, 10);

  var idleSum = 0, idleCnt = 0, loadSum = 0, loadCnt = 0;
  var minBatt = null;
  var interrupted = 0;
  recentScans.forEach(function(s) {
    var di = toNumOrNull_(s.diffp_idle_hpa);
    var dl = toNumOrNull_(s.diffp_load_hpa);
    var mb = toNumOrNull_(s.min_batt_v);
    if (di !== null) { idleSum += di; idleCnt++; }
    if (dl !== null) { loadSum += dl; loadCnt++; }
    if (mb !== null && (minBatt === null || mb < minBatt)) minBatt = mb;
    var ri = String(s.dpf_regen_interrupted || '').toUpperCase();
    if (ri === 'TRUE' || ri === '1') interrupted++;
  });
  var latest = recentScans.length ? recentScans[0] : null;
  var openRecalls = recalls.filter(function(rc) {
    return rc.status === '미완료' || rc.status === '예약';
  }).length;

  // NEXT6 R4 / F11QR v2 aggregate summary over recent 10 scans
  var latestOilLevelMm = null;
  var latestInj = [null, null, null, null];
  var injDevSum = 0, injDevCnt = 0;
  var egrSum = 0, egrCnt = 0;
  var latestIbsV = null;
  var minBattTempC = null;
  var maxAltA = null;
  var latestDtc = '';
  var latestClutch = null;
  var clutchKeys = ['a', 'b', 'c', 'd', 'e'];

  recentScans.forEach(function(s) {
    var oilLvl = toNumOrNull_(s.oil_level_mm);
    if (latestOilLevelMm === null && oilLvl !== null) latestOilLevelMm = oilLvl;

    if (latestInj[0] === null && toNumOrNull_(s.inj_c1_mg) !== null) {
      latestInj = [
        toNumOrNull_(s.inj_c1_mg),
        toNumOrNull_(s.inj_c2_mg),
        toNumOrNull_(s.inj_c3_mg),
        toNumOrNull_(s.inj_c4_mg)
      ];
    }
    var injDev = toNumOrNull_(s.inj_max_dev_mg);
    if (injDev !== null) { injDevSum += injDev; injDevCnt++; }

    var egr = toNumOrNull_(s.egr_pct);
    if (egr !== null) { egrSum += egr; egrCnt++; }

    var ibsV = toNumOrNull_(s.ibs_v);
    if (latestIbsV === null && ibsV !== null) latestIbsV = ibsV;

    var bt = toNumOrNull_(s.batt_temp_c);
    if (bt !== null && (minBattTempC === null || bt < minBattTempC)) minBattTempC = bt;

    var alt = toNumOrNull_(s.alt_max_a);
    if (alt !== null && (maxAltA === null || alt > maxAltA)) maxAltA = alt;

    if (!latestDtc && !isBlankVal_(s.dtc_stored)) latestDtc = String(s.dtc_stored);

    if (latestClutch === null) {
      var fills = clutchKeys.map(function(ch) { return toNumOrNull_(s['clutch_' + ch + '_fill_mbar']); });
      var fasts = clutchKeys.map(function(ch) { return toNumOrNull_(s['clutch_' + ch + '_fast_ms']); });
      var hasC = fills.some(function(x) { return x !== null; }) || fasts.some(function(x) { return x !== null; });
      if (hasC) {
        latestClutch = { timestamp: s.timestamp || '', fill_mbar: fills, fast_ms: fasts };
      }
    }
  });

  return {
    ok: true,
    serverTime: new Date().toISOString(),
    vehicle: {
      maxOdometerKm: maxOdo || null,
      recordCount: records.length,
      totalSpendKrw: Math.round(totalSpend)
    },
    fuel: {
      latestPrice: fuelPrices.length ? fuelPrices[0] : null,
      avgPrice: avgPrice,
      recentFillCount: fuelPrices.length
    },
    dpfBatterySummary: {
      recentTripCount: recentScans.length,
      latestTimestamp: latest ? (latest.timestamp || '') : '',
      latestFuelL: latest ? toNumOrNull_(latest.fuel_l) : null,
      latestFuelPct: latest ? toNumOrNull_(latest.fuel_level_pct) : null,
      latestDpfSootG: latest ? toNumOrNull_(latest.dpf_soot_g) : null,
      latestDpfAshG: latest ? toNumOrNull_(latest.dpf_ash_g) : null,
      latestDpfDistSinceKm: latest ? toNumOrNull_(latest.dpf_dist_since_km) : null,
      latestDpfAvgRegenKm: latest ? toNumOrNull_(latest.dpf_avg_regen_km) : null,
      avgDiffpIdleHpa: idleCnt ? Math.round((idleSum / idleCnt) * 10) / 10 : null,
      avgDiffpLoadHpa: loadCnt ? Math.round((loadSum / loadCnt) * 10) / 10 : null,
      minBattV: minBatt,
      interruptedRegenCount: interrupted
    },
    r4Summary: {
      latestOilLevelMm: latestOilLevelMm,
      avgInjMaxDevMg: injDevCnt ? Math.round((injDevSum / injDevCnt) * 100) / 100 : null,
      latestInjC1Mg: latestInj[0],
      latestInjC2Mg: latestInj[1],
      latestInjC3Mg: latestInj[2],
      latestInjC4Mg: latestInj[3],
      avgEgrPct: egrCnt ? Math.round((egrSum / egrCnt) * 10) / 10 : null,
      latestIbsV: latestIbsV,
      minBattTempC: minBattTempC,
      maxAltA: maxAltA,
      latestDtc: latestDtc,
      latestClutch: latestClutch
    },
    maintenance: {
      cyclesCount: cycles.length,
      openRecalls: openRecalls
    }
  };
}

/**
 * Helper example for AI assistants (피클·뮤즈) using Apps Script directly.
 * Always prefer calling the Web App API (`append_record`) so LockService
 * and `tx_id` deduplication stay consistent across PWA and AI inputs.
 */
function lookupPartCodeExample(title) {
  var t = String(title || '').toLowerCase();
  if (t.indexOf('엔진오일') >= 0) return 'ENG_OIL';
  if (t.indexOf('에어필터') >= 0) return 'AIR_FILTER';
  if (t.indexOf('연료필터') >= 0) return 'FUEL_FILTER';
  if (t.indexOf('캐빈') >= 0 || t.indexOf('에어컨') >= 0) return 'CABIN_FILTER';
  if (t.indexOf('미션오일') >= 0) return 'TRANS_OIL_8HP';
  if (t.indexOf('자동차세') >= 0) return 'TAX_CAR';
  if (t.indexOf('보험') >= 0) return 'INS_AUTO';
  if (t.indexOf('종합검사') >= 0 || t.indexOf('정기검사') >= 0) return 'INSP_BIENNIAL';
  return '';
}
