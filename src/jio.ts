import * as XLSX from 'xlsx';
import { db } from './db';
import type { Trip } from './db';
import { haversineMeters } from './geo';

/**
 * Import Jio "Trip Report" exports (.xls / .xlsx) into the trips table.
 *
 * The report columns (detected by header, not position):
 *   Sr. No. | Source(Lat,Long) | Start Time | Source Address |
 *   Destination(Lat,Long) | End Time | Destination Address |
 *   Distance (Km) | Time Duration (Min) | Average Speed (Kmph) | Driving Score
 *
 * Jio stamps times in IST without a zone ("28 Oct 2026,09:22:30 AM"), so we
 * anchor to Asia/Kolkata explicitly. Rows with a missing end time or a
 * non-positive duration (the app emits junk like -2.99e7) are skipped.
 */

const IST_OFFSET_MS = 5.5 * 3600 * 1000;
const MONTHS: Record<string, number> = {
  JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
  JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
};

function parseJioDate(raw: unknown): number | null {
  if (typeof raw === 'string') {
    const m = raw
      .trim()
      .match(/^(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})\s*,?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
    if (!m) return null;
    const [, d, mon, y, hh, mm, ss, ap] = m;
    const month = MONTHS[mon.toUpperCase().slice(0, 3)];
    if (month == null) return null;
    let h = parseInt(hh, 10) % 12;
    if (ap && /pm/i.test(ap)) h += 12;
    const ms = Date.UTC(+y, month, +d, h, +mm, ss ? +ss : 0) - IST_OFFSET_MS;
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Defensive: some exporters write Excel serial dates
    const ms = (raw - 25569) * 86400000;
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function parseLatLong(raw: unknown): { lat: number; lng: number } | null {
  if (typeof raw !== 'string') return null;
  const [a, b] = raw.split(',').map(s => s.trim());
  const lat = Number(a);
  const lng = Number(b);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

export interface JioParseResult {
  trips: Array<Omit<Trip, 'id' | 'vehicleId'>>;
  skipped: number;
}

export function parseJioTrips(buffer: ArrayBuffer): JioParseResult {
  const wb = XLSX.read(new Uint8Array(buffer), { type: 'array' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws) throw new Error('No spreadsheet sheet found in file.');
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' }) as unknown[][];

  // Locate the header row (within the first 10 rows) and map columns by name.
  let headerRow = -1;
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    if (rows[i].some(c => /start\s*time/i.test(String(c)))) { headerRow = i; break; }
  }
  if (headerRow < 0) throw new Error('Not a Jio trip report — "Start Time" column not found.');

  const hdr = rows[headerRow].map(c => String(c).trim());
  const col = (re: RegExp) => hdr.findIndex(h => re.test(h));
  const cSrc = col(/^source/i);
  const cDst = col(/^destination/i);
  const cStart = col(/start\s*time/i);
  const cEnd = col(/end\s*time/i);
  const cDist = col(/distance/i);

  const get = (row: unknown[], i: number): unknown => (i < 0 ? '' : row[i]);

  const trips: Array<Omit<Trip, 'id' | 'vehicleId'>> = [];
  let skipped = 0;

  for (const row of rows.slice(headerRow + 1)) {
    if (!row || row.every(c => c === '')) continue;

    const start = parseJioDate(get(row, cStart));
    const end = parseJioDate(get(row, cEnd));
    if (start == null || end == null || end < start) { skipped++; continue; }
    const durationSec = Math.round((end - start) / 1000);
    if (durationSec <= 0 || durationSec > 24 * 3600) { skipped++; continue; }

    const src = parseLatLong(get(row, cSrc));
    const dst = parseLatLong(get(row, cDst));
    const gpsKm =
      src && dst ? Math.round((haversineMeters(src.lat, src.lng, dst.lat, dst.lng) / 1000) * 100) / 100 : undefined;
    // Prefer Jio's reported distance (route-aware); fall back to straight-line GPS distance.
    const distRaw = Number(get(row, cDist));
    const distanceKm = Number.isFinite(distRaw) && distRaw > 0
      ? Math.round(distRaw * 100) / 100
      : gpsKm;
    if (distanceKm == null || distanceKm <= 0) { skipped++; continue; }

    const t: Omit<Trip, 'id' | 'vehicleId'> = {
      startedAt: new Date(start).toISOString(),
      startOdo: 0,
      endOdo: 0,
      durationSec,
      faults: 0,
      distanceKm,
      source: 'jio',
    };
    if (src) { t.latStart = src.lat; t.lngStart = src.lng; }
    if (dst) { t.latEnd = dst.lat; t.lngEnd = dst.lng; }
    if (gpsKm != null) t.gpsKm = gpsKm;
    trips.push(t);
  }

  return { trips, skipped };
}

export interface JioImportResult {
  added: number;
  skipped: number;
}

/**
 * Replace any previously imported Jio trips for this vehicle, then add the
 * parsed ones. Idempotent: re-importing the same report does not duplicate.
 */
export async function importJioTrips(buffer: ArrayBuffer, vehicleId: number): Promise<JioImportResult> {
  const { trips, skipped } = parseJioTrips(buffer);
  const existing = await db.trips.where('vehicleId').equals(vehicleId).toArray();
  const jioIds = existing.filter(t => t.source === 'jio' && t.id != null).map(t => t.id as number);
  if (jioIds.length > 0) await db.trips.bulkDelete(jioIds);
  if (trips.length > 0) {
    await db.trips.bulkAdd(trips.map(t => ({ ...t, vehicleId })));
  }
  return { added: trips.length, skipped };
}
