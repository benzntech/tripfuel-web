import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { db } from './db';
import type { Fuel, FuelSwitchEvent } from './db';
import { GattObd, SimObd, type FaultSample, type ObdSource, type Sample } from './obd';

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

interface ObdCtxValue {
  source: ObdSource | null;
  cur: Sample | null;
  hist: Hist;
  faults: FaultSample[];
  vin: string;
  err: string;
  busy: boolean;
  rec: ActiveRec | null;
  switches: FuelSwitchEvent[];
  canBle: boolean;
  startBle: () => Promise<void>;
  startSim: () => Promise<void>;
  disconnect: () => void;
  toggleRecord: (vehicleId: number) => Promise<number | null>;
  refreshFaults: () => Promise<void>;
  clearFaults: () => Promise<void>;
  setSimFuel: (f: Fuel | null) => void;
  setSimFault: (on: boolean) => void;
  setVin: (v: string) => void;
}

const ObdCtx = createContext<ObdCtxValue | null>(null);

export function ObdProvider({ children }: { children: ReactNode }) {
  const [source, setSource] = useState<ObdSource | null>(null);
  const [cur, setCur] = useState<Sample | null>(null);
  const [hist, setHist] = useState<Hist>(emptyHist);
  const [faults, setFaults] = useState<FaultSample[]>([]);
  const [vin, setVin] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [rec, setRec] = useState<ActiveRec | null>(null);
  const [switches, setSwitches] = useState<FuelSwitchEvent[]>([]);

  const prevFuelRef = useRef<Fuel | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const wakeRef = useRef<any>(null);
  const sourceRef = useRef<ObdSource | null>(null);
  sourceRef.current = source;

  const canBle = typeof navigator !== 'undefined' && 'bluetooth' in navigator;

  // Keep screen awake while recording an OBD trip so OS doesn't suspend Web Bluetooth
  useEffect(() => {
    if (!rec) {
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
  }, [Boolean(rec)]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      sourceRef.current?.close?.();
    };
  }, []);

  // Poll loop stays alive across all app tabs
  useEffect(() => {
    if (!source) return;
    let alive = true;
    const tick = async () => {
      try {
        const s = await source.readAll();
        if (!alive) return;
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
      } catch { /* single dropped poll */ }
    };
    void tick();
    timerRef.current = setInterval(() => void tick(), 900);
    return () => {
      alive = false;
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [source]);

  const startBle = async () => {
    setErr('');
    setBusy(true);
    try {
      const nav: any = navigator;
      const dev = await nav.bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: [
          '0000ffe0-0000-1000-8000-00805f9b34fb',
          '0000fff0-0000-1000-8000-00805f9b34fb',
          'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
          '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
        ],
      });
      const server = await dev.gatt.connect();
      const svcs = await server.getPrimaryServices();
      let writeChar: any = null, notifyChar: any = null;
      for (const s of svcs) {
        const chars = await s.getCharacteristics();
        for (const c of chars) {
          if (!writeChar && (c.properties.write || c.properties.writeWithoutResponse)) writeChar = c;
          if (!notifyChar && c.properties.notify) notifyChar = c;
        }
      }
      if (!writeChar || !notifyChar) throw new Error('No writable + notifiable OBD characteristic found.');
      const g = new GattObd(dev, writeChar, notifyChar, dev.name || 'ELM327 BLE');
      await g.start();
      prevFuelRef.current = null;
      setSwitches([]);
      setSource(g);
      setFaults(await g.readFaults());
      const v = await g.readVin?.();
      if (v) setVin(v);
    } catch (e: any) {
      setErr(e?.message || 'Bluetooth connection cancelled.');
    } finally {
      setBusy(false);
    }
  };

  const startSim = async () => {
    setErr('');
    const sim = new SimObd();
    await sim.start();
    prevFuelRef.current = null;
    setSwitches([]);
    setSource(sim);
    setFaults(await sim.readFaults());
    const v = await sim.readVin();
    if (v && !vin) setVin(v);
  };

  const disconnect = () => {
    if (timerRef.current) clearInterval(timerRef.current);
    source?.close?.();
    setSource(null);
    setCur(null);
    setHist(emptyHist());
    setRec(null);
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

  const setSimFuel = (f: Fuel | null) => {
    if (source instanceof SimObd) source.setFuelDemo(f);
  };

  const setSimFault = (on: boolean) => {
    if (source instanceof SimObd) {
      source.setFaultDemo(on);
      void source.readFaults().then(setFaults);
    }
  };

  return (
    <ObdCtx.Provider value={{
      source, cur, hist, faults, vin, err, busy, rec, switches, canBle,
      startBle, startSim, disconnect, toggleRecord, refreshFaults, clearFaults,
      setSimFuel, setSimFault, setVin,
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
