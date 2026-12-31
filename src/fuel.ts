import type { Refuel, Fuel, Trip } from './db';

// Typical figures, used only when measured samples are thin (spec §1, §3 F1).
export const TYPICAL: Record<Fuel, number> = { cng: 18, petrol: 13 }; // km/kg, km/L
export const PETROL_TANK_LITERS = 45;

/** Estimate km driven on petrol when the petrol needle dropped between two CNG fills. */
export function petrolKmFromNeedleDrop(
  prevPct: number | undefined,
  curPct: number | undefined,
  totalKm: number,
  petrolKmPerL = TYPICAL.petrol,
): number {
  if (prevPct == null || curPct == null || curPct >= prevPct || totalKm <= 0) return 0;
  const liters = ((prevPct - curPct) / 100) * PETROL_TANK_LITERS;
  return Math.min(totalKm * 0.75, liters * petrolKmPerL);
}

export interface Consumption {
  fuel: Fuel;
  value: number;             // km per unit
  kind: 'measured' | 'estimated';
  basis: string;             // "18.4 km/kg over your last 4 refuels"
  samples: number[];         // per-interval km/unit
  lastUnitPrice?: number;
  costPerKm?: number;        // lastUnitPrice / value
  medianSpread: { lo: number; hi: number }; // p25..p75 for variance display
}

// Priority:
// 1. OBD Empty-to-Empty cycles (CNG -> Petrol switch events)
// 2. Full-tank / auto-cut intervals (median across intervals)
// 3. Cumulative multi-fill average across 3+ partial fills (>100 km)
// 4. Typical fallback (18 km/kg CNG, 13 km/L Petrol)
export function consumptionFor(fuel: Fuel, refuels: Refuel[], trips: Trip[] = []): Consumption {
  const list = refuels
    .filter(r => r.fuel === fuel)
    .sort((a, b) => a.odometer - b.odometer || a.createdAt.localeCompare(b.createdAt));

  // 1. OBD Empty-to-Empty for CNG (CNG -> Petrol conversion = tank empty)
  if (fuel === 'cng' && trips.length > 0 && list.length > 0) {
    const emptyOdos = trips
      .flatMap(t => t.switches ?? [])
      .filter(sw => sw.from === 'cng' && sw.to === 'petrol' && sw.odometer > 0)
      .map(sw => sw.odometer)
      .sort((a, b) => a - b);

    const emptySamples: number[] = [];
    for (let i = 1; i < emptyOdos.length; i++) {
      const o0 = emptyOdos[i - 1], o1 = emptyOdos[i];
      const km = o1 - o0;
      if (km < 50) continue;
      const kg = list
        .filter(r => r.odometer > o0 && r.odometer <= o1)
        .reduce((s, r) => s + r.qty, 0);
      if (kg > 0) emptySamples.push(km / kg);
    }
    if (emptySamples.length >= 1) {
      emptySamples.reverse();
      const value = medianOf(emptySamples);
      const last = list[list.length - 1];
      return {
        fuel, value, kind: 'measured',
        basis: `${fmt1(value)} km/kg from ${emptySamples.length} OBD empty-to-empty CNG cycle${emptySamples.length > 1 ? 's' : ''}`,
        samples: emptySamples,
        lastUnitPrice: last?.unitPrice,
        costPerKm: last?.unitPrice != null ? last.unitPrice / value : undefined,
        medianSpread: spreadOf(emptySamples),
      };
    }
  }

  // 2. Full-tank / auto-cut intervals
  const full = list.filter(r => r.fillType === 'full');
  const petrolKmPerL = fuel === 'cng' ? consumptionFor('petrol', refuels, trips).value : TYPICAL.petrol;
  const petrolOdos = fuel === 'cng'
    ? refuels.filter(r => r.fuel === 'petrol').map(r => r.odometer)
    : [];
  let needleAdjusted = 0;

  const samples: number[] = [];
  for (let i = 1; i < full.length; i++) {
    const o0 = full[i - 1].odometer;
    const o1 = full[i].odometer;
    let km = o1 - o0;
    if (km > 5 && full[i].qty > 0) {
      if (fuel === 'cng') {
        const hadPetrolFill = petrolOdos.some(po => po > o0 && po < o1);
        if (!hadPetrolFill) {
          const pKm = petrolKmFromNeedleDrop(full[i - 1].petrolLevelPct, full[i].petrolLevelPct, km, petrolKmPerL);
          if (pKm > 0) {
            km -= pKm;
            needleAdjusted++;
          }
        }
      }
      samples.push(km / full[i].qty);
    }
  }
  samples.reverse(); // newest first

  if (samples.length >= 1) {
    const median = medianOf(samples);
    const value = median;
    const spread = spreadOf(samples);
    const last = list[list.length - 1];
    return {
      fuel, value, kind: 'measured',
      basis: `${fmt1(value)} ${kmPerUnitLabel(fuel)} from your last ${Math.min(samples.length, 6)} full refuel${samples.length > 1 ? 's' : ''}${needleAdjusted > 0 ? ' (petrol-adjusted)' : ''}`,
      samples, lastUnitPrice: last?.unitPrice,
      costPerKm: last?.unitPrice != null ? last.unitPrice / value : undefined,
      medianSpread: spread,
    };
  }

  // 3. Cumulative partial-fill estimate (3+ fills spanning >100 km)
  if (list.length >= 3) {
    let kmSpan = list[list.length - 1].odometer - list[0].odometer;
    const qtySpan = list.slice(1).reduce((s, r) => s + r.qty, 0);
    if (kmSpan > 100 && qtySpan > 0) {
      let spanAdjusted = false;
      if (fuel === 'cng') {
        const o0 = list[0].odometer;
        const o1 = list[list.length - 1].odometer;
        const hadPetrolFill = petrolOdos.some(po => po > o0 && po < o1);
        if (!hadPetrolFill) {
          const pKm = petrolKmFromNeedleDrop(list[0].petrolLevelPct, list[list.length - 1].petrolLevelPct, kmSpan, petrolKmPerL);
          if (pKm > 0) {
            kmSpan -= pKm;
            spanAdjusted = true;
          }
        }
      }
      const value = kmSpan / qtySpan;
      const last = list[list.length - 1];
      return {
        fuel, value, kind: 'estimated',
        basis: `~${fmt1(value)} ${kmPerUnitLabel(fuel)} cumulative across ${list.length} fills (${Math.round(kmSpan)} km${spanAdjusted ? ', petrol-adjusted' : ''})`,
        samples: [value],
        lastUnitPrice: last?.unitPrice,
        costPerKm: last?.unitPrice != null ? last.unitPrice / value : undefined,
        medianSpread: { lo: value, hi: value },
      };
    }
  }

  // 4. Fallback to typical
  const last = list[list.length - 1];
  const typical = TYPICAL[fuel];
  return {
    fuel: fuel, value: typical, kind: 'estimated',
    basis: `estimated typical ${fmt1(typical)} ${kmPerUnitLabel(fuel)} — log full or 3+ fills to measure yours`,
    samples, lastUnitPrice: last?.unitPrice,
    costPerKm: last?.unitPrice != null ? last.unitPrice / typical : undefined,
    medianSpread: { lo: typical, hi: typical },
  };
}

export function kmPerUnitLabel(fuel: Fuel) { return fuel === 'cng' ? 'km/kg' : 'km/L'; }
export function qtyLabel(fuel: Fuel) { return fuel === 'cng' ? 'kg' : 'L'; }

export function monthSpent(refuels: Refuel[], fuel?: Fuel): number {
  const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
  return refuels
    .filter(r => (fuel ? r.fuel === fuel : true) && new Date(r.createdAt).getTime() >= cutoff)
    .reduce((s, r) => s + r.total, 0);
}

export function monthDistances(refuels: Refuel[], fuel: Fuel): number {
  const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
  const list = refuels
    .filter(r => r.fuel === fuel && new Date(r.createdAt).getTime() >= cutoff)
    .sort((a, b) => a.odometer - b.odometer);
  let km = 0;
  for (let i = 1; i < list.length; i++) km += list[i].odometer - list[i - 1].odometer;
  return km;
}

export function fmt1(n: number) { return n.toLocaleString('en-IN', { maximumFractionDigits: 1 }); }
export function fmtINR(n: number) { return '₹' + n.toLocaleString('en-IN', { maximumFractionDigits: 0 }); }

export function medianOf(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export function spreadOf(xs: number[]) {
  if (xs.length < 2) return { lo: xs[0] ?? 0, hi: xs[0] ?? 0 };
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
  return { lo: q(0.25), hi: q(0.75) };
}
