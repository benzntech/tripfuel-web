import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db';
import type { Refuel } from '../db';
import {
  consumptionFor, monthSpent, fmt1, fmtINR,
} from '../fuel';
import { IconClose, IconImage, IconPin } from '../components/Icons';

export default function Home({ vehicleId, goLog }: { vehicleId: number; goLog: () => void }) {
  const vehicle = useLiveQuery(() => db.vehicles.where('id').equals(vehicleId).first(), [vehicleId]);
  const refuels = useLiveQuery(() => db.refuels.where('vehicleId').equals(vehicleId).toArray(), [vehicleId]);
  const [inspecting, setInspecting] = useState<Refuel | null>(null);

  if (!vehicle) return <div className="screen"><p>Loading…</p></div>;
  const all = refuels ?? [];

  // One number per screen (spec §2): blended ₹/km across this vehicle's fuels.
  const cng = vehicle.fuels.includes('cng') ? consumptionFor('cng', all) : null;
  const pet = vehicle.fuels.includes('petrol') ? consumptionFor('petrol', all) : null;
  const spent = monthSpent(all);
  const kmCng = cng && all.length ? distSinceLastN(all, 'cng', 3) : 0;
  const kmPet = pet && all.length ? distSinceLastN(all, 'petrol', 3) : 0;
  const kmRecent = kmCng + kmPet;

  let costPerKm: number | null = null;
  let basis: string | null = null;
  if (kmRecent > 0 && ((cng?.kind === 'measured' ? 1 : 0) + (pet?.kind === 'measured' ? 1 : 0)) > 0) {
    let cost = 0, km = 0;
    if (cng && cng.kind === 'measured' && kmCng > 0) { cost += kmCng * (cng.lastUnitPrice ?? 0) / cng.value; km += kmCng; }
    if (pet && pet.kind === 'measured' && kmPet > 0) { cost += kmPet * (pet.lastUnitPrice ?? 0) / pet.value; km += kmPet; }
    if (km > 0) { costPerKm = cost / km; basis = 'from your measured consumption'; }
  }
  if (costPerKm == null) {
    // fall back to price / typical, labelled estimated
    if (cng?.lastUnitPrice) { costPerKm = cng.lastUnitPrice / cng.value; basis = 'estimated — log full refuels to measure yours'; }
    else if (pet?.lastUnitPrice) { costPerKm = pet.lastUnitPrice / pet.value; basis = 'estimated — log full refuels to measure yours'; }
  }

  const latest = [...all].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];

  return (
    <div className="screen">
      <h1>{vehicle.name}</h1>
      {costPerKm != null ? (
        <div className="hero-card">
          <span className="hero-eyebrow">Cost per km</span>
          <div className="bignum">{fmtINR(0).slice(0, 1)}{fmt1(costPerKm)} <span className="unit">/ km</span></div>
          <p className="basis">{basis}</p>
        </div>
      ) : (
        <p className="sub">No refuels yet — log one to see your cost per km.</p>
      )}

      <div className="statgrid">
        <Stat label="Spent (30d)" value={fmtINR(spent)} />
        <Stat label="Refuels" value={String(all.length)} />
        {latest && <Stat label="Last fill" value={`${latest.fuel === 'cng' ? 'CNG' : 'Petrol'} · ${fmtINR(latest.total)}`} />}
      </div>

      <button className="cta" onClick={goLog}>+ Log a refuel</button>

      {all.length > 0 && (
        <details className="history">
          <summary>History ({all.length})</summary>
          {[...all].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 10).map(r => (
            <div key={r.id} className="hrow clickable" onClick={() => setInspecting(r)}>
              <span>{new Date(r.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</span>
              <span className="hmid">
                {r.fuel === 'cng' ? 'CNG' : 'Petrol'} {fmt1(r.qty)} {r.fillType === 'full' ? 'full' : 'part'} · {r.odometer} km
                {(r.photo || r.odoPhoto) && <IconImage size={14} className="inline-ico" />}
              </span>
              <span>{fmtINR(r.total)}</span>
            </div>
          ))}
        </details>
      )}

      {inspecting && (
        <div className="modal-bg" onClick={() => setInspecting(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="cap-head">
              <b>{inspecting.fuel === 'cng' ? 'CNG' : 'Petrol'} · {fmtINR(inspecting.total)}</b>
              <button type="button" className="ghost-sm ico-btn" aria-label="Close" onClick={() => setInspecting(null)}>
                <IconClose size={16} />
              </button>
            </div>
            <p className="hint">
              {new Date(inspecting.createdAt).toLocaleString('en-IN')} · {inspecting.odometer} km ({inspecting.fillType})
              {inspecting.station ? ` · ${inspecting.station}` : ''}
            </p>
            {inspecting.lat != null && inspecting.lng != null && (
              <p className="hint">
                <a className="tag ok inline-link" href={`https://maps.google.com/?q=${inspecting.lat},${inspecting.lng}`} target="_blank" rel="noreferrer">
                  <IconPin size={14} /> {inspecting.lat}, {inspecting.lng}
                </a>
              </p>
            )}
            {inspecting.photo && <img className="modal-img" src={inspecting.photo} alt="Pump meter" />}
            {inspecting.odoPhoto && <img className="modal-img" src={inspecting.odoPhoto} alt="Odometer" />}
            {!inspecting.photo && !inspecting.odoPhoto && <p className="hint">No photos attached to this fill.</p>}
          </div>
        </div>
      )}
    </div>
  );
}

function distSinceLastN(refuels: import('../db').Refuel[], fuel: string, n: number): number {
  const list = refuels.filter(r => r.fuel === fuel).sort((a, b) => a.odometer - b.odometer);
  const tail = list.slice(-n);
  if (tail.length < 2) return 0;
  return tail[tail.length - 1].odometer - tail[0].odometer;
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat"><span className="slbl">{label}</span><span className="sval">{value}</span></div>
  );
}
