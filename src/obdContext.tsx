import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { db } from './db';
import type { Fuel, FuelSwitchEvent } from './db';
import { GattObd, type FaultSample, type ObdSource, type ObdValidation, type Sample } from './obd';
import { logEvent } from './logger';

type Hist = {
  speed: number[];
  rpm: number[];
  load: number[];
  coolant: number[];
  throttle: number[];
  voltage: number[];
};

const emptyHist = (): Hist => ({
  speed: [], rpm: [], load: [], coolant: [], throttle: [], voltage: [],
});
const keep = (a: number[], v: number) => (a.length >= 60 ? [...a.slice(-59), v] : [...a, v]);

export interface ActiveRec {
  vehicleId: number;
  t0: number;
  odo0: number;
  peakRpm: number;
  topSpeed: number;
  vSum: number;
  n: number;
  distKm: number;
  cngKm: number;
  petrolKm: number;
  lastTick: number;
  movingSec: number;
  stillSec: number;
  buckets: [number, number, number, number, number];
  switches: FuelSwitchEvent[];
}

export interface ObdAlert {
  id: string;
  severity: 'critical' | 'warn';
  title: string;
  detail: string;
}

interface ObdCtxValue {
  source: ObdSource | null;
  cur: Sample | null;
  hist: Hist;
  faults: FaultSample[];
  validation: ObdValidation | null;
  alerts: ObdAlert[];
  dismissedIds: string[];
  vin: string;
  err: string;
  busy: boolean;
  rec: ActiveRec | null;
  switches: FuelSwitchEvent[];
  canBle: boolean;
  startBle: (showAll?: boolean) => Promise<void>;
  disconnect: () => void;
  toggleRecord: (vehicleId: number) => Promise<number | null>;
  refreshFaults: () => Promise<void>;
  clearFaults: () => Promise<void>;
  revalidate: () => Promise<void>;
  dismissAlert: (id: string) => void;
  setVin: (v: string) => void;
}

const ObdCtx = createContext<ObdCtxValue | null>(null);

export function ObdProvider({ children }: { children: ReactNode }) {
  const [source, setSource] = useState<ObdSource | null>(null);
  const [cur, setCur] = useState<Sample | null>(null);
  const [hist, setHist] = useState<Hist>(emptyHist);
  const [faults, setFaults] = useState<FaultSample[]>([]);
  const [validation, setValidation] = useState<ObdValidation | null>(null);
  const [vin, setVin] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [rec, setRec] = useState<ActiveRec | null>(null);
  const [switches, setSwitches] = useState<FuelSwitchEvent[]>([]);
  const [dismissedIds, setDismissedIds] = useState<string[]>([]);
  const lastVibeRef = useRef<string>('');

  const prevFuelRef = useRef<Fuel | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const wakeRef = useRef<any>(null);
  const sourceRef = useRef<ObdSource | null>(null);
  const manualDiscRef = useRef(false);
  const devRef = useRef<any>(null);
  sourceRef.current = source;

  const canBle = typeof navigator !== 'undefined' && 'bluetooth' in navigator;

  // Keep screen awake whenever OBD is connected or recording so iOS/Android doesn't suspend BLE
  useEffect(() => {
    if (!source && !rec) {
      wakeRef.current?.release?.().catch?.(() => {});
      wakeRef.current = null;
      return;
    }
    const wl = (navigator as any).wakeLock;
    if (wl?.request) {
      wl.request('screen').then((s: any) => { wakeRef.current = s; }).catch(() => {});
    }
    return () => {
      wakeRef.current?.release?.().catch?.(() => {});
      wakeRef.current = null;
    };
  }, [Boolean(source), Boolean(rec)]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      sourceRef.current?.close?.();
    };
  }, []);

  // Poll loop stays alive across all app tabs (non-overlapping)
  useEffect(() => {
    if (!source) return;
    let alive = true;
    let inFlight = false;
    let pollErrs = 0;
    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const s = await source.readAll();
        if (!alive) return;
        pollErrs = 0;
        setCur(s);

        // Persist latest OBD fuel & odometer for LogRefuel auto-capture
        try {
          localStorage.setItem('tripfuel_obd_last', JSON.stringify({
            fuel: s.activeFuel,
            odometer: Math.round(s.odometer),
            at: s.t,
          }));
        } catch { /* ignore storage quota */ }

        // Detect Petrol <-> CNG conversion
        let newSwitch: FuelSwitchEvent | null = null;
        if (prevFuelRef.current && prevFuelRef.current !== s.activeFuel) {
          newSwitch = {
            at: new Date(s.t).toISOString(),
            from: prevFuelRef.current,
            to: s.activeFuel,
            odometer: +s.odometer.toFixed(2),
            coolant: Math.round(s.coolant),
          };
          setSwitches(prev => [newSwitch!, ...prev].slice(0, 20));
        }
        prevFuelRef.current = s.activeFuel;

        setHist(h => ({
          speed: keep(h.speed, s.speed),
          rpm: keep(h.rpm, s.rpm),
          load: keep(h.load, s.load),
          coolant: keep(h.coolant, s.coolant),
          throttle: keep(h.throttle, s.throttle),
          voltage: keep(h.voltage, s.voltage),
        }));

        setRec(r => {
          if (!r) return null;
          const now = Date.now();
          const dtSec = Math.max(0.2, Math.min(5, (now - r.lastTick) / 1000));
          const deltaKm = (s.speed * dtSec) / 3600;
          const nextBuckets: [number, number, number, number, number] = [...r.buckets];
          if (s.speed < 1) nextBuckets[0] += dtSec;
          else if (s.speed <= 20) nextBuckets[1] += dtSec;
          else if (s.speed <= 40) nextBuckets[2] += dtSec;
          else if (s.speed <= 60) nextBuckets[3] += dtSec;
          else nextBuckets[4] += dtSec;

          return {
            ...r,
            peakRpm: Math.max(r.peakRpm, s.rpm),
            topSpeed: Math.max(r.topSpeed, s.speed),
            vSum: r.vSum + s.voltage,
            n: r.n + 1,
            distKm: r.distKm + deltaKm,
            cngKm: r.cngKm + (s.activeFuel === 'cng' ? deltaKm : 0),
            petrolKm: r.petrolKm + (s.activeFuel === 'petrol' ? deltaKm : 0),
            lastTick: now,
            movingSec: r.movingSec + (s.speed >= 1 ? dtSec : 0),
            stillSec: r.stillSec + (s.speed < 1 ? dtSec : 0),
            buckets: nextBuckets,
            switches: newSwitch ? [...r.switches, newSwitch] : r.switches,
          };
        });
      } catch (e) {
        pollErrs++;
        if (pollErrs <= 3 || pollErrs % 10 === 0) {
          logEvent('warn', 'obd-poll', `Poll error #${pollErrs}`, e);
        }
      }
      finally { inFlight = false; }
    };
    void tick();
    timerRef.current = setInterval(() => void tick(), 900);
    return () => {
      alive = false;
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [source]);

  const connectGattDevice = async (dev: any) => {
    // Clean up any previous GATT listener instance (e.g. on auto-reconnect)
    if (sourceRef.current) {
      try { sourceRef.current.close?.(); } catch { /* ignore */ }
      sourceRef.current = null;
    }

    const server = await dev.gatt.connect();
    const svcs: any[] = await server.getPrimaryServices();
    const uartPrefixes = ['ffe0', '0000ffe0', 'fff0', '0000fff0', '18f0', '000018f0', '6e400001', 'e7810a71'];
    const isUart = (uuid: string) => uartPrefixes.some(p => uuid.toLowerCase().startsWith(p));
    const orderedSvcs = [...svcs].sort((a, b) => {
      const au = String(a.uuid).toLowerCase();
      const bu = String(b.uuid).toLowerCase();
      const ai = uartPrefixes.findIndex(p => au.startsWith(p));
      const bi = uartPrefixes.findIndex(p => bu.startsWith(p));
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });

    const uartWrites: any[] = [];
    const uartNotifies: any[] = [];
    const otherWrites: any[] = [];
    const otherNotifies: any[] = [];
    const mapSummary: string[] = [];

    for (const s of orderedSvcs) {
      const chars: any[] = await s.getCharacteristics();
      const cDesc: string[] = [];
      const uartSvc = isUart(String(s.uuid));
      for (const c of chars) {
        const p = c.properties;
        const flags = [
          p.read ? 'R' : '',
          p.write ? 'W' : '',
          p.writeWithoutResponse ? 'WNR' : '',
          p.notify ? 'N' : '',
          p.indicate ? 'I' : '',
        ].filter(Boolean).join('/');
        cDesc.push(`${c.uuid}(${flags})`);
        if (p.write || p.writeWithoutResponse) (uartSvc ? uartWrites : otherWrites).push(c);
        if (p.notify || p.indicate) (uartSvc ? uartNotifies : otherNotifies).push(c);
      }
      mapSummary.push(`${s.uuid}:[${cDesc.join(',')}]`);
    }

    const writeChars = uartWrites.length > 0 ? uartWrites : otherWrites;
    const notifyChars = uartNotifies.length > 0 ? uartNotifies : otherNotifies;

    if (writeChars.length === 0 || notifyChars.length === 0) {
      throw new Error('No writable + notifiable OBD characteristic found.');
    }
    logEvent('info', 'obd', `Connected ${dev.name || 'ELM327 BLE'}`, mapSummary.join(' | '));
    const g = new GattObd(dev, writeChars, notifyChars, dev.name || 'ELM327 BLE');
    await g.start();
    prevFuelRef.current = null;
    setSwitches([]);
    // Run initial diagnostics before starting the polling loop to avoid contention
    setFaults(await g.readFaults());
    setValidation(await g.validate());
    const v = await g.readVin?.();
    if (v) setVin(v);
    setSource(g);
  };

  const startBle = async (showAll = false) => {
    setErr('');
    setBusy(true);
    manualDiscRef.current = false;
    try {
      const nav: any = navigator;
      const optServices = [
        '0000ffe0-0000-1000-8000-00805f9b34fb',
        '0000fff0-0000-1000-8000-00805f9b34fb',
        '000018f0-0000-1000-8000-00805f9b34fb',
        'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
        '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
      ];
      // Match only OBD-II BLE adapters (by UART service UUID or common adapter name prefix; case-sensitive in Web Bluetooth)
      const obdNamePrefixes = [
        'OBD', 'obd', 'ELM', 'elm', 'MODAXE', 'Modaxe',
        'Vgate', 'VGATE', 'vLinker', 'V-LINK', 'IOS-Vlink',
        'iCar', 'ICAR', 'VEEPEAK', 'Veepeak', 'KONNWEI', 'Konnwei',
        'Carista', 'M-OBD', 'ScanTool', 'BAFX', 'OBDBLE',
      ];
      const obdFilters = [
        ...optServices.map(s => ({ services: [s] })),
        ...obdNamePrefixes.map(namePrefix => ({ namePrefix })),
      ];
      const options = showAll
        ? { acceptAllDevices: true, optionalServices: optServices }
        : { filters: obdFilters, optionalServices: optServices };
      let dev: any;
      try {
        dev = await nav.bluetooth.requestDevice(options);
      } catch (firstErr: any) {
        if (firstErr?.name === 'NotFoundError' || firstErr === 2 || firstErr?.code === 2) {
          throw firstErr;
        }
        dev = await nav.bluetooth.requestDevice(
          showAll ? { acceptAllDevices: true } : { filters: obdFilters },
        );
      }

      if (devRef.current !== dev) {
        devRef.current = dev;
        dev.addEventListener?.('gattserverdisconnected', async () => {
          if (manualDiscRef.current) return;
          logEvent('warn', 'obd', 'OBD disconnected — attempting auto-reconnect');
          for (let attempt = 1; attempt <= 4; attempt++) {
            if (manualDiscRef.current) return;
            await new Promise(r => setTimeout(r, attempt * 1200));
            try {
              await connectGattDevice(dev);
              setErr('');
              return;
            } catch { /* retry */ }
          }
          setErr('Bluetooth disconnected. Tap Connect to reconnect.');
          setSource(null);
        });
      }

      await connectGattDevice(dev);
    } catch (e: any) {
      const detail = typeof e === 'object' && e !== null
        ? `${e.name ?? ''} ${e.code ?? ''} ${e.message ?? ''}`.trim()
        : String(e);
      const isCancel = e === 2 || e?.code === 2 || e?.name === 'NotFoundError';
      const msg = isCancel
        ? (showAll
          ? 'No BLE OBD adapter selected (or cancelled). Turn car ignition ON and verify Bluetooth/Nearby devices permission is allowed.'
          : 'No matching OBD BLE adapter found (or cancelled). Turn car ignition ON, or tap "Scan all BLE devices" below if your adapter uses a custom name.')
        : (e?.message || `Bluetooth error (${detail})`);
      logEvent('error', 'obd', msg, detail);
      setErr(msg);
    } finally {
      setBusy(false);
    }
  };

  const disconnect = () => {
    manualDiscRef.current = true;
    if (timerRef.current) clearInterval(timerRef.current);
    source?.close?.();
    setSource(null);
    setCur(null);
    setHist(emptyHist());
    setRec(null);
    setValidation(null);
    prevFuelRef.current = null;
  };

  const toggleRecord = async (vehicleId: number): Promise<number | null> => {
    if (!rec) {
      setRec({
        vehicleId,
        t0: Date.now(),
        odo0: cur?.odometer ?? 0,
        peakRpm: cur?.rpm ?? 0,
        topSpeed: cur?.speed ?? 0,
        vSum: cur?.voltage ?? 14,
        n: 1,
        distKm: 0,
        cngKm: 0,
        petrolKm: 0,
        lastTick: Date.now(),
        movingSec: 0,
        stillSec: 0,
        buckets: [0, 0, 0, 0, 0],
        switches: [],
      });
      return null;
    }

    const dur = Math.max(1, Math.round((Date.now() - rec.t0) / 1000));
    const distKm = +Math.max(rec.distKm, (cur?.odometer ?? rec.odo0) - rec.odo0).toFixed(2);
    const cngKm = +rec.cngKm.toFixed(2);
    const petrolKm = +rec.petrolKm.toFixed(2);
    const cngKg = +(cngKm / 18).toFixed(3);
    const petrolL = +(petrolKm / 13).toFixed(3);
    const refuels = await db.refuels.where('vehicleId').equals(vehicleId).toArray();
    const lastCngPrice = refuels.filter(r => r.fuel === 'cng').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.unitPrice ?? 95;
    const lastPetPrice = refuels.filter(r => r.fuel === 'petrol').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.unitPrice ?? 105;
    const costInr = Math.round(cngKg * lastCngPrice + petrolL * lastPetPrice);
    const totalFuel = cngKg + petrolL;
    const mileage = totalFuel > 0 ? +(distKm / totalFuel).toFixed(1) : 0;

    const newId = await db.trips.add({
      vehicleId,
      startOdo: Math.round(rec.odo0),
      endOdo: Math.round(rec.odo0 + distKm),
      durationSec: dur,
      startedAt: new Date(rec.t0).toISOString(),
      faults: faults.length,
      peakRpm: Math.round(rec.peakRpm),
      avgVoltage: +(rec.vSum / Math.max(1, rec.n)).toFixed(2),
      distanceKm: distKm,
      fuelUnits: +totalFuel.toFixed(2),
      costInr,
      mileage,
      topSpeed: Math.round(rec.topSpeed),
      movingSec: Math.round(rec.movingSec),
      stillSec: Math.round(rec.stillSec),
      speedBuckets: rec.buckets.map(b => Math.round(b)) as [number, number, number, number, number],
      cngKm,
      petrolKm,
      cngKg,
      petrolL,
      switches: rec.switches,
    });
    setRec(null);
    return newId;
  };

  const refreshFaults = async () => {
    if (source) setFaults(await source.readFaults());
  };

  const clearFaults = async () => {
    if (source) {
      await source.clearFaults();
      setFaults([]);
    }
  };

  const revalidate = async () => {
    if (source?.validate) {
      setValidation(await source.validate());
    }
  };

  const dismissAlert = (id: string) => {
    setDismissedIds(prev => (prev.includes(id) ? prev : [...prev, id]));
  };

  // Evaluate live abnormalities
  const alerts: ObdAlert[] = [];
  if (cur) {
    if (cur.coolant > 105) {
      alerts.push({
        id: 'overheat',
        severity: 'critical',
        title: `Engine overheating (${Math.round(cur.coolant)} °C)`,
        detail: 'Coolant is above 105 °C — pull over safely and let the engine cool.',
      });
    }
    if (cur.rpm > 400 && cur.voltage > 0 && cur.voltage < 12.2) {
      alerts.push({
        id: 'low-volt',
        severity: 'warn',
        title: `Low battery / charging (${cur.voltage.toFixed(1)} V)`,
        detail: 'Voltage is below 12.2 V while running — check alternator or battery.',
      });
    } else if (cur.voltage > 15.0) {
      alerts.push({
        id: 'high-volt',
        severity: 'warn',
        title: `High charging voltage (${cur.voltage.toFixed(1)} V)`,
        detail: 'Voltage exceeds 15.0 V — voltage regulator check recommended.',
      });
    }
    if (cur.load > 85 && cur.speed < 15 && cur.rpm > 1200) {
      alerts.push({
        id: 'high-load',
        severity: 'warn',
        title: `High engine load (${Math.round(cur.load)}%) at low speed`,
        detail: 'Check clutch/gear selection or uphill strain.',
      });
    }
  }
  if (faults.length > 0 || cur?.mil) {
    const codes = faults.map(f => f.code).join(', ');
    alerts.push({
      id: `dtc-${codes || 'mil'}`,
      severity: 'critical',
      title: `Check-engine alert${codes ? `: ${codes}` : ''}`,
      detail: faults[0]?.text || 'MIL indicator is active — inspect fault codes in Health.',
    });
  }

  useEffect(() => {
    const crit = alerts.find(a => a.severity === 'critical' && !dismissedIds.includes(a.id));
    if (crit && lastVibeRef.current !== crit.id) {
      lastVibeRef.current = crit.id;
      try { navigator.vibrate?.([140, 70, 140]); } catch { /* ignore */ }
    }
  });

  return (
    <ObdCtx.Provider value={{
      source, cur, hist, faults, validation, alerts, dismissedIds, vin, err, busy, rec, switches, canBle,
      startBle, disconnect, toggleRecord, refreshFaults, clearFaults, revalidate,
      dismissAlert, setVin,
    }}>
      {children}
    </ObdCtx.Provider>
  );
}

export function useObd() {
  const ctx = useContext(ObdCtx);
  if (!ctx) throw new Error('useObd must be inside ObdProvider');
  return ctx;
}
