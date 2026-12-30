import { useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db';
import type { Fuel, Refuel } from '../db';
import { kmPerUnitLabel, qtyLabel, fmt1, fmtINR } from '../fuel';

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
  const [photo, setPhoto] = useState<string | undefined>(undefined);
  const [err, setErr] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  // Auto-capture GPS so the station location is recorded without typing (spec F2/GPS goal).
  useEffect(() => {
    if (!('geolocation' in navigator)) return;
    navigator.geolocation.getCurrentPosition(
      p => setLoc({ lat: +p.coords.latitude.toFixed(5), lng: +p.coords.longitude.toFixed(5) }),
      () => setLoc(null),
      { enableHighAccuracy: false, timeout: 8000 },
    );
  }, []);

  const pickPhoto = (f: File | null) => {
    if (!f) return;
    const img = new Image();
    const url = URL.createObjectURL(f);
    img.onload = () => {
      // downscale to max 900px so it stays small in IndexedDB
      const scale = Math.min(1, 900 / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
      setPhoto(c.toDataURL('image/jpeg', 0.7));
      URL.revokeObjectURL(url);
    };
    img.src = url;
  };

  const q = parseFloat(qty), pr = parseFloat(price);
  const total = q > 0 && pr > 0 ? q * pr : 0;

  // Live consumption preview against the previous full fill of this fuel.
  const prevFull = (refuels ?? [])
    .filter(r => r.fuel === fuel && r.fillType === 'full' && r.odometer < (parseFloat(odo) || Infinity))
    .sort((a, b) => b.odometer - a.odometer)[0];
  const odoNow = parseFloat(odo);
  const previewKm = prevFull && odoNow > prevFull.odometer ? odoNow - prevFull.odometer : 0;
  const preview = prevFull && q > 0 && previewKm > 5 ? previewKm / q : undefined;

  const save = async () => {
    setErr('');
    if (!(q > 0) || !(pr > 0) || !(odoNow > 0)) { setErr('Quantity, price and odometer are required.'); return; }
    const rec: Refuel = {
      vehicleId, fuel, qty: q, unitPrice: pr, total,
      odometer: odoNow, fillType,
      station: station.trim() || undefined,
      lat: loc?.lat, lng: loc?.lng,
      photo,
      createdAt: new Date().toISOString(),
    };
    await db.refuels.add(rec);
    if (fileRef.current) fileRef.current.value = '';
    onSaved();
  };

  const unit = qtyLabel(fuel);

  return (
    <div className="screen">
      <h2>Log a refuel</h2>
      <div className="chips">
        {fuels.map(f => (
          <button key={f} className={fuel === f ? 'chip on' : 'chip'} onClick={() => setFuel(f)}>
            {f === 'cng' ? 'CNG' : 'Petrol'}
          </button>
        ))}
      </div>

      <label>Quantity ({unit})
        <input inputMode="decimal" value={qty} onChange={e => setQty(e.target.value)} placeholder={fuel === 'cng' ? 'e.g. 7.68 kg' : 'e.g. 38 L'} autoFocus />
      </label>
      <label>Price (₹ / {unit})
        <input inputMode="decimal" value={price} onChange={e => setPrice(e.target.value)} placeholder={fuel === 'cng' ? '99.5' : '112.2'} />
      </label>
      <div className="row2">
        <label>Fill type
          <select value={fillType} onChange={e => setFillType(e.target.value as 'full' | 'partial')}>
            <option value="full">Full</option>
            <option value="partial">Partial</option>
          </select>
        </label>
        <label>Total
          <input value={total ? fmtINR(total) : ''} readOnly disabled />
        </label>
      </div>
      <label>Odometer (km)
        <input inputMode="numeric" value={odo} onChange={e => setOdo(e.target.value)} placeholder="e.g. 128812" />
      </label>
      <label>Station (optional)
        <input value={station} onChange={e => setStation(e.target.value)} placeholder="e.g. Petronet, Salem" />
      </label>

      <div className="locrow">
        <span className="lbl">Location</span>
        {loc
          ? <span className="tag ok">✓ {loc.lat}, {loc.lng}</span>
          : <span className="tag">location not available (fill saved without GPS)</span>}
      </div>

      <label className="photo">
        <input ref={fileRef} type="file" accept="image/*" capture="environment"
          onChange={e => pickPhoto(e.target.files?.[0] ?? null)} />
        {photo
          ? <img src={photo} alt="pump meter" />
          : <span className="ph">📸 Pump meter photo (optional)</span>}
      </label>

      {prevFull && preview != null && (
        <p className="hint ok">✓ {fmt1(previewKm)} km since your last full {fuel} fill → {fmt1(preview)} {kmPerUnitLabel(fuel)}</p>
      )}
      {prevFull && preview == null && (
        <p className="hint">Since last full fill: {fmt1(previewKm)} km — fill type {fillType} is not counted for consumption.</p>
      )}

      {err && <p className="err">{err}</p>}
      <button className="cta" onClick={save}>Save</button>
    </div>
  );
}
