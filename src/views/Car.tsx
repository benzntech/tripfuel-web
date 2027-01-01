import { useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db';
import { useObd } from '../obdContext';
import { buildDiagnosticReport, clearLogs, getLogs, logEvent } from '../logger';
import { importJioTrips } from '../jio';
import { IconRotate, IconUpload } from '../components/Icons';

export default function Car({ vehicleId }: { vehicleId: number }) {
  const vehicle = useLiveQuery(() => db.vehicles.where('id').equals(vehicleId).first(), [vehicleId]);
  const refuels = useLiveQuery(() => db.refuels.where('vehicleId').equals(vehicleId).toArray(), [vehicleId]) ?? [];
  const trips = useLiveQuery(() => db.trips.where('vehicleId').equals(vehicleId).toArray(), [vehicleId]) ?? [];
  const reminders = useLiveQuery(() => db.reminders.where('vehicleId').equals(vehicleId).toArray(), [vehicleId]) ?? [];

  const { source, cur, validation, vin, setVin, revalidate } = useObd();

  const [editingCar, setEditingCar] = useState(false);
  const [make, setMake] = useState('');
  const [modelYear, setModelYear] = useState('');
  const [engine, setEngine] = useState('');
  const [emissions, setEmissions] = useState('');
  const [remTitle, setRemTitle] = useState('');
  const [remOdo, setRemOdo] = useState('');
  const [remDate, setRemDate] = useState('');
  const [ocrKey, setOcrKey] = useState(() => {
    try { return localStorage.getItem('tripfuel_ocr_key') ?? ''; } catch { return ''; }
  });
  const [grokKey, setGrokKey] = useState(() => {
    try { return localStorage.getItem('tripfuel_grok_key') ?? ''; } catch { return ''; }
  });
  const [grokModel, setGrokModel] = useState(() => {
    try { return localStorage.getItem('tripfuel_grok_model') ?? 'grok-2-vision-latest'; } catch { return 'grok-2-vision-latest'; }
  });
  const [msg, setMsg] = useState('');
  const [jioBusy, setJioBusy] = useState(false);
  const restoreRef = useRef<HTMLInputElement>(null);
  const importJioRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!vehicle) return;
    setMake(vehicle.make ?? '');
    setModelYear(vehicle.modelYear ?? '');
    setEngine(vehicle.engine ?? '');
    setEmissions(vehicle.emissions ?? 'BS6 / EOBD');
    if (vehicle.vin && !vin) setVin(vehicle.vin);
  }, [vehicle, vin, setVin]);

  const latestOdo = Math.max(
    cur?.odometer ?? 0,
    ...refuels.map(r => r.odometer),
    ...trips.map(t => t.endOdo),
    0,
  );
  const needleLogs = refuels
    .filter(r => r.petrolLevelPct != null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const lastNeedle = needleLogs[0];
  const prevNeedle = needleLogs[1];

  const saveCarDetails = async () => {
    if (!vehicle?.id) return;
    await db.vehicles.update(vehicle.id, { make, modelYear, engine, vin, emissions });
    setEditingCar(false);
    setMsg('Vehicle details saved.');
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

  const shareTextOrDownload = async (content: string, fileName: string, mime: string, title: string) => {
    try {
      const file = new File([content], fileName, { type: mime });
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ title, files: [file] });
        return true;
      }
      if (navigator.share) {
        await navigator.share({ title, text: content });
        return true;
      }
    } catch { /* fall back to download */ }
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
    return false;
  };

  const exportCsv = async () => {
    const header = ['Date', 'Fuel', 'Qty', 'UnitPrice', 'TotalINR', 'OdometerKm', 'FillType', 'Station', 'Payment', 'Lat', 'Lng'];
    const rows = refuels.map(r => [
      r.createdAt, r.fuel, r.qty, r.unitPrice, r.total, r.odometer, r.fillType,
      `"${(r.station ?? '').replace(/"/g, '""')}"`, r.paymentMethod ?? '', r.lat ?? '', r.lng ?? '',
    ].join(','));
    await shareTextOrDownload([header.join(','), ...rows].join('\n'), `tripfuel-refuels-${vehicle?.plate || 'export'}.csv`, 'text/csv', 'TripFuel Refuels CSV');
    setMsg('CSV ready.');
  };

  const backupAll = async () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      vehicles: await db.vehicles.toArray(),
      refuels: await db.refuels.toArray(),
      trips: await db.trips.toArray(),
      reminders: await db.reminders.toArray(),
    };
    await shareTextOrDownload(JSON.stringify(payload, null, 2), `tripfuel-backup-${new Date().toISOString().slice(0, 10)}.json`, 'application/json', 'TripFuel Backup');
    setMsg('Backup ready.');
  };

  const restoreAll = async (f: File | null) => {
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (Array.isArray(data.vehicles)) await db.vehicles.bulkPut(data.vehicles);
      if (Array.isArray(data.refuels)) await db.refuels.bulkPut(data.refuels);
      if (Array.isArray(data.trips)) await db.trips.bulkPut(data.trips);
      if (Array.isArray(data.reminders)) await db.reminders.bulkPut(data.reminders);
      setMsg('Backup restored successfully.');
    } catch (e) {
      logEvent('error', 'db-restore', 'Restore JSON failed', e);
      setMsg('Invalid backup JSON file.');
    }
  };

  const importJio = async (f: File | null) => {
    if (!f) return;
    setJioBusy(true);
    setMsg('');
    try {
      const buf = await f.arrayBuffer();
      const { added, skipped } = await importJioTrips(buf, vehicleId);
      setMsg(
        added > 0
          ? `Imported ${added} Jio trip${added === 1 ? '' : 's'}${skipped ? ` · ${skipped} row${skipped === 1 ? '' : 's'} skipped` : ''}.`
          : 'No valid trips found in that report.',
      );
    } catch (e) {
      logEvent('error', 'jio-import', 'Jio report import failed', e);
      setMsg('Could not read that file — is it a Jio trip report (.xls)?');
    } finally {
      setJioBusy(false);
      if (importJioRef.current) importJioRef.current.value = '';
    }
  };

  const logs = getLogs();
  const errCount = logs.filter(l => l.level === 'error').length;

  const shareLogs = async () => {
    const report = await buildDiagnosticReport();
    await shareTextOrDownload(report, `tripfuel-logs-${new Date().toISOString().slice(0, 10)}.json`, 'application/json', 'TripFuel DB & Error Logs');
    setMsg('Diagnostic logs ready.');
  };

  const copyLogs = async () => {
    const report = await buildDiagnosticReport();
    try {
      await navigator.clipboard.writeText(report);
      setMsg('Diagnostic logs copied to clipboard.');
    } catch {
      setMsg('Clipboard unavailable — use Share / Download.');
    }
  };

  return (
    <div className="screen">
      <h2>My Car &amp; Settings</h2>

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
          <label>Make / Brand <input value={make} onChange={e => setMake(e.target.value)} placeholder="e.g. Maruti Suzuki" /></label>
          <label>Model Year <input value={modelYear} onChange={e => setModelYear(e.target.value)} placeholder="e.g. 2022" /></label>
          <label>Engine <input value={engine} onChange={e => setEngine(e.target.value)} placeholder="e.g. 1.5L K15C Smart Hybrid" /></label>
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
              {lastNeedle
                ? `${lastNeedle.petrolLevelPct}%${prevNeedle ? ` (was ${prevNeedle.petrolLevelPct}%)` : ''}`
                : '—'}
            </b>
          </div>
          <div className="drow"><span>Emissions</span><b>{emissions || 'BS6 / EOBD'}</b></div>
        </div>
      )}

      {source && (
        <div className="detail-card">
          <div className="cap-head">
            <h3>OBD adapter status</h3>
            <button type="button" className="ghost-sm" onClick={() => void revalidate()}>
              <IconRotate size={13} /> Validate
            </button>
          </div>
          <div className="drow"><span>Connected</span><b>{source.label}</b></div>
          {validation && (
            <>
              <div className="drow"><span>Firmware</span><b>{validation.adapterId}</b></div>
              {validation.pinVoltage && <div className="drow"><span>Pin voltage</span><b>{validation.pinVoltage}</b></div>}
              {validation.protocol && <div className="drow"><span>Protocol</span><b>{validation.protocol}</b></div>}
              <div className="drow">
                <span>ECU link (01 00)</span>
                <b className={validation.ecuResponding ? 'tag ok' : 'tag warn'}>
                  {validation.ecuResponding ? 'Verified' : 'No response (Ignition ON?)'}
                </b>
              </div>
            </>
          )}
        </div>
      )}

      <div className="detail-card">
        <h3>Maintenance &amp; reminders</h3>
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
        <label>Due odometer (km, optional)
          <input inputMode="numeric" value={remOdo} onChange={e => setRemOdo(e.target.value)} placeholder="e.g. 142000" />
        </label>
        <label>Due date (optional)
          <input type="date" value={remDate} onChange={e => setRemDate(e.target.value)} />
        </label>
        <button type="button" className="cta" disabled={!remTitle.trim()} onClick={() => void addReminder()}>
          Add reminder
        </button>
      </div>

      <div className="detail-card">
        <h3>Grok Vision API (primary scan)</h3>
        <p className="hint" style={{ marginTop: 0 }}>
          Best accuracy on glowing CNG/petrol LED meters &amp; odometers. Key stays only on this device. Falls back to OCR.space / Tesseract if empty or offline.
        </p>
        <input
          type="password"
          value={grokKey}
          onChange={e => setGrokKey(e.target.value)}
          placeholder="Paste xAI API key (xai-...)"
          autoComplete="off"
        />
        <label style={{ marginTop: 8 }}>Model
          <input
            value={grokModel}
            onChange={e => setGrokModel(e.target.value)}
            placeholder="grok-2-vision-latest"
            autoComplete="off"
          />
        </label>
        <button
          type="button"
          className="cta"
          style={{ marginTop: 10 }}
          onClick={() => {
            try {
              const k = grokKey.trim();
              const m = grokModel.trim() || 'grok-2-vision-latest';
              if (k) localStorage.setItem('tripfuel_grok_key', k);
              else localStorage.removeItem('tripfuel_grok_key');
              localStorage.setItem('tripfuel_grok_model', m);
              setGrokModel(m);
              setMsg(k ? `Grok Vision saved (${m}).` : 'Grok Vision key cleared.');
            } catch {
              setMsg('Could not save Grok Vision settings.');
            }
          }}
        >
          Save Grok Vision settings
        </button>
      </div>

      <div className="detail-card">
        <h3>OCR.space API key (fallback)</h3>
        <p className="hint" style={{ marginTop: 0 }}>
          Fixes HTTP 429 limits on the shared demo key. Get a free key (25k scans/mo) at ocr.space/ocrapi/freekey.
        </p>
        <input
          value={ocrKey}
          onChange={e => setOcrKey(e.target.value)}
          placeholder="Paste OCR.space API key"
          autoComplete="off"
        />
        <button
          type="button"
          className="cta ghost"
          style={{ marginTop: 10 }}
          onClick={() => {
            try {
              const trimmed = ocrKey.trim();
              if (trimmed) localStorage.setItem('tripfuel_ocr_key', trimmed);
              else localStorage.removeItem('tripfuel_ocr_key');
              setMsg(trimmed ? 'OCR.space API key saved.' : 'Cleared OCR key (using demo key).');
            } catch {
              setMsg('Could not save OCR key to storage.');
            }
          }}
        >
          Save OCR key
        </button>
      </div>

      <div className="detail-card">
        <h3>Import Jio report</h3>
        <p className="hint" style={{ marginTop: 0 }}>
          Load a trip report exported from the Jio app (<b>Vehicle reports → Trip report</b>, .xls).
          It fills your trip history with GPS start/finish, distance and duration. Parsed on-device —
          nothing leaves the phone. Re-importing a report replaces the previous Jio import.
        </p>
        <input ref={importJioRef} type="file" accept=".xls,.xlsx,.csv,application/vnd.ms-excel,application/octet-stream"
          className="hidden-input" onChange={e => void importJio(e.target.files?.[0] ?? null)} />
        <button type="button" className="cta ghost" disabled={jioBusy} onClick={() => importJioRef.current?.click()}>
          <IconUpload size={14} /> {jioBusy ? 'Importing…' : 'Choose report file'}
        </button>
      </div>

      <div className="detail-card">
        <h3>Backup &amp; export</h3>
        <input ref={restoreRef} type="file" accept="application/json" className="hidden-input"
          onChange={e => void restoreAll(e.target.files?.[0] ?? null)} />
        <div className="cap-actions">
          <button type="button" className="cap-btn" onClick={() => void exportCsv()}>Export CSV</button>
          <button type="button" className="cap-btn primary" onClick={() => void backupAll()}>Backup JSON</button>
        </div>
        <button type="button" className="cta ghost" style={{ marginTop: 10 }} onClick={() => restoreRef.current?.click()}>
          Restore from JSON backup
        </button>
      </div>

      <div className="detail-card">
        <div className="cap-head">
          <h3>DB &amp; error logs</h3>
          <span className={`tag ${errCount > 0 ? 'warn' : 'ok'}`}>
            {errCount > 0 ? `${errCount} error${errCount === 1 ? '' : 's'}` : `${logs.length} events · 0 errors`}
          </span>
        </div>
        <div className="cap-actions">
          <button type="button" className="cap-btn primary" onClick={() => void shareLogs()}>Share / Save</button>
          <button type="button" className="cap-btn" onClick={() => void copyLogs()}>Copy JSON</button>
        </div>
        {logs.length > 0 && (
          <>
            <div className="log-box">
              {logs.slice(-12).reverse().map((l, i) => (
                <div key={i} className={`log-line ${l.level}`}>
                  <b>[{l.area}]</b> {l.msg}
                  {l.detail && <span>{l.detail}</span>}
                </div>
              ))}
            </div>
            <button type="button" className="ghost-sm danger" style={{ marginTop: 8 }} onClick={() => { clearLogs(); setMsg('Logs cleared.'); }}>
              Clear logs
            </button>
          </>
        )}
      </div>

      {msg && <p className="hint ok">{msg}</p>}
    </div>
  );
}
