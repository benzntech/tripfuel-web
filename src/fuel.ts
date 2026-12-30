import type { Refuel, Fuel } from './db';

// Typical figures, used only when measured samples are thin (spec §1, §3 F1).
export const TYPICAL: Record<Fuel, number> = { cng: 18, petrol: 13 }; // km/kg, km/L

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

// Full-tank rule (spec §5): distance since the last FULL fill ÷ fuel added
// at the next FULL fill. Partial fills never enter the calculation; they are
// flagged "consumption not counted" by the caller.
export function consumptionFor(fuel: Fuel, refuels: Refuel[]): Consumption {
  const list = refuels
    .filter(r => r.fuel === fuel)
    .sort((a, b) => a.odometer - b.odometer || a.createdAt.localeCompare(b.createdAt));

  const full = list.filter(r => r.fillType === 'full');
  const samples: number[] = [];
  for (let i = 1; i < full.length; i++) {
    const km = full[i].odometer - full[i - 1].odometer;
    if (km > 5 && full[i].qty > 0) samples.push(km / full[i].qty);
  }
  samples.reverse(); // newest first

  if (samples.length >= 1) {
    const median = medianOf(samples);
    const value = median;
    const spread = spreadOf(samples);
    const last = list[0];
    return {
      fuel, value, kind: 'measured',
      basis: `${fmt1(value)} ${kmPerUnitLabel(fuel)} from your last ${Math.min(samples.length, 6)} full refuel${samples.length > 1 ? 's' : ''}`,
      samples, lastUnitPrice: last?.unitPrice,
      costPerKm: last?.unitPrice != null ? last.unitPrice / value : undefined,
      medianSpread: spread,
    };
  }
  // Not enough full fills: if any partial data, fall back to typical, labelled.
  const last = list[0];
  const typical = TYPICAL[fuel];
  return {
    fuel: fuel, value: typical, kind: 'estimated',
    basis: `estimated typical ${fmt1(typical)} ${kmPerUnitLabel(fuel)} — log a few full refuels to measure yours`,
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
