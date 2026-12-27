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
    'dtc_stored', 'dtc_pending', 'raw_json', 'memo', 'source'
  ]
};

function getSpreadsheet_() {
  var sheetId = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
  if (sheetId) return SpreadsheetApp.openById(sheetId);
  return SpreadsheetApp.getActiveSpreadsheet();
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
 * Safely backfill missing OBD스캔 header columns (e.g. upgrading a 28-col template sheet
 * to this file's 44-col template) without altering any existing data rows.
 *
 * Safety guard: every non-blank header already in row 1 must match the template column at
 * the same index. The live v2.0 sheet uses a different canonical 28-col schema
 * (`tx_id`, `scanned_at`, `source`, ... — see SHEET_SCHEMA.md §1), so running this against
 * it returns { ok:false, skipped:true, code:'SCHEMA_MISMATCH' } and changes nothing.
 */
function migrateObdHeaders() {
  return migrateObdHeaders_();
}

function migrateObdHeaders_() {
  var ss = getSpreadsheet_();
  var sh = ss.getSheetByName(TABS.OBD);
  if (!sh) return { ok: false, error: 'OBD스캔 sheet not found' };
  var cols = HEADERS[TABS.OBD];
  var maxCol = Math.max(sh.getLastColumn(), cols.length);
  var firstRow = sh.getRange(1, 1, 1, maxCol).getValues()[0];

  var hasHeader = false;
  var j;
  for (j = 0; j < firstRow.length; j++) {
    if (!isBlankVal_(firstRow[j])) { hasHeader = true; break; }
  }
  if (!hasHeader) {
    sh.getRange(1, 1, 1, cols.length).setValues([cols]);
    formatObdHeaderRow_(sh, cols.length);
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
        error: 'OBD스캔 헤더가 44열 템플릿과 다릅니다(예: 라이브 v2.0 28열). 덮어쓰지 않고 건너뜁니다.',
        column: j + 1,
        found: h,
        expected: j < cols.length ? cols[j] : ''
      };
    }
  }

  var added = 0;
  for (var i = 0; i < cols.length; i++) {
    if (isBlankVal_(firstRow[i])) {
      sh.getRange(1, i + 1).setValue(cols[i]);
      added++;
    }
  }
  if (added > 0) formatObdHeaderRow_(sh, cols.length);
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

function readSheetObjects_(ss, tabName) {
  var sh = ss.getSheetByName(tabName);
  if (!sh) return [];
  var lastRow = sh.getLastRow();
  var cols = HEADERS[tabName];
  if (lastRow < 2) return [];
  var values = sh.getRange(2, 1, lastRow - 1, cols.length).getValues();
  return values.map(function(row) {
    var obj = {};
    for (var i = 0; i < cols.length; i++) {
      var v = row[i];
      if (v instanceof Date) {
        obj[cols[i]] = Utilities.formatDate(v, ss.getSpreadsheetTimeZone() || 'Asia/Seoul', 'yyyy-MM-dd');
      } else {
        obj[cols[i]] = v;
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
  if (isBlankVal_(out.adapter) && out.source === 'nbt_most2_trip') out.adapter = 'HU_NBT MOST2 + CDS';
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

function handleAppendObd_(ss, rawScan) {
  var scan = normalizeObdPayload_(rawScan || {});
  var sh = ss.getSheetByName(TABS.OBD);
  var txId = scan.tx_id || '';
  if (txId && findRowIndexByColumn_(sh, 'tx_id', TABS.OBD, txId) > 0) {
    return { ok: true, deduped: true, tx_id: txId };
  }
  if (!scan.scan_id) scan.scan_id = 'obd_' + new Date().getTime();
  sh.appendRow(objectToRow_(TABS.OBD, scan));
  return { ok: true, deduped: false, scan_id: scan.scan_id, tx_id: txId };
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
