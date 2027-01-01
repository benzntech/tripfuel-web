// OBD-II layer for TripFuel PWA (ELM327 over Web Bluetooth BLE GATT).

import type { Fuel } from './db';
import { logEvent } from './logger';

export interface Sample {
  t: number;
  speed: number;      // km/h
  rpm: number;
  load: number;       // %
  coolant: number;    // C
  throttle: number;   // %
  voltage: number;    // V
  fuelPct: number;    // %
  odometer: number;   // km
  fuelType: string;   // decoded 01 51 / 01 2F
  activeFuel: Fuel;   // auto-detected 'cng' | 'petrol'
  mil: boolean;
}

export interface FaultSample { code: string; text: string }

export interface ObdValidation {
  adapterOk: boolean;
  adapterId: string;
  pinVoltage?: string;
  protocol?: string;
  ecuResponding: boolean;
  supportedPids: string[];
  message: string;
}

export interface ObdSource {
  readonly label: string;
  readAll(): Promise<Sample>;
  readFaults(): Promise<FaultSample[]>;
  clearFaults(): Promise<void>;
  readVin?(): Promise<string | undefined>;
  validate?(): Promise<ObdValidation>;
  close?(): void;
}

// ---------- plain-English DTC table (common codes, CNG-relevant ones noted) ----------
const DTC: Record<string, string> = {
  P0087: 'Fuel rail pressure too low - pump or rail leak.',
  P0088: 'Fuel rail pressure too high - pressure regulator failing.',
  P0100: 'MAF sensor signal out of range.',
  P0101: 'MAF sensor signal unstable.',
  P0102: 'MAF sensor reading too low - blocked or faulty sensor.',
  P0107: 'MAP (manifold pressure) sensor reading too low.',
  P0113: 'Intake air temperature sensor too cold - sensor or wiring.',
  P0116: 'Coolant temperature sensor out of range.',
  P0120: 'Throttle position sensor out of range.',
  P0121: 'Throttle position sensor unstable - pedal/TPS fault.',
  P0125: 'Engine not warm enough for closed-loop fuel control.',
  P0128: 'Coolant thermostat stuck open - engine runs cool.',
  P0131: 'O2 sensor (bank 1) signal low - lean or dead sensor.',
  P0134: 'O2 sensor heater not working (bank 1, sensor 1).',
  P0135: 'O2 sensor circuit open - no signal.',
  P0136: 'O2 sensor (bank 1, sensor 2) circuit problem.',
  P0137: 'O2 sensor (bank 2) reading low.',
  P0141: 'O2 sensor heater (bank 2) not working.',
  P0171: 'System too lean (bank 1) - air leak or weak fuel delivery.',
  P0172: 'System too rich (bank 1) - leaking injector or dirty MAF.',
  P0200: 'Injector circuit problem (cylinder 1).',
  P0201: 'Injector circuit problem (cylinder 2).',
  P0202: 'Injector circuit problem (cylinder 3).',
  P0203: 'Injector circuit problem (cylinder 4).',
  P0300: 'Random misfires - several cylinders skipping.',
  P0301: 'Misfire on cylinder 1.',
  P0302: 'Misfire on cylinder 2.',
  P0303: 'Misfire on cylinder 3.',
  P0304: 'Misfire on cylinder 4.',
  P0335: 'Crankshaft position sensor issue.',
  P0336: 'Crankshaft position sensor correlation.',
  P0337: 'Crankshaft sensor circuit - no signal.',
  P0340: 'Camshaft position sensor circuit.',
  P0343: 'Camshaft position sensor out of range.',
  P0346: 'Camshaft position sensor out of range (B).',
  P0350: 'Ignition coil primary circuit (cylinder 1).',
  P0351: 'Ignition coil circuit (cylinder 2).',
  P0352: 'Ignition coil circuit (cylinder 3).',
  P0353: 'Ignition coil circuit (cylinder 4).',
  P0360: 'Ignition coil circuit problem (general).',
  P0401: 'Exhaust recirculation (EGR) flow lower than expected.',
  P0402: 'EGR flow higher than expected - stuck open.',
  P0403: 'EGR valve stuck open.',
  P0405: 'EGR position sensor low.',
  P0406: 'EGR position sensor high.',
  P0411: 'EVAP purge valve flow lower than expected.',
  P0412: 'EVAP purge valve stuck open.',
  P0420: 'Catalyst efficiency below threshold (bank 1) - cat worn or O2 sensor issue. On CNG cars this often means the cat is old or the O2 sensor is weak.',
  P0430: 'Catalyst efficiency below threshold (bank 2).',
  P0441: 'EVAP system flow wrong - fuel cap or vent hose.',
  P0442: 'EVAP system large leak - cap off or hose disconnected.',
  P0443: 'EVAP purge valve circuit problem.',
  P0444: 'EVAP purge valve open circuit.',
  P0446: 'EVAP purge valve closed circuit.',
  P0456: 'EVAP system small leak - usually the fuel cap.',
  P0457: 'Evap emission pressure sensor low - cap or sensor.',
  P0460: 'Fuel level sensor out of range.',
  P0505: 'Idle speed higher than expected.',
  P0506: 'Idle speed lower than expected.',
  P0520: 'Manifold pressure sensor low - vacuum leak or boost issue.',
  P0521: 'Manifold pressure sensor high.',
  P0561: 'Battery voltage unstable - alternator or bad connection.',
  P0562: 'System voltage too low - battery/alternator weak.',
  P0563: 'System voltage too high - voltage regulator.',
  P0600: 'PCM communication problem.',
  P0605: 'PCM memory (EEPROM) read/write failure.',
  P0606: 'ECU internal processing problem.',
  P0607: 'ECU keep-alive memory fault.',
  P0620: 'Catalyst heater control circuit (diesel).',
  P0650: 'PCM general - check all sensors.',
  P0651: 'Reference voltage sensor out of range.',
  P0653: 'O2 sensor heater too active.',
  P0656: 'Accelerator pedal position sensor out of range.',
  P0680: 'Glow/auxiliary lamp circuit (diesel).',
  P0AF0: 'Engine battery voltage unstable - battery or wiring.',
  P0AF1: 'Engine battery voltage too low.',
  U0001: 'Network between modules too slow.',
  U0002: 'Lost communication on the vehicle network.',
  U0100: 'No communication from ECM/PCM.',
  U0121: 'No communication from ABS module - often just the ABS light.',
  U0126: 'No communication from TCM (gearbox).',
  U0131: 'No communication from fuel system module - on CNG cars, can be the CNG control unit.',
  U0132: 'No communication from fuel system module B.',
  U0141: 'No communication with body control module.',
  U0164: 'No communication with engine oil life module.',
  U0166: 'No communication with EV powertrain module.',
  U0186: 'No communication with tire pressure module.',
  U0191: 'No communication with auxiliary transmission module.',
  U0401: 'Invalid data received.',
  U0415: 'Lost communication with immobilizer - may prevent starting.',
  U0423: 'Lost communication with engine/vehicle module.',
};

export function explainDtc(code: string): string {
  return DTC[code] ?? `No plain-English entry for ${code} - search the code in a DTC reference.`;
}

// ---------- low-level helpers ----------
function normalizeHexLine(line: string): string[] {
  const cleaned = line
    .replace(/^[0-9A-Fa-f]+:\s*/, '') // strip ISO-TP multi-frame prefixes like "0:" "1:"
    .trim();
  if (!cleaned) return [];
  const parts = cleaned.split(/\s+/);
  // Handle unspaced hex strings (e.g. "4100BE3FB811" when AT S0 is active)
  if (parts.length === 1 && /^[0-9A-Fa-f]{4,}$/.test(parts[0]) && parts[0].length % 2 === 0) {
    return parts[0].match(/.{2}/g) ?? [];
  }
  return parts;
}

function parseResponse(raw: string, modeByte: string): string[] | null {
  const target = modeByte.toUpperCase().padStart(2, '0');
  const lines = raw
    .replace(/>/g, '\n')
    .split(/\r?\n|\r/g)
    .map(s => s.trim())
    .filter(Boolean);
  for (const ln of lines) {
    const bytes = normalizeHexLine(ln);
    if (bytes[0]?.toUpperCase() === target) {
      return bytes.slice(1).filter(Boolean).map(b => b.toUpperCase());
    }
  }
  return null;
}

function u32(b: string[]) {
  return (parseInt(b[0], 16) << 24) | (parseInt(b[1], 16) << 16) | (parseInt(b[2], 16) << 8) | parseInt(b[3], 16);
}

// Standard OBD-II Mode 01 PIDs (queried individually for maximum ECU/ELM327 compatibility)
const PIDS_ALL = '0101 0104 0105 010C 010D 0111 012F 0151';

function decodePid51(code: number): { label: string; active?: Fuel } | null {
  if (code === 0x06) return { label: 'CNG (OBD 01 51: 0x06)', active: 'cng' };
  if (code === 0x0D) return { label: 'Bi-fuel CNG (OBD 01 51: 0x0D)', active: 'cng' };
  if (code === 0x01) return { label: 'Petrol (OBD 01 51: 0x01)', active: 'petrol' };
  if (code === 0x09) return { label: 'Bi-fuel Petrol (OBD 01 51: 0x09)', active: 'petrol' };
  if (code === 0x11) return { label: 'Hybrid Petrol (OBD 01 51: 0x11)', active: 'petrol' };
  if (code === 0x05) return { label: 'LPG (OBD 01 51: 0x05)' };
  if (code === 0x0C) return { label: 'Bi-fuel LPG (OBD 01 51: 0x0C)' };
  if (code === 0x04) return { label: 'Diesel (OBD 01 51: 0x04)' };
  if (code === 0x02 || code === 0x03 || code === 0x0A || code === 0x0B) {
    return { label: `Alcohol/Flex (OBD 01 51: 0x${code.toString(16).toUpperCase().padStart(2, '0')})` };
  }
  return null;
}

const PID_BYTE_LEN: Record<string, number> = {
  '00': 4, '20': 4, '40': 4, '60': 4, '80': 4, 'A0': 4,
  '01': 4, '04': 1, '05': 1, '06': 1, '07': 1, '0C': 2,
  '0D': 1, '11': 1, '31': 2, '51': 1, 'A6': 4,
};

function parseAllPidReplies(raw: string, pidHex: string): number[][] {
  const targetPid = pidHex.toUpperCase();
  const maxLen = PID_BYTE_LEN[targetPid] ?? 8;
  const lines = raw
    .replace(/>/g, '\n')
    .split(/\r?\n|\r/g)
    .map(s => s.trim())
    .filter(Boolean);
  const out: number[][] = [];
  for (const ln of lines) {
    const tokens = normalizeHexLine(ln).map(t => t.toUpperCase());
    for (let i = 0; i + 1 < tokens.length; i++) {
      if (tokens[i] === '41' && tokens[i + 1] === targetPid) {
        const vals: number[] = [];
        for (let j = i + 2; j < tokens.length && vals.length < maxLen; j++) {
          const h = tokens[j];
          if (!/^[0-9A-F]{2}$/.test(h)) break;
          vals.push(parseInt(h, 16));
        }
        if (vals.length > 0) out.push(vals);
        i += vals.length + 1;
      }
    }
  }
  return out;
}

function parseSinglePid(raw: string, pidHex: string): number[] | null {
  const all = parseAllPidReplies(raw, pidHex);
  return all.length > 0 ? all[0] : null;
}

function decodeDtcBytes(hexBytes: string[]): string[] {
  const clean = hexBytes.filter(b => /^[0-9A-F]{2}$/.test(b));
  // On CAN (ISO 15765-4), byte 0 after 43 is the DTC count (leaving an even number of DTC bytes).
  const startIdx = clean.length % 2 === 1 ? 1 : 0;
  const prefixes = ['P', 'C', 'B', 'U'] as const;
  const codes: string[] = [];
  for (let i = startIdx; i + 1 < clean.length; i += 2) {
    const b0 = parseInt(clean[i], 16);
    const b1 = parseInt(clean[i + 1], 16);
    if (b0 === 0 && b1 === 0) continue; // padding
    const p = prefixes[(b0 >> 6) & 0x03];
    const d1 = (b0 >> 4) & 0x03;
    const d2 = (b0 & 0x0f).toString(16).toUpperCase();
    const rest = b1.toString(16).toUpperCase().padStart(2, '0');
    codes.push(`${p}${d1}${d2}${rest}`);
  }
  return codes;
}

function notificationToBytes(val: unknown): Uint8Array | null {
  if (!val) return null;
  if (val instanceof DataView) {
    return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  }
  if (ArrayBuffer.isView(val)) {
    return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  }
  if (val instanceof ArrayBuffer) {
    return new Uint8Array(val);
  }
  return null;
}

function cleanLog(s: string): string {
  return s.replace(/[\r\n>]/g, ' ').replace(/\s+/g, ' ').trim() || 'empty';
}

// ---------- GATT (Web Bluetooth) ELM327 ----------
export interface GattPick {
  service: string;
  uuid: string;
  writable: boolean;
  notifiable: boolean;
}

export async function discoverScanner(): Promise<{
  device: any;
  services: any[];
  writes: any[];
  notifies: any[];
}> {
  const bt = (navigator as any).bluetooth;
  if (!bt) throw new Error('Web Bluetooth not available in this browser.');
  const device = await bt.requestDevice({ acceptAllDevices: true });
  await device.gatt.connect();
  const services: any[] = await device.gatt.getPrimaryServices();
  const writes: any[] = [];
  const notifies: any[] = [];
  for (const s of services) {
    const chars: any[] = await s.getCharacteristics();
    for (const c of chars) {
      if (c.properties.write || c.properties.writeWithoutResponse) writes.push(c);
      if (c.properties.notify || c.properties.indicate) notifies.push(c);
    }
  }
  if (writes.length === 0) throw new Error('No writable characteristics found - this device may be a classic (non-BLE) Bluetooth adapter. Classic BT does not work in browsers.');
  return { device, services, writes, notifies };
}

export class GattObd implements ObdSource {
  readonly label: string;
  private dev: any;
  private writeChar: any;
  private writeChars: any[];
  private notifyChars: any[];
  private preferNoResp = false;
  private buf = '';
  private pending: { timer: ReturnType<typeof setTimeout>; resolve: (s: string) => void } | null = null;
  private queue: Promise<void> = Promise.resolve();
  private pollCount = 0;
  private txCount = 0;
  private rxCount = 0;
  private rxBytes = 0;
  private rxErrCount = 0;
  private lastWriteErr = '';
  private lastMil = false;
  private lastOdoKm = 0;
  private lastActiveFuel: Fuel = 'petrol';
  private lastFuelCode: number | null = null;
  private lastFuelType = 'Standard OBD-II';
  private lastCoolant = 0;
  private lastVoltage = 0;
  private closed = false;
  private capsScanned = false;
  private supportedPids: Set<string> | null = null;
  private enc = new TextEncoder();
  private onNotify = (e: Event) => {
    this.rxCount++;
    try {
      const rawVal = (e as any).target?.value;
      const bytes = notificationToBytes(rawVal);
      if (!bytes) {
        this.rxErrCount++;
        if (this.rxErrCount <= 3) {
          logEvent('warn', 'obd-rx', `Unexpected notification value type: ${typeof rawVal}`);
        }
        return;
      }
      this.rxBytes += bytes.byteLength;
      let s = '';
      for (let i = 0; i < bytes.byteLength; i++) s += String.fromCharCode(bytes[i]);
      this.buf += s;
      if (this.pending && this.buf.includes('>')) {
        clearTimeout(this.pending.timer);
        const out = this.buf;
        this.buf = '';
        const resolve = this.pending.resolve;
        this.pending = null;
        resolve(out);
      }
    } catch (err) {
      this.rxErrCount++;
      if (this.rxErrCount <= 3) {
        logEvent('error', 'obd-rx', 'Failed to decode BLE notification', err);
      }
    }
  };

  constructor(dev: any, writeChars: any[], notifyChars: any[], label: string) {
    this.dev = dev;
    this.writeChars = writeChars;
    this.writeChar = writeChars[0];
    this.notifyChars = notifyChars;
    this.label = label;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async rawOnUnlocked(char: any, cmd: string, timeoutMs = 1100, preferNoResp = false): Promise<string> {
    if (this.closed) return '';
    const cleanCmd = cmd.replace(/\s+/g, '');
    this.buf = '';
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.resolve('');
      this.pending = null;
    }
    const text = cleanCmd + '\r';
    const value = this.enc.encode(text);
    this.txCount++;

    let wrote = false;
    const writeWithMode = async (noResp: boolean) => {
      if (noResp && char.properties.writeWithoutResponse) {
        await char.writeValueWithoutResponse(value);
        return true;
      }
      if (!noResp && char.properties.write) {
        await char.writeValue(value);
        return true;
      }
      return false;
    };

    try {
      wrote = await writeWithMode(preferNoResp);
      if (!wrote) wrote = await writeWithMode(!preferNoResp);
    } catch (e: any) {
      this.lastWriteErr = e?.message || String(e);
      try {
        wrote = await writeWithMode(!preferNoResp);
      } catch (e2: any) {
        this.lastWriteErr = e2?.message || String(e2);
      }
    }
    if (!wrote) return '';

    let timedOut = false;
    const out = await new Promise<string>(res => {
      this.pending = {
        timer: setTimeout(() => {
          timedOut = true;
          const b = this.buf;
          this.buf = '';
          this.pending = null;
          res(b);
        }, timeoutMs),
        resolve: res,
      };
    });
    this.pending = null;

    if (timedOut) {
      // Wait slightly longer so a busy ELM327 finishes sending '>' instead of aborting with STOPPED
      await new Promise(r => setTimeout(r, 150));
      this.buf = '';
    }
    return out;
  }

  private rawOn(char: any, cmd: string, timeoutMs = 1100, preferNoResp = false): Promise<string> {
    return this.enqueue(() => this.rawOnUnlocked(char, cmd, timeoutMs, preferNoResp));
  }

  private raw(cmd: string, timeoutMs = 1100): Promise<string> {
    return this.enqueue(() => this.rawOnUnlocked(this.writeChar, cmd, timeoutMs, this.preferNoResp));
  }

  private async discoverCapabilities(): Promise<void> {
    if (this.capsScanned || this.closed) return;
    const bases = [0x00, 0x20, 0x40, 0x60, 0x80, 0xA0];
    const found = new Set<string>();
    let gotAny = false;

    for (const base of bases) {
      const pidHex = base.toString(16).toUpperCase().padStart(2, '0');
      const rep = await this.raw(`01${pidHex}`, base === 0x00 ? 4500 : 1400);
      // Merge ALL responding ECUs (e.g. BOTH 7E9 Hybrid/TCM AND 7E8 Engine ECM — not just the first!)
      const replies = parseAllPidReplies(rep, pidHex).filter(d => d.length >= 4);
      if (replies.length === 0) break;
      gotAny = true;
      let mergedMask = 0;
      for (const data of replies) {
        const mask = (((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0);
        mergedMask = (mergedMask | mask) >>> 0;
      }
      for (let i = 0; i < 32; i++) {
        if ((mergedMask & (1 << (31 - i))) !== 0) {
          found.add((base + i + 1).toString(16).toUpperCase().padStart(2, '0'));
        }
      }
      // Continue scanning if ANY ECU advertises the next PID range (bit 0)
      if ((mergedMask & 1) === 0) break;
    }

    if (!gotAny) return;
    this.capsScanned = true;
    this.supportedPids = found;
    if (!found.has('51')) {
      this.lastFuelType = '0151 not supported by ECU';
    }
    const sorted = [...found].sort();
    logEvent(
      'info',
      'obd-pids',
      `${sorted.length} Mode 01 PIDs supported across all ECUs (51=${found.has('51') ? 'yes' : 'no'}, A6=${found.has('A6') ? 'yes' : 'no'}, 06=${found.has('06') ? 'yes' : 'no'}, 07=${found.has('07') ? 'yes' : 'no'}, 31=${found.has('31') ? 'yes' : 'no'})`,
      sorted.join(' '),
    );

    // Explicitly probe key fuel/distance PIDs & headers once so we know exactly what 7E8 vs 7E9 returns
    await this.raw('ATH1', 800);
    const ecuRaw = await this.raw('010D', 1500);
    const p51Raw = await this.raw('0151', 1500);
    const pA6Raw = await this.raw('01A6', 1500);
    const p31Raw = await this.raw('0131', 1500);
    await this.raw('ATH0', 800);
    logEvent('info', 'obd-ecus', 'ECU header scan (010D)', cleanLog(ecuRaw));
    logEvent(
      'info',
      'obd-probe',
      'Direct probe 0151 / 01A6 / 0131',
      `51:[${cleanLog(p51Raw)}] A6:[${cleanLog(pA6Raw)}] 31:[${cleanLog(p31Raw)}]`,
    );
  }

  async start(): Promise<void> {
    const subStatus: string[] = [];
    for (const nc of this.notifyChars) {
      try {
        await nc.startNotifications();
        nc.addEventListener('characteristicvaluechanged', this.onNotify);
        subStatus.push(`${nc.uuid}:ok`);
      } catch (e: any) {
        subStatus.push(`${nc.uuid}:err(${e?.message || e})`);
      }
    }

    // Probe each writable characteristic with ATI (prefer W with flow control over WNR) and keep the winning mode
    let probed = '';
    for (const wc of this.writeChars) {
      for (const noResp of [false, true]) {
        if (noResp && !wc.properties.writeWithoutResponse) continue;
        if (!noResp && !wc.properties.write) continue;
        const rep = await this.rawOn(wc, 'ATI', 1000, noResp);
        if (rep.trim().length > 0) {
          this.writeChar = wc;
          this.preferNoResp = noResp;
          probed = `ok:${wc.uuid}(noResp=${noResp})->${cleanLog(rep)}`;
          break;
        }
      }
      if (probed) break;
    }

    const z = await this.raw('ATZ', 2500);
    let e0 = await this.raw('ATE0', 900);
    if (!/ok/i.test(e0)) e0 = await this.raw('ATE0', 900);
    const l0 = await this.raw('ATL0', 900);
    const s1 = await this.raw('ATS1', 900);
    const sp0 = await this.raw('ATSP0', 900);
    const p00 = await this.raw('0100', 5000); // wake & auto-search protocol
    logEvent(
      'info',
      'obd-init',
      `probe=${probed || 'none'} | tx=${this.txCount} rx=${this.rxCount}(${this.rxBytes}B) | ATZ=${cleanLog(z)} | 0100=${cleanLog(p00)}`,
      `sub=[${subStatus.join(',')}] wChar=${this.writeChar?.uuid} noResp=${this.preferNoResp} wErr=${this.lastWriteErr || 'none'} rxErr=${this.rxErrCount} E0=${cleanLog(e0)} L0=${cleanLog(l0)} S1=${cleanLog(s1)} SP0=${cleanLog(sp0)}`,
    );
    if (parseSinglePid(p00, '00')) {
      await this.discoverCapabilities();
    }
  }

  async readAll(): Promise<Sample> {
    // Query individual standard PIDs (serialized via mutex) for maximum ECU/ELM327 clone compatibility
    if (this.closed) {
      throw new Error('OBD connection closed');
    }

    const hasPid = (pid: string) => this.supportedPids == null || this.supportedPids.has(pid);

    const rRpm = await this.raw('010C', 1100);
    const rSpd = await this.raw('010D', 1100);
    const rCool = await this.raw('0105', 1100);
    const rLoad = await this.raw('0104', 1100);
    const rThr = await this.raw('0111', 1100);
    const queryFuel = hasPid('51');
    const rFuel = queryFuel ? await this.raw('0151', 1100) : '';
    const rVolt = await this.raw('ATRV', 900);
    // Query odometer (01A6) only when supported (every 5th poll to keep live refresh snappy)
    const queryOdo = hasPid('A6') && this.pollCount % 5 === 0;
    const rOdo = queryOdo ? await this.raw('01A6', 1100) : '';

    // Once ECU wakes up (first valid RPM/speed reply), run one-time PID & multi-ECU discovery
    const rpmB = parseSinglePid(rRpm, '0C');
    const spdB = parseSinglePid(rSpd, '0D');
    if (!this.capsScanned && (rpmB || spdB)) {
      await this.discoverCapabilities();
    }

    // Log fuel trims (STFT/LTFT) if supported so Petrol <-> CNG shifts show up even without 0151
    const wantTrims = this.capsScanned && (this.pollCount < 3 || this.pollCount % 10 === 0);
    const rStft = wantTrims && this.supportedPids?.has('06') ? await this.raw('0106', 900) : '';
    const rLtft = wantTrims && this.supportedPids?.has('07') ? await this.raw('0107', 900) : '';
    const coolB = parseSinglePid(rCool, '05');
    const loadB = parseSinglePid(rLoad, '04');
    const thrB = parseSinglePid(rThr, '11');
    const fuelB = queryFuel ? parseSinglePid(rFuel, '51') : null;
    const odoB = queryOdo ? parseSinglePid(rOdo, 'A6') : null;
    const stftB = rStft ? parseSinglePid(rStft, '06') : null;
    const ltftB = rLtft ? parseSinglePid(rLtft, '07') : null;

    const rpm = rpmB && rpmB.length >= 2 ? Math.round(((rpmB[0] << 8) | rpmB[1]) / 4) : 0;
    const speed = spdB && spdB.length >= 1 ? spdB[0] : 0;
    if (coolB && coolB.length >= 1) this.lastCoolant = coolB[0] - 40;
    const coolant = this.lastCoolant;
    const load = loadB && loadB.length >= 1 ? Math.round((loadB[0] / 255) * 100) : 0;
    const throttle = thrB && thrB.length >= 1 ? Math.round((thrB[0] / 255) * 100) : 0;

    const vMatch = rVolt.match(/(\d{1,2}\.\d)/);
    if (vMatch) this.lastVoltage = parseFloat(vMatch[1]);
    const voltage = this.lastVoltage;

    if (odoB && odoB.length >= 4) {
      this.lastOdoKm = (((odoB[0] << 24) | (odoB[1] << 16) | (odoB[2] << 8) | odoB[3]) >>> 0) * 0.1;
    }

    const fuelCode = fuelB && fuelB.length >= 1 ? fuelB[0] : null;
    const p51 = fuelCode !== null ? decodePid51(fuelCode) : null;
    if (fuelCode !== null) {
      const prevCode = this.lastFuelCode;
      const nextFuel = p51?.active ?? this.lastActiveFuel;
      const nextLabel = p51?.label ?? `OBD Fuel 0x${fuelCode.toString(16).toUpperCase().padStart(2, '0')}`;
      if (prevCode !== null && prevCode !== fuelCode) {
        logEvent(
          'info',
          'obd-fuel',
          `0151 changed 0x${prevCode.toString(16).toUpperCase().padStart(2, '0')} -> 0x${fuelCode.toString(16).toUpperCase().padStart(2, '0')} (${this.lastActiveFuel} -> ${nextFuel})`,
          `cool=${coolant}C rpm=${rpm} spd=${speed} raw=[${cleanLog(rFuel)}]`,
        );
      } else if (prevCode === null) {
        logEvent(
          'info',
          'obd-fuel',
          `Initial 0151=0x${fuelCode.toString(16).toUpperCase().padStart(2, '0')} (${nextFuel})`,
          `label=${nextLabel} raw=[${cleanLog(rFuel)}]`,
        );
      }
      this.lastFuelCode = fuelCode;
      this.lastActiveFuel = nextFuel;
      this.lastFuelType = nextLabel;
    }
    const activeFuel: Fuel = this.lastActiveFuel;

    // Log raw OBD replies on first 3 polls and every 10th poll for diagnostics
    if (this.pollCount < 3 || this.pollCount % 10 === 0) {
      const stft = stftB && stftB.length >= 1 ? ((stftB[0] - 128) * 100 / 128).toFixed(1) : null;
      const ltft = ltftB && ltftB.length >= 1 ? ((ltftB[0] - 128) * 100 / 128).toFixed(1) : null;
      logEvent(
        'info',
        'obd-data',
        `#${this.pollCount} tx=${this.txCount} rx=${this.rxCount}(${this.rxBytes}B) rpm=${rpm} spd=${speed} cool=${coolant} V=${voltage} fuel=${activeFuel}(${fuelCode !== null ? '0x' + fuelCode.toString(16).toUpperCase().padStart(2, '0') : (queryFuel ? 'miss' : 'unsupported')})${stft !== null ? ` STFT=${stft}%` : ''}${ltft !== null ? ` LTFT=${ltft}%` : ''}`,
        `0C:[${cleanLog(rRpm)}] 0D:[${cleanLog(rSpd)}] 05:[${cleanLog(rCool)}] 51:[${queryFuel ? cleanLog(rFuel) : 'skip'}] RV:[${cleanLog(rVolt)}] A6:[${queryOdo ? cleanLog(rOdo) : 'skip'}] wErr=${this.lastWriteErr || 'none'} rxErr=${this.rxErrCount}`,
      );
    }
    this.pollCount++;

    return {
      t: Date.now(),
      speed,
      rpm,
      load,
      coolant,
      throttle,
      voltage,
      fuelPct: 0,
      odometer: Math.round(this.lastOdoKm),
      fuelType: this.lastFuelType,
      activeFuel,
      mil: this.lastMil,
    };
  }

  async readFaults(): Promise<FaultSample[]> {
    const raw03 = await this.raw('03', 1500);
    const raw01 = await this.raw('0101', 1000);
    const codes: string[] = [];

    const b03 = parseResponse(raw03, '43');
    if (b03) codes.push(...decodeDtcBytes(b03));

    // Mode 01 PID 01 byte A bit 7 is MIL (check-engine light), NOT fault codes
    const p01 = parseSinglePid(raw01, '01');
    if (p01 && p01.length >= 1) {
      this.lastMil = (p01[0] & 0x80) !== 0;
    }

    logEvent('info', 'obd-dtc', `mil=${this.lastMil} codes=${codes.join(',') || 'none'}`, `03:[${cleanLog(raw03)}] 0101:[${cleanLog(raw01)}]`);
    return [...new Set(codes)].map(code => ({ code, text: explainDtc(code) }));
  }

  async clearFaults(): Promise<void> {
    const rep = await this.raw('04', 1500);
    this.lastMil = false;
    logEvent('info', 'obd-dtc', `Cleared faults`, `04:[${cleanLog(rep)}]`);
  }

  async readVin(): Promise<string | undefined> {
    const raw = await this.raw('0902', 2000);
    const lines = raw
      .replace(/>/g, '\n')
      .split(/\r?\n|\r/g)
      .map(s => s.trim())
      .filter(Boolean);
    const collected: string[] = [];
    for (const ln of lines) {
      const toks = normalizeHexLine(ln).map(t => t.toUpperCase());
      if (toks[0] === '49' && toks[1] === '02') {
        collected.push(...toks.slice(3)); // skip 49 02 01
      } else if (collected.length > 0 && toks.every(t => /^[0-9A-F]{2}$/.test(t))) {
        collected.push(...toks);
      }
    }
    const chars = collected
      .filter(b => /^[0-9A-F]{2}$/.test(b))
      .map(b => parseInt(b, 16))
      .filter(n => n >= 0x20 && n <= 0x7e)
      .map(n => String.fromCharCode(n))
      .join('');
    const match = chars.match(/[A-HJ-NPR-Z0-9]{17}/);
    logEvent('info', 'obd-vin', match ? `VIN=${match[0]}` : 'VIN unavailable', `0902:[${cleanLog(raw)}]`);
    return match ? match[0] : undefined;
  }

  async validate(): Promise<ObdValidation> {
    const idRaw = cleanLog(await this.raw('ATI', 1000));
    const rvRaw = cleanLog(await this.raw('ATRV', 800));
    const dpnRaw = cleanLog(await this.raw('ATDPN', 800));
    const pidResp = await this.raw('0100', 3500);
    const pidRaw = cleanLog(pidResp);

    const adapterOk = idRaw !== 'empty' && (/elm|stn|obd|vgate|vlink|konnwei/i.test(idRaw) || idRaw.length >= 3);
    const vMatch = rvRaw.match(/(\d{1,2}\.\d)\s*V?/i);
    const pinVoltage = vMatch ? `${vMatch[1]} V` : undefined;
    const protocol = dpnRaw !== 'empty' && !/error|\?/i.test(dpnRaw) ? dpnRaw.replace(/^A/, '') : 'Auto';

    const p00 = parseResponse(pidResp, '41');
    const ecuResponding = Boolean(p00 && p00.length >= 5 && !/no data|unable|error/i.test(pidRaw));
    const supportedPids: string[] = [];
    if (p00 && p00.length >= 5) {
      const mask = u32(p00.slice(1, 5));
      const names: [number, string][] = [
        [0x80000000, '01 MIL'], [0x08000000, '05 Coolant'], [0x00100000, '0C RPM'],
        [0x00080000, '0D Speed'], [0x00010000, '10 MAF'], [0x00008000, '11 Throttle'],
      ];
      for (const [bit, name] of names) if (mask & bit) supportedPids.push(name);
    }

    const message = !adapterOk
      ? 'Device did not reply to ATI — verify this is an ELM327 BLE adapter.'
      : !ecuResponding
        ? 'Adapter OK, but car ECU did not reply to 0100 — turn ignition ON.'
        : `Adapter & ECU verified (${supportedPids.length || 'standard'} PIDs active).`;

    logEvent('info', 'obd-validate', message, `ATI=${idRaw} RV=${rvRaw} DPN=${dpnRaw} 0100=${pidRaw}`);

    return {
      adapterOk,
      adapterId: idRaw !== 'empty' ? idRaw : this.label,
      pinVoltage,
      protocol,
      ecuResponding,
      supportedPids,
      message,
    };
  }

  close(): void {
    this.closed = true;
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.resolve('');
      this.pending = null;
    }
    try {
      for (const nc of this.notifyChars) {
        nc?.removeEventListener('characteristicvaluechanged', this.onNotify);
      }
      this.dev?.gatt?.disconnect();
    } catch { /* already gone */ }
  }
}

export { PIDS_ALL };
