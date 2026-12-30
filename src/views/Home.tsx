import { useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db';
import type { Fuel, Refuel } from '../db';
import { consumptionFor, fmt1, fmtINR, kmPerUnitLabel } from '../fuel';
import { IconClose, IconFuel, IconImage, IconPin } from '../components/Icons';

type Range = 'all' | 'daily' | 'weekly' | 'monthly';

export default function Home({
  vehicleId,
  goLog,
}: {
  vehicleId: number;
  goLog: (station?: string) => void;
}) {
  const vehicle = useLiveQuery(() => db.vehicles.where('id').equals(vehicleId).first(), [vehicleId]);
  const refuels = useLiveQuery(() => db.refuels.where('vehicleId').equals(vehicleId).toArray(), [vehicleId]);
  const trips = useLiveQuery(() => db.trips.where('vehicleId').equals(vehicleId).toArray(), [vehicleId]) ?? [];
  const reminders = useLiveQuery(() => db.reminders.where('vehicleId').equals(vehicleId).toArray(), [vehicleId]) ?? [];
  const [range, setRange] = useState<Range>('monthly');
  const [inspecting, setInspecting] = useState<Refuel | null>(null);

  const all = useMemo(() => refuels ?? [], [refuels]);

  // Per-fill mileage map for full fills (distance since previous full fill of same fuel / qty)
  const fillMileage = useMemo(() => {
    const map = new Map<number, number>();
    const byFuel: Record<Fuel, Refuel[]> = { cng: [], petrol: [] };
    for (const r of all) byFuel[r.fuel].push(r);
    for (const f of ['cng', 'petrol'] as Fuel[]) {
      const sorted = byFuel[f].slice().sort((a, b) => a.odometer - b.odometer);
      let prevFull: Refuel | null = null;
      for (const r of sorted) {
        if (r.fillType === 'full') {
          if (prevFull && r.odometer > prevFull.odometer && r.qty > 0 && r.id != null) {
            map.set(r.id, (r.odometer - prevFull.odometer) / r.qty);
          }
          prevFull = r;
        }
      }
    }
    return map;
  }, [all]);

  if (!vehicle) return <div className="screen"><p className="sub">Loading…</p></div>;

  const now = new Date();
  const thisMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevMonthKey = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}`;
  const thisMonthLabel = now.toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
  const prevMonthLabel = prevDate.toLocaleDateString('en-IN', { month: 'short' });

  const thisMonthFills = all.filter(r => r.createdAt.slice(0, 7) === thisMonthKey);
  const prevMonthFills = all.filter(r => r.createdAt.slice(0, 7) === prevMonthKey);
  const spentThisMonth = thisMonthFills.reduce((s, r) => s + r.total, 0);
  const spentPrevMonth = prevMonthFills.reduce((s, r) => s + r.total, 0);
  const spentDelta = spentThisMonth - spentPrevMonth;

  const primaryFuel: Fuel = vehicle.fuels[0] ?? 'cng';
  const cng = vehicle.fuels.includes('cng') ? consumptionFor('cng', all, trips) : null;
  const pet = vehicle.fuels.includes('petrol') ? consumptionFor('petrol', all, trips) : null;
  const activeCons = primaryFuel === 'cng' ? (cng ?? pet) : (pet ?? cng);

  const sortedDesc = all.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const recentStation = sortedDesc.find(r => r.station?.trim());

  const latestOdo = sortedDesc.reduce((m, r) => Math.max(m, r.odometer), 0);
  const todayIso = now.toISOString().slice(0, 10);
  const dueReminders = reminders.filter(rem => {
    if (rem.done) return false;
    const odoDue = rem.dueOdo != null && latestOdo > 0 && latestOdo >= rem.dueOdo - 300;
    const dateDue = rem.dueDate != null && rem.dueDate <= addDaysIso(todayIso, 7);
    return odoDue || dateDue;
  });

  // Check if the latest full fill dropped >25% below historical average for that fuel
  let mileageAlert: string | null = null;
  for (const r of sortedDesc) {
    const mpg = r.id != null ? fillMileage.get(r.id) : undefined;
    if (mpg != null) {
      const avg = r.fuel === 'cng' ? cng?.value : pet?.value;
      if (avg && avg > 0 && mpg < avg * 0.75) {
        mileageAlert = `${r.fuel.toUpperCase()} mileage dropped to ${fmt1(mpg)} ${kmPerUnitLabel(r.fuel)} (avg ${fmt1(avg)}) — check tire pressure, air filter, or tuning.`;
      }
      break;
    }
  }

  // Build cumulative spend series for current vs previous window
  const chart = buildCumulativeSeries(all, range, now);

  return (
    <div className="screen home-screen">
      {/* Top vehicle & fuel header */}
      <div className="home-head">
        <div>
          <h1>{vehicle.plate || vehicle.name}</h1>
          <p className="home-sub">
            {vehicle.name} · {vehicle.fuels.map(f => f.toUpperCase()).join(' + ')}
          </p>
        </div>
        <span className="fuel-pill">{primaryFuel === 'cng' ? 'CNG' : 'PETROL'}</span>
      </div>

      {/* Dual KPI Row (Spent + Average Mileage) */}
      <div className="kpi-row">
        <div className="kpi-card">
          <span className="kpi-lbl">Spent in {thisMonthLabel}</span>
          <div className="kpi-val">{fmtINR(Math.round(spentThisMonth))}</div>
          <span className={`kpi-delta ${spentDelta > 0 ? 'warn' : 'ok'}`}>
            {spentPrevMonth > 0
              ? `${spentDelta >= 0 ? '+' : ''}${fmtINR(Math.round(spentDelta))} vs ${prevMonthLabel}`
              : `${thisMonthFills.length} fill${thisMonthFills.length === 1 ? '' : 's'} this mo`}
          </span>
        </div>

        <div className="kpi-card">
          <span className="kpi-lbl">Average Mileage</span>
          <div className="kpi-val">
            {activeCons ? (
              <>
                {fmt1(activeCons.value)} <span className="kpi-unit">{kmPerUnitLabel(activeCons.fuel)}</span>
              </>
            ) : (
              '—'
            )}
          </div>
          <span className="kpi-delta ok">
            {activeCons?.kind === 'measured'
              ? 'Measured (full-tank rule)'
              : 'Estimated — log full fills'}
          </span>
        </div>
      </div>

      {/* Cumulative Spend Chart */}
      <div className="chart-card">
        <svg viewBox="0 0 320 120" className="cum-svg" role="img" aria-label="Cumulative fuel spend chart">
          <defs>
            <linearGradient id="cumFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#2563eb" stopOpacity="0.22" />
              <stop offset="100%" stopColor="#2563eb" stopOpacity="0.0" />
            </linearGradient>
          </defs>
          {/* subtle horizontal grid */}
          {[25, 60, 95].map(y => (
            <line key={y} x1="0" y1={y} x2="320" y2={y} stroke="#e2e8f0" strokeWidth="1" />
          ))}
          {chart.prevPath && (
            <path d={chart.prevPath} fill="none" stroke="#cbd5e1" strokeWidth="1.8" strokeDasharray="4 4" />
          )}
          {chart.currArea && <path d={chart.currArea} fill="url(#cumFill)" />}
          {chart.currPath && (
            <path d={chart.currPath} fill="none" stroke="#2563eb" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
          )}
        </svg>
        <div className="chart-legend">
          <span className="leg-item"><i className="leg-dot curr" /> Current</span>
          <span className="leg-item"><i className="leg-dot prev" /> Previous</span>
          <span className="leg-max">Peak {fmtINR(Math.round(chart.maxVal))}</span>
        </div>
        <div className="range-pills">
          {(['all', 'daily', 'weekly', 'monthly'] as Range[]).map(r => (
            <button
              key={r}
              type="button"
              className={range === r ? 'rpill on' : 'rpill'}
              onClick={() => setRange(r)}
            >
              {r[0].toUpperCase() + r.slice(1)}
            </button>
          ))}
        </div>
      </div>

      {/* Mileage Abnormality Alert */}
      {mileageAlert && (
        <div className="alert-banner warn" role="alert">
          <div className="ab-body">
            <b>Mileage drop detected</b>
            <span>{mileageAlert}</span>
          </div>
        </div>
      )}

      {/* Maintenance / Compliance Due Alert */}
      {dueReminders.length > 0 && (
        <div className="alert-banner warn" role="alert">
          <div className="ab-body">
            <b>Service due: {dueReminders[0].title}</b>
            <span>
              {dueReminders[0].dueOdo != null ? `Due at ${dueReminders[0].dueOdo} km (now ${latestOdo} km)` : ''}
              {dueReminders[0].dueOdo != null && dueReminders[0].dueDate ? ' · ' : ''}
              {dueReminders[0].dueDate ? `Due ${dueReminders[0].dueDate}` : ''}
            </span>
          </div>
        </div>
      )}

      {/* Dual Fuel Comparison (CNG vs Petrol) */}
      {(cng || pet) && (
        <div className="sec-block">
          <div className="sec-head">
            <h3>Fuel Ledgers</h3>
            <span className="sec-meta">{vehicle.fuels.map(f => f.toUpperCase()).join(' vs ')}</span>
          </div>
          <div className="kpi-row">
            {cng && (
              <div className="kpi-card">
                <span className="kpi-lbl">CNG</span>
                <div className="kpi-val">{fmt1(cng.value)} <span className="kpi-unit">km/kg</span></div>
                <span className="kpi-delta ok">
                  {cng.costPerKm != null ? `${fmt1(cng.costPerKm)} ₹/km` : cng.kind}
                </span>
              </div>
            )}
            {pet && (
              <div className="kpi-card">
                <span className="kpi-lbl">Petrol</span>
                <div className="kpi-val">{fmt1(pet.value)} <span className="kpi-unit">km/L</span></div>
                <span className="kpi-delta">
                  {pet.costPerKm != null ? `${fmt1(pet.costPerKm)} ₹/km` : pet.kind}
                </span>
              </div>
            )}
          </div>
          {cng && pet && cng.lastUnitPrice != null && pet.lastUnitPrice != null && (
            <div className="visited-card" style={{ marginTop: 8 }}>
              <div className="visited-info">
                <b>Same 100 km costs</b>
                <span>
                  CNG {fmtINR((100 * cng.lastUnitPrice) / cng.value)} vs Petrol {fmtINR((100 * pet.lastUnitPrice) / pet.value)}
                </span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Recently Visited Station Quick-Add */}
      {recentStation?.station && (
        <div className="sec-block">
          <div className="sec-head">
            <h3>Recently Visited</h3>
          </div>
          <div className="visited-card">
            <div className="visited-ico"><IconFuel size={18} /></div>
            <div className="visited-info">
              <b>{recentStation.station}</b>
              <span>
                {recentStation.lat != null
                  ? `${recentStation.lat}, ${recentStation.lng}`
                  : `${recentStation.fuel.toUpperCase()} · ${fmtINR(recentStation.unitPrice)}/${recentStation.fuel === 'cng' ? 'kg' : 'L'}`}
              </span>
            </div>
            <button
              type="button"
              className="ghost-sm"
              onClick={() => goLog(recentStation.station)}
            >
              + Add
            </button>
          </div>
        </div>
      )}

      {/* Recent Transactions */}
      <div className="sec-block">
        <div className="sec-head">
          <h3>Recent Transactions</h3>
          <span className="sec-meta">{all.length} total</span>
        </div>
        {all.length === 0 ? (
          <div className="empty-card">
            <p className="sub">No refuels logged yet. Tap <b>+ Add Expense</b> below to scan a receipt or log your first fill.</p>
          </div>
        ) : (
          <div className="tx-list">
            <div className="tx-month-bar">
              <span>{now.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}</span>
              <span>TOTAL SPENT {fmtINR(spentThisMonth)}</span>
            </div>
            {sortedDesc.slice(0, 12).map(r => {
              const mpg = r.id != null ? fillMileage.get(r.id) : undefined;
              return (
                <div key={r.id} className="tx-row" onClick={() => setInspecting(r)}>
                  <div className="tx-left">
                    <b className="tx-title">
                      {r.station || (r.fuel === 'cng' ? 'CNG Refuel' : 'Petrol Refuel')}
                      {(r.photo || r.odoPhoto) && <IconImage size={13} className="inline-ico" />}
                    </b>
                    <span className="tx-time">{timeAgo(r.createdAt)} · {r.odometer} km</span>
                  </div>
                  <div className="tx-right">
                    <b className="tx-amt">{fmtINR(r.total)}</b>
                    <span className="tx-eff">
                      {r.fuel === 'cng' ? 'CNG' : 'Petrol'} ·{' '}
                      {mpg != null ? `${fmt1(mpg)} ${kmPerUnitLabel(r.fuel)}` : r.fillType}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Floating Add Expense Pill */}
      <button type="button" className="fab-pill" onClick={() => goLog()}>
        + Add Expense
      </button>

      {/* Inspection Modal for Photo / GPS */}
      {inspecting && (
        <div className="modal-bg" onClick={() => setInspecting(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="cap-head">
              <b>{inspecting.station || (inspecting.fuel === 'cng' ? 'CNG' : 'Petrol')} · {fmtINR(inspecting.total)}</b>
              <button type="button" className="ghost-sm ico-btn" aria-label="Close" onClick={() => setInspecting(null)}>
                <IconClose size={16} />
              </button>
            </div>
            <p className="hint">
              {new Date(inspecting.createdAt).toLocaleString('en-IN')} · {inspecting.odometer} km ({inspecting.fillType})
              {inspecting.paymentMethod ? ` · ${inspecting.paymentMethod}` : ''}
            </p>
            {inspecting.cityPct != null && (
              <p className="hint">Drive split: {inspecting.cityPct}% City / {100 - inspecting.cityPct}% Highway · {inspecting.passengers ?? 1} in car</p>
            )}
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

function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function timeAgo(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const mins = Math.max(1, Math.floor(diffMs / 60000));
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} hour${hrs === 1 ? '' : 's'} ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`;
  return new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

function buildCumulativeSeries(refuels: Refuel[], range: Range, now: Date) {
  const W = 320, H = 110, PAD_TOP = 10;
  let days = 30;
  if (range === 'daily') days = 1;
  else if (range === 'weekly') days = 7;
  else if (range === 'all') days = 90;

  const endMs = now.getTime();
  const startMs = endMs - days * 86400_000;
  const prevStartMs = startMs - days * 86400_000;

  const buckets = 16;
  const curr = new Array<number>(buckets).fill(0);
  const prev = new Array<number>(buckets).fill(0);

  for (const r of refuels) {
    const t = new Date(r.createdAt).getTime();
    if (t >= startMs && t <= endMs) {
      const idx = Math.min(buckets - 1, Math.max(0, Math.floor(((t - startMs) / (endMs - startMs)) * buckets)));
      curr[idx] += r.total;
    } else if (t >= prevStartMs && t < startMs) {
      const idx = Math.min(buckets - 1, Math.max(0, Math.floor(((t - prevStartMs) / (startMs - prevStartMs)) * buckets)));
      prev[idx] += r.total;
    }
  }

  for (let i = 1; i < buckets; i++) {
    curr[i] += curr[i - 1];
    prev[i] += prev[i - 1];
  }

  const maxVal = Math.max(100, ...curr, ...prev);
  const toPts = (arr: number[]) =>
    arr.map((v, i) => {
      const x = (i / (buckets - 1)) * W;
      const y = H - (v / maxVal) * (H - PAD_TOP);
      return [x, y] as const;
    });

  const cPts = toPts(curr);
  const pPts = toPts(prev);
  const line = (pts: readonly (readonly [number, number])[]) =>
    pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');

  const currPath = line(cPts);
  const prevPath = prev[buckets - 1] > 0 ? line(pPts) : '';
  const currArea = `${currPath} L${W},${H} L0,${H} Z`;

  return { currPath, currArea, prevPath, maxVal };
}
