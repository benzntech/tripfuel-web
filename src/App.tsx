import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from './db';
import type { Vehicle } from './db';
import Home from './views/Home';
import LogRefuel from './views/LogRefuel';
import Live from './views/Live';
import Car from './views/Car';
import Setup from './views/Setup';
import { IconActivity, IconClose, IconFuel, IconGauge, IconHome } from './components/Icons';
import { ObdProvider, useObd } from './obdContext';

type Tab = 'home' | 'log' | 'obd' | 'car';

export default function App() {
  return (
    <ObdProvider>
      <Shell />
    </ObdProvider>
  );
}

function Shell() {
  const { rec, source, alerts, dismissedIds, dismissAlert } = useObd();
  const visibleAlerts = alerts.filter(a => !dismissedIds.includes(a.id));
  const vehicles = useLiveQuery(() => db.vehicles.orderBy('name').toArray(), []) ?? [];
  const [tab, setTab] = useState<Tab>('home');
  const [vehicleId, setVehicleId] = useState<number>(0);
  const [presetStation, setPresetStation] = useState<string>('');

  if (vehicles.length === 0) return <Setup onDone={id => setVehicleId(id)} />;

  const active = vehicleId && vehicles.some(v => v.id === vehicleId) ? vehicleId : vehicles[0].id!;

  const goLog = (station?: string) => {
    setPresetStation(station ?? '');
    setTab('log');
  };

  const nav: { key: Tab; label: string; icon: React.ReactNode }[] = [
    { key: 'home', label: 'Home', icon: <IconHome size={19} /> },
    { key: 'log', label: 'Log', icon: <IconFuel size={19} /> },
    { key: 'obd', label: rec ? 'OBD ●' : source ? 'OBD ○' : 'OBD', icon: <IconActivity size={19} /> },
    { key: 'car', label: 'Car', icon: <IconGauge size={19} /> },
  ];

  return (
    <div className="app">
      {vehicles.length > 1 && (
        <select value={active} onChange={e => setVehicleId(Number(e.target.value))} className="vsel">
          {vehicles.map((v: Vehicle) => <option key={v.id} value={v.id}>{v.name}</option>)}
        </select>
      )}
      <main>
        {visibleAlerts.length > 0 && (
          <div className={`alert-banner ${visibleAlerts[0].severity}`} role="alert">
            <div className="ab-body" onClick={() => setTab('obd')}>
              <b>{visibleAlerts[0].title}</b>
              <span>{visibleAlerts[0].detail}</span>
            </div>
            <button
              type="button"
              className="ghost-sm ico-btn"
              aria-label="Dismiss alert"
              onClick={() => dismissAlert(visibleAlerts[0].id)}
            >
              <IconClose size={14} />
            </button>
          </div>
        )}
        {tab === 'home' && <Home vehicleId={active} goLog={goLog} />}
        {tab === 'log' && (
          <LogRefuel
            vehicleId={active}
            initialStation={presetStation}
            onCancel={() => setTab('home')}
            onSaved={() => { setPresetStation(''); setTab('home'); }}
          />
        )}
        {tab === 'obd' && <Live vehicleId={active} />}
        {tab === 'car' && <Car vehicleId={active} />}
      </main>
      {tab !== 'log' && (
        <nav aria-label="Primary">
          {nav.map(t => (
            <button key={t.key} className={tab === t.key ? 'on' : ''} onClick={() => setTab(t.key)}>
              {t.icon}
              <span>{t.label}</span>
            </button>
          ))}
        </nav>
      )}
    </div>
  );
}
