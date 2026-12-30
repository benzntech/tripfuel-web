import { useCallback, useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db';
import type { Fuel, Refuel } from '../db';
import { kmPerUnitLabel, qtyLabel, fmt1, fmtINR } from '../fuel';
import { prepareImageDataUrl, scanOdometerImage, scanPumpImage } from '../ocr';
import { IconCamera, IconCheck, IconClose, IconPin, IconRotate, IconUpload } from '../components/Icons';

type OcrField = 'qty' | 'price' | 'odo' | 'station' | 'fuel';

interface CaptureState {
  status: 'idle' | 'scanning' | 'done' | 'empty' | 'error';
  pct: number;
  note: string;
}

const IDLE_CAPTURE: CaptureState = { status: 'idle', pct: 0, note: '' };

export default function LogRefuel({ vehicleId, onSaved }: { vehicleId: number; onSaved: () => void }) {
  const vehicle = useLiveQuery(() => db.vehicles.where('id').equals(vehicleId).first(), [vehicleId]);
  const refuels = useLiveQuery(() => db.refuels.where('vehicleId').equals(vehicleId).toArray(), [vehicleId]);
  const fuels: Fuel[] = vehicle?.fuels ?? ['cng'];

  const [fuel, setFuel] = useState<Fuel>(fuels[0]);
  useEffect(() => { if (vehicle && !vehicle.fuels.includes(fuel)) setFuel(vehicle.fuels[0]); }, [vehicle, fuel]);

  const [qty, setQty] = useState('');
  const [price, setPrice] = useState('');
  const [odo, setOdo] = useState('');
  const [fillType, setFillType] = useState<'full' | 'partial'>('full');
  const [station, setStation] = useState('');
  const [loc, setLoc] = useState<{ lat: number; lng: number } | null>(null);
  const [locLoading, setLocLoading] = useState(false);

  const [photo, setPhoto] = useState<string | undefined>(undefined);
  const [odoPhoto, setOdoPhoto] = useState<string | undefined>(undefined);
  const [pumpScan, setPumpScan] = useState<CaptureState>(IDLE_CAPTURE);
  const [odoScan, setOdoScan] = useState<CaptureState>(IDLE_CAPTURE);
  const [ocrTotal, setOcrTotal] = useState<number | undefined>(undefined);
  const [ocrFields, setOcrFields] = useState<Set<OcrField>>(new Set());

  const [err, setErr] = useState('');
  const pumpCamRef = useRef<HTMLInputElement>(null);
  const pumpFileRef = useRef<HTMLInputElement>(null);
  const odoCamRef = useRef<HTMLInputElement>(null);
  const odoFileRef = useRef<HTMLInputElement>(null);

  const grabGps = useCallback(() => {
    if (!('geolocation' in navigator)) return;
    setLocLoading(true);
    navigator.geolocation.getCurrentPosition(
      p => {
        setLoc({ lat: +p.coords.latitude.toFixed(5), lng: +p.coords.longitude.toFixed(5) });
        setLocLoading(false);
      },
      () => {
        setLoc(null);
        setLocLoading(false);
      },
      { enableHighAccuracy: true, timeout: 10000 },
    );
  }, []);

  useEffect(() => { grabGps(); }, [grabGps]);

  const lastOdoAny = (refuels ?? [])
    .slice()
    .sort((a, b) => b.odometer - a.odometer)[0]?.odometer;

  const recentStations = Array.from(
    new Set(
      (refuels ?? [])
        .slice()
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(r => r.station?.trim())
        .filter((s): s is string => Boolean(s)),
    ),
  ).slice(0, 3);

  const markOcr = (fields: OcrField[]) => {
    if (fields.length === 0) return;
    setOcrFields(prev => {
      const next = new Set(prev);
      fields.forEach(f => next.add(f));
      return next;
    });
  };

  const clearOcrField = (f: OcrField) => {
    setOcrFields(prev => {
      if (!prev.has(f)) return prev;
      const next = new Set(prev);
      next.delete(f);
      return next;
    });
  };

  const runPumpOcr = async (dataUrl: string) => {
    setPumpScan({ status: 'scanning', pct: 0, note: 'Reading pump meter…' });
    try {
      const res = await scanPumpImage(dataUrl, pct =>
        setPumpScan({ status: 'scanning', pct, note: `Reading pump meter… ${pct}%` }),
      );
      const filled: OcrField[] = [];
      const labels: string[] = [];

      if (res.fuel && fuels.includes(res.fuel)) {
        setFuel(res.fuel);
        filled.push('fuel');
      }
      if (res.qty != null && !qty) {
        setQty(String(res.qty));
        filled.push('qty');
        labels.push('qty');
      }
      if (res.unitPrice != null && !price) {
        setPrice(String(res.unitPrice));
        filled.push('price');
        labels.push('price');
      }
      if (res.station && !station) {
        setStation(res.station);
        filled.push('station');
        labels.push('station');
      }
      if (res.total != null) setOcrTotal(res.total);

      markOcr(filled);
      if (labels.length > 0) {
        setPumpScan({ status: 'done', pct: 100, note: `Auto-filled ${labels.join(', ')} — verify below` });
      } else {
        setPumpScan({ status: 'empty', pct: 100, note: 'Photo saved — enter numbers manually if unclear' });
      }
    } catch {
      setPumpScan({ status: 'error', pct: 0, note: 'Photo saved — OCR unavailable, enter manually' });
    }
  };

  const runOdoOcr = async (dataUrl: string) => {
    setOdoScan({ status: 'scanning', pct: 0, note: 'Reading odometer…' });
    try {
      const res = await scanOdometerImage(dataUrl, lastOdoAny, pct =>
        setOdoScan({ status: 'scanning', pct, note: `Reading odometer… ${pct}%` }),
      );
      if (res.odometer != null && !odo) {
        setOdo(String(res.odometer));
        markOcr(['odo']);
        setOdoScan({ status: 'done', pct: 100, note: `Auto-filled ${res.odometer} km — verify` });
      } else {
        setOdoScan({ status: 'empty', pct: 100, note: 'Photo saved — enter odometer manually' });
      }
    } catch {
      setOdoScan({ status: 'error', pct: 0, note: 'Photo saved — OCR unavailable, enter manually' });
    }
  };

  const handlePumpFile = async (f: File | null) => {
    if (!f) return;
    const dataUrl = await prepareImageDataUrl(f, 1000, 0);
    setPhoto(dataUrl);
    setOcrTotal(undefined);
    void runPumpOcr(dataUrl);
  };

  const handleOdoFile = async (f: File | null) => {
    if (!f) return;
    const dataUrl = await prepareImageDataUrl(f, 1000, 0);
    setOdoPhoto(dataUrl);
    void runOdoOcr(dataUrl);
  };

  const rotatePump = async () => {
    if (!photo) return;
    const rotated = await prepareImageDataUrl(photo, 1000, 90);
    setPhoto(rotated);
    void runPumpOcr(rotated);
  };

  const rotateOdo = async () => {
    if (!odoPhoto) return;
    const rotated = await prepareImageDataUrl(odoPhoto, 1000, 90);
    setOdoPhoto(rotated);
    void runOdoOcr(rotated);
  };

  const removePump = () => {
    setPhoto(undefined);
    setPumpScan(IDLE_CAPTURE);
    setOcrTotal(undefined);
    if (pumpCamRef.current) pumpCamRef.current.value = '';
    if (pumpFileRef.current) pumpFileRef.current.value = '';
  };

  const removeOdo = () => {
    setOdoPhoto(undefined);
    setOdoScan(IDLE_CAPTURE);
    if (odoCamRef.current) odoCamRef.current.value = '';
    if (odoFileRef.current) odoFileRef.current.value = '';
  };

  const q = parseFloat(qty), pr = parseFloat(price);
  const total = q > 0 && pr > 0 ? q * pr : 0;
  const totalMismatch = ocrTotal != null && total > 0 && Math.abs(ocrTotal - total) > 5;

  const odoNow = parseFloat(odo);
  const odoTooLow = lastOdoAny != null && odoNow > 0 && odoNow <= lastOdoAny;

  // Live consumption preview against the previous full fill of this fuel.
  const prevFull = (refuels ?? [])
    .filter(r => r.fuel === fuel && r.fillType === 'full' && r.odometer < (odoNow || Infinity))
    .sort((a, b) => b.odometer - a.odometer)[0];
  const previewKm = prevFull && odoNow > prevFull.odometer ? odoNow - prevFull.odometer : 0;
  const preview = prevFull && q > 0 && previewKm > 5 ? previewKm / q : undefined;

  const save = async () => {
    setErr('');
    if (!(q > 0) || !(pr > 0) || !(odoNow > 0)) {
      setErr('Quantity, price and odometer are required.');
      return;
    }
    const rec: Refuel = {
      vehicleId, fuel, qty: q, unitPrice: pr, total,
      odometer: odoNow, fillType,
      station: station.trim() || undefined,
      lat: loc?.lat, lng: loc?.lng,
      photo,
      odoPhoto,
      createdAt: new Date().toISOString(),
    };
    await db.refuels.add(rec);
    removePump();
    removeOdo();
    onSaved();
  };

  const unit = qtyLabel(fuel);

  return (
    <div className="screen">
      <h2>Log a refuel</h2>

      {/* Fuel type selector */}
      <div className="chips">
        {fuels.map(f => (
          <button
            key={f}
            type="button"
            className={fuel === f ? 'chip on' : 'chip'}
            onClick={() => { setFuel(f); clearOcrField('fuel'); }}
          >
            {f === 'cng' ? 'CNG' : 'Petrol'}
          </button>
        ))}
      </div>

      {/* Industry-standard hybrid capture: Camera OR Upload/Screenshot */}
      <div className="capbox">
        <div className="cap-head">
          <span>1. Pump meter or receipt</span>
          <span className="cap-sub">Auto-fills qty &amp; price offline</span>
        </div>

        <input ref={pumpCamRef} type="file" accept="image/*" capture="environment" className="hidden-input"
          onChange={e => void handlePumpFile(e.target.files?.[0] ?? null)} />
        <input ref={pumpFileRef} type="file" accept="image/*" className="hidden-input"
          onChange={e => void handlePumpFile(e.target.files?.[0] ?? null)} />

        {!photo ? (
          <div className="cap-actions">
            <button type="button" className="cap-btn primary" onClick={() => pumpCamRef.current?.click()}>
              <IconCamera size={16} /> <span>Take photo</span>
            </button>
            <button type="button" className="cap-btn" onClick={() => pumpFileRef.current?.click()}>
              <IconUpload size={16} /> <span>Upload</span>
            </button>
          </div>
        ) : (
          <div className="cap-preview">
            <img src={photo} alt="Pump meter or receipt" />
            <div className="cap-toolbar">
              <button type="button" className="ghost-sm" onClick={() => void rotatePump()}><IconRotate size={14} /> Rotate</button>
              <button type="button" className="ghost-sm" onClick={() => pumpFileRef.current?.click()}><IconUpload size={14} /> Replace</button>
              <button type="button" className="ghost-sm danger" onClick={removePump}><IconClose size={14} /> Remove</button>
            </div>
          </div>
        )}
        <ScanStatus state={pumpScan} />
      </div>

      <div className="capbox">
        <div className="cap-head">
          <span>2. Odometer / auto meter</span>
          <span className="cap-sub">Optional — auto-fills km</span>
        </div>

        <input ref={odoCamRef} type="file" accept="image/*" capture="environment" className="hidden-input"
          onChange={e => void handleOdoFile(e.target.files?.[0] ?? null)} />
        <input ref={odoFileRef} type="file" accept="image/*" className="hidden-input"
          onChange={e => void handleOdoFile(e.target.files?.[0] ?? null)} />

        {!odoPhoto ? (
          <div className="cap-actions">
            <button type="button" className="cap-btn" onClick={() => odoCamRef.current?.click()}>
              <IconCamera size={16} /> <span>Take photo</span>
            </button>
            <button type="button" className="cap-btn" onClick={() => odoFileRef.current?.click()}>
              <IconUpload size={16} /> <span>Upload</span>
            </button>
          </div>
        ) : (
          <div className="cap-preview">
            <img src={odoPhoto} alt="Odometer" />
            <div className="cap-toolbar">
              <button type="button" className="ghost-sm" onClick={() => void rotateOdo()}><IconRotate size={14} /> Rotate</button>
              <button type="button" className="ghost-sm" onClick={() => odoFileRef.current?.click()}><IconUpload size={14} /> Replace</button>
              <button type="button" className="ghost-sm danger" onClick={removeOdo}><IconClose size={14} /> Remove</button>
            </div>
          </div>
        )}
        <ScanStatus state={odoScan} />
      </div>

      {/* Review & Confirm Form */}
      <label>
        <span className="lbl-row">
          <span>Quantity ({unit})</span>
          {ocrFields.has('qty') && <span className="ocr-badge">OCR · verify</span>}
        </span>
        <input
          className={ocrFields.has('qty') ? 'ocr-input' : ''}
          inputMode="decimal"
          value={qty}
          onChange={e => { setQty(e.target.value); clearOcrField('qty'); }}
          placeholder={fuel === 'cng' ? 'e.g. 7.68' : 'e.g. 38'}
        />
      </label>

      <label>
        <span className="lbl-row">
          <span>Price (₹ / {unit})</span>
          {ocrFields.has('price') && <span className="ocr-badge">OCR · verify</span>}
        </span>
        <input
          className={ocrFields.has('price') ? 'ocr-input' : ''}
          inputMode="decimal"
          value={price}
          onChange={e => { setPrice(e.target.value); clearOcrField('price'); }}
          placeholder={fuel === 'cng' ? '99.5' : '112.2'}
        />
      </label>

      <div className="row2">
        <label>Fill type
          <div className="seg">
            <button type="button" className={fillType === 'full' ? 'on' : ''} onClick={() => setFillType('full')}>Full</button>
            <button type="button" className={fillType === 'partial' ? 'on' : ''} onClick={() => setFillType('partial')}>Partial</button>
          </div>
        </label>
        <label>Total
          <input value={total ? fmtINR(total) : ''} readOnly disabled />
        </label>
      </div>
      {totalMismatch && (
        <p className="hint warn">Receipt total ({fmtINR(ocrTotal!)}) differs from qty × price — please verify.</p>
      )}

      <label>
        <span className="lbl-row">
          <span>Odometer (km)</span>
          {ocrFields.has('odo') && <span className="ocr-badge">OCR · verify</span>}
        </span>
        <input
          className={ocrFields.has('odo') ? 'ocr-input' : ''}
          inputMode="numeric"
          value={odo}
          onChange={e => { setOdo(e.target.value); clearOcrField('odo'); }}
          placeholder={lastOdoAny ? `Last: ${lastOdoAny}` : 'e.g. 128812'}
        />
      </label>
      {odoTooLow && (
        <p className="hint warn">Lower than your last reading ({lastOdoAny} km) — double-check before saving.</p>
      )}

      <label>
        <span className="lbl-row">
          <span>Station (optional)</span>
          {ocrFields.has('station') && <span className="ocr-badge">OCR · verify</span>}
        </span>
        <input
          className={ocrFields.has('station') ? 'ocr-input' : ''}
          value={station}
          onChange={e => { setStation(e.target.value); clearOcrField('station'); }}
          placeholder="e.g. Petronet, Salem"
        />
      </label>
      {recentStations.length > 0 && (
        <div className="chips compact">
          {recentStations.map(s => (
            <button key={s} type="button" className={station === s ? 'chip on' : 'chip'}
              onClick={() => { setStation(s); clearOcrField('station'); }}>
              {s}
            </button>
          ))}
        </div>
      )}

      <div className="locrow">
        <span className="lbl"><IconPin size={15} /> Location</span>
        {loc ? (
          <a
            className="tag ok inline-link"
            href={`https://maps.google.com/?q=${loc.lat},${loc.lng}`}
            target="_blank"
            rel="noreferrer"
          >
            <IconCheck size={14} /> {loc.lat}, {loc.lng}
          </a>
        ) : (
          <span className="tag">{locLoading ? 'Getting GPS…' : 'GPS unavailable'}</span>
        )}
        <button type="button" className="ghost-sm" onClick={grabGps} disabled={locLoading}>
          <IconRotate size={13} /> Refresh
        </button>
      </div>

      {prevFull && preview != null && (
        <p className="hint ok">✓ {fmt1(previewKm)} km since your last full {fuel} fill → {fmt1(preview)} {kmPerUnitLabel(fuel)}</p>
      )}
      {prevFull && preview == null && (
        <p className="hint">Since last full fill: {fmt1(previewKm)} km — {fillType} fill is not counted for consumption.</p>
      )}

      {err && <p className="err">{err}</p>}
      <button className="cta" onClick={() => void save()}>Save refuel</button>
    </div>
  );
}

function ScanStatus({ state }: { state: CaptureState }) {
  if (state.status === 'idle') return null;
  if (state.status === 'scanning') {
    return (
      <div className="scan-status">
        <div className="scan-bar"><div className="scan-fill" style={{ width: `${state.pct}%` }} /></div>
        <span className="hint">{state.note}</span>
      </div>
    );
  }
  return (
    <p className={`hint ${state.status === 'done' ? 'ok' : state.status === 'error' ? 'warn' : ''}`}>
      {state.note}
    </p>
  );
}
