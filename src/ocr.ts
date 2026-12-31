import { createWorker } from 'tesseract.js';
import type { Fuel } from './db';
import { logEvent } from './logger';

const GLOBAL_OCR_SPACE_KEY = (import.meta.env.VITE_OCRSPACE_KEY as string | undefined)?.trim() || 'helloworld';

export interface PumpOcrResult {
  qty?: number;
  unitPrice?: number;
  total?: number;
  fuel?: Fuel;
  station?: string;
  confidence: 'high' | 'medium' | 'low';
  rawText: string;
}

export interface OdoOcrResult {
  odometer?: number;
  confidence: 'high' | 'medium' | 'low';
  rawText: string;
}

const STATIONS: [RegExp, string][] = [
  [/\b(indian\s*oil|iocl|indianoil)\b/i, 'IndianOil'],
  [/\b(hpcl|hindustan\s*petroleum|\bhp\b)\b/i, 'HP'],
  [/\b(bpcl|bharat\s*petroleum)\b/i, 'BPCL'],
  [/\b(jio[-\s]*bp|reliance)\b/i, 'Jio-bp'],
  [/\bshell\b/i, 'Shell'],
  [/\bnayara\b/i, 'Nayara'],
  [/\bigl\b/i, 'IGL CNG'],
  [/\bmgl\b/i, 'MGL CNG'],
  [/\badani\b/i, 'Adani CNG'],
  [/\bpetronet\b/i, 'Petronet'],
  [/\bgail\b/i, 'GAIL'],
];

/** Downscale, sharpen, and optionally rotate an image File/DataURL to a compact JPEG data URL. */
export function prepareImageDataUrl(
  src: File | string,
  maxDim = 1280,
  rotationDeg = 0,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const isFile = typeof src !== 'string';
    const url = isFile ? URL.createObjectURL(src) : src;
    img.onload = () => {
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const w = Math.round(img.width * scale);
      const h = Math.round(img.height * scale);
      const rot = ((rotationDeg % 360) + 360) % 360;
      const swap = rot === 90 || rot === 270;
      const c = document.createElement('canvas');
      c.width = swap ? h : w;
      c.height = swap ? w : h;
      const ctx = c.getContext('2d')!;
      ctx.translate(c.width / 2, c.height / 2);
      ctx.rotate((rot * Math.PI) / 180);
      ctx.drawImage(img, -w / 2, -h / 2, w, h);

      // Light 3x3 sharpen pass to keep LCD/odometer edges crisp after resize
      try {
        const cw = c.width, ch = c.height;
        const orig = ctx.getImageData(0, 0, cw, ch);
        const out = ctx.createImageData(cw, ch);
        const s = orig.data, d = out.data;
        for (let y = 0; y < ch; y++) {
          for (let x = 0; x < cw; x++) {
            const idx = (y * cw + x) * 4;
            if (y === 0 || y === ch - 1 || x === 0 || x === cw - 1) {
              d[idx] = s[idx]; d[idx + 1] = s[idx + 1]; d[idx + 2] = s[idx + 2]; d[idx + 3] = 255;
              continue;
            }
            const up = idx - cw * 4, dn = idx + cw * 4, lf = idx - 4, rt = idx + 4;
            for (let chn = 0; chn < 3; chn++) {
              const v = 5 * s[idx + chn] - s[up + chn] - s[dn + chn] - s[lf + chn] - s[rt + chn];
              // Blend 35% sharpened + 65% original so noise isn't amplified
              d[idx + chn] = Math.max(0, Math.min(255, Math.round(s[idx + chn] * 0.65 + v * 0.35)));
            }
            d[idx + 3] = 255;
          }
        }
        ctx.putImageData(out, 0, 0);
      } catch {
        /* ignore canvas readback errors */
      }

      if (isFile) URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.84));
    };
    img.onerror = (e) => {
      if (isFile) URL.revokeObjectURL(url);
      reject(e);
    };
    img.src = url;
  });
}

/** High-contrast grayscale preprocessing for pump LCDs & odometer displays. */
function preprocessForOcr(dataUrl: string): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      const id = ctx.getImageData(0, 0, c.width, c.height);
      const d = id.data;
      for (let i = 0; i < d.length; i += 4) {
        const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        // gentle contrast stretch around midpoint
        const v = Math.max(0, Math.min(255, (lum - 128) * 1.35 + 128));
        d[i] = d[i + 1] = d[i + 2] = v;
      }
      ctx.putImageData(id, 0, 0);
      resolve(c.toDataURL('image/png'));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

async function runOcrSpace(dataUrl: string): Promise<string | null> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return null;
  const apiKey = GLOBAL_OCR_SPACE_KEY;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const form = new FormData();
    form.append('apikey', apiKey);
    form.append('base64Image', dataUrl);
    form.append('OCREngine', '2');
    form.append('scale', 'true');
    form.append('detectOrientation', 'true');
    form.append('isOverlayRequired', 'false');

    const res = await fetch('https://api.ocr.space/parse/image', {
      method: 'POST',
      body: form,
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as {
      IsErroredOnProcessing?: boolean;
      ErrorMessage?: string | string[];
      ParsedResults?: Array<{ ParsedText?: string }>;
    };
    if (json.IsErroredOnProcessing) {
      const msg = Array.isArray(json.ErrorMessage) ? json.ErrorMessage.join('; ') : json.ErrorMessage;
      throw new Error(msg || 'OCR.space processing error');
    }
    const text = json.ParsedResults?.map(r => r.ParsedText || '').join('\n').trim() || '';
    return text || null;
  } catch (e) {
    logEvent('warn', 'ocr-space', 'OCR.space failed — falling back to Tesseract', e);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function runOcr(
  dataUrl: string,
  onProgress?: (pct: number) => void,
): Promise<string> {
  onProgress?.(20);
  const cloudText = await runOcrSpace(dataUrl);
  if (cloudText) {
    onProgress?.(100);
    return cloudText;
  }
  return runTesseract(dataUrl, onProgress);
}

async function runTesseract(
  dataUrl: string,
  onProgress?: (pct: number) => void,
): Promise<string> {
  const prepped = await preprocessForOcr(dataUrl);
  const worker = await createWorker('eng', undefined, {
    logger: (m) => {
      if (m.status === 'recognizing text' && typeof m.progress === 'number') {
        onProgress?.(Math.round(m.progress * 100));
      }
    },
  });
  try {
    const { data } = await worker.recognize(prepped);
    return data.text || '';
  } finally {
    await worker.terminate();
  }
}

function matchNum(text: string, re: RegExp): number | undefined {
  const m = text.match(re);
  if (!m) return undefined;
  const n = parseFloat(m[1].replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function parsePumpText(rawText: string): PumpOcrResult {
  const text = rawText.replace(/\r/g, '\n');

  let fuel: Fuel | undefined;
  if (/\b(cng|compressed|kg|igl|mgl|gail)\b/i.test(text)) fuel = 'cng';
  else if (/\b(petrol|ms|xp95|power|speed|ltr|litre|liter)\b/i.test(text)) fuel = 'petrol';

  let station: string | undefined;
  for (const [re, name] of STATIONS) {
    if (re.test(text)) { station = name; break; }
  }

  // Strip density values (700..860 kg/m3 or un-dotted 7000..8600) so they never masquerade as Amount
  const noDensity = text.replace(/\b7\d{2}(?:\.\d)?\b|\b8[0-5]\d(?:\.\d)?\b|\b7\d{3}\b|\b8[0-5]\d{2}\b/g, ' ');

  // 1. Prefer a mathematically consistent triplet (qty * price ≈ total) over noisy label regexes
  const nums = Array.from(noDensity.matchAll(/\b(\d{1,5}(?:\.\d{1,3})?)\b/g))
    .map(m => parseFloat(m[1]))
    .filter(n => n > 0 && n < 20000 && n !== 888888);

  let qty: number | undefined;
  let unitPrice: number | undefined;
  let total: number | undefined;

  for (let i = 0; i < nums.length; i++) {
    for (let j = 0; j < nums.length; j++) {
      if (i === j) continue;
      const a = nums[i], b = nums[j];
      if (a < 0.5 || a > 120 || b < 40 || b > 200) continue; // a = qty (0.5..120), b = price (40..200 INR)
      const prod = a * b;
      const hit = nums.find((c, k) => k !== i && k !== j && c >= 50 && Math.abs(c - prod) <= Math.max(2, prod * 0.02));
      if (hit !== undefined) {
        qty = a;
        unitPrice = b;
        total = hit;
        break;
      }
    }
    if (qty != null) break;
  }

  // 2. Label-based fallback when fewer than 3 numbers were OCR'd
  if (qty == null) {
    const q = matchNum(noDensity, /\bgas\s*[:=-]?\s*(\d{1,3}(?:\.\d{1,3})?)\s*kg\b/i)
      ?? matchNum(noDensity, /(?:qty|quantity|vol(?:ume)?|net\s*wt|weight)\s*(?:\([^)]*\))?\s*[:=-]?\s*(\d{1,3}(?:\.\d{1,3})?)/i)
      ?? matchNum(noDensity, /(\d{1,3}\.\d{1,3})\s*(?:kg|kgs|l|ltr|ltrs|litre|litres)\b/i);
    if (q != null && q >= 0.5 && q <= 120) qty = q;
  }

  // Parker CNG LCD prints "PRICE= 903.35RS." for TOTAL amount; real unit price is 40..200
  const parkerTotal = matchNum(noDensity, /\bprice\s*[:=-]?\s*(\d{2,5}(?:\.\d{1,2})?)\s*rs\b/i);

  if (unitPrice == null) {
    const p = matchNum(noDensity, /(?:rate|unit\s*price)\s*(?:\([^)]*\))?\s*[:=-]?\s*(?:rs\.?|inr|₹)?\s*(\d{2,3}(?:\.\d{1,2})?)/i)
      ?? matchNum(noDensity, /\bprice\s*[:=-]?\s*(?:rs\.?|inr|₹)?\s*(\d{2,3}(?:\.\d{1,2})?)/i);
    if (p != null && p >= 40 && p <= 200) unitPrice = p;
  }

  if (total == null) {
    const t = parkerTotal
      ?? matchNum(noDensity, /(?:total|amount|amt|sale|net\s*amt|payable)\s*(?:\([^)]*\))?\s*[:=-]?\s*(?:rs\.?|inr|₹)?\s*(\d{2,5}(?:\.\d{1,2})?)/i)
      ?? matchNum(noDensity, /(?:rs\.?|inr|₹)\s*(\d{2,5}\.\d{2})\b/i);
    if (t != null && t >= 50 && t <= 20000) total = t;
  }

  // Derive missing field if two of three exist
  if (qty && unitPrice && !total) total = +(qty * unitPrice).toFixed(2);
  else if (total && unitPrice && !qty) qty = +(total / unitPrice).toFixed(2);
  else if (total && qty && !unitPrice) unitPrice = +(total / qty).toFixed(2);

  const hits = [qty, unitPrice, total].filter(v => v !== undefined).length;
  const confidence: PumpOcrResult['confidence'] =
    hits >= 2 ? 'high' : hits === 1 ? 'medium' : 'low';

  return { qty, unitPrice, total, fuel, station, confidence, rawText };
}

export function parseOdoText(rawText: string, prevOdo?: number): OdoOcrResult {
  const cleaned = rawText.replace(/,/g, '');
  // Avoid regex lookbehind for older iOS Safari compatibility: ignore decimals like "379.5km"
  const noDecimals = cleaned.replace(/\d+\.\d+/g, ' ');
  const kmMatches = Array.from(noDecimals.matchAll(/\b(\d{4,7})\s*km\b/gi))
    .map(m => parseInt(m[1], 10))
    .filter(n => n >= 100 && n <= 999999);

  const candidates = kmMatches.length > 0
    ? kmMatches
    : Array.from(noDecimals.matchAll(/\b(\d{4,7})\b/g))
        .map(m => parseInt(m[1], 10))
        .filter(n => n >= 100 && n <= 999999);

  let odometer: number | undefined;
  if (prevOdo && prevOdo > 0) {
    // Prefer a reading slightly above prevOdo (typical 50..5000 km since last fill)
    odometer = candidates.find(n => n > prevOdo && n <= prevOdo + 5000)
      ?? candidates.find(n => n >= prevOdo);
  }
  if (odometer == null && candidates.length > 0) {
    // Pick the longest/most plausible odometer integer
    odometer = candidates.sort((a, b) => String(b).length - String(a).length)[0];
  }

  return {
    odometer,
    confidence: odometer != null ? 'high' : 'low',
    rawText,
  };
}

export async function scanPumpImage(
  dataUrl: string,
  onProgress?: (pct: number) => void,
): Promise<PumpOcrResult> {
  const rawText = await runOcr(dataUrl, onProgress);
  return parsePumpText(rawText);
}

export async function scanOdometerImage(
  dataUrl: string,
  prevOdo?: number,
  onProgress?: (pct: number) => void,
): Promise<OdoOcrResult> {
  const rawText = await runOcr(dataUrl, onProgress);
  return parseOdoText(rawText, prevOdo);
}

/**
 * Best-effort estimate of an analog petrol fuel needle (0..100% from E to F)
 * from the right-hand speedometer sub-dial on a dashboard photo.
 */
export function estimateFuelNeedlePct(dataUrl: string): Promise<number | undefined> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      // Sample right-lower sub-dial region (x: 66%..78%, y: 58%..74%)
      const rx = Math.round(c.width * 0.66);
      const ry = Math.round(c.height * 0.58);
      const rw = Math.max(20, Math.round(c.width * 0.12));
      const rh = Math.max(20, Math.round(c.height * 0.16));
      const d = ctx.getImageData(rx, ry, rw, rh).data;
      const cx = rw * 0.5;
      const cy = rh * 0.55;
      const maxR = Math.min(rw, rh) * 0.36;
      const minR = Math.min(rw, rh) * 0.12;

      // Cast radial rays clockwise from E (135° = bottom-left) through 1/2 (225° = top-left) to F (315° = top-right)
      let bestDeg = -1;
      let bestScore = 0;
      for (let deg = 135; deg <= 315; deg += 3) {
        const rad = (deg * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        let score = 0;
        for (let r = minR; r <= maxR; r += 1.5) {
          const x = Math.round(cx + r * cos);
          const y = Math.round(cy + r * sin);
          if (x < 0 || x >= rw || y < 0 || y >= rh) continue;
          const i = (y * rw + x) * 4;
          const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          if (lum > 200) score++;
        }
        if (score > bestScore) {
          bestScore = score;
          bestDeg = deg;
        }
      }
      if (bestDeg < 0 || bestScore < 4) { resolve(undefined); return; }
      const pct = Math.round(Math.max(0, Math.min(100, ((bestDeg - 135) / 180) * 100)));
      resolve(pct);
    };
    img.onerror = () => resolve(undefined);
    img.src = dataUrl;
  });
}
