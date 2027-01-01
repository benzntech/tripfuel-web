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
    const r = await fetch(`${endpoint}?data=${encodeURIComponent(query)}`, {
      headers: { Accept: 'application/json' },
      signal: timeoutSig(7000),
    });
    if (!r.ok) return null;
    const json = await r.json();
    return Array.isArray(json?.elements) ? json.elements : [];
  } catch {
    return null;
  }
}

async function queryPhoton(lat: number, lng: number, q: string): Promise<NearbyPump[]> {
  try {
    const r = await fetch(
      `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&lat=${lat}&lon=${lng}&limit=8`,
      { headers: { Accept: 'application/json' }, signal: timeoutSig(6000) },
    );
    if (!r.ok) return [];
    const json = await r.json();
    const feats: any[] = json?.features ?? [];
    const out: NearbyPump[] = [];
    for (const f of feats) {
      const coords = f.geometry?.coordinates;
      const p = f.properties ?? {};
      if (!Array.isArray(coords) || coords.length < 2) continue;
      const pLng = Number(coords[0]), pLat = Number(coords[1]);
      const dist = haversineMeters(lat, lng, pLat, pLng);
      if (dist > 15000) continue; // keep within 15 km for highway/rural areas
      const isFuel = p.osm_value === 'fuel' || /petrol|cng|fuel|indianoil|hpcl|bpcl|shell|nayara|jio/i.test(p.name || '');
      if (!isFuel) continue;
      const addrParts = [p.street, p.district, p.city].filter(Boolean);
      out.push({
        name: p.name || 'Fuel Station',
        address: addrParts.length ? addrParts.slice(0, 2).join(', ') : undefined,
        fuels: /cng/i.test(p.name || '') ? ['CNG'] : [],
        distanceM: dist,
        lat: pLat,
        lng: pLng,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Free, zero-API-key lookup of nearby petrol/CNG pumps via OpenStreetMap Overpass
 * + Komoot Photon fallback, plus Nominatim reverse-geocoding for road/locality context.
 */
export async function fetchNearbyPumps(lat: number, lng: number): Promise<{
  pumps: NearbyPump[];
  area?: string;
  status: 'ok' | 'empty' | 'error';
}> {
  const pumps: NearbyPump[] = [];
  let area: string | undefined;
  let status: 'ok' | 'empty' | 'error' = 'error';

  const overPassQuery = `[out:json][timeout:8];(nwr["amenity"="fuel"](around:5000,${lat},${lng}););out center tags;`;

  const pumpTask = (async () => {
    const endpoints = [
      'https://overpass-api.de/api/interpreter',
      'https://overpass.kumi.systems/api/interpreter',
      'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    ];
    // Race all Overpass mirrors in parallel so slow/blocked mirrors don't stall iPhone for 21s
    let els: any[] | null = null;
    try {
      els = await Promise.any(
        endpoints.map(async ep => {
          const res = await queryOverpass(ep, overPassQuery);
          if (res == null) throw new Error('Overpass mirror failed');
          return res;
        }),
      );
    } catch {
      els = null;
    }
    if (els != null) {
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
    }

    // Fallback to Photon (OSM search) if Overpass failed or returned 0
    if (pumps.length === 0) {
      const [petrolHits, cngHits] = await Promise.all([
        queryPhoton(lat, lng, 'petrol pump'),
        queryPhoton(lat, lng, 'cng station'),
      ]);
      const seen = new Set<string>();
      for (const p of [...petrolHits, ...cngHits]) {
        const k = `${p.name}:${Math.round(p.lat * 1000)}:${Math.round(p.lng * 1000)}`;
        if (!seen.has(k)) { seen.add(k); pumps.push(p); }
      }
    }

    pumps.sort((a, b) => a.distanceM - b.distanceM);
    status = pumps.length > 0 ? 'ok' : els == null ? 'error' : 'empty';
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

  await Promise.all([pumpTask, nomTask]);
  return { pumps: pumps.slice(0, 12), area, status };
}
