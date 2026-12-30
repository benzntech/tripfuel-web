import { useState } from 'react';
import { db } from '../db';
import type { Fuel } from '../db';

export default function Setup({ onDone }: { onDone: (id: number) => void }) {
  const [name, setName] = useState('');
  const [plate, setPlate] = useState('');
  const [fuels, setFuels] = useState<Fuel[]>(['cng', 'petrol']);

  const save = async () => {
    if (!name.trim()) return;
    const id = await db.vehicles.add({
      name: name.trim(), plate: plate.trim() || undefined,
      fuels, createdAt: new Date().toISOString(),
    }) as number;
    onDone(id);
  };

  const toggle = (f: Fuel) =>
    setFuels(p => p.includes(f) ? p.filter(x => x !== f) : [...p, f]);

  return (
    <div className="screen setup">
      <h1>Set up your vehicle</h1>
      <p className="sub">Your data stays on this device. Nothing leaves it.</p>
      <label>Vehicle name
        <input value={name} onChange={e => setName(e.target.value)} placeholder="Civic CNG" autoFocus />
      </label>
      <label>Plate (optional)
        <input value={plate} onChange={e => setPlate(e.target.value)} placeholder="TN 55 AB 1234" />
      </label>
      <div>
        <span className="lbl">Fuels</span>
        {(['cng', 'petrol'] as Fuel[]).map(f => (
          <label key={f} className="chip">
            <input type="checkbox" checked={fuels.includes(f)} onChange={() => toggle(f)} />
            {f === 'cng' ? 'CNG' : 'Petrol'}
          </label>
        ))}
      </div>
      <button className="cta" disabled={!name.trim() || fuels.length === 0} onClick={save}>
        Add vehicle
      </button>
    </div>
  );
}
