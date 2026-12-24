import { F11_ECU, GATT_CANDIDATES } from './config.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Clean ELM327 text response into normalized lines.
 */
export function cleanLines(raw) {
  return String(raw || '')
    .replace(/\r/g, '\n')
    .replace(/>/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^SEARCHING\.{0,3}$/i.test(l));
}

export function isElmError(raw) {
  const u = String(raw || '').toUpperCase();
  return (
    u.includes('NO DATA') ||
    u.includes('UNABLE TO CONNECT') ||
    u.includes('CAN ERROR') ||
    u.includes('BUFFER FULL') ||
    u.includes('BUS INIT') ||
    u.includes('STOPPED') ||
    /^\s*\?\s*$/m.test(u)
  );
}

/**
 * Strip 3-hex-char CAN 11-bit header (with optional extended addressing byte)
 * and reassemble ISO-TP single/multi-frame payload bytes.
 *
 * Works with both `ATH1` (e.g. `618 12 05 62 DA 12 00 52`) and headerless responses.
 */
export function decodeIsoTpFrames(raw, { extendedAddress = false, expectedCanId = null } = {}) {
  const lines = cleanLines(raw).filter(
    (l) => !/NO DATA|ERROR|SEARCHING|OK|\?|STOPPED/i.test(l)
  );
  if (lines.length === 0) return [];

  const framePayloads = [];
  const wantId = expectedCanId ? String(expectedCanId).toUpperCase() : null;

  for (const line of lines) {
    const compact = line.replace(/\s+/g, '').toUpperCase();
    if (!/^[0-9A-F]+$/.test(compact)) continue;

    // Detect 11-bit CAN header (3 hex nibbles, e.g., 7E8..., 612..., 618..., 660...)
    let bodyHex = compact;
    if (compact.length >= 7 && compact.length % 2 === 1 && /^[0-7][0-9A-F]{2}/.test(compact)) {
      const canId = compact.slice(0, 3);
      if (wantId && canId !== wantId) continue;
      bodyHex = compact.slice(3);
    }

    const bytes = [];
    for (let i = 0; i + 1 < bodyHex.length; i += 2) {
      bytes.push(parseInt(bodyHex.slice(i, i + 2), 16));
    }
    if (bytes.length === 0) continue;

    // If BMW extended addressing byte is present in frame (e.g., 0xF1 target tester addr), skip it
    const startIdx = extendedAddress && bytes.length > 1 ? 1 : 0;
    const pci = bytes[startIdx];
    const frameType = (pci >> 4) & 0x0f;

    if (frameType === 0) {
      // Single Frame (0x0L)
      const sfLen = pci & 0x0f;
      if (sfLen > 0 && bytes.length >= startIdx + 1 + sfLen) {
        return bytes.slice(startIdx + 1, startIdx + 1 + sfLen);
      }
      return bytes.slice(startIdx + 1);
    }

    if (frameType === 1) {
      // First Frame (0x1L LL)
      const totalLen = ((pci & 0x0f) << 8) | (bytes[startIdx + 1] || 0);
      framePayloads.length = 0;
      framePayloads.push({ seq: 0, totalLen, data: bytes.slice(startIdx + 2) });
    } else if (frameType === 2 && framePayloads.length > 0) {
      // Consecutive Frame (0x2N)
      framePayloads.push({ seq: pci & 0x0f, totalLen: framePayloads[0].totalLen, data: bytes.slice(startIdx + 1) });
    } else {
      // Fallback: raw headerless bytes (e.g. ATH0 already stripped PCI)
      if (framePayloads.length === 0) {
        return bytes;
      }
    }
  }

  if (framePayloads.length > 0) {
    const total = framePayloads[0].totalLen;
    const merged = [];
    for (const f of framePayloads) {
      merged.push(...f.data);
    }
    return total > 0 ? merged.slice(0, total) : merged;
  }

  return [];
}

/**
 * Find positive UDS 0x62 response bytes after echoing service+DID (62 HH LL).
 */
export function extractUdsDidPayload(raw, didHex, { extendedAddress = true } = {}) {
  const bytes = decodeIsoTpFrames(raw, { extendedAddress });
  const didClean = String(didHex || '').replace(/\s+/g, '').toUpperCase();
  const hi = parseInt(didClean.slice(0, 2), 16);
  const lo = parseInt(didClean.slice(2, 4), 16);

  // Check for NRC 0x7F 0x22 <nrc>
  if (bytes.length >= 3 && bytes[0] === 0x7f && bytes[1] === 0x22) {
    return { ok: false, nrc: bytes[2], data: [], rawBytes: bytes };
  }
  for (let i = 0; i + 2 < bytes.length; i++) {
    if (bytes[i] === 0x62 && bytes[i + 1] === hi && bytes[i + 2] === lo) {
      return { ok: true, nrc: null, data: bytes.slice(i + 3), rawBytes: bytes };
    }
  }
  // Fallback when ATH0 stripped framing or extendedAddress shifted by 1
  if (extendedAddress) {
    const alt = decodeIsoTpFrames(raw, { extendedAddress: false });
    if (alt.length >= 3 && alt[0] === 0x7f && alt[1] === 0x22) {
      return { ok: false, nrc: alt[2], data: [], rawBytes: alt };
    }
    for (let i = 0; i + 2 < alt.length; i++) {
      if (alt[i] === 0x62 && alt[i + 1] === hi && alt[i + 2] === lo) {
        return { ok: true, nrc: null, data: alt.slice(i + 3), rawBytes: alt };
      }
    }
  }
  return { ok: false, nrc: null, data: [], rawBytes: bytes };
}

function u16be(arr, off = 0) {
  return ((arr[off] << 8) | arr[off + 1]) >>> 0;
}

function u32be(arr, off = 0) {
  return (((arr[off] << 24) >>> 0) | (arr[off + 1] << 16) | (arr[off + 2] << 8) | arr[off + 3]) >>> 0;
}

export function bytesToHex(bytes) {
  return (bytes || []).map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

/**
 * Pure decoder for OBD-II Mode 01 positive responses (`41 <PID> <data...>`).
 */
export function decodeMode01(pidHex, raw) {
  const pid = parseInt(String(pidHex).replace(/\s+/g, ''), 16);
  const bytes = decodeIsoTpFrames(raw, { extendedAddress: false });
  const idx = bytes.findIndex((b, i) => b === 0x41 && bytes[i + 1] === pid);
  if (idx < 0) return null;
  const d = bytes.slice(idx + 2);
  if (d.length === 0) return null;

  switch (pid) {
    case 0x05: // Coolant temp
      return d[0] - 40;
    case 0x0b: // MAP absolute mbar (kPa * 10)
      return d[0] * 10;
    case 0x0c: // RPM
      return d.length >= 2 ? Number((u16be(d, 0) * 0.25).toFixed(0)) : null;
    case 0x0f: // Intake air temp
      return d[0] - 40;
    case 0x2f: // Fuel tank level %
      return Number(((d[0] * 100) / 255).toFixed(1));
    case 0x33: // Barometric pressure absolute mbar
      return d[0] * 10;
    case 0x3c: // Pre-DPF EGT bank1 sensor1
      return d.length >= 2 ? Number((u16be(d, 0) * 0.1 - 40).toFixed(1)) : null;
    case 0x42: // Control module voltage
      return d.length >= 2 ? Number((u16be(d, 0) * 0.001).toFixed(2)) : null;
    case 0x49: // Accelerator pedal D (F11 N47 verified scale)
      return Math.max(0, Math.min(100, Number((d[0] * 0.526316 - 18.421).toFixed(1))));
    case 0x00:
    case 0x20:
    case 0x40:
      return d.length >= 4 ? u32be(d, 0) : null;
    default:
      return d;
  }
}

export function decodeSupportedPids(bitmask32, basePid) {
  if (bitmask32 === null || bitmask32 === undefined) return [];
  const list = [];
  for (let i = 0; i < 32; i++) {
    if ((bitmask32 >>> (31 - i)) & 1) {
      list.push((basePid + i + 1).toString(16).padStart(2, '0').toUpperCase());
    }
  }
  return list;
}

/**
 * Decode OBD-II Mode 03 (0x43) / Mode 07 (0x47) DTC frames.
 */
export function decodeDtcFrames(modeHex, raw) {
  const respSid = parseInt(modeHex, 16) + 0x40;
  const bytes = decodeIsoTpFrames(raw, { extendedAddress: false });
  const codes = new Set();
  const prefixes = ['P', 'C', 'B', 'U'];

  let i = bytes.indexOf(respSid);
  if (i < 0) return [];
  i += 1;

  // On CAN (ISO 15765-4), byte after 0x43/0x47 is DTC count
  if (bytes.length > i && (bytes.length - (i + 1)) % 2 === 0) {
    i += 1;
  }

  for (; i + 1 < bytes.length; i += 2) {
    const b1 = bytes[i];
    const b2 = bytes[i + 1];
    if (b1 === 0 && b2 === 0) continue;
    const prefix = prefixes[(b1 >> 6) & 0x03];
    const d1 = (b1 >> 4) & 0x03;
    const d2 = b1 & 0x0f;
    const d3 = (b2 >> 4) & 0x0f;
    const d4 = b2 & 0x0f;
    codes.add(`${prefix}${d1}${d2.toString(16)}${d3.toString(16)}${d4.toString(16)}`.toUpperCase());
  }
  return Array.from(codes);
}

/**
 * Decode Mode 09 PID 02 (VIN) from ISO-TP multi-frame response.
 */
export function decodeVin(raw) {
  const bytes = decodeIsoTpFrames(raw, { extendedAddress: false });
  const idx = bytes.findIndex((b, i) => b === 0x49 && bytes[i + 1] === 0x02);
  let slice = idx >= 0 ? bytes.slice(idx + 3) : bytes; // skip 49 02 01
  const chars = slice
    .filter((b) => b >= 0x30 && b <= 0x5a)
    .map((b) => String.fromCharCode(b))
    .join('');
  return chars.length >= 17 ? chars.slice(0, 17) : (chars || null);
}

/**
 * Decode BMW KOMBI (0x60) 22 D1 0D odometer candidate.
 * Returns raw hex + best-guess integer km for cross-verification against cluster.
 */
export function decodeKombiOdo(raw) {
  const parsed = extractUdsDidPayload(raw, 'D10D', { extendedAddress: true });
  if (!parsed.ok || parsed.data.length === 0) {
    return { ok: false, km: null, rawHex: bytesToHex(parsed.rawBytes), nrc: parsed.nrc };
  }
  const d = parsed.data;
  let km = null;
  if (d.length === 3) {
    km = (d[0] << 16) | (d[1] << 8) | d[2];
  } else if (d.length >= 4) {
    km = u32be(d, 0);
  } else if (d.length === 2) {
    km = u16be(d, 0);
  }
  // Plausibility guard (keep rawHex regardless so probe can verify byte scale)
  const plausible = km !== null && km >= 1000 && km <= 999999 ? km : null;
  return { ok: true, km: plausible, rawValue: km, rawHex: bytesToHex(d), nrc: null };
}

/**
 * Car-verified EGS (ZF 8HP, 0x18) 22 DA 12 oil temperature: u16_be - 48 C (0xFFFF invalid).
 */
export function decodeEgsOilTemp(raw) {
  const parsed = extractUdsDidPayload(raw, 'DA12', { extendedAddress: true });
  if (!parsed.ok || parsed.data.length < 2) {
    return { ok: false, tempC: null, rawHex: bytesToHex(parsed.data), nrc: parsed.nrc };
  }
  const rawVal = u16be(parsed.data, 0);
  if (rawVal === 0xffff) {
    return { ok: false, tempC: null, rawHex: 'FF FF', nrc: null, invalid: true };
  }
  return { ok: true, tempC: rawVal - 48, rawHex: bytesToHex(parsed.data), nrc: null };
}

/**
 * Car-verified VTG / xDrive (0x19) torque DIDs:
 *   22 40 03 (actual, >=3B): u16_be - 2500 Nm, valid if byte[2] in {01, 02, 09, 0A}
 *   22 40 02 (target, >=3B): u16_be - 2500 Nm, valid if byte[2] == 0x20
 */
export function decodeVtgTorque(didHex, raw) {
  const did = String(didHex).toUpperCase();
  const parsed = extractUdsDidPayload(raw, did, { extendedAddress: true });
  if (!parsed.ok || parsed.data.length < 3) {
    return { ok: false, nm: null, quality: null, rawHex: bytesToHex(parsed.data), nrc: parsed.nrc };
  }
  const q = parsed.data[2];
  const valid = did === '4003'
    ? (q === 0x01 || q === 0x02 || q === 0x09 || q === 0x0a)
    : (q === 0x20);
  if (!valid) {
    return { ok: false, nm: null, quality: q, rawHex: bytesToHex(parsed.data), nrc: null };
  }
  const nm = u16be(parsed.data, 0) - 2500;
  return { ok: true, nm, quality: q, rawHex: bytesToHex(parsed.data), nrc: null };
}

/**
 * Car-verified DDE731 (0x12) 2C 01 F303 dynamic Drive bundle (8 bytes):
 *   0..1: 4517 Engine oil temp (u16 * 0.01 - 100 C)
 *   2..3: 4843 Post-IC charge air temp (u16 * 0.01 - 100 C)
 *   4..5: 48A5 Engine actual torque (u16 * 0.114443 - 2500 Nm)
 *   6..7: 44EF Pre-DPF EGT (u16 * 0.031281 - 50 C)
 */
export function decodeDdeDriveBundle(bytes) {
  if (!bytes || bytes.length < 8) return null;
  return {
    engineOilC: Number((u16be(bytes, 0) * 0.01 - 100).toFixed(1)),
    postIcC: Number((u16be(bytes, 2) * 0.01 - 100).toFixed(1)),
    engineTorqueNm: Number((u16be(bytes, 4) * 0.114443 - 2500).toFixed(1)),
    egtPreDpfC: Number((u16be(bytes, 6) * 0.031281 - 50).toFixed(1))
  };
}

/**
 * Car-verified DDE731 (0x12) 2C 01 F303 dynamic DPF Status bundle (12 bytes).
 */
export function decodeDdeDpfStatus(bytes) {
  if (!bytes || bytes.length < 12) return null;
  const opMode = u32be(bytes, 6);
  const reqNum = bytes[10];
  const lockSt = bytes[11];
  return {
    sootG: Number((u16be(bytes, 0) * 0.015259).toFixed(2)),
    ashG: Number((u16be(bytes, 2) * 0.015259).toFixed(2)),
    diffBar: Number(((u16be(bytes, 4) * 0.045777 - 1000) / 1000).toFixed(3)),
    regenActive: Boolean(opMode & 0x02),
    regenRequested: reqNum >= 4 && reqNum <= 6,
    regenBlocked: lockSt > 0
  };
}

/**
 * Car-verified DDE731 (0x12) 2C 01 F303 dynamic DPF History bundle (12 bytes).
 */
export function decodeDdeDpfHistory(bytes) {
  if (!bytes || bytes.length < 12) return null;
  return {
    distSinceRegenKm: Math.floor(u32be(bytes, 0) / 1000),
    timeSinceRegenS: u32be(bytes, 4),
    avgRegenKm: u16be(bytes, 8),
    egtPreDpfC: Number((u16be(bytes, 10) * 0.031281 - 50).toFixed(1))
  };
}

/**
 * Web Bluetooth ELM327 BLE Client with strict single-flight FIFO queue
 * and `>` (0x3E) prompt accumulator across 20B MTU chunks.
 */
export class ElmBleClient {
  constructor(onLog = null, onDisconnect = null) {
    this.device = null;
    this.server = null;
    this.writeChar = null;
    this.notifyChar = null;
    this.profileName = '';
    this.onLog = onLog;
    this.onDisconnect = onDisconnect;
    this.connected = false;

    this._queue = Promise.resolve();
    this._buffer = '';
    this._waiter = null;
    this._boundNotify = this._handleNotify.bind(this);
    this._boundDisconnect = this._handleDisconnect.bind(this);
  }

  static isSupported() {
    return typeof navigator !== 'undefined' && Boolean(navigator.bluetooth);
  }

  _log(msg) {
    if (this.onLog) this.onLog(msg);
  }

  _handleDisconnect() {
    this.connected = false;
    this.writeChar = null;
    this.notifyChar = null;
    if (this._waiter) {
      const w = this._waiter;
      this._waiter = null;
      clearTimeout(w.timer);
      w.reject(new Error('Bluetooth 연결이 끊어졌습니다.'));
    }
    this._log('[BLE] Disconnected');
    if (this.onDisconnect) this.onDisconnect();
  }

  _handleNotify(event) {
    const chunk = decoder.decode(event.target.value);
    this._buffer += chunk;
    if (this._waiter && this._buffer.includes('>')) {
      const w = this._waiter;
      const out = this._buffer;
      this._buffer = '';
      this._waiter = null;
      clearTimeout(w.timer);
      w.resolve(out);
    }
  }

  async connect() {
    if (!ElmBleClient.isSupported()) {
      throw new Error('이 브라우저는 Web Bluetooth를 지원하지 않습니다. Android Chrome을 사용하세요.');
    }

    const optionalServices = GATT_CANDIDATES.map((c) => c.service);
    this._log('[BLE] 어댑터 검색 중...');
    const device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices
    });

    this.device = device;
    device.addEventListener('gattserverdisconnected', this._boundDisconnect);
    this._log(`[BLE] 연결 시도: ${device.name || device.id}`);

    const server = await device.gatt.connect();
    this.server = server;

    let matched = null;
    for (const cand of GATT_CANDIDATES) {
      try {
        const svc = await server.getPrimaryService(cand.service);
        const notifyChar = await svc.getCharacteristic(cand.notify);
        const writeChar = cand.write === cand.notify
          ? notifyChar
          : await svc.getCharacteristic(cand.write);
        matched = { cand, notifyChar, writeChar };
        break;
      } catch {
        // try next candidate
      }
    }

    if (!matched) {
      throw new Error('호환 ELM327 GATT 서비스(FFF0/18F0/FFE0)를 찾지 못했습니다.');
    }

    this.profileName = matched.cand.name;
    this.notifyChar = matched.notifyChar;
    this.writeChar = matched.writeChar;

    await this.notifyChar.startNotifications();
    this.notifyChar.addEventListener('characteristicvaluechanged', this._boundNotify);
    this.connected = true;
    this._log(`[BLE] GATT 연결 완료 (${this.profileName})`);
    return { name: device.name || 'ELM327 BLE', profile: this.profileName };
  }

  async disconnect() {
    try {
      if (this.notifyChar) {
        this.notifyChar.removeEventListener('characteristicvaluechanged', this._boundNotify);
        await this.notifyChar.stopNotifications().catch(() => {});
      }
      if (this.device && this.device.gatt && this.device.gatt.connected) {
        this.device.gatt.disconnect();
      }
    } finally {
      this.connected = false;
    }
  }

  sendCommand(cmd, timeoutMs = 2500) {
    const run = async () => {
      if (!this.connected || !this.writeChar) {
        throw new Error('OBD 어댑터가 연결되어 있지 않습니다.');
      }
      this._buffer = '';
      const payload = encoder.encode(`${cmd.trim()}\r`);
      this._log(`> ${cmd}`);

      const responsePromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this._waiter = null;
          reject(new Error(`명령 타임아웃: ${cmd} (${timeoutMs}ms)`));
        }, timeoutMs);
        this._waiter = { resolve, reject, timer };
      });

      // Chunk writes to 20 bytes for maximum BLE 4.0 compatibility
      const mtu = 20;
      for (let i = 0; i < payload.length; i += mtu) {
        const chunk = payload.slice(i, i + mtu);
        if (this.writeChar.properties && this.writeChar.properties.writeWithoutResponse) {
          await this.writeChar.writeValueWithoutResponse(chunk);
        } else {
          await this.writeChar.writeValue(chunk);
        }
      }

      const raw = await responsePromise;
      const preview = cleanLines(raw).join(' | ');
      this._log(`< ${preview || '(empty)'}`);
      return raw;
    };

    const next = this._queue.then(run, run);
    this._queue = next.catch(() => {});
    return next;
  }
}

export async function initElm(client) {
  const initRes = { version: '', voltage: null, atceaSupported: false };
  try {
    await client.sendCommand('ATZ', 4000);
  } catch {
    await client.sendCommand('ATD', 2000).catch(() => {});
  }
  await client.sendCommand('ATE0', 1500);
  await client.sendCommand('ATL0', 1500);
  await client.sendCommand('ATS0', 1500);
  await client.sendCommand('ATH1', 1500);
  await client.sendCommand('ATCAF1', 1500);
  await client.sendCommand('ATST64', 1500);
  await client.sendCommand('ATSP6', 2000);
  const ati = await client.sendCommand('ATI', 1500).catch(() => '');
  initRes.version = cleanLines(ati).join(' ');
  const atrv = await client.sendCommand('ATRV', 1500).catch(() => '');
  const vMatch = String(atrv).match(/(\d+\.\d+)\s*V/i);
  initRes.voltage = vMatch ? Number(vMatch[1]) : null;
  return initRes;
}

export async function restoreObdBroadcast(client) {
  await client.sendCommand('ATFCSM0', 1200).catch(() => {});
  await client.sendCommand('ATCEA', 1200).catch(() => {});
  await client.sendCommand('ATCRA', 1200).catch(() => {});
  await client.sendCommand('ATSH7DF', 1200).catch(() => {});
}

export async function selectBmwEcu(client, ecuAddr, { withFlowControl = true, useCra = true } = {}) {
  const ecuHex = ecuAddr.toString(16).padStart(2, '0').toUpperCase();
  const rxId = `6${ecuHex}`;
  await client.sendCommand('ATFCSM0', 1200).catch(() => {});
  await client.sendCommand('ATCRA', 1200).catch(() => {});
  await client.sendCommand('ATCEA', 1200).catch(() => {});
  await client.sendCommand('ATSH6F1', 1500);
  const cea = await client.sendCommand(`ATCEA${ecuHex}`, 1500);
  if (isElmError(cea)) return { ok: false, error: `ATCEA${ecuHex} 미지원` };
  if (useCra) {
    await client.sendCommand(`ATCRA${rxId}`, 1500);
  }
  if (withFlowControl) {
    await client.sendCommand('ATFCSH6F1', 1500);
    await client.sendCommand(`ATFCSD${ecuHex}300000`, 1500);
    await client.sendCommand('ATFCSM1', 1500);
    await client.sendCommand('ATCAF1', 1500);
  }
  return { ok: true };
}

/**
 * Main one-tap scan pipeline for the F11 PWA Tab 4.
 * Dynamic DDE 2C 01 F303 bundles are strictly opt-in (default OFF) to avoid colliding with MOST2-LIVE.
 */
export async function runOneTapScan(client, options = {}, onProgress = null) {
  const { includeBmwStatic = true, includeDdeDynamic = false } = options;
  const step = (pct, msg) => { if (onProgress) onProgress({ pct, msg }); };

  const result = {
    timestamp: new Date().toISOString(),
    adapter: `${client.device?.name || 'Vgate BLE'} (${client.profileName})`,
    vin: null,
    odometer_km: null,
    odometer_raw_hex: null,
    rpm: null,
    coolant_c: null,
    iat_c: null,
    map_mbar: null,
    baro_mbar: null,
    boost_bar: null,
    egt_pre_dpf_c: null,
    battery_v: null,
    module_v: null,
    fuel_level_pct: null,
    accel_pct: null,
    egs_oil_c: null,
    vtg_front_nm: null,
    vtg_target_nm: null,
    engine_oil_c: null,
    post_ic_c: null,
    engine_torque_nm: null,
    dpf_soot_g: null,
    dpf_ash_g: null,
    dpf_diff_bar: null,
    dpf_regen_active: null,
    dpf_regen_requested: null,
    dpf_regen_blocked: null,
    dpf_dist_since_km: null,
    dpf_time_since_s: null,
    dpf_avg_regen_km: null,
    dtc_stored: [],
    dtc_pending: [],
    capabilities: { atceaSupported: false, egsOk: false, vtgOk: false, kombiOdoOk: false, ddeDynamicOk: false },
    raw: {},
    warnings: []
  };

  step(8, 'ELM327 초기화 (ATZ/ATSP6)...');
  const init = await initElm(client);
  result.battery_v = init.voltage;
  result.raw.ati = init.version;

  step(22, '표준 OBD-II 실시간 데이터 조회...');
  const pidMap = [
    ['010C', 'rpm'],
    ['0105', 'coolant_c'],
    ['010F', 'iat_c'],
    ['010B', 'map_mbar'],
    ['0133', 'baro_mbar'],
    ['013C', 'egt_pre_dpf_c'],
    ['0142', 'module_v'],
    ['0149', 'accel_pct']
    // 012F (fuel level) confirmed unsupported (NO DATA) on 2013 F11 525d N47
  ];
  for (const [cmd, field] of pidMap) {
    try {
      const r = await client.sendCommand(cmd, 2000);
      const val = decodeMode01(cmd.slice(2), r);
      if (val !== null) result[field] = val;
    } catch (e) {
      result.warnings.push(`${cmd}: ${e.message}`);
    }
  }
  if (result.map_mbar !== null) {
    const baro = result.baro_mbar !== null ? result.baro_mbar : 1013;
    result.boost_bar = Number(((result.map_mbar - baro) / 1000).toFixed(2));
  }

  step(44, 'DTC 및 VIN 조회 (Mode 03/07/09)...');
  try {
    const r03 = await client.sendCommand('03', 3000);
    result.dtc_stored = decodeDtcFrames('03', r03);
    result.raw.mode03 = cleanLines(r03);
  } catch (e) { result.warnings.push(`Mode 03: ${e.message}`); }

  try {
    const r07 = await client.sendCommand('07', 3000);
    result.dtc_pending = decodeDtcFrames('07', r07);
    result.raw.mode07 = cleanLines(r07);
  } catch (e) { result.warnings.push(`Mode 07: ${e.message}`); }

  try {
    const r09 = await client.sendCommand('0902', 4000);
    result.vin = decodeVin(r09);
  } catch (e) { result.warnings.push(`VIN: ${e.message}`); }

  if (includeBmwStatic) {
    step(62, 'BMW 확장 UDS(정적 읽기: KOMBI/EGS/VTG)...');
    try {
      const selKombi = await selectBmwEcu(client, F11_ECU.KOMBI);
      if (selKombi.ok) {
        result.capabilities.atceaSupported = true;
        const rOdo = await client.sendCommand('22D10D', 3000);
        const odo = decodeKombiOdo(rOdo);
        result.raw.kombi_d10d = odo;
        if (odo.ok) {
          result.capabilities.kombiOdoOk = true;
          result.odometer_km = odo.km;
          result.odometer_raw_hex = odo.rawHex;
        }
      } else {
        result.warnings.push('ATCEA 미지원: 어댑터 펌웨어 제한으로 BMW 확장 UDS 생략');
      }

      if (result.capabilities.atceaSupported) {
        const selEgs = await selectBmwEcu(client, F11_ECU.EGS);
        if (selEgs.ok) {
          const rEgs = await client.sendCommand('22DA12', 2500);
          const egs = decodeEgsOilTemp(rEgs);
          result.raw.egs_da12 = egs;
          if (egs.ok) {
            result.egs_oil_c = egs.tempC;
            result.capabilities.egsOk = true;
          }
        }

        const selVtg = await selectBmwEcu(client, F11_ECU.VTG);
        if (selVtg.ok) {
          const rAct = await client.sendCommand('224003', 2500);
          const act = decodeVtgTorque('4003', rAct);
          if (act.ok) {
            result.vtg_front_nm = act.nm;
            result.capabilities.vtgOk = true;
          }
          const rTgt = await client.sendCommand('224002', 2500);
          const tgt = decodeVtgTorque('4002', rTgt);
          if (tgt.ok) result.vtg_target_nm = tgt.nm;
        }
      }
    } catch (e) {
      result.warnings.push(`BMW Static UDS: ${e.message}`);
    } finally {
      await restoreObdBroadcast(client);
    }
  }

  if (includeDdeDynamic && result.capabilities.atceaSupported) {
    step(82, 'DDE 동적 번들(F303) 조회 중 (MOST2 주의)...');
    try {
      const selDde = await selectBmwEcu(client, F11_ECU.DDE, { withFlowControl: true });
      if (selDde.ok) {
        // 1) Drive 8B bundle
        await client.sendCommand('2C03F303', 2000).catch(() => {});
        const defDrv = await client.sendCommand('2C01F30345170248430248A50244EF02', 3000);
        if (!isElmError(defDrv)) {
          const rawDrv = await client.sendCommand('22F303', 3000);
          const drvP = extractUdsDidPayload(rawDrv, 'F303', { extendedAddress: true });
          if (drvP.ok && drvP.data.length >= 8) {
            const drv = decodeDdeDriveBundle(drvP.data);
            if (drv) {
              result.engine_oil_c = drv.engineOilC;
              result.post_ic_c = drv.postIcC;
              result.engine_torque_nm = drv.engineTorqueNm;
              result.egt_pre_dpf_c = drv.egtPreDpfC;
              result.capabilities.ddeDynamicOk = true;
            }
          }
        }

        // 2) DPF Status 12B bundle
        await client.sendCommand('2C03F303', 2000).catch(() => {});
        const defDpf = await client.sendCommand('2C01F30344BE0244BD0244F802467E0444BB0144C201', 3500);
        if (!isElmError(defDpf)) {
          const rawDpf = await client.sendCommand('22F303', 3500);
          const dpfP = extractUdsDidPayload(rawDpf, 'F303', { extendedAddress: true });
          if (dpfP.ok && dpfP.data.length >= 12) {
            const dpf = decodeDdeDpfStatus(dpfP.data);
            if (dpf) {
              result.dpf_soot_g = dpf.sootG;
              result.dpf_ash_g = dpf.ashG;
              result.dpf_diff_bar = dpf.diffBar;
              result.dpf_regen_active = dpf.regenActive;
              result.dpf_regen_requested = dpf.regenRequested;
              result.dpf_regen_blocked = dpf.regenBlocked;
            }
          }
        }

        // 3) DPF History 12B bundle
        await client.sendCommand('2C03F303', 2000).catch(() => {});
        const defHist = await client.sendCommand('2C01F30344BF0444B70444C70244EF02', 3500);
        if (!isElmError(defHist)) {
          const rawHist = await client.sendCommand('22F303', 3500);
          const histP = extractUdsDidPayload(rawHist, 'F303', { extendedAddress: true });
          if (histP.ok && histP.data.length >= 12) {
            const hist = decodeDdeDpfHistory(histP.data);
            if (hist) {
              result.dpf_dist_since_km = hist.distSinceRegenKm;
              result.dpf_time_since_s = hist.timeSinceRegenS;
              result.dpf_avg_regen_km = hist.avgRegenKm;
            }
          }
        }
      }
    } catch (e) {
      result.warnings.push(`DDE F303: ${e.message}`);
    } finally {
      // Always clear temporary dynamic definition so MOST2-LIVE starts clean
      await client.sendCommand('2C03F303', 2000).catch(() => {});
      await restoreObdBroadcast(client);
    }
  }

  step(100, '스캔 완료');
  return result;
}

/**
 * Realistic simulated scan matching 2013 F11 525d xDrive for offline UI & sync testing.
 */
export async function runSimulatedScan(onProgress = null) {
  const step = (pct, msg) => new Promise((resolve) => {
    if (onProgress) onProgress({ pct, msg });
    setTimeout(resolve, 180);
  });

  await step(20, '[시뮬레이션] Vgate iCar Pro 2S 초기화...');
  await step(45, '[시뮬레이션] 표준 OBD-II PID / DTC 수집...');
  await step(75, '[시뮬레이션] KOMBI/EGS/VTG 정적 UDS 응답 해석...');
  await step(100, '[시뮬레이션] 완료');

  return {
    timestamp: new Date().toISOString(),
    adapter: 'SIMULATOR (Vgate iCar Pro 2S)',
    vin: 'WBAXB9100DD000001',
    odometer_km: 0,
    odometer_raw_hex: '00 00 00',
    rpm: 782,
    coolant_c: 88,
    iat_c: 21,
    map_mbar: 1050,
    baro_mbar: 1010,
    boost_bar: 0.04,
    egt_pre_dpf_c: 142.5,
    battery_v: 14.3,
    module_v: 14.28,
    fuel_level_pct: 64.7,
    accel_pct: 0.0,
    egs_oil_c: 54,
    vtg_front_nm: 0,
    vtg_target_nm: 0,
    engine_oil_c: null,
    post_ic_c: null,
    engine_torque_nm: null,
    dpf_soot_g: null,
    dpf_ash_g: null,
    dpf_diff_bar: null,
    dpf_regen_active: null,
    dpf_regen_requested: null,
    dpf_regen_blocked: null,
    dpf_dist_since_km: null,
    dpf_time_since_s: null,
    dpf_avg_regen_km: null,
    dtc_stored: [],
    dtc_pending: [],
    capabilities: { atceaSupported: true, egsOk: true, vtgOk: true, kombiOdoOk: true, ddeDynamicOk: false },
    raw: { simulated: true },
    warnings: ['시뮬레이션 데이터입니다. 실차 저장 전 확인하세요.']
  };
}
