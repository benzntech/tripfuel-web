// OBD-II layer for TripFuel PWA.
// Two sources: ELM327 over Web Bluetooth (BLE GATT, classic-BT adapters don't work in
// browsers) and a simulated car for testing without hardware.

import type { Fuel } from './db';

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
const hex2 = (n: number) => n.toString(16).toUpperCase().padStart(2, '0');

function parseResponse(raw: string, modeByte: string): string[] | null {
  const target = modeByte.toUpperCase().padStart(2, '0');
  const lines = raw.split(/\s{2,}|\n/g).map(s => s.replace(/^>?\s*/, '').trim()).filter(Boolean);
  for (const ln of lines) {
    const bytes = ln.split(/\s+/);
    if (bytes[0] === target) return bytes.slice(1).filter(Boolean);
  }
  return null;
}

function u32(b: string[]) {
  return (parseInt(b[0], 16) << 24) | (parseInt(b[1], 16) << 16) | (parseInt(b[2], 16) << 8) | parseInt(b[3], 16);
}

// Standard OBD-II Mode 01 PIDs (queried individually for maximum ECU/ELM327 compatibility)
const PIDS_ALL = '01 01 04 05 0C 0D 11 2F 51';

function decodePid51(code: number): { label: string; active: Fuel } | null {
  if (code === 0x06 || code === 0x0B || code === 0x0C) return { label: 'CNG (OBD 01 51)', active: 'cng' };
  if (code === 0x01 || code === 0x02 || code === 0x03 || code === 0x04) return { label: 'Petrol (OBD 01 51)', active: 'petrol' };
  if (code === 0x09 || code === 0x0A || code === 0x11) return { label: 'Bi-fuel Petrol/CNG', active: 'cng' };
  return null;
}

function parseSinglePid(raw: string, pidHex: string): number[] | null {
  const clean = raw.replace(/[\r\n>]/g, ' ').trim();
  const lines = clean.split(/(?=41\s)/g);
  for (const ln of lines) {
    const tokens = ln.trim().split(/\s+/);
    if (tokens[0]?.toUpperCase() === '41' && tokens[1]?.toUpperCase() === pidHex.toUpperCase()) {
      return tokens.slice(2).map(h => parseInt(h, 16)).filter(n => !Number.isNaN(n));
    }
  }
  return null;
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
  if (!bt) throw new Error('Web Bluetooth not available in this browser. Use Chrome on Android or desktop, or the simulated car.');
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
  private notifyChar: any;
  private buf = '';
  private pending: { timer: ReturnType<typeof setTimeout>; resolve: (s: string) => void } | null = null;
  private enc = new TextEncoder();
  private onNotify = (e: Event) => {
    const dv = new DataView((e as any).target.value);
    let s = '';
    for (let i = 0; i < dv.byteLength; i++) s += String.fromCharCode(dv.getUint8(i));
    this.buf += s;
    if (this.pending && this.buf.includes('>')) {
      clearTimeout(this.pending.timer);
      const out = this.buf;
      this.buf = '';
      const resolve = this.pending.resolve;
      this.pending = null;
      resolve(out);
    }
  };

  constructor(dev: any, writeChar: any, notifyChar: any, label: string) {
    this.dev = dev;
    this.writeChar = writeChar;
    this.notifyChar = notifyChar;
    this.label = label;
  }

  private async raw(cmd: string, timeoutMs = 700): Promise<string> {
    this.buf = '';
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.resolve(this.buf);
      this.pending = null;
    }
    const text = cmd + '\r';
    const value = this.enc.encode(text);
    if (this.writeChar.properties.writeWithoutResponse) await this.writeChar.writeValueWithoutResponse(value);
    else await this.writeChar.writeValue(value);
    const out = await new Promise<string>(res => {
      this.pending = {
        timer: setTimeout(() => { const b = this.buf; this.buf = ''; this.pending = null; res(b); }, timeoutMs),
        resolve: res,
      };
    });
    this.pending = null;
    return out;
  }

  async start(): Promise<void> {
    await this.notifyChar.startNotifications();
    this.notifyChar.addEventListener('characteristicvaluechanged', this.onNotify);
    await this.raw('AT Z', 1200);
    await this.raw('AT E0', 500);
    await this.raw('AT L0', 500);
    await this.raw('AT SP 0', 500);
    await this.raw('01 00', 1200); // wake & lock protocol
  }

  async readAll(): Promise<Sample> {
    // Query individual standard PIDs so all ECUs (including Maruti XL6) & ELM327 clones respond reliably
    const [rRpm, rSpd, rCool, rLoad, rThr, rFuel, rVolt, rOdo] = [
      await this.raw('01 0C', 450),
      await this.raw('01 0D', 450),
      await this.raw('01 05', 450),
      await this.raw('01 04', 450),
      await this.raw('01 11', 450),
      await this.raw('01 51', 450),
      await this.raw('AT RV', 450),
      await this.raw('01 A6', 450), // standard OBD-II odometer (km * 0.1)
    ];

    const rpmB = parseSinglePid(rRpm, '0C');
    const spdB = parseSinglePid(rSpd, '0D');
    const coolB = parseSinglePid(rCool, '05');
    const loadB = parseSinglePid(rLoad, '04');
    const thrB = parseSinglePid(rThr, '11');
    const fuelB = parseSinglePid(rFuel, '51');
    const odoB = parseSinglePid(rOdo, 'A6');

    const rpm = rpmB && rpmB.length >= 2 ? Math.round(((rpmB[0] << 8) | rpmB[1]) / 4) : 0;
    const speed = spdB && spdB.length >= 1 ? spdB[0] : 0;
    const coolant = coolB && coolB.length >= 1 ? coolB[0] - 40 : 0;
    const load = loadB && loadB.length >= 1 ? Math.round((loadB[0] / 255) * 100) : 0;
    const throttle = thrB && thrB.length >= 1 ? Math.round((thrB[0] / 255) * 100) : 0;

    const vMatch = rVolt.match(/(\d{1,2}\.\d)/);
    const voltage = vMatch ? parseFloat(vMatch[1]) : 0;

    const odoKm = odoB && odoB.length >= 4
      ? (((odoB[0] << 24) | (odoB[1] << 16) | (odoB[2] << 8) | odoB[3]) >>> 0) * 0.1
      : 0;

    const p51 = fuelB && fuelB.length >= 1 ? decodePid51(fuelB[0]) : null;
    const activeFuel: Fuel = p51?.active ?? 'petrol';

    return {
      t: Date.now(),
      speed,
      rpm,
      load,
      coolant,
      throttle,
      voltage,
      fuelPct: 0,
      odometer: Math.round(odoKm),
      fuelType: p51?.label ?? (fuelB ? `OBD Fuel 0x${fuelB[0].toString(16)}` : 'Standard OBD-II'),
      activeFuel,
      mil: false,
    };
  }

  async readFaults(): Promise<FaultSample[]> {
    const raw03 = await this.raw('03 00');
    const raw01 = await this.raw('01 01');
    const codes: string[] = [];
    const b03 = parseResponse(raw03, '43');
    if (b03 && b03.length >= 2) {
      const n = parseInt(b03[0], 16);
      for (let i = 1; i + 1 < b03.length && i / 2 < n; i += 2) {
        codes.push('P' + b03[i] + b03[i + 1]);
      }
    }
    const b01 = parseResponse(raw01, '41');
    if (b01 && b01.length >= 2) {
      for (let i = 1; i + 1 < b01.length; i += 2) codes.push('P' + b01[i] + b01[i + 1]);
    }
    return [...new Set(codes)].map(code => ({ code, text: explainDtc(code) }));
  }

  async clearFaults(): Promise<void> {
    await this.raw('04 01');
  }

  async readVin(): Promise<string | undefined> {
    const raw = await this.raw('09 02');
    const bytes = parseResponse(raw, '49');
    if (!bytes || bytes.length < 18) return undefined;
    const chars = bytes.slice(1, 18).map(b => String.fromCharCode(parseInt(b, 16))).join('');
    return /^[A-HJ-NPR-Z0-9]{17}$/.test(chars) ? chars : undefined;
  }

  async validate(): Promise<ObdValidation> {
    const clean = (s: string) => s.replace(/[\r\n>]/g, ' ').replace(/\s+/g, ' ').trim();
    const idRaw = clean(await this.raw('AT I'));
    const rvRaw = clean(await this.raw('AT RV'));
    const dpnRaw = clean(await this.raw('AT DPN'));
    const pidRaw = clean(await this.raw('01 00'));

    const adapterOk = /elm|stn|obd|vgate|vlink|konnwei/i.test(idRaw) || idRaw.length >= 3;
    const vMatch = rvRaw.match(/(\d{1,2}\.\d)\s*V?/i);
    const pinVoltage = vMatch ? `${vMatch[1]} V` : undefined;
    const protocol = dpnRaw && !/error|\?/i.test(dpnRaw) ? dpnRaw.replace(/^A/, '') : 'Auto';

    const p00 = parseResponse(pidRaw, '41');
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
      ? 'Device did not reply to AT I — verify this is an ELM327 BLE adapter.'
      : !ecuResponding
        ? 'Adapter OK, but car ECU did not reply to 01 00 — turn ignition ON.'
        : `Adapter & ECU verified (${supportedPids.length || 'standard'} PIDs active).`;

    return {
      adapterOk,
      adapterId: idRaw || this.label,
      pinVoltage,
      protocol,
      ecuResponding,
      supportedPids,
      message,
    };
  }

  close(): void {
    try {
      this.notifyChar?.removeEventListener('characteristicvaluechanged', this.onNotify);
      this.dev?.gatt?.disconnect();
    } catch { /* already gone */ }
  }
}

// ---------- simulated car (works everywhere, no hardware) ----------
export class SimObd implements ObdSource {
  readonly label = 'simulated car';
  private t0 = Date.now();
  injectFault = false;
  manualFuel: Fuel | null = null;
  abnormality: 'normal' | 'overheat' | 'lowvolt' = 'normal';

  private async send(cmd: string): Promise<string> {
    await new Promise(r => setTimeout(r, 40));
    const t = (Date.now() - this.t0) / 1000;
    const driving = Math.sin(t / 45) > -0.25;
    const speed = driving ? Math.max(0, 52 + 38 * Math.sin(t / 37) + 6 * Math.sin(t / 5.3)) : 0;
    const rpm = Math.round(750 + speed * 42 + 60 * Math.sin(t / 7));
    const coolant = 88 + 4 * Math.sin(t / 300);
    const v = 14.0 + 0.25 * Math.sin(t / 11);
    const thr = Math.min(100, speed / 1.6);
    const odo = 48213 + t / 3600 * 40;
    switch (cmd) {
      case 'AT Z':
      case 'AT E0': return 'OK';
      case '03 00': return this.injectFault ? '43 04 20 04 20' : '43 00';
      case '04 01': this.injectFault = false; return '44 01';
      default: {
        const pids = (cmd.match(/\w\w/g) ?? []).filter(p => p !== '01');
        const vals: string[] = [];
        for (const p of pids) {
          if (p === '04') vals.push(hex2(Math.round(v * 2)));
          else if (p === '0C') { const n = Math.round(rpm / 4); vals.push(hex2((n >> 8) & 255), hex2(n & 255)); }
          else if (p === '0D') vals.push(hex2(Math.round(coolant) + 40));
          else if (p === '0E') vals.push(hex2(Math.round(speed)));
          else if (p === '11') vals.push(hex2(Math.round(thr * 2.55)));
          else if (p === '2F') vals.push('80');
          else if (p === '1D') {
            const n = Math.round(odo * 1000);
            vals.push(hex2((n >> 24) & 255), hex2((n >> 16) & 255), hex2((n >> 8) & 255), hex2(n & 255));
          } else vals.push('FF');
        }
        return '41 ' + vals.join(' ');
      }
    }
  }

  async start() { /* nothing to init */ }
  async readAll(): Promise<Sample> {
    await new Promise(r => setTimeout(r, 40));
    const now = Date.now();
    const t = (now - this.t0) / 1000;
    const speed = Math.max(0, Math.round(44 + 28 * Math.sin(t / 12) + 8 * Math.sin(t / 3.1)));
    const rpm = Math.round(780 + speed * 38 + 120 * Math.sin(t / 4.5));
    const coolant = this.abnormality === 'overheat' ? 112 : Math.round(87 + 3 * Math.sin(t / 60));
    const voltage = this.abnormality === 'lowvolt' ? 11.6 : +(14.0 + 0.2 * Math.sin(t / 9)).toFixed(1);
    const throttle = Math.min(100, Math.max(12, Math.round(speed * 0.9 + 10)));
    const load = Math.min(100, Math.max(15, Math.round(speed * 0.85 + 14)));
    const odometer = +(48213 + (t / 3600) * 40).toFixed(2);
    // Simulate realistic warm-up auto-conversion: starts on Petrol, converts to CNG after 5s (or manual override)
    const activeFuel: Fuel = this.manualFuel ?? (t < 5 ? 'petrol' : 'cng');
    return {
      t: now,
      speed,
      rpm,
      load,
      coolant: this.abnormality === 'overheat' ? 112 : (t < 5 ? Math.round(52 + t * 5) : coolant),
      throttle,
      voltage,
      fuelPct: 64,
      odometer,
      fuelType: activeFuel === 'cng' ? 'CNG (auto-converted)' : 'Petrol (warm-up)',
      activeFuel,
      mil: this.injectFault,
    };
  }
  async readFaults(): Promise<FaultSample[]> {
    const raw = await this.send('03 00');
    const bytes = parseResponse(raw, '43');
    if (!bytes || bytes.length < 2 || parseInt(bytes[0], 16) === 0) return [];
    const out: FaultSample[] = [];
    for (let i = 1; i + 1 < bytes.length; i += 2) {
      const code = 'P' + bytes[i] + bytes[i + 1];
      out.push({ code, text: explainDtc(code) });
    }
    return out;
  }
  async clearFaults() { await this.send('04 01'); }
  async readVin() { return 'MALC281CLFM012551'; }
  async validate(): Promise<ObdValidation> {
    return {
      adapterOk: true,
      adapterId: 'ELM327 v1.5 (Simulated)',
      pinVoltage: '14.0 V',
      protocol: 'ISO 15765-4 CAN (11/500)',
      ecuResponding: true,
      supportedPids: ['01 MIL', '05 Coolant', '0C RPM', '0D Speed', '11 Throttle', '51 Fuel Type'],
      message: 'Simulated adapter & ECU verified.',
    };
  }
  setFaultDemo(on: boolean) { this.injectFault = on; }
  setFuelDemo(f: Fuel | null) { this.manualFuel = f; }
  setAbnormalityDemo(mode: 'normal' | 'overheat' | 'lowvolt') { this.abnormality = mode; }
}

export { PIDS_ALL };
