export interface ImageExif {
  lat?: number;
  lng?: number;
  takenAt?: string; // local "YYYY-MM-DDTHH:MM"
  source: 'exif' | 'file' | 'none';
}

function toLocalInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseExifDate(s: string): string | undefined {
  const m = s.match(/^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2})/);
  if (!m) return undefined;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`;
}

/**
 * Pure-TS JPEG EXIF parser for GPS coordinates and DateTimeOriginal.
 * Falls back to File.lastModified for date/time when EXIF is absent.
 */
export async function extractImageExif(file: File): Promise<ImageExif> {
  const fallbackDate = file.lastModified ? toLocalInput(new Date(file.lastModified)) : undefined;
  try {
    const slice = await file.slice(0, 131072).arrayBuffer(); // EXIF lives in first 128 KB
    const dv = new DataView(slice);
    if (dv.byteLength < 12 || dv.getUint16(0) !== 0xffd8) {
      return { takenAt: fallbackDate, source: fallbackDate ? 'file' : 'none' };
    }

    let off = 2;
    while (off + 4 < dv.byteLength) {
      const marker = dv.getUint16(off);
      off += 2;
      if (marker === 0xffe1) {
        const len = dv.getUint16(off);
        if (off + 8 <= dv.byteLength && getAscii(dv, off + 2, 4) === 'Exif') {
          const parsed = parseTiff(dv, off + 8, Math.min(dv.byteLength, off + len));
          return {
            lat: parsed.lat,
            lng: parsed.lng,
            takenAt: parsed.takenAt ?? fallbackDate,
            source: parsed.lat != null || parsed.takenAt ? 'exif' : fallbackDate ? 'file' : 'none',
          };
        }
        off += len;
      } else if ((marker & 0xff00) !== 0xff00) {
        break;
      } else if (marker === 0xffda || marker === 0xffd9) {
        break;
      } else {
        off += dv.getUint16(off);
      }
    }
  } catch { /* ignore malformed EXIF */ }

  return { takenAt: fallbackDate, source: fallbackDate ? 'file' : 'none' };
}

function getAscii(dv: DataView, start: number, len: number): string {
  let out = '';
  for (let i = 0; i < len && start + i < dv.byteLength; i++) {
    const c = dv.getUint8(start + i);
    if (c === 0) break;
    out += String.fromCharCode(c);
  }
  return out;
}

function parseTiff(dv: DataView, tiffStart: number, limit: number): { lat?: number; lng?: number; takenAt?: string } {
  if (tiffStart + 8 > limit) return {};
  const le = getAscii(dv, tiffStart, 2) === 'II';
  const u16 = (p: number) => (p + 2 <= limit ? dv.getUint16(p, le) : 0);
  const u32 = (p: number) => (p + 4 <= limit ? dv.getUint32(p, le) : 0);
  const rat = (p: number) => {
    const num = u32(p);
    const den = u32(p + 4);
    return den ? num / den : 0;
  };

  const ifd0 = tiffStart + u32(tiffStart + 4);
  let exifOff = 0;
  let gpsOff = 0;
  let dt0: string | undefined;

  const readIfd = (dirOff: number, cb: (tag: number, type: number, count: number, valOff: number) => void) => {
    if (dirOff < tiffStart || dirOff + 2 > limit) return;
    const n = u16(dirOff);
    for (let i = 0; i < n; i++) {
      const e = dirOff + 2 + i * 12;
      if (e + 12 > limit) break;
      const tag = u16(e);
      const type = u16(e + 2);
      const count = u32(e + 4);
      const valSize = type === 2 ? count : type === 5 ? count * 8 : count * 2;
      const valOff = valSize > 4 ? tiffStart + u32(e + 8) : e + 8;
      cb(tag, type, count, valOff);
    }
  };

  readIfd(ifd0, (tag, _type, count, valOff) => {
    if (tag === 0x8769) exifOff = tiffStart + u32(valOff);
    else if (tag === 0x8825) gpsOff = tiffStart + u32(valOff);
    else if (tag === 0x0132) dt0 = parseExifDate(getAscii(dv, valOff, count));
  });

  let takenAt = dt0;
  if (exifOff) {
    readIfd(exifOff, (tag, _type, count, valOff) => {
      if (tag === 0x9003 || tag === 0x9004) {
        const d = parseExifDate(getAscii(dv, valOff, count));
        if (d) takenAt = d;
      }
    });
  }

  let latRef = 'N', lngRef = 'E';
  let latArr: number[] | undefined;
  let lngArr: number[] | undefined;

  if (gpsOff) {
    readIfd(gpsOff, (tag, _type, count, valOff) => {
      if (tag === 0x0001) latRef = getAscii(dv, valOff, count) || 'N';
      else if (tag === 0x0003) lngRef = getAscii(dv, valOff, count) || 'E';
      else if (tag === 0x0002 && count >= 3 && valOff + 24 <= limit) {
        latArr = [rat(valOff), rat(valOff + 8), rat(valOff + 16)];
      } else if (tag === 0x0004 && count >= 3 && valOff + 24 <= limit) {
        lngArr = [rat(valOff), rat(valOff + 8), rat(valOff + 16)];
      }
    });
  }

  const toDec = (a: number[], ref: string) => {
    const v = a[0] + a[1] / 60 + a[2] / 3600;
    return +(ref === 'S' || ref === 'W' ? -v : v).toFixed(5);
  };

  let lat = latArr ? toDec(latArr, latRef) : undefined;
  let lng = lngArr ? toDec(lngArr, lngRef) : undefined;
  // Ignore zeroed / missing EXIF GPS tags (0, 0 = "Null Island") so live browser GPS isn't overwritten
  if (lat != null && lng != null && Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001) {
    lat = undefined;
    lng = undefined;
  }

  return { lat, lng, takenAt };
}
