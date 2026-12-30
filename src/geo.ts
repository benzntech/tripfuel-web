export interface NearbyPump {
  name: string;
  brand?: string;
  address?: string;
  fuels: string[];
  distanceM: number;
  lat: number;
  lng: number;
}

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function timeoutSig(ms: number): AbortSignal {
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}

async function queryOverpass(endpoint: string, query: string): Promise<any[] | null> {
  try {
    const r = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'data=' + encodeURIComponent(query),
      signal: timeoutSig(7000),
    });
    if (!r.ok) return null;
    const json = await r.json();
    return Array.isArray(json?.elements) ? json.elements : [];
  } catch {
    return null;
  }
}

/**
 * Free, zero-API-key lookup of nearby petrol/CNG pumps within 2 km via OpenStreetMap Overpass,
 * plus Nominatim reverse-geocoding for road/locality context.
 */
export async function fetchNearbyPumps(lat: number, lng: number): Promise<{
  pumps: NearbyPump[];
  area?: string;
  status: 'ok' | 'empty' | 'error';
}> {
  const pumps: NearbyPump[] = [];
  let area: string | undefined;
  let status: 'ok' | 'empty' | 'error' = 'error';

  const overPassQuery = `[out:json][timeout:6];(nwr["amenity"="fuel"](around:2000,${lat},${lng}););out center tags;`;

  const overPassTask = (async () => {
    let els = await queryOverpass('https://overpass-api.de/api/interpreter', overPassQuery);
    if (els == null) {
      els = await queryOverpass('https://overpass.kumi.systems/api/interpreter', overPassQuery);
    }
    if (els == null) {
      status = 'error';
      return;
    }
    for (const el of els) {
      const pLat = el.lat ?? el.center?.lat;
      const pLng = el.lon ?? el.center?.lon;
      if (pLat == null || pLng == null) continue;
      const tags = el.tags ?? {};
      const name = tags.name || tags.brand || tags.operator || 'Fuel Station';
      const fuels: string[] = [];
      if (tags['fuel:cng'] === 'yes') fuels.push('CNG');
      if (tags['fuel:octane_91'] === 'yes' || tags['fuel:petrol'] === 'yes') fuels.push('Petrol');
      if (tags['fuel:diesel'] === 'yes') fuels.push('Diesel');
      const addrParts = [tags['addr:street'], tags['addr:suburb'], tags['addr:city']].filter(Boolean);
      pumps.push({
        name,
        brand: tags.brand,
        address: addrParts.length ? addrParts.join(', ') : undefined,
        fuels,
        distanceM: haversineMeters(lat, lng, pLat, pLng),
        lat: pLat,
        lng: pLng,
      });
    }
    pumps.sort((a, b) => a.distanceM - b.distanceM);
    status = pumps.length > 0 ? 'ok' : 'empty';
  })();

  const nomTask = fetch(
    `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=16`,
    { headers: { Accept: 'application/json' }, signal: timeoutSig(5500) },
  )
    .then(r => (r.ok ? r.json() : null))
    .then(json => {
      const a = json?.address;
      if (a) {
        const parts = [a.road, a.suburb || a.neighbourhood, a.city || a.town || a.village].filter(Boolean);
        if (parts.length) area = parts.slice(0, 2).join(', ');
      }
    })
    .catch(() => { /* offline */ });

  await Promise.all([overPassTask, nomTask]);
  return { pumps: pumps.slice(0, 10), area, status };
}
