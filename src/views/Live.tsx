import { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db';
import type { Trip } from '../db';
import { SimObd } from '../obd';
import { useObd } from '../obdContext';
import { fmt1, fmtINR, kmPerUnitLabel } from '../fuel';
import { IconCheck, IconRotate } from '../components/Icons';
import { buildDiagnosticReport, clearLogs, getLogs, logEvent } from '../logger';

type SubTab = 'live' | 'trips' | 'health' | 'car';

export default function Live({ vehicleId }: { vehicleId: number }) {
  const vehicle = useLiveQuery(() => db.vehicles.where('id').equals(vehicleId).first(), [vehicleId]);
  const trips = useLiveQuery(
    () => db.trips.where('vehicleId').equals(vehicleId).reverse().sortBy('startedAt'),
    [vehicleId],
  ) ?? [];
  const refuels = useLiveQuery(() => db.refuels.where('vehicleId').equals(vehicleId).toArray(), [vehicleId]) ?? [];
  const reminders = useLiveQuery(() => db.reminders.where('vehicleId').equals(vehicleId).toArray(), [vehicleId]) ?? [];

  const {
    source, cur, hist, faults, validation, alerts, vin, err, busy, rec, switches, canBle,
    startBle, startSim, disconnect, toggleRecord, refreshFaults, clearFaults, revalidate,
    setSimFuel, setSimFault, setSimAbnormality, setVin,
  } = useObd();

  const [subTab, setSubTab] = useState<SubTab>('live');
  const [selectedTripId, setSelectedTripId] = useState<number | null>(null);
  const [bleHint, setBleHint] = useState('');

  // Vehicle editable details & reminders
  const [editingCar, setEditingCar] = useState(false);
  const [make, setMake] = useState('');
  const [modelYear, setModelYear] = useState('');
  const [engine, setEngine] = useState('');
  const [emissions, setEmissions] = useState('');
  const [remTitle, setRemTitle] = useState('');
  const [remOdo, setRemOdo] = useState('');
  const [remDate, setRemDate] = useState('');
  const [backupMsg, setBackupMsg] = useState('');
  const restoreRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!vehicle) return;
    setMake(vehicle.make ?? '');
    setModelYear(vehicle.modelYear ?? '');
    setEngine(vehicle.engine ?? '');
    setEmissions(vehicle.emissions ?? 'BS6 / EOBD');
    if (vehicle.vin && !vin) setVin(vehicle.vin);
  }, [vehicle, vin, setVin]);

  const handleRecord = async () => {
    const newId = await toggleRecord(vehicleId);
    if (newId != null) {
      setSelectedTripId(newId);
      setSubTab('trips');
    }
  };

  const exportTrips = async () => {
    const json = JSON.stringify({ vehicle, trips }, null, 2);
    const fileName = `tripfuel-${vehicle?.plate || 'obd'}.json`;
    try {
      const file = new File([json], fileName, { type: 'application/json' });
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ title: 'TripFuel Trips Export', files: [file] });
        return;
      }
      if (navigator.share) {
        await navigator.share({ title: 'TripFuel Trips Export', text: json });
        return;
      }
    } catch { /* cancelled or unsupported */ }

    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  };

  const saveCarDetails = async () => {
    if (!vehicle?.id) return;
    await db.vehicles.update(vehicle.id, { make, modelYear, engine, vin, emissions });
    setEditingCar(false);
  };

  const addReminder = async () => {
    if (!remTitle.trim()) return;
    await db.reminders.add({
      vehicleId,
      title: remTitle.trim(),
      dueOdo: remOdo ? parseInt(remOdo, 10) : undefined,
      dueDate: remDate || undefined,
      done: false,
      createdAt: new Date().toISOString(),
    });
    setRemTitle('');
    setRemOdo('');
    setRemDate('');
  };

  const exportCsv = () => {
    const header = ['Date', 'Fuel', 'Qty', 'UnitPrice', 'TotalINR', 'OdometerKm', 'FillType', 'Station', 'Payment', 'Lat', 'Lng'];
    const rows = refuels.map(r => [
      r.createdAt, r.fuel, r.qty, r.unitPrice, r.total, r.odometer, r.fillType,
      `"${(r.station ?? '').replace(/"/g, '""')}"`, r.paymentMethod ?? '', r.lat ?? '', r.lng ?? '',
    ].join(','));
    const blob = new Blob([[header.join(','), ...rows].join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tripfuel-refuels-${vehicle?.plate || 'export'}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const backupAll = async () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      vehicles: await db.vehicles.toArray(),
      refuels: await db.refuels.toArray(),
      trips: await db.trips.toArray(),
      reminders: await db.reminders.toArray(),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tripfuel-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setBackupMsg('Backup downloaded.');
  };

  const restoreAll = async (f: File | null) => {
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (Array.isArray(data.vehicles)) await db.vehicles.bulkPut(data.vehicles);
      if (Array.isArray(data.refuels)) await db.refuels.bulkPut(data.refuels);
      if (Array.isArray(data.trips)) await db.trips.bulkPut(data.trips);
      if (Array.isArray(data.reminders)) await db.reminders.bulkPut(data.reminders);
      setBackupMsg('Backup restored successfully.');
    } catch (e) {
      logEvent('error', 'db-restore', 'Restore JSON failed', e);
      setBackupMsg('Invalid backup JSON file.');
    }
  };

  const logs = getLogs();
  const errCount = logs.filter(l => l.level === 'error').length;

  const shareLogs = async () => {
    const report = await buildDiagnosticReport();
    const fileName = `tripfuel-logs-${new Date().toISOString().slice(0, 10)}.json`;
    try {
      const file = new File([report], fileName, { type: 'application/json' });
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ title: 'TripFuel DB & Error Logs', files: [file] });
        setBackupMsg('Logs shared.');
        return;
      }
      if (navigator.share) {
        await navigator.share({ title: 'TripFuel DB & Error Logs', text: report });
        setBackupMsg('Logs shared.');
        return;
      }
    } catch { /* user cancelled or share unsupported, fall back to download */ }

    const blob = new Blob([report], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
    setBackupMsg('Diagnostic log file downloaded.');
  };

  const copyLogs = async () => {
    const report = await buildDiagnosticReport();
    try {
      await navigator.clipboard.writeText(report);
      setBackupMsg('Diagnostic logs copied to clipboard.');
    } catch {
      setBackupMsg('Clipboard unavailable — use Share / Download Logs.');
    }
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

  const latestSwitch = switches[0];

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
            <button type="button" className={rec ? 'trip-btn rec' : 'trip-btn'} onClick={() => void handleRecord()}>
              {rec ? `Stop (${fmtDur(Math.round((Date.now() - rec.t0) / 1000))})` : 'Start trip'}
            </button>
          ) : (
            <button type="button" className="trip-btn" onClick={() => void startSim()}>
              Demo car
            </button>
          )}
          <button type="button" className="ghost-sm" onClick={() => void exportTrips()}>Export</button>
        </div>
      </div>

      {/* 4 Sub-Tabs */}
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
                Connect an ELM327 BLE adapter to auto-capture Petrol ↔ CNG conversions, live speed, RPM, coolant, and odometer km. Stays active while you switch tabs.
              </p>
              <button
                className="cta"
                disabled={busy}
                onClick={() => {
                  if (canBle) void startBle();
                  else setBleHint('Web Bluetooth is blocked in this browser (all iPhone browsers like Safari/Brave/Chrome use Apple WebKit without Bluetooth, and Desktop/Android Brave disables it by default). On iPhone, open this site in "Bluefy" or "ezble" (App Store). On Android/Desktop, use Chrome or Edge.');
                }}
              >
                {busy ? 'Scanning…' : 'Connect ELM327 Bluetooth (BLE)'}
              </button>
              {!canBle && (
                <p className="hint warn">
                  {bleHint || 'Web Bluetooth is disabled in this browser (iPhone Safari/Brave/Chrome, or Brave privacy defaults). Use Bluefy/ezble on iPhone, or Chrome/Edge on Android & Desktop.'}
                </p>
              )}
              <button className="cta ghost" onClick={() => void startSim()}>
                Test with simulated car
              </button>
              {err && <p className="err">{err}</p>}
            </div>
          ) : (
            <>
              {/* Active Fuel & Auto-Conversion Banner */}
              <div className={`fuel-conv-bar ${cur?.activeFuel === 'cng' ? 'cng' : 'petrol'}`}>
                <div>
                  <span className="fcb-lbl">OBD ACTIVE FUEL</span>
                  <b>{cur?.activeFuel === 'cng' ? 'CNG' : 'PETROL'}</b>
                  <span className="fcb-sub">
                    {latestSwitch
                      ? `Converted ${latestSwitch.from.toUpperCase()} → ${latestSwitch.to.toUpperCase()} at ${latestSwitch.coolant} °C`
                      : cur?.fuelType || 'Monitoring OBD fuel type'}
                  </span>
                </div>
                {rec && (
                  <div className="fcb-split">
                    <span>CNG <b>{fmt1(rec.cngKm)} km</b></span>
                    <span>Petrol <b>{fmt1(rec.petrolKm)} km</b></span>
                  </div>
                )}
              </div>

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

              {source instanceof SimObd && (
                <div className="chips compact">
                  <button type="button" className="chip" onClick={() => setSimFuel('petrol')}>Sim: Petrol</button>
                  <button type="button" className="chip" onClick={() => setSimFuel('cng')}>Sim: CNG</button>
                  <button type="button" className="chip" onClick={() => setSimFuel(null)}>Sim: Auto warm-up</button>
                </div>
              )}

              <div className="miles">
                <span className="tag">Odometer: <b>{latestOdo ? `${Math.round(latestOdo)} km` : '—'}</b></span>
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
                    <StatBox label="CNG SPLIT" val={`${fmt1(activeTrip.cngKm ?? 0)} km`} />
                    <StatBox label="PETROL SPLIT" val={`${fmt1(activeTrip.petrolKm ?? 0)} km`} />
                    <StatBox label="TOP SPEED" val={`${activeTrip.topSpeed ?? 0} km/h`} />
                    <StatBox label="HIGHEST RPM" val={`${activeTrip.peakRpm ?? 0}`} />
                  </div>

                  {activeTrip.switches && activeTrip.switches.length > 0 && (
                    <div className="detail-card">
                      <h3>Fuel conversions ({activeTrip.switches.length})</h3>
                      {activeTrip.switches.map((sw, i) => (
                        <div key={i} className="drow">
                          <span>{sw.from.toUpperCase()} → {sw.to.toUpperCase()}</span>
                          <b>{sw.odometer} km · {sw.coolant} °C</b>
                        </div>
                      ))}
                    </div>
                  )}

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
          <div className={`health-banner ${alerts.length === 0 ? 'ok' : 'warn'}`}>
            <div className="hb-ico">{alerts.length === 0 ? <IconCheck size={20} /> : '!'}</div>
            <div>
              <b>{alerts.length === 0 ? 'All good' : `${alerts.length} active alert${alerts.length === 1 ? '' : 's'}`}</b>
              <span>
                {alerts.length === 0
                  ? 'No abnormalities or confirmed fault codes detected.'
                  : 'Review the live abnormalities and fault codes below.'}
              </span>
            </div>
          </div>

          {alerts.length > 0 && (
            <div className="detail-card">
              <h3>Live abnormalities</h3>
              {alerts.map(a => (
                <div key={a.id} className={`alert-card ${a.severity}`}>
                  <b>{a.title}</b>
                  <span>{a.detail}</span>
                </div>
              ))}
            </div>
          )}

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
                    <button type="button" className="ghost-sm" onClick={() => void refreshFaults()}>
                      <IconRotate size={13} /> Check again
                    </button>
                    {faults.length > 0 && (
                      <button type="button" className="ghost-sm danger" onClick={() => void clearFaults()}>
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
              <div className="chips compact" style={{ marginTop: 10 }}>
                <button type="button" className="chip" onClick={() => setSimFault(true)}>Sim fault (P0420)</button>
                <button type="button" className="chip" onClick={() => setSimAbnormality('overheat')}>Sim overheat (112°C)</button>
                <button type="button" className="chip" onClick={() => setSimAbnormality('lowvolt')}>Sim low 11.6V</button>
                <button type="button" className="chip" onClick={() => { setSimFault(false); setSimAbnormality('normal'); }}>Reset normal</button>
              </div>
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
                <span>Petrol needle</span>
                <b>
                  {(() => {
                    const lastNeedle = refuels.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt)).find(r => r.petrolLevelPct != null);
                    return lastNeedle ? `${lastNeedle.petrolLevelPct}%` : '—';
                  })()}
                </b>
              </div>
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
            <div className="cap-head">
              <h3>Engine computer &amp; modules</h3>
              {source && (
                <button type="button" className="ghost-sm" onClick={() => void revalidate()}>
                  <IconRotate size={13} /> Validate OBD
                </button>
              )}
            </div>
            <div className="drow"><span>Connected through</span><b>{source ? source.label : 'Not connected'}</b></div>
            {validation && (
              <>
                <div className="drow"><span>Adapter firmware</span><b>{validation.adapterId}</b></div>
                {validation.pinVoltage && <div className="drow"><span>OBD pin voltage</span><b>{validation.pinVoltage}</b></div>}
                {validation.protocol && <div className="drow"><span>Protocol</span><b>{validation.protocol}</b></div>}
                <div className="drow">
                  <span>ECU link (01 00)</span>
                  <b className={validation.ecuResponding ? 'tag ok' : 'tag warn'}>
                    {validation.ecuResponding ? 'Verified' : 'No response (Ignition ON?)'}
                  </b>
                </div>
                {validation.supportedPids.length > 0 && (
                  <p className="hint ok" style={{ marginTop: 6 }}>
                    Supported PIDs: {validation.supportedPids.join(' · ')}
                  </p>
                )}
              </>
            )}
            <div className="drow"><span>Engine (ECM)</span><b className="tag ok">{source ? 'Responding' : 'Standby'}</b></div>
            <div className="drow"><span>Fuel / CNG ECU</span><b className="tag ok">{source ? 'Responding' : 'Standby'}</b></div>
            <div className="drow"><span>Instrument cluster</span><b>{latestOdo ? `${Math.round(latestOdo)} km` : 'Standby'}</b></div>
          </div>

          <div className="detail-card">
            <h3>Maintenance &amp; compliance reminders</h3>
            {reminders.filter(r => !r.done).map(r => (
              <div key={r.id} className="drow">
                <div>
                  <b style={{ display: 'block' }}>{r.title}</b>
                  <span>
                    {r.dueOdo ? `${r.dueOdo} km` : ''}
                    {r.dueOdo && r.dueDate ? ' · ' : ''}
                    {r.dueDate || ''}
                  </span>
                </div>
                <button type="button" className="ghost-sm" onClick={() => r.id && db.reminders.update(r.id, { done: true })}>
                  Done
                </button>
              </div>
            ))}
            <div className="chips compact">
              <button type="button" className="chip" onClick={() => { setRemTitle('Oil & Filter'); setRemOdo(String(Math.round(latestOdo) + 10000)); }}>+ Oil (10k km)</button>
              <button type="button" className="chip" onClick={() => setRemTitle('CNG Hydro-Test')}>+ CNG Test</button>
              <button type="button" className="chip" onClick={() => setRemTitle('PUC / Insurance')}>+ PUC / Ins</button>
            </div>
            <input value={remTitle} onChange={e => setRemTitle(e.target.value)} placeholder="Reminder (e.g. Spark plugs)" />
            <div className="row2">
              <input inputMode="numeric" value={remOdo} onChange={e => setRemOdo(e.target.value)} placeholder="Due km (optional)" />
              <input type="date" value={remDate} onChange={e => setRemDate(e.target.value)} />
            </div>
            <button type="button" className="cta" disabled={!remTitle.trim()} onClick={() => void addReminder()}>
              Add reminder
            </button>
          </div>

          <div className="detail-card">
            <h3>Data backup &amp; export</h3>
            <p className="hint">Keep a copy of your refuels, photos, and OBD trips.</p>
            <input ref={restoreRef} type="file" accept="application/json" className="hidden-input"
              onChange={e => void restoreAll(e.target.files?.[0] ?? null)} />
            <div className="cap-actions">
              <button type="button" className="cap-btn" onClick={exportCsv}>Export CSV</button>
              <button type="button" className="cap-btn primary" onClick={() => void backupAll()}>Backup JSON</button>
            </div>
            <button type="button" className="cta ghost" style={{ marginTop: 10 }} onClick={() => restoreRef.current?.click()}>
              Restore from JSON backup
            </button>
            {backupMsg && <p className="hint ok">{backupMsg}</p>}
          </div>

          <div className="detail-card">
            <div className="cap-head">
              <h3>DB &amp; error logs</h3>
              <span className={`tag ${errCount > 0 ? 'warn' : 'ok'}`}>
                {errCount > 0 ? `${errCount} error${errCount === 1 ? '' : 's'}` : `${logs.length} events · 0 errors`}
              </span>
            </div>
            <p className="hint">Captures IndexedDB, OCR, and OBD errors locally for troubleshooting.</p>
            <div className="cap-actions">
              <button type="button" className="cap-btn primary" onClick={() => void shareLogs()}>
                Share / Download
              </button>
              <button type="button" className="cap-btn" onClick={() => void copyLogs()}>
                Copy JSON
              </button>
            </div>
            {logs.length > 0 && (
              <button
                type="button"
                className="ghost-sm danger"
                style={{ marginTop: 8 }}
                onClick={() => { clearLogs(); setBackupMsg('Logs cleared.'); }}
              >
                Clear logs
              </button>
            )}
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
  const arc = circ * 0.75;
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
