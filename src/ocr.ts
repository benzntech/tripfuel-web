import { createWorker } from 'tesseract.js';
import type { Fuel } from './db';
import { logEvent } from './logger';

const GLOBAL_OCR_SPACE_KEY = (import.meta.env.VITE_OCRSPACE_KEY as string | undefined)?.trim() || 'helloworld';
const GLOBAL_XAI_API_KEY = (import.meta.env.VITE_XAI_API_KEY as string | undefined)?.trim() || '';
const GLOBAL_XAI_MODEL = (import.meta.env.VITE_XAI_VISION_MODEL as string | undefined)?.trim() || 'grok-2-vision-latest';
const GLOBAL_ZAI_API_KEY = (import.meta.env.VITE_ZAI_API_KEY as string | undefined)?.trim() || '';
const GLOBAL_ZAI_MODEL = (import.meta.env.VITE_ZAI_VISION_MODEL as string | undefined)?.trim() || 'glm-4.6v-flash';

function getOcrSpaceKey(): string {
  try {
    const saved = localStorage.getItem('tripfuel_ocr_key')?.trim();
    if (saved) return saved;
  } catch { /* ignore storage errors */ }
  return GLOBAL_OCR_SPACE_KEY;
}

function getGrokConfig(): { apiKey: string; model: string } | null {
  let apiKey = GLOBAL_XAI_API_KEY;
  let model = GLOBAL_XAI_MODEL;
  try {
    const savedKey = localStorage.getItem('tripfuel_grok_key')?.trim();
    const savedModel = localStorage.getItem('tripfuel_grok_model')?.trim();
    if (savedKey) apiKey = savedKey;
    if (savedModel) model = savedModel;
  } catch { /* ignore storage errors */ }
  return apiKey ? { apiKey, model } : null;
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const clean = text.replace(/```json|```/gi, '').trim();
  const start = clean.indexOf('{');
  const end = clean.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(clean.slice(start, end + 1));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function runVisionChat(
  endpoint: string,
  apiKey: string,
  model: string,
  area: string,
  dataUrl: string,
  prompt: string,
): Promise<string | null> {
  if (!apiKey || (typeof navigator !== 'undefined' && !navigator.onLine)) return null;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: dataUrl } },
            ],
          },
        ],
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 160)}` : ''}`);
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content?.trim() || '';
    return content || null;
  } catch (e) {
    logEvent('warn', area, `${area} failed — falling back`, e);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function runBestVision(dataUrl: string, prompt: string): Promise<{ tag: string; content: string } | null> {
  const grok = getGrokConfig();
  if (grok) {
    const content = await runVisionChat('https://api.x.ai/v1/chat/completions', grok.apiKey, grok.model, 'grok-vision', dataUrl, prompt);
    if (content) return { tag: 'grok', content };
  }
  if (GLOBAL_ZAI_API_KEY) {
    const content = await runVisionChat('https://api.z.ai/api/paas/v4/chat/completions', GLOBAL_ZAI_API_KEY, GLOBAL_ZAI_MODEL, 'zai-vision', dataUrl, prompt);
    if (content) return { tag: 'zai', content };
  }
  return null;
}

function toPosNum(v: unknown, min: number, max: number): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? parseFloat(v.replace(/,/g, '')) : NaN;
  return Number.isFinite(n) && n >= min && n <= max ? n : undefined;
}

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
  petrolLevelPct?: number;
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

function drawAndSharpen(
  source: CanvasImageSource,
  width: number,
  height: number,
  maxDim: number,
  rotationDeg: number,
): string {
  const scale = Math.min(1, maxDim / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const rot = ((rotationDeg % 360) + 360) % 360;
  const swap = rot === 90 || rot === 270;
  const c = document.createElement('canvas');
  c.width = swap ? h : w;
  c.height = swap ? w : h;
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate((rot * Math.PI) / 180);
  ctx.drawImage(source, -w / 2, -h / 2, w, h);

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

  return c.toDataURL('image/jpeg', 0.84);
}

function loadImgElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Image element failed to decode file'));
    img.src = url;
  });
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('FileReader failed to read photo'));
    reader.readAsDataURL(file);
  });
}

/** Downscale, sharpen, and optionally rotate an image File/DataURL to a compact JPEG data URL. */
export async function prepareImageDataUrl(
  src: File | string,
  maxDim = 1280,
  rotationDeg = 0,
): Promise<string> {
  if (typeof src === 'string') {
    const img = await loadImgElement(src);
    return drawAndSharpen(img, img.naturalWidth || img.width, img.naturalHeight || img.height, maxDim, rotationDeg);
  }

  // Try object URL -> Image first (fastest path)
  const objUrl = URL.createObjectURL(src);
  try {
    const img = await loadImgElement(objUrl);
    return drawAndSharpen(img, img.naturalWidth || img.width, img.naturalHeight || img.height, maxDim, rotationDeg);
  } catch {
    // Fallback 1: createImageBitmap (handles some Android Chrome photo picker files better)
    if (typeof createImageBitmap === 'function') {
      try {
        const bmp = await createImageBitmap(src);
        try {
          return drawAndSharpen(bmp, bmp.width, bmp.height, maxDim, rotationDeg);
        } finally {
          bmp.close?.();
        }
      } catch {
        /* continue to FileReader fallback */
      }
    }
    // Fallback 2: FileReader -> data URL -> Image
    try {
      const rawUrl = await readAsDataUrl(src);
      const img = await loadImgElement(rawUrl);
      return drawAndSharpen(img, img.naturalWidth || img.width, img.naturalHeight || img.height, maxDim, rotationDeg);
    } catch {
      const kind = src.type || 'unknown type';
      throw new Error(`Unsupported or unreadable image (${kind}, ${Math.round(src.size / 1024)} KB)`);
    }
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

/** High-contrast grayscale preprocessing for pump LCDs & odometer displays. */
function preprocessForOcr(dataUrl: string, invert = false): Promise<string> {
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
      const hist = new Uint32Array(256);
      const lums = new Uint8Array(d.length / 4);
      for (let i = 0, p = 0; i < d.length; i += 4, p++) {
        const lum = Math.max(0, Math.min(255, Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2])));
        lums[p] = lum;
        hist[lum]++;
      }
      // Percentile stretch (2%..98%) handles dark dispenser frames + bright LEDs better than fixed midpoint
      const totalPx = lums.length;
      let acc = 0, lo = 0, hi = 255;
      for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= totalPx * 0.02) { lo = i; break; } }
      acc = 0;
      for (let i = 255; i >= 0; i--) { acc += hist[i]; if (acc >= totalPx * 0.02) { hi = i; break; } }
      const span = Math.max(20, hi - lo);
      for (let i = 0, p = 0; i < d.length; i += 4, p++) {
        let v = Math.max(0, Math.min(255, Math.round(((lums[p] - lo) * 255) / span)));
        if (invert) v = 255 - v; // backlit LED digits (bright on dark) -> dark text on white for Tesseract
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
  const apiKey = getOcrSpaceKey();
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
    const raw = json.ParsedResults?.map(r => r.ParsedText || '').join('\n').trim() || '';
    // Strip OCR.space demo-key warning banner; if only the banner came back, fall back to Tesseract
    const cleaned = raw.replace(/\[Note:[^\]]*helloworld[^\]]*\]/gi, '').trim();
    if (!cleaned && raw) {
      throw new Error('OCR.space demo key limit reached (add free key in Car settings)');
    }
    return cleaned || null;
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
    // PSM 11 (sparse text) handles scattered LCD boxes & labels on CNG/fuel dispensers better than block mode
    await worker.setParameters({ tessedit_pageseg_mode: '11' as any });
    const { data } = await worker.recognize(prepped);
    const t1 = data.text || '';
    // If pass 1 finds no decimal/multi-digit readings, retry inverted for backlit LED digits (white on dark)
    if (!/\d{2,}/.test(t1)) {
      const inv = await preprocessForOcr(dataUrl, true);
      const { data: d2 } = await worker.recognize(inv);
      const t2 = d2.text || '';
      return `${t1}\n${t2}`.trim();
    }
    return t1;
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

  // Strip explicit density readings & dispenser arm numbers (e.g. "ARM B 62")
  const noDensity = text
    .replace(/\bdensity\s*[:=-]?\s*\d{3,4}(?:\.\d{1,2})?/gi, ' ')
    .replace(/\b(?:7\d{2}|8[0-5]\d)(?:\.\d{1,2})?\s*kg\s*\/\s*m[³3]?/gi, ' ')
    .replace(/\barm\s+[a-z0-9]+\s+\d{1,3}\b/gi, ' ');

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
  // Handle both "LABEL 12.34" and "12.34 LABEL" (Parker/Tatsuno dispensers place digits ABOVE labels),
  // plus common OCR misreads: QTY -> OTY, ₹ -> 7 or 2.
  if (qty == null) {
    const q = matchNum(noDensity, /\bgas\s*[:=-]?\s*(\d{1,3}(?:\.\d{1,3})?)\s*kg\b/i)
      ?? matchNum(noDensity, /(?:qty|oty|quantity|vol(?:ume)?|net\s*wt|weight)\s*(?:\([^)]*\))?\s*[:=-]?\s*(\d{1,3}(?:\.\d{1,3})?)/i)
      ?? matchNum(noDensity, /\b(\d{1,3}(?:\.\d{1,3})?)\s*(?:qty|oty|quantity)\b/i)
      ?? matchNum(noDensity, /(\d{1,3}\.\d{1,3})\s*(?:kg|kgs|l|ltr|ltrs|litre|litres)\b/i);
    if (q != null && q >= 0.5 && q <= 120) qty = q;
  }

  // Parker CNG LCD prints "PRICE= 903.35RS." for TOTAL amount; real unit price is 40..200
  const parkerTotal = matchNum(noDensity, /\bprice\s*[:=-]?\s*(\d{2,5}(?:\.\d{1,2})?)\s*rs\b/i);

  if (unitPrice == null) {
    const p = matchNum(noDensity, /(?:rate|unit\s*price)\s*(?:\([^)]*\))?\s*[:=-]?\s*(?:rs\.?|inr|₹)?\s*(\d{2,4}(?:\.\d{1,2})?)/i)
      ?? matchNum(noDensity, /\b(\d{2,4}(?:\.\d{1,2})?)\s*(?:rate|unit\s*price)\b/i)
      ?? matchNum(noDensity, /\b(\d{2,3}\.\d{2})\s*\(?\s*(?:rs\.?|inr|₹|7|2)\s*\/\s*(?:kg|l|ltr)/i)
      ?? matchNum(noDensity, /\bprice\s*[:=-]?\s*(?:rs\.?|inr|₹)?\s*(\d{2,3}(?:\.\d{1,2})?)/i);
    if (p != null && p >= 40 && p <= 200) unitPrice = p;
    else if (p != null && Number.isInteger(p) && p >= 400 && p <= 2000) unitPrice = +(p / 10).toFixed(2);
    else if (p != null && Number.isInteger(p) && p >= 4000 && p <= 20000) unitPrice = +(p / 100).toFixed(2);
  }

  if (total == null) {
    const rawTotal = parkerTotal
      ?? matchNum(noDensity, /(?:total|amount|amt|sale|net\s*amt|payable)\s*(?:\([^)]*\))?\s*[:=-]?\s*(?:rs\.?|inr|₹)?\s*(\d{2,6}(?:\.\d{1,2})?)/i)
      ?? matchNum(noDensity, /\b(\d{2,6}\.\d{1,2}|\d{3,6})\s*(?:total|amount|amt|sale)\b/i)
      ?? matchNum(noDensity, /(?:rs\.?|inr|₹)\s*(\d{2,5}\.\d{2})\b/i);
    if (rawTotal != null && rawTotal >= 50 && rawTotal <= 20000) {
      total = rawTotal;
    } else if (rawTotal != null && Number.isInteger(rawTotal) && rawTotal >= 10000 && rawTotal <= 999999) {
      // Bright 7-segment LEDs often drop the decimal point (e.g. "683.34" -> "68334")
      const scaled = +(rawTotal / 100).toFixed(2);
      if (scaled >= 50 && scaled <= 10000) total = scaled;
    }
  }

  // Sanity-check qty for CNG (passenger car cylinders hold <= 25 kg)
  if (fuel === 'cng' && qty != null && qty > 25) qty = undefined;

  // Derive missing field if two of three exist, validating realistic INR/unit price (40..200)
  if (qty && unitPrice && !total) {
    total = +(qty * unitPrice).toFixed(2);
  } else if (total && unitPrice && !qty) {
    const derivedQty = +(total / unitPrice).toFixed(2);
    if (derivedQty >= 0.3 && (fuel !== 'cng' || derivedQty <= 25)) qty = derivedQty;
  } else if (total && qty && !unitPrice) {
    const derivedPrice = +(total / qty).toFixed(2);
    if (derivedPrice >= 40 && derivedPrice <= 200) unitPrice = derivedPrice;
    else qty = undefined; // Reject bogus qty that implies impossible price like ₹1.12/kg
  }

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
  if (getGrokConfig() || GLOBAL_ZAI_API_KEY) {
    onProgress?.(35);
    const prompt = [
      'Read this Indian fuel dispenser (CNG or petrol, e.g. Parker, Tatsuno, Tokheim, Gilbarco) or printed fuel receipt.',
      'Return ONLY a compact JSON object with these keys (use null if unreadable):',
      '{"fuel":"cng"|"petrol"|null,"total":number|null,"unitPrice":number|null,"qty":number|null,"station":string|null}',
      'Rules: total is INR amount paid (usually 50-20000); unitPrice is INR per kg or litre (usually 40-200); qty is kg or litres (usually 0.5-120); ignore density (700-860), QR stickers, and brand names like Parker/Paytm.',
    ].join(' ');
    const hit = await runBestVision(dataUrl, prompt);
    if (hit) {
      onProgress?.(100);
      const obj = extractJsonObject(hit.content);
      if (obj) {
        const fuelRaw = typeof obj.fuel === 'string' ? obj.fuel.toLowerCase() : '';
        const fuel: Fuel | undefined = fuelRaw === 'cng' || fuelRaw === 'petrol' ? fuelRaw : undefined;
        let total = toPosNum(obj.total, 50, 20000);
        let unitPrice = toPosNum(obj.unitPrice, 40, 200);
        let qty = toPosNum(obj.qty, 0.5, 120);
        const station = typeof obj.station === 'string' && obj.station.trim() ? obj.station.trim() : undefined;

        if (qty && unitPrice && !total) total = +(qty * unitPrice).toFixed(2);
        else if (total && unitPrice && !qty) qty = +(total / unitPrice).toFixed(2);
        else if (total && qty && !unitPrice) unitPrice = +(total / qty).toFixed(2);

        const hits = [qty, unitPrice, total].filter(v => v !== undefined).length;
        return {
          qty,
          unitPrice,
          total,
          fuel,
          station,
          confidence: hits >= 2 ? 'high' : hits === 1 ? 'medium' : 'low',
          rawText: `[${hit.tag}] ${hit.content}`,
        };
      }
      return parsePumpText(`[${hit.tag}] ${hit.content}`);
    }
  }
  const rawText = await runOcr(dataUrl, onProgress);
  return parsePumpText(rawText);
}

export async function scanOdometerImage(
  dataUrl: string,
  prevOdo?: number,
  onProgress?: (pct: number) => void,
): Promise<OdoOcrResult> {
  if (getGrokConfig() || GLOBAL_ZAI_API_KEY) {
    onProgress?.(35);
    const prompt = [
      'Read the total vehicle odometer reading (integer km, NOT trip meter A/B with decimals) from this dashboard photo.',
      'If an analog petrol fuel gauge needle is visible, also estimate its level from 0 (E/empty) to 100 (F/full).',
      'Return ONLY JSON: {"odometer":number|null,"petrolLevelPct":number|null}',
    ].join(' ');
    const hit = await runBestVision(dataUrl, prompt);
    if (hit) {
      onProgress?.(100);
      const obj = extractJsonObject(hit.content);
      if (obj) {
        const odometer = toPosNum(obj.odometer, 100, 999999);
        const petrolLevelPct = toPosNum(obj.petrolLevelPct, 0, 100);
        return {
          odometer: odometer != null ? Math.round(odometer) : undefined,
          petrolLevelPct: petrolLevelPct != null ? Math.round(petrolLevelPct) : undefined,
          confidence: odometer != null ? 'high' : 'low',
          rawText: `[${hit.tag}] ${hit.content}`,
        };
      }
      return parseOdoText(`[${hit.tag}] ${hit.content}`, prevOdo);
    }
  }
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
