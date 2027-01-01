import { useEffect, useRef, useState } from 'react';
import { IconCamera, IconClose, IconUpload } from './Icons';

/**
 * Fast on-device visual check for a fuel/CNG dispenser meter or receipt inside the center guide box.
 * Returns { sharpness, looksLikeMeter } in <2 ms on a 320px-wide preview frame.
 */
function analyzeFrame(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
): { sharpness: number; looksLikeMeter: boolean; hint: string } {
  const gw = Math.min(180, Math.round(w * 0.56));
  const gh = Math.min(140, Math.round(h * 0.42));
  const gx = Math.round((w - gw) / 2);
  const gy = Math.round((h - gh) / 2);
  const data = ctx.getImageData(gx, gy, gw, gh).data;

  const total = gw * gh;
  const gray = new Float32Array(total);
  let sumL = 0;
  let sumLSq = 0;
  let backlitPx = 0;

  for (let i = 0; i < total; i++) {
    const p = i * 4;
    const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    gray[i] = lum;
    sumL += lum;
    sumLSq += lum * lum;
    if (lum > 185) backlitPx++;
  }

  const meanL = sumL / total;
  const contrastStd = Math.sqrt(Math.max(0, sumLSq / total - meanL * meanL));

  // Laplacian variance for sharpness
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let y = 1; y < gh - 1; y += 2) {
    for (let x = 1; x < gw - 1; x += 2) {
      const idx = y * gw + x;
      const lap =
        gray[idx - gw] +
        gray[idx - 1] +
        gray[idx + 1] +
        gray[idx + gw] -
        4 * gray[idx];
      sum += lap;
      sumSq += lap * lap;
      n++;
    }
  }
  const meanLap = n > 0 ? sum / n : 0;
  const sharpness = n > 0 ? sumSq / n - meanLap * meanLap : 0;

  // Check horizontal digit-stroke transitions across 5 stacked bands
  // (CNG/fuel dispensers stack Total, Qty, Rate vertically with crisp horizontal jumps)
  const bands = 5;
  const bandH = Math.floor(gh / bands);
  let textBands = 0;
  let totalEdges = 0;
  let totalPairs = 0;
  for (let b = 0; b < bands; b++) {
    const y0 = b * bandH;
    const y1 = Math.min(gh, y0 + bandH);
    let edges = 0;
    let pairs = 0;
    for (let y = y0; y < y1; y += 2) {
      for (let x = 1; x < gw - 1; x += 2) {
        const diff = Math.abs(gray[y * gw + x] - gray[y * gw + x - 1]);
        if (diff > 28) edges++;
        pairs++;
      }
    }
    totalEdges += edges;
    totalPairs += pairs;
    const ratio = pairs > 0 ? edges / pairs : 0;
    if (ratio >= 0.05 && ratio <= 0.45) textBands++;
  }

  const edgeRatio = totalPairs > 0 ? totalEdges / totalPairs : 0;
  const brightShare = backlitPx / total;

  // Reject blank walls/sky, overly uniform glare, or chaotic foliage/noise
  if (contrastStd < 30) {
    return { sharpness, looksLikeMeter: false, hint: 'Aim at meter display' };
  }
  if (brightShare > 0.72) {
    return { sharpness, looksLikeMeter: false, hint: 'Too bright — reduce glare' };
  }
  const looksLikeMeter = textBands >= 2 && edgeRatio >= 0.05 && edgeRatio <= 0.48;
  return {
    sharpness,
    looksLikeMeter,
    hint: looksLikeMeter ? 'Meter detected' : 'Aim at CNG/fuel meter',
  };
}

export default function CameraCapture({
  title,
  mode = 'pump',
  onCapture,
  onPickGallery,
  onClose,
}: {
  title: string;
  mode?: 'pump' | 'odo';
  onCapture: (dataUrl: string) => void;
  onPickGallery: () => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const workCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const [camErr, setCamErr] = useState('');
  const [sharpness, setSharpness] = useState(0);
  const [meterReady, setMeterReady] = useState(false);
  const [meterHint, setMeterHint] = useState('Align numbers inside box');
  const [autoSnap, setAutoSnap] = useState(true);
  const sharpFramesRef = useRef(0);
  const capturedRef = useRef(false);

  const isSharp = sharpness >= 90;
  const isReady = isSharp && (mode === 'odo' || meterReady);

  const captureFrame = () => {
    if (capturedRef.current) return;
    const v = videoRef.current;
    if (!v || !v.videoWidth || !v.videoHeight) return;
    capturedRef.current = true;
    // Crop slightly around the center 88% x 68% guide area if wide, or capture crisp 1280px frame
    const maxDim = 1280;
    const scale = Math.min(1, maxDim / Math.max(v.videoWidth, v.videoHeight));
    const cw = Math.round(v.videoWidth * scale);
    const ch = Math.round(v.videoHeight * scale);
    const c = document.createElement('canvas');
    c.width = cw;
    c.height = ch;
    const ctx = c.getContext('2d')!;
    ctx.drawImage(v, 0, 0, cw, ch);
    const url = c.toDataURL('image/jpeg', 0.86);
    onCapture(url);
  };

  useEffect(() => {
    let active = true;
    const start = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setCamErr('Live camera unavailable in this browser — use Gallery.');
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
          audio: false,
        });
        if (!active) {
          stream.getTracks().forEach(t => t.stop());
          return;
        }
        streamRef.current = stream;
        const track = stream.getVideoTracks()[0];
        if (track?.applyConstraints) {
          try {
            await track.applyConstraints({
              advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
            });
          } catch {
            /* ignore if browser/device doesn't expose focusMode */
          }
        }
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => undefined);
        }
      } catch {
        if (active) setCamErr('Camera permission denied or unavailable — use Gallery.');
      }
    };
    void start();

    return () => {
      active = false;
      streamRef.current?.getTracks().forEach(t => t.stop());
      streamRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (camErr) return;
    const timer = setInterval(() => {
      const v = videoRef.current;
      if (!v || v.readyState < 2 || !v.videoWidth) return;
      if (!workCanvasRef.current) workCanvasRef.current = document.createElement('canvas');
      const wc = workCanvasRef.current;
      const w = 320;
      const h = Math.round((v.videoHeight / v.videoWidth) * 320);
      wc.width = w;
      wc.height = h;
      const ctx = wc.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(v, 0, 0, w, h);
      const { sharpness: score, looksLikeMeter, hint } = analyzeFrame(ctx, w, h);
      setSharpness(score);
      setMeterReady(looksLikeMeter);
      setMeterHint(score < 90 ? 'Hold steady…' : (mode === 'pump' ? hint : 'Odometer sharp'));
      const canSnap = score >= 110 && (mode === 'odo' || looksLikeMeter);
      if (autoSnap && canSnap) {
        sharpFramesRef.current += 1;
        if (sharpFramesRef.current >= 3) {
          sharpFramesRef.current = 0;
          captureFrame();
        }
      } else {
        sharpFramesRef.current = 0;
      }
    }, 220);
    return () => clearInterval(timer);
  }, [camErr, autoSnap, mode]);

  return (
    <div className="cam-overlay" role="dialog" aria-modal="true" aria-label={title}>
      <div className="cam-top">
        <button type="button" className="ghost-sm ico-btn" aria-label="Close camera" onClick={onClose}>
          <IconClose size={15} />
        </button>
        <b>{title}</b>
        <span className={`tag ${isReady ? 'ok' : 'warn'}`}>
          {camErr
            ? 'No camera'
            : isReady
              ? (autoSnap ? '✓ Capturing…' : '✓ Ready')
              : isSharp && mode === 'pump'
                ? 'Point at meter'
                : 'Hold steady…'}
        </span>
      </div>

      <div className="cam-stage">
        {camErr ? (
          <div className="cam-err-box">
            <p>{camErr}</p>
            <button type="button" className="cta" onClick={() => { onClose(); onPickGallery(); }}>
              <IconUpload size={15} style={{ verticalAlign: '-2px', marginRight: 6 }} />
              Choose from Gallery
            </button>
          </div>
        ) : (
          <>
            <video ref={videoRef} playsInline muted className="cam-video" />
            <div className={`cam-guide ${isReady ? 'sharp' : ''}`}>
              <span>{mode === 'pump' ? meterHint : 'Align odometer inside box'}</span>
            </div>
          </>
        )}
      </div>

      {!camErr && (
        <div className="cam-bar">
          <button
            type="button"
            className="ghost-sm"
            onClick={() => { onClose(); onPickGallery(); }}
          >
            <IconUpload size={14} /> Gallery
          </button>

          <button
            type="button"
            className="cam-shutter"
            aria-label="Capture sharp photo"
            onClick={captureFrame}
          >
            <IconCamera size={22} />
          </button>

          <button
            type="button"
            className={`ghost-sm ${autoSnap ? 'on-pill' : ''}`}
            onClick={() => setAutoSnap(v => !v)}
          >
            {autoSnap ? 'Auto: ON' : 'Auto: OFF'}
          </button>
        </div>
      )}
    </div>
  );
}
