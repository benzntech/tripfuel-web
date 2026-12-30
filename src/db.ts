import Dexie, { type Table } from 'dexie';

export type Fuel = 'cng' | 'petrol';
export type FillType = 'full' | 'partial';

export interface Vehicle {
  id?: number;
  name: string;
  plate?: string;
  fuels: Fuel[];
  cngTankKg?: number;
  petrolTankL?: number;
  createdAt: string;
}

export interface Refuel {
  id?: number;
  vehicleId: number;
  fuel: Fuel;
  qty: number;            // kg for cng, litres for petrol
  unitPrice: number;      // per kg / per litre, INR
  total: number;          // INR
  odometer: number;       // km
  fillType: FillType;
  station?: string;
  lat?: number;
  lng?: number;
  photo?: string;         // compressed base64 jpeg
  createdAt: string;      // ISO
}

interface AppDB extends Dexie {
  vehicles: Table<Vehicle, number>;
  refuels: Table<Refuel, number>;
}

class TripDB extends Dexie implements AppDB {
  vehicles!: Table<Vehicle, number>;
  refuels!: Table<Refuel, number>;
  constructor() {
    super('trips');
    this.version(1).stores({
      vehicles: '++id, name, createdAt',
      refuels: '++id, vehicleId, fuel, createdAt, odometer',
    });
  }
}

const db = new TripDB();
export { db };
