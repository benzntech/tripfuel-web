import { useCallback, useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db';
import type { Fuel, PaymentMethod, Refuel } from '../db';
import { fmt1, fmtINR, kmPerUnitLabel, petrolKmFromNeedleDrop, qtyLabel } from '../fuel';
import { estimateFuelNeedlePct, prepareImageDataUrl, scanOdometerImage, scanPumpImage } from '../ocr';
import { fetchNearbyPumps, haversineMeters, type NearbyPump } from '../geo';
import { extractImageExif } from '../exif';
import { logEvent } from '../logger';
import { useObd } from '../obdContext';
import {
  IconCamera, IconCheck, IconClose, IconPin, IconRotate,
} from '../components/Icons';
import CameraCapture from '../components/CameraCapture';

const PAYMENTS: PaymentMethod[] = ['UPI', 'Cash', 'Credit Card', 'Debit Card', 'Online Payment'];

interface ScanState {
  status: 'idle' | 'scanning' | 'done' | 'empty' | 'error';
  pct: number;
  note: string;
}
const IDLE_SCAN: ScanState = { status: 'idle', pct: 0, note: '' };

function readLastObd(): { fuel?: Fuel; odometer?: number } | null {
  try {
    const raw = localStorage.getItem('tripfuel_obd_last');
    if (!raw) return null;
    const data = JSON.parse(raw) as { fuel?: Fuel; odometer?: number; at?: number };
    if (data.at && Date.now() - data.at > 24 * 60 * 60 * 1000) return null;
    return data;
  } catch {
    return null;
  }
}

export default function LogRefuel({
  vehicleId,
  initialStation = '',
  onCancel,
  onSaved,
}: {
  vehicleId: number;
  initialStation?: string;
  onCancel?: () => void;
  onSaved: () => void;
}) {
  const vehicle = useLiveQuery(() => db.vehicles.where('id').equals(vehicleId).first(), [vehicleId]);
  const refuels = useLiveQuery(() => db.refuels.where('vehicleId').equals(vehicleId).toArray(), [vehicleId]);
  const fuels: Fuel[] = vehicle?.fuels ?? ['cng'];

  const { cur } = useObd();
  const [lastObd] = useState(() => readLastObd());
  const [fuel, setFuel] = useState<Fuel>(() => {
    const obdFuel = cur?.activeFuel ?? lastObd?.fuel;
    return obdFuel && fuels.includes(obdFuel) ? obdFuel : fuels[0];
  });
  useEffect(() => {
    if (cur?.activeFuel && fuels.includes(cur.activeFuel)) setFuel(cur.activeFuel);
    else if (vehicle && !vehicle.fuels.includes(fuel)) setFuel(vehicle.fuels[0]);
  }, [vehicle, fuel, cur?.activeFuel]);

  // Multi-stage flow (Step 1: Essential Fill, Step 2: Station & Details)
  const [step, setStep] = useState<1 | 2>(1);
  const [saving, setSaving] = useState(false);

  // Core numeric fields (type any 2 of Total/Price/Qty)
  const [totalStr, setTotalStr] = useState('');
  const [priceStr, setPriceStr] = useState('');
  const [qtyStr, setQtyStr] = useState('');
  const odoDirtyRef = useRef(false);
  const [odoStr, setOdoStr] = useState(() => {
    const odo = cur?.odometer || lastObd?.odometer || 0;
    return odo > 0 ? String(Math.round(odo)) : '';
  });
  useEffect(() => {
    if (!odoDirtyRef.current && cur?.odometer && cur.odometer > 0) {
      setOdoStr(String(Math.round(cur.odometer)));
    }
  }, [cur?.odometer]);
  const [fillType, setFillType] = useState<'full' | 'partial'>('full');

  // Station, GPS & Details
  const [station, setStation] = useState(initialStation);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('UPI');
  const [petrolLevelPct, setPetrolLevelPct] = useState<number | undefined>(undefined);
  const [cityPct, setCityPct] = useState(50);
  const [passengers, setPassengers] = useState(1);
  const [dateTime, setDateTime] = useState(() => toLocalInputValue(new Date()));

  // GPS & Free OpenStreetMap Pump Lookup
  const [loc, setLoc] = useState<{ lat: number; lng: number } | null>(null);
  const [locLoading, setLocLoading] = useState(false);
  const [nearbyPumps, setNearbyPumps] = useState<NearbyPump[]>([]);
  const [gpsArea, setGpsArea] = useState('');
  const [pumpLookupBusy, setPumpLookupBusy] = useState(false);
  const [pumpLookupStatus, setPumpLookupStatus] = useState<'idle' | 'ok' | 'empty' | 'error'>('idle');
  const [exifNote, setExifNote] = useState('');

  // Photos & OCR
  const [photo, setPhoto] = useState<string | undefined>(undefined);
  const [odoPhoto, setOdoPhoto] = useState<string | undefined>(undefined);
  const [pumpScan, setPumpScan] = useState<ScanState>(IDLE_SCAN);
  const [odoScan, setOdoScan] = useState<ScanState>(IDLE_SCAN);
  const [camTarget, setCamTarget] = useState<'pump' | 'odo' | null>(null);
  const [err, setErr] = useState('');

  const pumpFileRef = useRef<HTMLInputElement>(null);
  const odoFileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (initialStation) setStation(initialStation);
  }, [initialStation]);

  const grabGps = useCallback(() => {
    if (!('geolocation' in navigator)) return;
    setLocLoading(true);
    navigator.geolocation.getCurrentPosition(
      p => {
        setLoc({ lat: +p.coords.latitude.toFixed(5), lng: +p.coords.longitude.toFixed(5) });
        setLocLoading(false);
      },
      () => { setLoc(null); setLocLoading(false); },
      { enableHighAccuracy: true, timeout: 10000 },
    );
  }, []);

  useEffect(() => { grabGps(); }, [grabGps]);

  useEffect(() => {
    if (!loc) return;
    const match = (refuels ?? []).find(r =>
      r.station && r.lat != null && r.lng != null &&
      haversineMeters(loc.lat, loc.lng, r.lat, r.lng) <= 200,
    );
    if (match?.station && !station) setStation(match.station);

    let active = true;
    setPumpLookupBusy(true);
    void fetchNearbyPumps(loc.lat, loc.lng).then(({ pumps, area, status }) => {
      if (!active) return;
      setPumpLookupBusy(false);
      setPumpLookupStatus(status);
      setNearbyPumps(pumps);
      if (area) setGpsArea(area);
      if (status === 'error') {
        logEvent('warn', 'geo', 'Overpass pump lookup failed/timed out', `${loc.lat},${loc.lng}`);
      }
      if (!station && !match?.station && pumps[0] && pumps[0].distanceM <= 300) {
        const label = pumps[0].address ? `${pumps[0].name} · ${pumps[0].address}` : pumps[0].name;
        setStation(label);
      }
    });
    return () => { active = false; };
  }, [loc]);

  const sortedAll = (refuels ?? []).slice().sort((a, b) => b.odometer - a.odometer);
  const lastOdoAny = sortedAll[0]?.odometer;
  const prevNeedle = (refuels ?? [])
    .filter(r => r.petrolLevelPct != null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];

  const recentStations = Array.from(
    new Set(
      (refuels ?? [])
        .slice()
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(r => r.station?.trim())
        .filter((s): s is string => Boolean(s)),
    ),
  ).slice(0, 3);

  // Auto-compute missing numeric value cleanly
  const totalNum = parseFloat(totalStr) || 0;
  const priceNum = parseFloat(priceStr) || 0;
  const qtyNum = parseFloat(qtyStr) || 0;

  const resolvedPrice = priceNum > 0
    ? priceNum
    : totalNum > 0 && qtyNum > 0
      ? +(totalNum / qtyNum).toFixed(2)
      : 0;

  const resolvedQty = qtyNum > 0
    ? qtyNum
    : totalNum > 0 && priceNum > 0
      ? +(totalNum / priceNum).toFixed(2)
      : 0;

  const resolvedTotal = totalNum > 0
    ? totalNum
    : resolvedPrice > 0 && resolvedQty > 0
      ? +(resolvedPrice * resolvedQty).toFixed(2)
      : 0;

  const unit = qtyLabel(fuel);
  const odoNow = parseFloat(odoStr) || 0;
  const odoTooLow = lastOdoAny != null && odoNow > 0 && odoNow <= lastOdoAny;

  const prevFull = (refuels ?? [])
    .filter(r => r.fuel === fuel && r.fillType === 'full' && r.odometer < (odoNow || Infinity))
    .sort((a, b) => b.odometer - a.odometer)[0];
  const previewKm = prevFull && odoNow > prevFull.odometer ? odoNow - prevFull.odometer : 0;
  const previewPetrolKm = fuel === 'cng' && prevFull
    ? petrolKmFromNeedleDrop(prevFull.petrolLevelPct, petrolLevelPct, previewKm)
    : 0;
  const previewNetKm = Math.max(0, previewKm - previewPetrolKm);
  const preview = prevFull && resolvedQty > 0 && previewNetKm > 5 ? previewNetKm / resolvedQty : undefined;

  const applyFileExif = async (f: File) => {
    const exif = await extractImageExif(f);
    const notes: string[] = [];
    if (exif.takenAt) {
      setDateTime(exif.takenAt);
      notes.push(`Time ${exif.takenAt.replace('T', ' ')}`);
    }
    if (exif.lat != null && exif.lng != null) {
      setLoc({ lat: exif.lat, lng: exif.lng });
      notes.push(`GPS ${exif.lat}, ${exif.lng}`);
    }
    if (notes.length > 0) {
      setExifNote(`From photo (${exif.source.toUpperCase()}): ${notes.join(' · ')}`);
    }
  };

  const runPumpOcr = async (dataUrl: string) => {
    setPumpScan({ status: 'scanning', pct: 0, note: 'Reading receipt…' });
    try {
      const res = await scanPumpImage(dataUrl, pct =>
        setPumpScan({ status: 'scanning', pct, note: `Reading… ${pct}%` }),
      );
      logEvent(
        'info',
        'ocr-pump',
        `parsed total=${res.total ?? '-'} price=${res.unitPrice ?? '-'} qty=${res.qty ?? '-'} fuel=${res.fuel ?? '-'} stn=${res.station ?? '-'}`,
        res.rawText.replace(/\s+/g, ' ').trim().slice(0, 260) || 'EMPTY_TEXT',
      );
      const hit: string[] = [];
      if (res.fuel && fuels.includes(res.fuel)) { setFuel(res.fuel); hit.push(res.fuel.toUpperCase()); }
      if (res.total != null && !totalStr) { setTotalStr(String(res.total)); hit.push('total'); }
      if (res.unitPrice != null && !priceStr) { setPriceStr(String(res.unitPrice)); hit.push('price'); }
      if (res.qty != null && !qtyStr) { setQtyStr(String(res.qty)); hit.push('qty'); }
      if (res.station && !station) { setStation(res.station); hit.push('station'); }
      if (hit.length > 0) {
        const missing = [res.total == null && !totalStr ? 'total' : '', res.qty == null && !qtyStr ? 'qty' : ''].filter(Boolean);
        setPumpScan({
          status: 'done',
          pct: 100,
          note: `Filled ${hit.join(', ')}${missing.length ? ` — enter ${missing.join(' or ')}` : ''}`,
        });
      } else {
        setPumpScan({ status: 'empty', pct: 100, note: 'Saved — enter numbers below' });
      }
    } catch (e) {
      logEvent('error', 'ocr-pump', 'Pump OCR failed', e);
      setPumpScan({ status: 'error', pct: 0, note: 'Saved — enter numbers below' });
    }
  };

  const runOdoOcr = async (dataUrl: string) => {
    setOdoScan({ status: 'scanning', pct: 0, note: 'Reading km…' });
    try {
      const [res, needlePct] = await Promise.all([
        scanOdometerImage(dataUrl, lastOdoAny, pct =>
          setOdoScan({ status: 'scanning', pct, note: `Reading… ${pct}%` }),
        ),
        estimateFuelNeedlePct(dataUrl),
      ]);
      const resolvedNeedle = res.petrolLevelPct ?? needlePct;
      logEvent(
        'info',
        'ocr-odo',
        `parsed odo=${res.odometer ?? '-'} needle=${resolvedNeedle ?? '-'}`,
        res.rawText.replace(/\s+/g, ' ').trim().slice(0, 260) || 'EMPTY_TEXT',
      );
      if (resolvedNeedle != null && petrolLevelPct == null) setPetrolLevelPct(resolvedNeedle);
      if (res.odometer != null && !odoStr) {
        odoDirtyRef.current = true;
        setOdoStr(String(res.odometer));
        setOdoScan({
          status: 'done',
          pct: 100,
          note: `${res.odometer} km${resolvedNeedle != null ? ` · Petrol ~${resolvedNeedle}%` : ''}`,
        });
      } else {
        setOdoScan({ status: 'empty', pct: 100, note: 'Saved — enter km below' });
      }
    } catch (e) {
      logEvent('error', 'ocr-odo', 'Odometer OCR failed', e);
      setOdoScan({ status: 'error', pct: 0, note: 'Saved — enter km below' });
    }
  };

  const handlePumpFile = async (f: File | null) => {
    if (!f) return;
    setPumpScan({ status: 'scanning', pct: 5, note: 'Loading photo…' });
    void applyFileExif(f);
    try {
      const dataUrl = await prepareImageDataUrl(f, 1280, 0);
      setPhoto(dataUrl);
      void runPumpOcr(dataUrl);
    } catch (e) {
      logEvent('error', 'ocr-image', 'Pump photo decode failed', `${f.name} | ${f.type || 'unknown'} | ${f.size}B | ${e instanceof Error ? e.message : String(e)}`);
      setPumpScan({
        status: 'error',
        pct: 0,
        note: `Could not read photo (${f.type || f.name}). Try JPEG or camera scan.`,
      });
    }
  };

  const handleOdoFile = async (f: File | null) => {
    if (!f) return;
    setOdoScan({ status: 'scanning', pct: 5, note: 'Loading photo…' });
    void applyFileExif(f);
    try {
      const dataUrl = await prepareImageDataUrl(f, 1280, 0);
      setOdoPhoto(dataUrl);
      void runOdoOcr(dataUrl);
    } catch (e) {
      logEvent('error', 'ocr-image', 'Odometer photo decode failed', `${f.name} | ${f.type || 'unknown'} | ${f.size}B | ${e instanceof Error ? e.message : String(e)}`);
      setOdoScan({
        status: 'error',
        pct: 0,
        note: `Could not read photo (${f.type || f.name}). Try JPEG or camera scan.`,
      });
    }
  };

  const handleCameraShot = async (target: 'pump' | 'odo', rawDataUrl: string) => {
    setCamTarget(null);
    const dataUrl = await prepareImageDataUrl(rawDataUrl, 1280, 0);
    if (target === 'pump') {
      setPhoto(dataUrl);
      void runPumpOcr(dataUrl);
    } else {
      setOdoPhoto(dataUrl);
      void runOdoOcr(dataUrl);
    }
  };

  const openPhotoPicker = (target: 'pump' | 'odo') => {
    if (typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function') {
      setCamTarget(target);
    } else {
      (target === 'pump' ? pumpFileRef : odoFileRef).current?.click();
    }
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

  const validateStep1 = (): boolean => {
    setErr('');
    if (!(resolvedTotal > 0) || !(resolvedQty > 0) || !(resolvedPrice > 0)) {
      setErr('Enter any two of Total, Price, or Quantity.');
      return false;
    }
    return true;
  };

  const goStep2 = () => {
    if (!validateStep1()) return;
    setStep(2);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const save = async (requireOdo = true) => {
    if (!validateStep1() || saving) return;
    const finalOdo = odoNow > 0 ? odoNow : (lastOdoAny ?? 0);
    if (requireOdo && !(finalOdo > 0)) {
      setErr('Please enter your odometer reading (km).');
      return;
    }
    setSaving(true);
    const rec: Refuel = {
      vehicleId,
      fuel,
      qty: resolvedQty,
      unitPrice: resolvedPrice,
      total: resolvedTotal,
      odometer: finalOdo,
      fillType: odoNow > 0 ? fillType : 'partial',
      station: station.trim() || undefined,
      paymentMethod,
      cityPct,
      passengers,
      lat: loc?.lat,
      lng: loc?.lng,
      photo,
      odoPhoto,
      petrolLevelPct,
      createdAt: new Date(dateTime).toISOString(),
    };
    try {
      await db.refuels.add(rec);
      onSaved();
    } catch (e) {
      logEvent('error', 'db', 'Failed to save refuel', e);
      setErr('Could not save to device DB — check storage or share DB logs.');
      setSaving(false);
    }
  };

  return (
    <div className="screen">
      <input ref={pumpFileRef} type="file" accept="image/*" className="hidden-input"
        onChange={e => { const f = e.target.files?.[0] ?? null; e.target.value = ''; void handlePumpFile(f); }} />
      <input ref={odoFileRef} type="file" accept="image/*" className="hidden-input"
        onChange={e => { const f = e.target.files?.[0] ?? null; e.target.value = ''; void handleOdoFile(f); }} />

      {camTarget && (
        <CameraCapture
          title={camTarget === 'pump' ? 'Scan Pump / Receipt' : 'Scan Odometer'}
          mode={camTarget}
          onCapture={url => void handleCameraShot(camTarget, url)}
          onPickGallery={() => (camTarget === 'pump' ? pumpFileRef : odoFileRef).current?.click()}
          onClose={() => setCamTarget(null)}
        />
      )}

      {/* Clean Header + 2-Step Progress */}
      <div className="wiz-head" style={{ marginBottom: 10 }}>
        {(step === 2 || onCancel) && (
          <button
            type="button"
            className="ghost-sm ico-btn"
            aria-label="Back"
            onClick={() => (step === 2 ? (setErr(''), setStep(1)) : onCancel?.())}
          >
            ←
          </button>
        )}
        <h2 style={{ margin: 0 }}>{step === 1 ? 'Log Fuel' : 'Odometer & Station'}</h2>
        {vehicle?.plate && <span className="wiz-badge" style={{ marginLeft: 'auto' }}>{vehicle.plate}</span>}
      </div>

      <div className="step-prog" aria-label={`Step ${step} of 2`}>
        <span className="on" />
        <span className={step === 2 ? 'on' : ''} />
      </div>

      {step === 1 ? (
        <>
          {/* Fuel Selector */}
          {fuels.length > 1 && (
            <div className="seg" style={{ marginTop: 0, marginBottom: 14 }}>
              {fuels.map(f => (
                <button key={f} type="button" className={fuel === f ? 'on' : ''} onClick={() => setFuel(f)}>
                  {f === 'cng' ? 'CNG' : 'Petrol'}
                </button>
              ))}
            </div>
          )}

          {/* Step 1: Pump / Receipt Photo (while standing at dispenser) */}
          <div className="photo-tile" style={{ margin: '14px 0' }}>
            {!photo ? (
              <button type="button" className="photo-pick" onClick={() => openPhotoPicker('pump')}>
                <IconCamera size={16} />
                <span>Scan Pump / Receipt (optional)</span>
              </button>
            ) : (
              <div className="scan-row-thumb" style={{ justifyContent: 'space-between', width: '100%' }}>
                <img src={photo} alt="Fuel machine" />
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="button" className="ghost-sm" aria-label="Rotate pump photo" onClick={() => void rotatePump()}><IconRotate size={13} /></button>
                  <button type="button" className="ghost-sm danger" aria-label="Remove pump photo" onClick={() => { setPhoto(undefined); setPumpScan(IDLE_SCAN); }}><IconClose size={13} /></button>
                </div>
              </div>
            )}
            <ScanStatus state={pumpScan} />
          </div>
          {exifNote && <p className="hint ok">{exifNote}</p>}

          {/* Fill Amount Card (3 pump numbers only — odometer comes on Step 2 after paying) */}
          <div className="detail-card log-card">
            <div className="log-card-head">
              <h3>Fill amount</h3>
              <span className="adv-sub" style={{ marginTop: 0 }}>Enter any 2</span>
            </div>

            <div className="row2 log-grid">
              <label>Total (₹)
                <input
                  inputMode="decimal"
                  placeholder={resolvedTotal ? fmt1(resolvedTotal) : 'e.g. 903'}
                  value={totalStr}
                  onChange={e => setTotalStr(e.target.value)}
                />
              </label>
              <label>Price (₹/{unit})
                <input
                  inputMode="decimal"
                  placeholder={resolvedPrice ? fmt1(resolvedPrice) : (fuel === 'cng' ? '101.5' : '108.5')}
                  value={priceStr}
                  onChange={e => setPriceStr(e.target.value)}
                />
              </label>
            </div>

            <div style={{ marginTop: 14 }}>
              <label style={{ margin: 0 }}>Quantity ({unit})
                <input
                  inputMode="decimal"
                  placeholder={resolvedQty ? fmt1(resolvedQty) : (fuel === 'cng' ? '8.90' : '10.0')}
                  value={qtyStr}
                  onChange={e => setQtyStr(e.target.value)}
                />
              </label>
            </div>

            {resolvedTotal > 0 && resolvedQty > 0 && (
              <div className="log-summary">
                <p className="hint">Computed: <b>{fmtINR(resolvedTotal)}</b> · {fmt1(resolvedQty)} {unit} @ ₹{fmt1(resolvedPrice)}</p>
              </div>
            )}
          </div>

          {err && <p className="err">{err}</p>}

          <div className="step-actions">
            <button type="button" className="cta" style={{ marginTop: 0 }} onClick={goStep2}>
              Next: Odometer &amp; Details →
            </button>
            <button type="button" className="text-link-btn" onClick={() => void save(false)} disabled={saving}>
              {saving ? 'Saving…' : 'Quick save (add km later)'}
            </button>
          </div>
        </>
      ) : (
        <>
          {/* Step 2 Summary Pill */}
          <div className="sum-pill-bar">
            <span>{fuel === 'cng' ? 'CNG' : 'Petrol'}</span>
            <b>{fmtINR(resolvedTotal)} · {fmt1(resolvedQty)} {unit}</b>
          </div>

          {/* Step 2: Odometer (back in the car after paying) */}
          <div className="detail-card log-card">
            <div className="log-card-head">
              <h3>Odometer</h3>
              <div className="pill-toggle" role="group" aria-label="Fill type">
                <button type="button" className={fillType === 'full' ? 'on' : ''} onClick={() => setFillType('full')}>Full</button>
                <button type="button" className={fillType === 'partial' ? 'on' : ''} onClick={() => setFillType('partial')}>Partial</button>
              </div>
            </div>

            <div className="photo-tile" style={{ marginBottom: 14 }}>
              {!odoPhoto ? (
                <button type="button" className="photo-pick" onClick={() => openPhotoPicker('odo')}>
                  <IconCamera size={16} />
                  <span>Scan Odometer Photo (optional)</span>
                </button>
              ) : (
                <div className="scan-row-thumb" style={{ justifyContent: 'space-between', width: '100%' }}>
                  <img src={odoPhoto} alt="Odometer" />
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button type="button" className="ghost-sm" aria-label="Rotate odometer photo" onClick={() => void rotateOdo()}><IconRotate size={13} /></button>
                    <button type="button" className="ghost-sm danger" aria-label="Remove odometer photo" onClick={() => { setOdoPhoto(undefined); setOdoScan(IDLE_SCAN); }}><IconClose size={13} /></button>
                  </div>
                </div>
              )}
              <ScanStatus state={odoScan} />
            </div>

            <label style={{ margin: 0 }}>Odometer (km)
              <input
                inputMode="numeric"
                placeholder={lastOdoAny ? `Last ${lastOdoAny}` : 'e.g. 132218'}
                value={odoStr}
                onChange={e => { odoDirtyRef.current = true; setOdoStr(e.target.value); }}
              />
            </label>

            {(odoTooLow || (prevFull && preview != null)) && (
              <div className="log-summary">
                {odoTooLow && (
                  <p className="hint warn">Lower than your last reading ({lastOdoAny} km) — double-check.</p>
                )}
                {prevFull && preview != null && (
                  <p className="hint ok">
                    ✓ {fmt1(previewKm)} km{previewPetrolKm > 0 ? ` (−${fmt1(previewPetrolKm)} km petrol)` : ''} since last full fill → {fmt1(preview)} {kmPerUnitLabel(fuel)}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Station & Location */}
          <div className="detail-card log-card">
            <div className="cap-head" style={{ marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>Fuel station</h3>
              <span className="gps-inline">
                {loc ? (
                  <a className="tag ok inline-link" href={`https://maps.google.com/?q=${loc.lat},${loc.lng}`} target="_blank" rel="noreferrer">
                    <IconPin size={12} /> {gpsArea || `${loc.lat}, ${loc.lng}`}
                  </a>
                ) : (
                  <button type="button" className="tag-btn" onClick={grabGps} disabled={locLoading}>
                    <IconPin size={12} /> {locLoading ? 'Getting GPS…' : 'Tap for GPS'}
                  </button>
                )}
              </span>
            </div>

            {nearbyPumps.length > 0 && (
              <select
                className="pump-select"
                style={{ maxWidth: '100%', marginBottom: 10 }}
                value={station}
                onChange={e => setStation(e.target.value)}
              >
                <option value="">
                  {pumpLookupBusy ? 'Finding pumps…' : `Pick nearby pump (${nearbyPumps.length} found)…`}
                </option>
                {nearbyPumps.map((p, idx) => {
                  const val = p.address ? `${p.name} · ${p.address}` : p.name;
                  return (
                    <option key={idx} value={val}>
                      {p.name} ({p.distanceM}m{p.fuels.length ? ` · ${p.fuels.join('/')}` : ''})
                    </option>
                  );
                })}
              </select>
            )}

            <input
              style={{ marginTop: 0 }}
              value={station}
              onChange={e => setStation(e.target.value)}
              placeholder={pumpLookupBusy ? 'Finding nearby pump…' : 'Station name (optional)'}
            />

            {recentStations.length > 0 && (
              <div className="chips compact" style={{ marginTop: 10, marginBottom: 0 }}>
                {recentStations.map(s => (
                  <button key={s} type="button" className={station === s ? 'chip on' : 'chip'} onClick={() => setStation(s)}>
                    {s}
                  </button>
                ))}
              </div>
            )}
            {!pumpLookupBusy && pumpLookupStatus === 'empty' && nearbyPumps.length === 0 && (
              <p className="hint" style={{ marginTop: 8 }}>No pump mapped nearby in OpenStreetMap — type it once and TripFuel remembers it.</p>
            )}
          </div>

          {/* Optional Details */}
          <div className="detail-card log-card">
            <h3 style={{ margin: '0 0 12px' }}>Optional details</h3>
            <div className="adv-body" style={{ marginTop: 0 }}>
              <label style={{ margin: 0 }}>Date &amp; Time
                <input type="datetime-local" value={dateTime} onChange={e => setDateTime(e.target.value)} />
              </label>
              <label style={{ margin: 0 }}>Payment
                <select value={paymentMethod} onChange={e => setPaymentMethod(e.target.value as PaymentMethod)}>
                  {PAYMENTS.map(m => <option key={m} value={m}>{m}</option>)}
                </select>
              </label>

              <div>
                <div className="cap-head">
                  <span className="adv-lbl" style={{ margin: 0 }}>Petrol needle position</span>
                  <b>
                    {petrolLevelPct != null
                      ? `${petrolLevelPct}%`
                      : prevNeedle?.petrolLevelPct != null
                        ? `Last: ${prevNeedle.petrolLevelPct}%`
                        : 'Optional'}
                  </b>
                </div>
                <div className="chips compact">
                  {[['E', 0], ['1/4', 25], ['1/2', 50], ['3/4', 75], ['F', 100]].map(([lbl, val]) => (
                    <button
                      key={String(lbl)}
                      type="button"
                      className={petrolLevelPct === val ? 'chip on' : 'chip'}
                      onClick={() => setPetrolLevelPct(val as number)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                {fuel === 'cng' && petrolLevelPct != null && prevNeedle?.petrolLevelPct != null && (() => {
                  const diff = petrolLevelPct - prevNeedle.petrolLevelPct;
                  if (diff < 0) {
                    return <p className="hint warn" style={{ marginTop: 4 }}>Petrol dropped {prevNeedle.petrolLevelPct}% → {petrolLevelPct}% ({diff}%) while on CNG.</p>;
                  }
                  if (diff === 0) {
                    return <p className="hint ok" style={{ marginTop: 4 }}>✓ Petrol unchanged ({petrolLevelPct}%) since last fill.</p>;
                  }
                  return <p className="hint" style={{ marginTop: 4 }}>Petrol up {prevNeedle.petrolLevelPct}% → {petrolLevelPct}% (+{diff}%).</p>;
                })()}
              </div>

              <div className="adv-block">
                <span className="adv-lbl">Drive split: {cityPct}% City / {100 - cityPct}% Highway</span>
                <input type="range" min={0} max={100} step={5} value={cityPct} onChange={e => setCityPct(Number(e.target.value))} />
              </div>

              <div className="adv-block">
                <span className="adv-lbl">People in car: <b>{passengers}</b></span>
                <input type="range" min={1} max={5} step={1} value={passengers} onChange={e => setPassengers(Number(e.target.value))} />
              </div>
            </div>
          </div>

          {err && <p className="err">{err}</p>}
          <button type="button" className="cta" onClick={() => void save()} disabled={saving}>
            <IconCheck size={16} style={{ verticalAlign: '-2px', marginRight: 6 }} />
            {saving ? 'Saving…' : 'Save Fuel Log'}
          </button>
        </>
      )}
    </div>
  );
}

function ScanStatus({ state }: { state: ScanState }) {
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

function toLocalInputValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
