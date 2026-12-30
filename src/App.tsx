import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from './db';
import type { Vehicle } from './db';
import Home from './views/Home';
import LogRefuel from './views/LogRefuel';
import Fuel from './views/Fuel';
import Live from './views/Live';
import Setup from './views/Setup';

type Tab = 'home' | 'log' | 'fuel' | 'live';

export default function App() {
  const vehicles = useLiveQuery(() => db.vehicles.orderBy('name').toArray(), []) ?? [];
  const [tab, setTab] = useState<Tab>('home');
  const [vehicleId, setVehicleId] = useState<number>(0);

  if (vehicles.length === 0) return <Setup onDone={id => setVehicleId(id)} />;

  const active = vehicleId && vehicles.some(v => v.id === vehicleId) ? vehicleId : vehicles[0].id!;

  const nav: { key: Tab; label: string }[] = [
    { key: 'home', label: 'Home' },
    { key: 'log', label: 'Log refuel' },
    { key: 'fuel', label: 'Fuel' },
    { key: 'live', label: 'Live' },
  ];

  return (
    <div className="app">
      {vehicles.length > 1 && (
        <select value={active} onChange={e => setVehicleId(Number(e.target.value))} className="vsel">
          {vehicles.map((v: Vehicle) => <option key={v.id} value={v.id}>{v.name}</option>)}
        </select>
      )}
      <main>
        {tab === 'home' && <Home vehicleId={active} goLog={() => setTab('log')} />}
        {tab === 'log' && <LogRefuel vehicleId={active} onSaved={() => setTab('home')} />}
        {tab === 'fuel' && <Fuel vehicleId={active} />}
        {tab === 'live' && <Live vehicleId={active} />}
      </main>
      <nav>
        {nav.map(t => (
          <button key={t.key} className={tab === t.key ? 'on' : ''} onClick={() => setTab(t.key)}>
            {t.label}
          </button>
        ))}
      </nav>
    </div>
  );
}
