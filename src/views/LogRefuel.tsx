import { useCallback, useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db';
import type { Fuel, PaymentMethod, Refuel } from '../db';
import { fmt1, fmtINR, kmPerUnitLabel, qtyLabel } from '../fuel';
import { estimateFuelNeedlePct, prepareImageDataUrl, scanOdometerImage, scanPumpImage } from '../ocr';
import { fetchNearbyPumps, haversineMeters, type NearbyPump } from '../geo';
import { extractImageExif } from '../exif';
import { logEvent } from '../logger';
import { useObd } from '../obdContext';
import {
  IconCamera, IconCheck, IconClose, IconFuel, IconPin, IconRotate, IconUpload,
} from '../components/Icons';

type Step = 1 | 2 | 3 | 4;
type Step2Mode = 'price' | 'qty';

const PAYMENTS: PaymentMethod[] = ['UPI', 'Credit Card', 'Debit Card', 'Online Payment', 'Cash'];

interface ScanState {
  status: 'idle' | 'scanning' | 'done' | 'empty' | 'error';
  pct: number;
  note: string;
}
const IDLE_SCAN: ScanState = { status: 'idle', pct: 0, note: '' };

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
  const [step, setStep] = useState<Step>(1);
  const [fuel, setFuel] = useState<Fuel>(() => cur?.activeFuel ?? fuels[0]);
  useEffect(() => {
    if (cur?.activeFuel && fuels.includes(cur.activeFuel)) setFuel(cur.activeFuel);
    else if (vehicle && !vehicle.fuels.includes(fuel)) setFuel(vehicle.fuels[0]);
  }, [vehicle, fuel, cur?.activeFuel]);

  // Core numeric fields
  const [totalStr, setTotalStr] = useState('');
  const [priceStr, setPriceStr] = useState('');
  const [qtyStr, setQtyStr] = useState('');
  const [step2Mode, setStep2Mode] = useState<Step2Mode>('price');
  const [odoStr, setOdoStr] = useState(() => (cur?.odometer ? String(Math.round(cur.odometer)) : ''));
  const [petrolLevelPct, setPetrolLevelPct] = useState<number | undefined>(undefined);
  const [fillType, setFillType] = useState<'full' | 'partial'>('full');

  // Additional & Advanced details
  const [station, setStation] = useState(initialStation);
  const [stationSheet, setStationSheet] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('UPI');
  const [paySheet, setPaySheet] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [cityPct, setCityPct] = useState(50);
  const [passengers, setPassengers] = useState(1);
  const [dateTime, setDateTime] = useState(() => toLocalInputValue(new Date()));

  // GPS & Free OpenStreetMap Pump Lookup
  const [loc, setLoc] = useState<{ lat: number; lng: number } | null>(null);
  const [locLoading, setLocLoading] = useState(false);
  const [nearbyPumps, setNearbyPumps] = useState<NearbyPump[]>([]);
  const [gpsArea, setGpsArea] = useState<string>('');
  const [pumpLookupBusy, setPumpLookupBusy] = useState(false);
  const [pumpLookupStatus, setPumpLookupStatus] = useState<'idle' | 'ok' | 'empty' | 'error'>('idle');
  const [exifNote, setExifNote] = useState<string>('');

  // Photos & OCR
  const [photo, setPhoto] = useState<string | undefined>(undefined);
  const [odoPhoto, setOdoPhoto] = useState<string | undefined>(undefined);
  const [pumpScan, setPumpScan] = useState<ScanState>(IDLE_SCAN);
  const [odoScan, setOdoScan] = useState<ScanState>(IDLE_SCAN);
  const [scanSheet, setScanSheet] = useState<'pump' | 'odo' | null>(null);
  const [err, setErr] = useState('');

  const pumpCamRef = useRef<HTMLInputElement>(null);
  const pumpFileRef = useRef<HTMLInputElement>(null);
  const odoCamRef = useRef<HTMLInputElement>(null);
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

  // Local pump geofencing + Free OpenStreetMap Overpass/Nominatim pump lookup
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

  const recentStations = Array.from(
    new Set(
      (refuels ?? [])
        .slice()
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(r => r.station?.trim())
        .filter((s): s is string => Boolean(s)),
    ),
  ).slice(0, 4);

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
  const preview = prevFull && resolvedQty > 0 && previewKm > 5 ? previewKm / resolvedQty : undefined;

  const runPumpOcr = async (dataUrl: string) => {
    setPumpScan({ status: 'scanning', pct: 0, note: 'Reading receipt / meter…' });
    try {
      const res = await scanPumpImage(dataUrl, pct =>
        setPumpScan({ status: 'scanning', pct, note: `Reading receipt / meter… ${pct}%` }),
      );
      const hit: string[] = [];
      if (res.fuel && fuels.includes(res.fuel)) setFuel(res.fuel);
      if (res.total != null && !totalStr) { setTotalStr(String(res.total)); hit.push('total'); }
      if (res.unitPrice != null && !priceStr) { setPriceStr(String(res.unitPrice)); hit.push('price'); }
      if (res.qty != null && !qtyStr) { setQtyStr(String(res.qty)); hit.push('qty'); }
      if (res.station && !station) { setStation(res.station); hit.push('station'); }
      if (hit.length > 0) {
        setPumpScan({ status: 'done', pct: 100, note: `Auto-filled ${hit.join(', ')} — verify` });
      } else {
        setPumpScan({ status: 'empty', pct: 100, note: 'Photo saved — enter numbers manually' });
      }
    } catch (e) {
      logEvent('error', 'ocr-pump', 'Pump OCR failed', e);
      setPumpScan({ status: 'error', pct: 0, note: 'Photo saved — enter numbers manually' });
    }
  };

  const runOdoOcr = async (dataUrl: string) => {
    setOdoScan({ status: 'scanning', pct: 0, note: 'Reading odometer…' });
    try {
      const [res, needlePct] = await Promise.all([
        scanOdometerImage(dataUrl, lastOdoAny, pct =>
          setOdoScan({ status: 'scanning', pct, note: `Reading odometer… ${pct}%` }),
        ),
        estimateFuelNeedlePct(dataUrl),
      ]);
      if (needlePct != null && petrolLevelPct == null) setPetrolLevelPct(needlePct);
      if (res.odometer != null && !odoStr) {
        setOdoStr(String(res.odometer));
        setOdoScan({
          status: 'done',
          pct: 100,
          note: `Auto-filled ${res.odometer} km${needlePct != null ? ` · Petrol ~${needlePct}%` : ''} — verify`,
        });
      } else {
        setOdoScan({ status: 'empty', pct: 100, note: 'Photo saved — enter odometer manually' });
      }
    } catch (e) {
      logEvent('error', 'ocr-odo', 'Odometer OCR failed', e);
      setOdoScan({ status: 'error', pct: 0, note: 'Photo saved — enter odometer manually' });
    }
  };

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

  const handlePumpFile = async (f: File | null) => {
    if (!f) return;
    setScanSheet(null);
    void applyFileExif(f);
    const dataUrl = await prepareImageDataUrl(f, 1000, 0);
    setPhoto(dataUrl);
    void runPumpOcr(dataUrl);
  };

  const handleOdoFile = async (f: File | null) => {
    if (!f) return;
    setScanSheet(null);
    void applyFileExif(f);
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

  const save = async () => {
    setErr('');
    if (!(resolvedTotal > 0) || !(resolvedQty > 0) || !(resolvedPrice > 0)) {
      setErr('Total amount and price (or quantity) are required.');
      return;
    }
    const finalOdo = odoNow > 0 ? odoNow : (lastOdoAny ?? 0);
    if (!(finalOdo > 0)) {
      setErr('Please enter your odometer reading (km).');
      setStep(3);
      return;
    }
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
    }
  };

  const goBack = () => {
    if (step > 1) setStep((step - 1) as Step);
    else onCancel?.();
  };

  return (
    <div className="screen wiz-screen">
      {/* Hidden file inputs for Camera + Gallery/Upload */}
      <input ref={pumpCamRef} type="file" accept="image/*" capture="environment" className="hidden-input"
        onChange={e => void handlePumpFile(e.target.files?.[0] ?? null)} />
      <input ref={pumpFileRef} type="file" accept="image/*" className="hidden-input"
        onChange={e => void handlePumpFile(e.target.files?.[0] ?? null)} />
      <input ref={odoCamRef} type="file" accept="image/*" capture="environment" className="hidden-input"
        onChange={e => void handleOdoFile(e.target.files?.[0] ?? null)} />
      <input ref={odoFileRef} type="file" accept="image/*" className="hidden-input"
        onChange={e => void handleOdoFile(e.target.files?.[0] ?? null)} />

      {/* Top Wizard Header */}
      <div className="wiz-head">
        <button type="button" className="ghost-sm ico-btn" aria-label="Back" onClick={goBack}>←</button>
        <b>Log Fuel</b>
        <div className="wiz-badges">
          {vehicle?.plate && <span className="wiz-badge">{vehicle.plate}</span>}
          <button
            type="button"
            className="wiz-badge fuel"
            onClick={() => fuels.length > 1 && setFuel(fuel === 'cng' ? 'petrol' : 'cng')}
          >
            {fuel === 'cng' ? 'CNG' : 'PETROL'}
          </button>
        </div>
      </div>

      {/* 3-segment progress bar */}
      <div className="wiz-prog" aria-label={`Step ${Math.min(step, 3)} of 3`}>
        <span className={step >= 1 ? 'on' : ''} />
        <span className={step >= 2 ? 'on' : ''} />
        <span className={step >= 3 ? 'on' : ''} />
      </div>

      {/* STEP 1: Total Amount + Station + Payment + Scan Receipt */}
      {step === 1 && (
        <div className="wiz-body">
          <div className="wiz-center">
            <div className="wiz-ico-circle"><IconFuel size={22} /></div>
            <button type="button" className="pill-btn" onClick={() => setStationSheet(true)}>
              {station
                ? station
                : (locLoading || pumpLookupBusy)
                  ? 'Finding nearby pump…'
                  : gpsArea
                    ? `+ ${gpsArea} (pick pump)`
                    : '+ Add fuel station'}
            </button>

            {nearbyPumps.length > 0 && (
              <select
                className="pump-select"
                aria-label="Select nearby petrol pump"
                value={station}
                onChange={e => setStation(e.target.value)}
              >
                <option value="">Select nearby pump ({nearbyPumps.length} within 2 km)…</option>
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

            <div className="big-input-wrap">
              <span className="big-prefix">₹</span>
              <input
                className="big-input"
                inputMode="decimal"
                placeholder="00"
                value={totalStr}
                onChange={e => setTotalStr(e.target.value)}
                autoFocus
              />
            </div>
            <span className="big-caption">ENTER TOTAL AMOUNT</span>

            <button type="button" className="pill-btn" onClick={() => setPaySheet(true)}>
              {paymentMethod} ▾
            </button>

            {/* Dual Photo Upload: Fuel Machine Reading + Odometer Reading */}
            <div className="upload-pair">
              <div className="up-card">
                <span className="up-title">Fuel machine / receipt</span>
                {!photo ? (
                  <div className="up-btns">
                    <button type="button" className="ghost-sm" onClick={() => pumpCamRef.current?.click()}>
                      <IconCamera size={13} /> Camera
                    </button>
                    <button type="button" className="ghost-sm" onClick={() => pumpFileRef.current?.click()}>
                      <IconUpload size={13} /> Upload
                    </button>
                  </div>
                ) : (
                  <div className="wiz-thumb">
                    <img src={photo} alt="Fuel machine reading" />
                    <div className="cap-toolbar">
                      <button type="button" className="ghost-sm" onClick={() => void rotatePump()}><IconRotate size={12} /></button>
                      <button type="button" className="ghost-sm danger" onClick={() => { setPhoto(undefined); setPumpScan(IDLE_SCAN); }}><IconClose size={12} /></button>
                    </div>
                  </div>
                )}
                <ScanStatus state={pumpScan} />
              </div>

              <div className="up-card">
                <span className="up-title">Odometer reading</span>
                {!odoPhoto ? (
                  <div className="up-btns">
                    <button type="button" className="ghost-sm" onClick={() => odoCamRef.current?.click()}>
                      <IconCamera size={13} /> Camera
                    </button>
                    <button type="button" className="ghost-sm" onClick={() => odoFileRef.current?.click()}>
                      <IconUpload size={13} /> Upload
                    </button>
                  </div>
                ) : (
                  <div className="wiz-thumb">
                    <img src={odoPhoto} alt="Odometer reading" />
                    <div className="cap-toolbar">
                      <button type="button" className="ghost-sm" onClick={() => void rotateOdo()}><IconRotate size={12} /></button>
                      <button type="button" className="ghost-sm danger" onClick={() => { setOdoPhoto(undefined); setOdoScan(IDLE_SCAN); }}><IconClose size={12} /></button>
                    </div>
                  </div>
                )}
                <ScanStatus state={odoScan} />
              </div>
            </div>
            {exifNote && <p className="hint ok" style={{ marginTop: 4 }}>{exifNote}</p>}
          </div>

          <div className="wiz-foot">
            {resolvedTotal > 0 && resolvedPrice > 0 && resolvedQty > 0 && odoNow > 0 ? (
              <button type="button" className="cap-btn primary" onClick={() => setStep(4)}>
                Review &amp; Save →
              </button>
            ) : (
              <button type="button" className="cap-btn primary" onClick={() => setScanSheet('pump')}>
                <IconCamera size={16} /> <span>Scan Receipt</span>
              </button>
            )}
            <button
              type="button"
              className="cta-next"
              disabled={!(totalNum > 0)}
              onClick={() => setStep(2)}
            >
              Next →
            </button>
          </div>
        </div>
      )}

      {/* STEP 2: Price OR Quantity */}
      {step === 2 && (
        <div className="wiz-body">
          <div className="wiz-center">
            <span className="top-lbl">{step2Mode === 'price' ? 'QUANTITY' : 'PRICE'}</span>
            <span className="top-pill">
              {step2Mode === 'price'
                ? (resolvedQty > 0 ? `${fmt1(resolvedQty)} ${unit}` : '--')
                : (resolvedPrice > 0 ? `₹${fmt1(resolvedPrice)} /${unit}` : '--')}
            </span>

            {step2Mode === 'price' ? (
              <>
                <div className="big-input-wrap">
                  <span className="big-prefix">₹</span>
                  <input
                    className="big-input"
                    inputMode="decimal"
                    placeholder="00"
                    value={priceStr}
                    onChange={e => setPriceStr(e.target.value)}
                    autoFocus
                  />
                  <span className="big-suffix">/{unit}</span>
                </div>
                <span className="big-caption">ENTER FUEL PRICE</span>
              </>
            ) : (
              <>
                <div className="big-input-wrap">
                  <input
                    className="big-input"
                    inputMode="decimal"
                    placeholder="00"
                    value={qtyStr}
                    onChange={e => setQtyStr(e.target.value)}
                    autoFocus
                  />
                  <span className="big-suffix">{unit}</span>
                </div>
                <span className="big-caption">ENTER {unit.toUpperCase()} QUANTITY</span>
              </>
            )}
          </div>

          <div className="wiz-foot">
            <button
              type="button"
              className="cap-btn"
              onClick={() => setStep2Mode(step2Mode === 'price' ? 'qty' : 'price')}
            >
              {step2Mode === 'price' ? 'Enter quantity instead' : 'Enter price instead'}
            </button>
            <button
              type="button"
              className="cta-next"
              disabled={!(resolvedPrice > 0 && resolvedQty > 0)}
              onClick={() => setStep(3)}
            >
              Next →
            </button>
          </div>
        </div>
      )}

      {/* STEP 3: Odometer Reading */}
      {step === 3 && (
        <div className="wiz-body">
          <div className="wiz-center">
            <span className="top-lbl">LAST READING</span>
            <span className="top-pill">{lastOdoAny ?? 'None'}</span>

            <div className="big-input-wrap">
              <input
                className="big-input"
                inputMode="numeric"
                placeholder="00000"
                value={odoStr}
                onChange={e => setOdoStr(e.target.value)}
                autoFocus
              />
              <span className="big-suffix">kms</span>
            </div>
            <span className="big-caption">ADD ODOMETER READING</span>

            {odoTooLow && (
              <p className="hint warn">Lower than last reading ({lastOdoAny} km) — double-check.</p>
            )}

            <button type="button" className="pill-btn" onClick={() => setScanSheet('odo')}>
              <IconCamera size={14} /> Scan / Upload Odometer
            </button>

            {odoPhoto && (
              <div className="wiz-thumb">
                <img src={odoPhoto} alt="Odometer" />
                <div className="cap-toolbar">
                  <button type="button" className="ghost-sm" onClick={() => void rotateOdo()}><IconRotate size={13} /> Rotate</button>
                  <button type="button" className="ghost-sm danger" onClick={() => { setOdoPhoto(undefined); setOdoScan(IDLE_SCAN); }}><IconClose size={13} /> Remove</button>
                </div>
              </div>
            )}
            <ScanStatus state={odoScan} />

            {/* Petrol needle position (E -> F) */}
            <div className="detail-card" style={{ width: '100%', textAlign: 'left' }}>
              <div className="cap-head">
                <span className="adv-lbl" style={{ margin: 0 }}>Petrol needle position</span>
                <b>{petrolLevelPct != null ? `${petrolLevelPct}%` : 'Optional'}</b>
              </div>
              <div className="chips compact">
                {[
                  ['E (0%)', 0],
                  ['1/4', 25],
                  ['1/2', 50],
                  ['3/4', 75],
                  ['F (100%)', 100],
                ].map(([lbl, val]) => (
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
              <input
                type="range"
                min={0}
                max={100}
                step={5}
                value={petrolLevelPct ?? 50}
                onChange={e => setPetrolLevelPct(Number(e.target.value))}
              />
            </div>
          </div>

          <div className="wiz-foot">
            <button type="button" className="cap-btn" onClick={() => setStep(4)}>
              Skip →
            </button>
            <button
              type="button"
              className="cta-next"
              disabled={!(odoNow > 0)}
              onClick={() => setStep(4)}
            >
              Next →
            </button>
          </div>
        </div>
      )}

      {/* STEP 4: Additional Details + Advanced Options + Save */}
      {step === 4 && (
        <div className="wiz-review">
          {/* Quick Summary Strip */}
          <div className="sum-strip">
            <div><span>Total</span><b>{fmtINR(resolvedTotal)}</b></div>
            <div><span>Qty</span><b>{fmt1(resolvedQty)} {unit}</b></div>
            <div><span>Price</span><b>₹{fmt1(resolvedPrice)}</b></div>
            <div><span>Odo</span><b>{odoNow > 0 ? `${odoNow} km` : 'Skipped'}</b></div>
          </div>

          {odoNow > 0 && (
            <div className="seg" style={{ marginBottom: 12 }}>
              <button type="button" className={fillType === 'full' ? 'on' : ''} onClick={() => setFillType('full')}>Full Tank</button>
              <button type="button" className={fillType === 'partial' ? 'on' : ''} onClick={() => setFillType('partial')}>Partial Fill</button>
            </div>
          )}

          {prevFull && preview != null && (
            <p className="hint ok">✓ {fmt1(previewKm)} km since last full fill → {fmt1(preview)} {kmPerUnitLabel(fuel)}</p>
          )}

          {/* Additional Details Card */}
          <div className="detail-card">
            <h3>Additional Details</h3>
            <div className="drow" onClick={() => setStationSheet(true)}>
              <span>FUEL STATION</span>
              <b className="link">{station || 'Add fuel station'} ›</b>
            </div>
            <div className="drow">
              <span>DATE &amp; TIME</span>
              <input
                type="datetime-local"
                className="dt-inline"
                value={dateTime}
                onChange={e => setDateTime(e.target.value)}
              />
            </div>
            <div className="drow" onClick={() => setPaySheet(true)}>
              <span>PAYMENT METHOD</span>
              <b>{paymentMethod} ›</b>
            </div>
            <div className="drow">
              <span><IconPin size={13} /> GPS LOCATION</span>
              <span className="gps-inline">
                {loc ? (
                  <a className="tag ok" href={`https://maps.google.com/?q=${loc.lat},${loc.lng}`} target="_blank" rel="noreferrer">
                    <IconCheck size={13} /> {gpsArea || `${loc.lat}, ${loc.lng}`}
                  </a>
                ) : (
                  <span className="tag">{locLoading ? 'Getting GPS…' : 'Unavailable'}</span>
                )}
                <button type="button" className="ghost-sm" onClick={grabGps} disabled={locLoading}>↻</button>
              </span>
            </div>
          </div>

          {/* Advanced Options */}
          <div className="detail-card">
            <div className="adv-head">
              <h3>Advanced Options</h3>
              <button
                type="button"
                className={advancedOpen ? 'toggle on' : 'toggle'}
                aria-pressed={advancedOpen}
                onClick={() => setAdvancedOpen(!advancedOpen)}
              >
                <span />
              </button>
            </div>

            {advancedOpen && (
              <div className="adv-body">
                <div className="adv-block">
                  <span className="adv-lbl">Split travel distance</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    value={cityPct}
                    onChange={e => setCityPct(Number(e.target.value))}
                  />
                  <div className="split-vals">
                    <div><b>{cityPct}%</b><span>City</span></div>
                    <div><b>{100 - cityPct}%</b><span>Highway</span></div>
                  </div>
                </div>

                <div className="adv-block">
                  <span className="adv-lbl">Number of people in the car: <b>{passengers}</b></span>
                  <input
                    type="range"
                    min={1}
                    max={5}
                    step={1}
                    value={passengers}
                    onChange={e => setPassengers(Number(e.target.value))}
                  />
                </div>
              </div>
            )}
          </div>

          {err && <p className="err">{err}</p>}
          <button type="button" className="cta" onClick={() => void save()}>Save Fuel Log</button>
        </div>
      )}

      {/* Hybrid Scan / Upload Sheet */}
      {scanSheet && (
        <div className="modal-bg" onClick={() => setScanSheet(null)}>
          <div className="modal sheet" onClick={e => e.stopPropagation()}>
            <div className="cap-head">
              <b>{scanSheet === 'pump' ? 'Scan or upload receipt / meter' : 'Scan or upload odometer'}</b>
              <button type="button" className="ghost-sm ico-btn" onClick={() => setScanSheet(null)}>
                <IconClose size={16} />
              </button>
            </div>
            <p className="hint">Runs offline on your device to auto-fill numbers.</p>
            <div className="cap-actions">
              <button
                type="button"
                className="cap-btn primary"
                onClick={() => (scanSheet === 'pump' ? pumpCamRef : odoCamRef).current?.click()}
              >
                <IconCamera size={16} /> <span>Take Photo</span>
              </button>
              <button
                type="button"
                className="cap-btn"
                onClick={() => (scanSheet === 'pump' ? pumpFileRef : odoFileRef).current?.click()}
              >
                <IconUpload size={16} /> <span>Upload / Gallery</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Payment Method Sheet */}
      {paySheet && (
        <div className="modal-bg" onClick={() => setPaySheet(false)}>
          <div className="modal sheet" onClick={e => e.stopPropagation()}>
            <div className="cap-head">
              <b>Select Payment Method</b>
              <button type="button" className="ghost-sm ico-btn" onClick={() => setPaySheet(false)}>
                <IconClose size={16} />
              </button>
            </div>
            <div className="pay-list">
              {PAYMENTS.map(m => (
                <button
                  key={m}
                  type="button"
                  className={paymentMethod === m ? 'pay-opt on' : 'pay-opt'}
                  onClick={() => { setPaymentMethod(m); setPaySheet(false); }}
                >
                  <span>{m}</span>
                  {paymentMethod === m && <IconCheck size={16} />}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Station Picker Sheet */}
      {stationSheet && (
        <div className="modal-bg" onClick={() => setStationSheet(false)}>
          <div className="modal sheet" onClick={e => e.stopPropagation()}>
            <div className="cap-head">
              <b>Fuel Station</b>
              <button type="button" className="ghost-sm ico-btn" onClick={() => setStationSheet(false)}>
                <IconClose size={16} />
              </button>
            </div>
            <input
              placeholder="e.g. Annai Petro Traders, IGL CNG"
              value={station}
              onChange={e => setStation(e.target.value)}
              autoFocus
            />
            {pumpLookupBusy && <p className="hint">Searching nearby pumps within 2 km via OpenStreetMap…</p>}
            {!pumpLookupBusy && pumpLookupStatus === 'empty' && (
              <p className="hint warn">No petrol/CNG pump mapped within 2 km on OpenStreetMap{gpsArea ? ` near ${gpsArea}` : ''}. Enter it once below and TripFuel will remember it by GPS.</p>
            )}
            {!pumpLookupBusy && pumpLookupStatus === 'error' && (
              <p className="hint warn">OpenStreetMap pump lookup unavailable/offline — type station name or pick from recent.</p>
            )}
            {nearbyPumps.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <span className="top-lbl">NEARBY PUMPS (FREE OSM · 2 KM)</span>
                <select
                  className="pump-select"
                  style={{ marginTop: 6 }}
                  value={station}
                  onChange={e => {
                    if (e.target.value) {
                      setStation(e.target.value);
                      setStationSheet(false);
                    }
                  }}
                >
                  <option value="">Choose from {nearbyPumps.length} nearby pumps…</option>
                  {nearbyPumps.map((p, idx) => {
                    const val = p.address ? `${p.name} · ${p.address}` : p.name;
                    return (
                      <option key={idx} value={val}>
                        {p.name} ({p.distanceM}m{p.fuels.length ? ` · ${p.fuels.join('/')}` : ''})
                      </option>
                    );
                  })}
                </select>
                <div className="pay-list" style={{ marginTop: 8 }}>
                  {nearbyPumps.map((p, idx) => (
                    <button
                      key={idx}
                      type="button"
                      className="pay-opt"
                      onClick={() => {
                        setStation(p.address ? `${p.name} · ${p.address}` : p.name);
                        setStationSheet(false);
                      }}
                    >
                      <span style={{ textAlign: 'left' }}>
                        <b style={{ display: 'block', fontSize: 13 }}>{p.name}</b>
                        <small style={{ color: 'var(--sub)' }}>
                          {p.distanceM}m{p.fuels.length ? ` · ${p.fuels.join('/')}` : ''}{p.address ? ` · ${p.address}` : ''}
                        </small>
                      </span>
                      <span>+</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            {recentStations.length > 0 && (
              <div className="chips compact">
                {recentStations.map(s => (
                  <button
                    key={s}
                    type="button"
                    className={station === s ? 'chip on' : 'chip'}
                    onClick={() => { setStation(s); setStationSheet(false); }}
                  >
                    {s}
                  </button>
                ))}
              </div>
            )}
            <button type="button" className="cta" onClick={() => setStationSheet(false)}>Done</button>
          </div>
        </div>
      )}
    </div>
  );
}

function ScanStatus({ state }: { state: ScanState }) {
  if (state.status === 'idle') return null;
  if (state.status === 'scanning') {
    return (
      <div className="scan-status" style={{ width: '100%', maxWidth: 280 }}>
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
