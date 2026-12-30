import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db';
import {
  consumptionFor, monthSpent, kmPerUnitLabel, qtyLabel, fmt1, fmtINR,
} from '../fuel';

export default function Fuel({ vehicleId }: { vehicleId: number }) {
  const vehicle = useLiveQuery(() => db.vehicles.where('id').equals(vehicleId).first(), [vehicleId]);
  const refuels = useLiveQuery(() => db.refuels.where('vehicleId').equals(vehicleId).toArray(), [vehicleId]);
  const trips = useLiveQuery(() => db.trips.where('vehicleId').equals(vehicleId).toArray(), [vehicleId]) ?? [];

  if (!vehicle) return <div className="screen"><p>Loading…</p></div>;
  const all = refuels ?? [];
  const cng = vehicle.fuels.includes('cng') ? consumptionFor('cng', all, trips) : null;
  const pet = vehicle.fuels.includes('petrol') ? consumptionFor('petrol', all, trips) : null;

  return (
    <div className="screen">
      <h2>Fuel ledgers</h2>
      <p className="sub">CNG and petrol are tracked as two separate ledgers for one vehicle.</p>

      {cng && <Ledger fuel="CNG" c={cng} entries={all.filter(r => r.fuel === 'cng')} />}
      {pet && <Ledger fuel="Petrol" c={pet} entries={all.filter(r => r.fuel === 'petrol')} />}

      {cng && pet && cng.lastUnitPrice != null && pet.lastUnitPrice != null && (
        <div className="diff">
          <h3>Same 100 km costs</h3>
          <div className="row2">
            <div className="dbox on">
              <span>CNG</span><b>{fmtINR(100 * cng.lastUnitPrice / cng.value)}</b>
            </div>
            <div className="dbox">
              <span>Petrol</span><b>{fmtINR(100 * pet.lastUnitPrice / pet.value)}</b>
            </div>
          </div>
          <p className="basis">
            {cng.costPerKm != null && pet.costPerKm != null
              ? <>Saving <b>{fmt1(Math.abs(cng.costPerKm - pet.costPerKm))}</b> per km on the cheaper fuel (prices from your last fills).</>
              : 'Log at least one fill of each fuel to compare.'}
          </p>
        </div>
      )}
    </div>
  );
}

function Ledger({ fuel, c, entries }: {
  fuel: string;
  c: ReturnType<typeof consumptionFor>;
  entries: import('../db').Refuel[];
}) {
  const spent = entries.length
    ? entries.slice(0, 1).reduce((s, r) => s + r.total, 0) // 30-day handled below
    : 0;
  void spent;
  const isCng = fuel === 'CNG';
  return (
    <section className="ledger">
      <h3>{fuel}</h3>
      <div className="bignum sm">
        {c.kind === 'measured' ? fmt1(c.value) : '—'} <span className="unit">{kmPerUnitLabel(isCng ? 'cng' : 'petrol')}</span>
      </div>
      <p className="basis">{c.basis}</p>
      {c.samples.length > 1 && (
        <p className="basis">
          Spread: {fmt1(c.medianSpread.lo)}–{fmt1(c.medianSpread.hi)} {kmPerUnitLabel(isCng ? 'cng' : 'petrol')} across {c.samples.length} full fills
        </p>
      )}
      {c.lastUnitPrice != null && c.costPerKm != null && (
        <p className="hint">Last price {fmt1(c.lastUnitPrice)} ₹/{qtyLabel(isCng ? 'cng' : 'petrol')} → {fmt1(c.costPerKm)} ₹/km</p>
      )}
      <p className="hint">Spent (30d): {fmtINR(monthSpent(entries, isCng ? 'cng' : 'petrol'))}</p>
    </section>
  );
}
