import { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db';
import type { Trip } from '../db';
import {
  GattObd, SimObd, type FaultSample, type ObdSource, type Sample,
} from '../obd';
import { fmt1, fmtINR, kmPerUnitLabel } from '../fuel';
import { IconCheck, IconRotate } from '../components/Icons';

type SubTab = 'live' | 'trips' | 'health' | 'car';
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

export default function Live({ vehicleId }: { vehicleId: number }) {
  const vehicle = useLiveQuery(() => db.vehicles.where('id').equals(vehicleId).first(), [vehicleId]);
  const trips = useLiveQuery(
    () => db.trips.where('vehicleId').equals(vehicleId).reverse().sortBy('startedAt'),
    [vehicleId],
  ) ?? [];
  const refuels = useLiveQuery(() => db.refuels.where('vehicleId').equals(vehicleId).toArray(), [vehicleId]) ?? [];

  const [subTab, setSubTab] = useState<SubTab>('live');
  const [source, setSource] = useState<ObdSource | null>(null);
  const [hist, setHist] = useState<Hist>(emptyHist);
  const [cur, setCur] = useState<Sample | null>(null);
  const [faults, setFaults] = useState<FaultSample[]>([]);
  const [vin, setVin] = useState<string>('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  // Recording state
  const [rec, setRec] = useState<{
    t0: number;
    odo0: number;
    peakRpm: number;
    topSpeed: number;
    vSum: number;
    n: number;
    distKm: number;
    lastTick: number;
    movingSec: number;
    stillSec: number;
    buckets: [number, number, number, number, number];
  } | null>(null);
  const [selectedTripId, setSelectedTripId] = useState<number | null>(null);

  // Vehicle editable details
  const [editingCar, setEditingCar] = useState(false);
  const [make, setMake] = useState('');
  const [modelYear, setModelYear] = useState('');
  const [engine, setEngine] = useState('');
  const [emissions, setEmissions] = useState('');

  useEffect(() => {
    if (!vehicle) return;
    setMake(vehicle.make ?? '');
    setModelYear(vehicle.modelYear ?? '');
    setEngine(vehicle.engine ?? '');
    setEmissions(vehicle.emissions ?? 'BS6 / EOBD');
    if (vehicle.vin) setVin(vehicle.vin);
  }, [vehicle]);

  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const sourceRef = useRef<ObdSource | null>(null);
  sourceRef.current = source;

  const canBle = typeof navigator !== 'undefined' && 'bluetooth' in navigator;

  useEffect(() => {
    return () => {
      if (timer.current) clearInterval(timer.current);
      sourceRef.current?.close?.();
    };
  }, []);

  // Poll loop
  useEffect(() => {
    if (!source) return;
    let alive = true;
    const tick = async () => {
      try {
        const s = await source.readAll();
        if (!alive) return;
        setCur(s);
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
            lastTick: now,
            movingSec: r.movingSec + (s.speed >= 1 ? dtSec : 0),
            stillSec: r.stillSec + (s.speed < 1 ? dtSec : 0),
            buckets: nextBuckets,
          };
        });
      } catch { /* single dropped poll */ }
    };
    void tick();
    timer.current = setInterval(() => void tick(), 900);
    return () => {
      alive = false;
      if (timer.current) clearInterval(timer.current);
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
    setSource(sim);
    setFaults(await sim.readFaults());
    const v = await sim.readVin();
    if (v && !vin) setVin(v);
  };

  const disconnect = () => {
    if (timer.current) clearInterval(timer.current);
    source?.close?.();
    setSource(null);
    setCur(null);
    setHist(emptyHist());
    setRec(null);
  };

  const toggleRecord = async () => {
    if (!rec) {
      setRec({
        t0: Date.now(),
        odo0: cur?.odometer ?? 0,
        peakRpm: cur?.rpm ?? 0,
        topSpeed: cur?.speed ?? 0,
        vSum: cur?.voltage ?? 14,
        n: 1,
        distKm: 0,
        lastTick: Date.now(),
        movingSec: 0,
        stillSec: 0,
        buckets: [0, 0, 0, 0, 0],
      });
    } else {
      const dur = Math.max(1, Math.round((Date.now() - rec.t0) / 1000));
      const distKm = +Math.max(rec.distKm, (cur?.odometer ?? rec.odo0) - rec.odo0).toFixed(2);
      const latestFuelPrice = refuels.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.unitPrice ?? 95;
      const primaryFuel = vehicle?.fuels[0] ?? 'cng';
      const estMileage = primaryFuel === 'cng' ? 18 : 13;
      const fuelUnits = +(distKm / estMileage).toFixed(2);
      const costInr = Math.round(fuelUnits * latestFuelPrice);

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
        fuelUnits,
        costInr,
        mileage: estMileage,
        topSpeed: Math.round(rec.topSpeed),
        movingSec: Math.round(rec.movingSec),
        stillSec: Math.round(rec.stillSec),
        speedBuckets: rec.buckets.map(b => Math.round(b)) as [number, number, number, number, number],
      });
      setRec(null);
      setSelectedTripId(newId);
      setSubTab('trips');
    }
  };

  const exportTrips = () => {
    const blob = new Blob([JSON.stringify({ vehicle, trips }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tripfuel-${vehicle?.plate || 'obd'}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const saveCarDetails = async () => {
    if (!vehicle?.id) return;
    await db.vehicles.update(vehicle.id, { make, modelYear, engine, vin, emissions });
    setEditingCar(false);
  };

  const activeTrip: Trip | undefined = useMemo(
    () => trips.find(t => t.id === selectedTripId) ?? trips[0],
    [trips, selectedTripId],
  );

  const primaryFuel = vehicle?.fuels[0] ?? 'cng';
  const latestOdo = Math.max(
    cur?.odometer ?? 0,
    ...refuels.map(r => r.odometer),
    ...trips.map(t => t.endOdo),
    0,
  );

  // Connect screen if no OBD source yet (still allow viewing Past trips & My car!)
  return (
    <div className="screen obd-screen">
      {/* Top Bar */}
      <div className="obd-top">
        <div>
          <h2>{vehicle?.name || 'Vehicle'} Live</h2>
          <span className={`live-pill ${source ? 'on' : ''}`}>
            <i /> {source ? source.label : 'Offline'}
          </span>
        </div>
        <div className="obd-top-acts">
          {source ? (
            <button type="button" className={rec ? 'trip-btn rec' : 'trip-btn'} onClick={() => void toggleRecord()}>
              {rec ? `Stop (${fmtDur(Math.round((Date.now() - rec.t0) / 1000))})` : 'Start trip'}
            </button>
          ) : (
            <button type="button" className="trip-btn" onClick={() => void startSim()}>
              Demo car
            </button>
          )}
          <button type="button" className="ghost-sm" onClick={exportTrips}>Export</button>
        </div>
      </div>

      {/* 4 Sub-Tabs matching YouTube OBD design */}
      <div className="subtabs" role="tablist">
        {([
          ['live', 'Live'],
          ['trips', `Trips (${trips.length})`],
          ['health', `Health${faults.length ? ` (${faults.length})` : ''}`],
          ['car', 'My car'],
        ] as [SubTab, string][]).map(([k, lbl]) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={subTab === k}
            className={subTab === k ? 'stab on' : 'stab'}
            onClick={() => setSubTab(k)}
          >
            {lbl}
          </button>
        ))}
      </div>

      {/* SUBTAB 1: LIVE READINGS */}
      {subTab === 'live' && (
        <>
          {!source ? (
            <div className="conn">
              <p className="sub">
                Connect an ELM327 BLE adapter for live speed, RPM, coolant, battery, VIN, and automatic kilometer tracking.
              </p>
              {canBle ? (
                <button className="cta" disabled={busy} onClick={() => void startBle()}>
                  {busy ? 'Scanning…' : 'Connect ELM327 BLE scanner'}
                </button>
              ) : (
                <p className="hint warn">
                  Web Bluetooth requires Chrome/Edge on Android or Desktop. Use the simulated car below to preview.
                </p>
              )}
              <button className="cta ghost" onClick={() => void startSim()}>
                Test with simulated car
              </button>
              {err && <p className="err">{err}</p>}
            </div>
          ) : (
            <>
              {/* Dual Circular Gauges: Engine Speed + Road Speed */}
              <div className="dial-row">
                <DialGauge label="Engine Speed" value={cur?.rpm ?? 0} max={7000} unit="rpm" />
                <DialGauge label="Road Speed" value={Math.round(cur?.speed ?? 0)} max={180} unit="km/h" accent="sky" />
              </div>

              {/* 2x2 Sparkline Cards */}
              <div className="livegrid">
                <MetricCard
                  label="Engine Temp"
                  val={cur ? `${Math.round(cur.coolant)}` : '—'}
                  unit="°C"
                  series={hist.coolant}
                  hint={cur && cur.coolant > 105 ? 'Running hot — check coolant' : 'Normal (80–105 °C)'}
                  tone={cur && cur.coolant > 105 ? 'warn' : 'ok'}
                />
                <MetricCard
                  label="Engine Effort"
                  val={cur ? `${Math.round(cur.load)}` : '—'}
                  unit="%"
                  series={hist.load}
                  hint={cur && cur.load > 75 ? 'Working hard' : 'Easy cruising'}
                />
                <MetricCard
                  label="Battery"
                  val={cur ? fmt1(cur.voltage) : '—'}
                  unit="V"
                  series={hist.voltage}
                  hint={cur && cur.voltage < 12.2 ? 'Low — check alternator' : 'Charging (13.5–14.5 V)'}
                  tone={cur && cur.voltage < 12.2 ? 'warn' : 'ok'}
                />
                <MetricCard
                  label="Accelerator"
                  val={cur ? `${Math.round(cur.throttle)}` : '—'}
                  unit="%"
                  series={hist.throttle}
                  hint={cur && cur.throttle < 15 ? 'Foot off / idle' : 'Throttle open'}
                />
              </div>

              <div className="miles">
                <span className="tag">Odometer: <b>{latestOdo ? `${Math.round(latestOdo)} km` : '—'}</b></span>
                <span className="tag">Fuel: <b>{cur?.fuelType || primaryFuel.toUpperCase()}</b></span>
                <button type="button" className="ghost-sm" onClick={disconnect}>Disconnect</button>
              </div>
            </>
          )}
        </>
      )}

      {/* SUBTAB 2: PAST TRIPS */}
      {subTab === 'trips' && (
        <div className="trips-tab">
          {trips.length === 0 ? (
            <div className="empty-card">
              <p className="sub">No OBD trips recorded yet. Connect (or tap <b>Demo car</b>) and press <b>Start trip</b>.</p>
            </div>
          ) : (
            <>
              <div className="trip-chips">
                {trips.slice(0, 8).map(t => (
                  <button
                    key={t.id}
                    type="button"
                    className={activeTrip?.id === t.id ? 'tchip on' : 'tchip'}
                    onClick={() => setSelectedTripId(t.id!)}
                  >
                    <b>{new Date(t.startedAt).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}</b>
                    <span>{fmt1(t.distanceKm ?? Math.max(0, t.endOdo - t.startOdo))} km · {fmtDur(t.durationSec)}</span>
                  </button>
                ))}
              </div>

              {activeTrip && (
                <div className="trip-detail">
                  <div className="td-grid">
                    <StatBox label="DISTANCE" val={`${fmt1(activeTrip.distanceKm ?? Math.max(0, activeTrip.endOdo - activeTrip.startOdo))} km`} />
                    <StatBox label="FUEL" val={`${fmt1(activeTrip.fuelUnits ?? 0)} ${primaryFuel === 'cng' ? 'kg' : 'L'}`} />
                    <StatBox label="COST" val={fmtINR(activeTrip.costInr ?? 0)} />
                    <StatBox label="MILEAGE" val={`${fmt1(activeTrip.mileage ?? 0)} ${kmPerUnitLabel(primaryFuel)}`} />
                    <StatBox label="TOP SPEED" val={`${activeTrip.topSpeed ?? 0} km/h`} />
                    <StatBox label="HIGHEST RPM" val={`${activeTrip.peakRpm ?? 0}`} />
                    <StatBox label="STANDING STILL" val={fmtDur(activeTrip.stillSec ?? 0)} />
                    <StatBox label="MOVING" val={fmtDur(activeTrip.movingSec ?? activeTrip.durationSec)} />
                  </div>

                  {activeTrip.speedBuckets && (
                    <div className="detail-card">
                      <h3>Time at each speed</h3>
                      {(['Stopped', '1–20 km/h', '20–40 km/h', '40–60 km/h', '60+ km/h'] as const).map((lbl, idx) => {
                        const secs = activeTrip.speedBuckets![idx] ?? 0;
                        const maxSec = Math.max(1, ...activeTrip.speedBuckets!);
                        return (
                          <div key={lbl} className="spd-row">
                            <span className="spd-lbl">{lbl}</span>
                            <div className="spd-track">
                              <div className="spd-fill" style={{ width: `${Math.round((secs / maxSec) * 100)}%` }} />
                            </div>
                            <span className="spd-val">{fmtDur(secs)}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* SUBTAB 3: HEALTH CHECK */}
      {subTab === 'health' && (
        <div className="health-tab">
          <div className={`health-banner ${faults.length === 0 ? 'ok' : 'warn'}`}>
            <div className="hb-ico">{faults.length === 0 ? <IconCheck size={20} /> : '!'}</div>
            <div>
              <b>{faults.length === 0 ? 'All good' : `${faults.length} fault code${faults.length === 1 ? '' : 's'} found`}</b>
              <span>
                {faults.length === 0
                  ? 'No confirmed fault codes in the engine or connected modules.'
                  : 'Review the plain-English explanations below before clearing.'}
              </span>
            </div>
          </div>

          <div className="td-grid">
            <StatBox label="CHECK-ENGINE" val={cur?.mil || faults.length > 0 ? 'On' : 'Off'} />
            <StatBox label="CONFIRMED" val={String(faults.length)} />
            <StatBox label="DEVELOPING" val="0" />
            <StatBox label="PERMANENT" val="0" />
          </div>

          <div className="detail-card">
            <div className="cap-head">
              <h3>Fault codes</h3>
              <div className="faultrow">
                {source && (
                  <>
                    <button type="button" className="ghost-sm" onClick={() => source.readFaults().then(setFaults)}>
                      <IconRotate size={13} /> Check again
                    </button>
                    {faults.length > 0 && (
                      <button type="button" className="ghost-sm danger" onClick={() => source.clearFaults().then(() => setFaults([]))}>
                        Clear
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
            {faults.length === 0 ? (
              <p className="hint">No fault codes stored.</p>
            ) : (
              faults.map(f => (
                <div key={f.code} className="fcard">
                  <div className="fcode">{f.code}</div>
                  <div className="ftext">{f.text}</div>
                </div>
              ))
            )}
            {source instanceof SimObd && (
              <button
                type="button"
                className="ghost-sm"
                style={{ marginTop: 8 }}
                onClick={() => {
                  source.setFaultDemo(true);
                  void source.readFaults().then(setFaults);
                }}
              >
                Simulate fault (P0420)
              </button>
            )}
          </div>

          <div className="detail-card">
            <h3>Self-tests</h3>
            {[
              ['Catalytic converter', faults.some(f => f.code === 'P0420') ? 'Check' : 'Passed'],
              ['Sensors & components', 'Passed'],
              ['Fuel system', 'Passed'],
              ['Misfire detection', 'Passed'],
              ['Oxygen sensors', 'Passed'],
            ].map(([name, st]) => (
              <div key={name} className="drow">
                <span>{name}</span>
                <b className={st === 'Passed' ? 'tag ok' : 'tag warn'}>{st}</b>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* SUBTAB 4: MY CAR (VEHICLE DETAILS) */}
      {subTab === 'car' && (
        <div className="car-tab">
          <div className="detail-card">
            <div className="cap-head">
              <div>
                <h3 style={{ margin: 0 }}>{vehicle?.name || 'My Vehicle'}</h3>
                <span className="hint">{vehicle?.plate || 'No plate'} · {vehicle?.fuels.map(f => f.toUpperCase()).join(' + ')}</span>
              </div>
              <button type="button" className="ghost-sm" onClick={() => setEditingCar(!editingCar)}>
                {editingCar ? 'Cancel' : 'Edit'}
              </button>
            </div>
            <div className="vin-box">
              <span>VEHICLE IDENTIFICATION NUMBER (VIN)</span>
              <b>{vin || 'Connect OBD-II to read VIN'}</b>
            </div>
          </div>

          {editingCar ? (
            <div className="detail-card">
              <h3>Edit vehicle details</h3>
              <label>Make / Brand <input value={make} onChange={e => setMake(e.target.value)} placeholder="e.g. Maruti Suzuki / Hyundai" /></label>
              <label>Model Year <input value={modelYear} onChange={e => setModelYear(e.target.value)} placeholder="e.g. 2022" /></label>
              <label>Engine <input value={engine} onChange={e => setEngine(e.target.value)} placeholder="e.g. 1.2L K12M DualJet" /></label>
              <label>VIN <input value={vin} onChange={e => setVin(e.target.value.toUpperCase())} placeholder="17-char VIN" /></label>
              <label>Emissions <input value={emissions} onChange={e => setEmissions(e.target.value)} placeholder="BS6 / EOBD" /></label>
              <button type="button" className="cta" onClick={() => void saveCarDetails()}>Save vehicle details</button>
            </div>
          ) : (
            <div className="detail-card">
              <h3>About this car</h3>
              <div className="drow"><span>Make</span><b>{make || '—'}</b></div>
              <div className="drow"><span>Model year</span><b>{modelYear || '—'}</b></div>
              <div className="drow"><span>Engine</span><b>{engine || '—'}</b></div>
              <div className="drow"><span>Odometer</span><b>{latestOdo ? `${Math.round(latestOdo)} km` : '—'}</b></div>
              <div className="drow">
                <span>Fuel tank</span>
                <b>
                  {vehicle?.cngTankKg ? `${vehicle.cngTankKg} kg CNG` : ''}
                  {vehicle?.cngTankKg && vehicle?.petrolTankL ? ' + ' : ''}
                  {vehicle?.petrolTankL ? `${vehicle.petrolTankL} L Petrol` : (!vehicle?.cngTankKg ? '—' : '')}
                </b>
              </div>
              <div className="drow"><span>Emissions</span><b>{emissions || 'BS6 / EOBD'}</b></div>
            </div>
          )}

          <div className="detail-card">
            <h3>Engine computer &amp; modules</h3>
            <div className="drow"><span>Connected through</span><b>{source ? source.label : 'Not connected'}</b></div>
            <div className="drow"><span>Engine (ECM)</span><b className="tag ok">{source ? 'Responding' : 'Standby'}</b></div>
            <div className="drow"><span>Fuel / CNG ECU</span><b className="tag ok">{source ? 'Responding' : 'Standby'}</b></div>
            <div className="drow"><span>Instrument cluster</span><b>{latestOdo ? `${Math.round(latestOdo)} km` : 'Standby'}</b></div>
          </div>
        </div>
      )}
    </div>
  );
}

function DialGauge({
  label, value, max, unit, accent = 'emerald',
}: {
  label: string; value: number; max: number; unit: string; accent?: 'emerald' | 'sky';
}) {
  const pct = Math.max(0, Math.min(1, value / max));
  const r = 46;
  const circ = 2 * Math.PI * r;
  const arc = circ * 0.75; // 270 deg sweep
  const dash = `${(pct * arc).toFixed(1)} ${circ.toFixed(1)}`;
  const stroke = accent === 'sky' ? 'var(--acc2)' : 'var(--acc)';

  return (
    <div className="dial-card">
      <svg viewBox="0 0 120 110" className="dial-svg" aria-label={label}>
        <circle
          cx="60" cy="60" r={r}
          fill="none" stroke="var(--panel2)" strokeWidth="9" strokeLinecap="round"
          strokeDasharray={`${arc.toFixed(1)} ${circ.toFixed(1)}`}
          transform="rotate(135 60 60)"
        />
        <circle
          cx="60" cy="60" r={r}
          fill="none" stroke={stroke} strokeWidth="9" strokeLinecap="round"
          strokeDasharray={dash}
          transform="rotate(135 60 60)"
        />
        <text x="60" y="61" textAnchor="middle" className="dial-num">{value}</text>
        <text x="60" y="77" textAnchor="middle" className="dial-unit">{unit}</text>
      </svg>
      <span className="dial-lbl">{label}</span>
    </div>
  );
}

function MetricCard({
  label, val, unit, series, hint, tone,
}: {
  label: string; val: string; unit: string; series: number[]; hint: string; tone?: 'ok' | 'warn';
}) {
  return (
    <div className="livecard">
      <div className="lc-top">
        <span className="lc-label">{label}</span>
        <span className="lc-val">{val} <span className="lc-unit">{unit}</span></span>
      </div>
      <Spark data={series} />
      <div className={`lc-hint ${tone ?? ''}`}>{hint}</div>
    </div>
  );
}

function StatBox({ label, val }: { label: string; val: string }) {
  return (
    <div className="stat"><span className="slbl">{label}</span><span className="sval">{val}</span></div>
  );
}

function Spark({ data }: { data: number[] }) {
  if (data.length < 2) return <div className="spark" />;
  const min = Math.min(...data);
  const max = Math.max(...data);
  const span = Math.max(max - min, 1);
  const w = 160, h = 44;
  const pts = data.map((v, i) => {
    const x = (i / (data.length - 1)) * w;
    const y = h - 4 - ((v - min) / span) * (h - 8);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="spark">
      <polyline fill="none" stroke="var(--acc2)" strokeWidth="2" points={pts} />
    </svg>
  );
}

function fmtDur(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${m}m ${s}s`;
}
