import { useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db';
import type { ObdSource, Sample, FaultSample } from '../obd';
import { SimObd, GattObd, discoverScanner } from '../obd';

interface Hist {
  speed: Sample[];
  rpm: Sample[];
  coolant: Sample[];
  throttle: Sample[];
  voltage: Sample[];
}

const empty: Hist = { speed: [], rpm: [], coolant: [], throttle: [], voltage: [] };

// Plain one-line "what's normal" hints (PDF requirement: one plain-English line per card).
const NORM: Record<keyof Omit<Hist, 'voltage'> | 'voltage', string> = {
  speed: 'Rises with the road. At idle it is 0.',
  rpm: 'Diesel about 700-900 at idle; petrol about 800-1000.',
  coolant: 'Around 80-95 C after warm-up. 100+ is running hot.',
  throttle: '0 when the foot is off the pedal; near 100 on hard accel.',
  voltage: '13.5-14.5 V with the engine running; 11.5-12.5 V with it off.',
};

export default function Live({ vehicleId }: { vehicleId: number }) {
  const [source, setSource] = useState<ObdSource | null>(null);
  const [hist, setHist] = useState<Hist>(empty);
  const [faults, setFaults] = useState<FaultSample[]>([]);
  const [lastRead, setLastRead] = useState<number | null>(null);
  const [err, setErr] = useState('');
  const [recording, setRecording] = useState(false);
  const [savedTrip, setSavedTrip] = useState('');
  const tripRef = useRef<{ startOdo: number; startT: number; peakRpm: number; vSum: number; vN: number; faultsSeen: number } | null>(null);
  const faultsSeenRef = useRef(0);
  const recRef = useRef(false);

  const recentTrips = useLiveQuery(() => db.trips.where('vehicleId').equals(vehicleId).reverse().sortBy('id'), [vehicleId]);

  // Poll the connected source.
  useEffect(() => {
    let stop = false;
    let id: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (!source) return;
      try {
        const s = await source.readAll();
        if (stop) return;
        setLastRead(s.t);
        setHist(h => ({
          speed: [...h.speed, s].slice(-60),
          rpm: [...h.rpm, s].slice(-60),
          coolant: [...h.coolant, s].slice(-60),
          throttle: [...h.throttle, s].slice(-60),
          voltage: [...h.voltage, s].slice(-60),
        }));
        if (recRef.current && tripRef.current) {
          tripRef.current.peakRpm = Math.max(tripRef.current.peakRpm, s.rpm);
          tripRef.current.vSum += s.voltage;
          tripRef.current.vN += 1;
        }
      } catch {
        if (!stop) setErr('Read failed - check the scanner is connected and ignition is on.');
      }
      id = setTimeout(poll, 1200);
    };
    poll();
    return () => { stop = true; clearTimeout(id); source?.close?.(); };
  }, [source]);

  // Refresh faults whenever the source changes, or while recording (to count codes seen).
  useEffect(() => {
    if (!source) return;
    let stop = false;
    let id: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const f = await source.readFaults();
        if (stop) return;
        setFaults(f);
        if (recRef.current && f.length > faultsSeenRef.current) {
          faultsSeenRef.current = f.length;
          if (tripRef.current) tripRef.current.faultsSeen = f.length;
        }
      } catch { /* ignore */ }
      id = setTimeout(check, 4000);
    };
    check();
    return () => { stop = true; clearTimeout(id); };
  }, [source]);

  // ---- connect / simulate ----
  const startSim = async () => {
    const sim = new SimObd();
    await sim.start();
    resetTrip();
    setSource(sim);
    setErr('');
  };

  const connectScanner = async () => {
    try {
      setErr('');
      const { device, writes, notifies } = await discoverScanner();
      // Pick a GATT service: a writable char, and the first notifiable one.
      const writeChar = writes[0];
      const notifyChar = notifies[0] ?? writeChar;
      await device.gatt.connect();
      const g = new GattObd(device, writeChar, notifyChar, device.name || 'scanner');
      await g.start();
      resetTrip();
      setSource(g);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  // ---- record a trip (PDF: save every drive to local DB as trips) ----
  const resetTrip = () => {
    recRef.current = false;
    tripRef.current = null;
    faultsSeenRef.current = 0;
    setRecording(false);
  };

  const startTrip = async () => {
    if (!source) return;
    const s = await source.readAll();
    tripRef.current = { startOdo: s.odometer, startT: Date.now(), peakRpm: s.rpm, vSum: 0, vN: 0, faultsSeen: 0 };
    recRef.current = true;
    setRecording(true);
  };

  const endTrip = async () => {
    if (!source || !tripRef.current || !recRef.current) return;
    const t0 = tripRef.current;
    const s = await source.readAll();
    const dist = Math.max(0, s.odometer - t0.startOdo);
    const rec = {
      vehicleId,
      startOdo: t0.startOdo,
      endOdo: s.odometer,
      durationSec: Math.round((Date.now() - t0.startT) / 1000),
      startedAt: new Date(t0.startT).toISOString(),
      faults: t0.faultsSeen ?? 0,
      peakRpm: t0.peakRpm,
      avgVoltage: t0.vN ? Math.round((t0.vSum / t0.vN) * 100) / 100 : undefined,
    };
    await db.trips.add(rec);
    setSavedTrip(`Trip saved: ${Math.round(dist)} km over ${rec.durationSec}s${rec.faults ? ` (${rec.faults} fault code${rec.faults > 1 ? 's' : ''} seen)` : ''}.`);
    resetTrip();
  };

  const clearFaults = async () => {
    if (!source) return;
    try {
      await source.clearFaults();
      setFaults([]);
    } catch (e) {
      setErr('Could not clear fault codes: ' + (e instanceof Error ? e.message : String(e)));
    }
  };

  void lastRead;
  const cur: Sample | undefined = hist.voltage.length ? hist.voltage[hist.voltage.length - 1] : undefined;

  const card = (label: string, value: string, unit: string, key: keyof Omit<Hist, 'voltage'> | 'voltage', hint: string) => (
    <div className="livecard" key={label}>
      <div className="lc-top">
        <span className="lc-label">{label}</span>
        <span className="lc-val">{value}<span className="lc-unit"> {unit}</span></span>
      </div>
      <Spark data={hist[key]} pick={(x) => metricOf(key, x)} />
      <div className="lc-hint">{hint}</div>
    </div>
  );

  return (
    <div className="screen live">
      <h2>Live dashboard</h2>

      {!source && (
        <div className="conn">
          <p className="sub">Read your car over an ELM327 Bluetooth OBD scanner.</p>
          <button className="cta" onClick={connectScanner} disabled={!hasWebBt()}>
            Connect ELM327 scanner (BLE)
          </button>
          <button className="cta ghost" onClick={startSim}>Use simulated car</button>
          {!hasWebBt() && (
            <p className="hint warn">
              This browser can&rsquo;t reach a Bluetooth scanner. Use Chrome on Android/desktop, or run the simulated car to test the dashboard.
            </p>
          )}
          {err && <p className="err">{err}</p>}
          <p className="hint">
            Pick your scanner&rsquo;s GATT service and a characteristic when prompted: a <b>writable</b> one to send OBD-II bytes, and a <b>notifiable</b> one to read responses.
          </p>
        </div>
      )}

      {source && (
        <>
          <div className="connrow">
            <span className="tag ok">● {source.label}{cur ? ` · ${new Date(cur.t).toLocaleTimeString('en-IN', { hour12: false })}` : ''}</span>
            <button className="ghost" onClick={() => { source.close?.(); setSource(null); setHist(empty); }}>Disconnect</button>
          </div>

          <div className="livegrid">
            {card('Speed', fmt(cur?.speed, 0), 'km/h', 'speed', NORM.speed)}
            {card('RPM', fmt(cur?.rpm, 0), '', 'rpm', NORM.rpm)}
            {card('Engine load', fmt(cur?.load, 0), '%', 'throttle', 'Falls to 0 when you lift off; spikes on accel.')}
            {card('Coolant', fmt(cur?.coolant, 0), '°C', 'coolant', NORM.coolant)}
            {card('Throttle', fmt(cur?.throttle, 0), '%', 'throttle', NORM.throttle)}
            {card('Battery', fmt(cur?.voltage, 1), 'V', 'voltage', NORM.voltage)}
          </div>

          <div className="miles">
            <span className="tag">Odo {fmt(cur?.odometer, 0)} km</span>
            <span className="tag">{cur?.fuelType}</span>
            {cur?.mil && <span className="tag warn">⚠ MIL on</span>}
          </div>

          {/* Fault cards */}
          <section className="faults">
            <h3>Fault codes</h3>
            {faults.length === 0 ? (
              <p className="hint ok">No stored fault codes. {source.label === 'simulated car' ? 'Toggle a fault from the sim controls below.' : 'Good - the engine is running clean.'}</p>
            ) : (
              <>
                {faults.map(f => (
                  <div className="fcard" key={f.code}>
                    <div className="fcode">{f.code}</div>
                    <div className="ftext">{f.text}</div>
                  </div>
                ))}
                <div className="faultrow">
                  <button className="ghost" onClick={() => source.readFaults().then(setFaults)}>Re-scan</button>
                  <button className="ghost" onClick={clearFaults}>Clear codes</button>
                </div>
              </>
            )}
          </section>

          {/* Trip recording */}
          <section className="trips">
            <h3>Record a trip</h3>
            {!recording
              ? <button className="cta" onClick={startTrip}>● Start trip</button>
              : (
                <div className="recrow">
                  <span className="tag warn">● recording</span>
                  <button className="ghost" onClick={endTrip}>Save &amp; stop</button>
                </div>
              )}
            {savedTrip && <p className="hint ok">{savedTrip}</p>}
          </section>

          {recentTrips && recentTrips.length > 0 && (
            <section className="triphist">
              <h3>Recent trips</h3>
              {recentTrips.slice(0, 5).map(t => (
                <div key={t.id} className="hrow">
                  <span>{new Date(t.startedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</span>
                  <span>{Math.round(t.endOdo - t.startOdo)} km · {Math.round(t.durationSec / 60)} min</span>
                  <span>{t.faults ? `${t.faults} fault` : 'clean'}</span>
                </div>
              ))}
            </section>
          )}

          {source.label === 'simulated car' && (
            <section className="simctl">
              <h3>Sim controls</h3>
              <button className="ghost" onClick={() => { (source as SimObd).injectFault = true; setTimeout(() => source.readFaults().then(setFaults), 500); }}>
                Inject faults (P0420, P0135)
              </button>
            </section>
          )}
        </>
      )}
    </div>
  );
}

// metricOf maps a spark-line key to a value from a Sample.
function metricOf(key: keyof Omit<Hist, 'voltage'> | 'voltage', s: Sample): number {
  switch (key) {
    case 'speed': return s.speed;
    case 'rpm': return s.rpm;
    case 'coolant': return s.coolant;
    case 'throttle': return s.throttle;
    case 'voltage': return s.voltage;
  }
}

function fmt(v: number | undefined, d = 0) {
  return v == null ? '—' : v.toLocaleString('en-IN', { maximumFractionDigits: d });
}

function hasWebBt() {
  return 'bluetooth' in navigator;
}

// A tiny inline SVG spark-line - no chart lib, keeps the bundle small + offline.
function Spark({ data, pick }: { data: Sample[]; pick: (x: Sample) => number }) {
  if (data.length < 2) return <div className="spark" />;
  const w = 220, h = 44, pad = 3;
  const vals = data.map(pick);
  const lo = Math.min(...vals), hi = Math.max(...vals), span = hi - lo || 1;
  const pts = vals.map((v, i) =>
    `${(i / (vals.length - 1)) * (w - pad * 2) + pad},${h - pad - ((v - lo) / span) * (h - pad * 2)}`
  ).join(' ');
  const last = vals[vals.length - 1];
  const lastY = h - pad - ((last - lo) / span) * (h - pad * 2);
  return (
    <svg className="spark" viewBox={`0 0 ${w} ${h}`} width="100%" height={h} preserveAspectRatio="none">
      <polyline points={pts} fill="none" stroke="#5aa9ff" strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
      <circle cx={w - pad} cy={lastY} r="2.5" fill="#35d0a5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
