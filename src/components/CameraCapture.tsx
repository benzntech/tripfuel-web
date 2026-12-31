import { useEffect, useRef, useState } from 'react';
import { IconCamera, IconClose, IconUpload } from './Icons';

/** Compute center-region Laplacian variance as a fast sharpness score. */
function measureSharpness(ctx: CanvasRenderingContext2D, w: number, h: number): number {
  const gw = Math.min(180, Math.round(w * 0.5));
  const gh = Math.min(120, Math.round(h * 0.35));
  const gx = Math.round((w - gw) / 2);
  const gy = Math.round((h - gh) / 2);
  const data = ctx.getImageData(gx, gy, gw, gh).data;

  const gray = new Float32Array(gw * gh);
  for (let i = 0; i < gw * gh; i++) {
    const p = i * 4;
    gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }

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
  if (n === 0) return 0;
  const mean = sum / n;
  return sumSq / n - mean * mean;
}

export default function CameraCapture({
  title,
  onCapture,
  onPickGallery,
  onClose,
}: {
  title: string;
  onCapture: (dataUrl: string) => void;
  onPickGallery: () => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const workCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const [camErr, setCamErr] = useState('');
  const [sharpness, setSharpness] = useState(0);
  const [autoSnap, setAutoSnap] = useState(false);
  const sharpFramesRef = useRef(0);

  const isSharp = sharpness >= 90;

  const captureFrame = () => {
    const v = videoRef.current;
    if (!v || !v.videoWidth || !v.videoHeight) return;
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
      const score = measureSharpness(ctx, w, h);
      setSharpness(score);
      if (autoSnap && score >= 110) {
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
  }, [camErr, autoSnap]);

  return (
    <div className="cam-overlay" role="dialog" aria-modal="true" aria-label={title}>
      <div className="cam-top">
        <button type="button" className="ghost-sm ico-btn" aria-label="Close camera" onClick={onClose}>
          <IconClose size={15} />
        </button>
        <b>{title}</b>
        <span className={`tag ${isSharp ? 'ok' : 'warn'}`}>
          {camErr ? 'No camera' : isSharp ? '✓ Sharp' : 'Hold steady…'}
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
            <div className={`cam-guide ${isSharp ? 'sharp' : ''}`}>
              <span>Align numbers inside box</span>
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
