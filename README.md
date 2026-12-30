# TripFuel PWA — CNG & Petrol trip metre

Installable web app (no app-store install). Data lives on-device in IndexedDB
(via Dexie); nothing leaves the phone. Built to host on Vercel / any static host.

## Stack
- Vite + React + TypeScript
- `vite-plugin-pwa` — installable manifest + offline service worker
- `dexie` / `dexie-react-hooks` — local IndexedDB (vehicles, refuels)
- `tesseract.js` — meter-screenshot OCR (stretch; not yet wired)

## Run / build
```bash
npm install
npm run dev       # local dev
npm run build     # tsc + vite build -> dist/
```

## Deploy (Vercel)
```bash
vercel link
vercel deploy . --prod --yes
```
Note: if the team has **Deployment Protection** on, the URL 302s to login.
Either toggle that off (team setting) or host `dist/` on a public static host.

## Layout
- `src/db.ts`      — Dexie schema (vehicles, refuels)
- `src/fuel.ts`    — full-tank consumption engine, 30-day totals, labels
- `src/views/*`    — Home / LogRefuel / Fuel / Setup
- `SPEC.md` (repo root) is the product contract this PWA implements (Phase 0)

## Next steps
1. Make the live URL public (see above).
2. Wire Tesseract.js to read the pump-meter photo → prefill qty/price (manual first).
3. Add CNG-aware "km since last full fill" when a CNG meter shows kg.
```
