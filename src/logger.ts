import { db } from './db';

export type LogLevel = 'info' | 'warn' | 'error';

export interface LogEntry {
  t: string;
  level: LogLevel;
  area: string;
  msg: string;
  detail?: string;
}

const KEY = 'tripfuel_logs';
const MAX_LOGS = 150;

export function getLogs(): LogEntry[] {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as LogEntry[]) : [];
  } catch {
    return [];
  }
}

export function clearLogs(): void {
  try {
    localStorage.removeItem(KEY);
  } catch { /* ignore */ }
}

export function logEvent(level: LogLevel, area: string, msg: string, detail?: unknown): void {
  try {
    const entry: LogEntry = {
      t: new Date().toISOString(),
      level,
      area,
      msg,
      detail: detail instanceof Error
        ? `${detail.name}: ${detail.message}`
        : detail != null
          ? String(detail).slice(0, 300)
          : undefined,
    };
    const next = [...getLogs(), entry].slice(-MAX_LOGS);
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch { /* ignore storage quota */ }
}

let installed = false;
export function installGlobalErrorLogger(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  window.addEventListener('error', (e) => {
    logEvent('error', 'window', e.message || 'Uncaught error', e.error ?? `${e.filename}:${e.lineno}`);
  });
  window.addEventListener('unhandledrejection', (e) => {
    logEvent('error', 'promise', 'Unhandled rejection', e.reason);
  });
}

export async function buildDiagnosticReport(): Promise<string> {
  const logs = getLogs();
  let dbStats: Record<string, unknown> = {};
  try {
    const [vehicles, refuels, trips, reminders] = await Promise.all([
      db.vehicles.count(),
      db.refuels.count(),
      db.trips.count(),
      db.reminders.count(),
    ]);
    dbStats = { open: db.isOpen(), vehicles, refuels, trips, reminders };
  } catch (e) {
    dbStats = { error: e instanceof Error ? e.message : String(e) };
  }

  let storage: Record<string, unknown> = {};
  try {
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      storage = {
        usedMB: est.usage != null ? +(est.usage / 1048576).toFixed(2) : null,
        quotaMB: est.quota != null ? +(est.quota / 1048576).toFixed(1) : null,
      };
    }
  } catch { /* ignore */ }

  return JSON.stringify({
    app: 'TripFuel PWA',
    generatedAt: new Date().toISOString(),
    url: typeof location !== 'undefined' ? location.href : '',
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
    online: typeof navigator !== 'undefined' ? navigator.onLine : null,
    db: dbStats,
    storage,
    logs,
  }, null, 2);
}
