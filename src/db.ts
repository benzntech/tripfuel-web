import Dexie, { type Table } from 'dexie';

export type Fuel = 'cng' | 'petrol';
export type FillType = 'full' | 'partial';
export type PaymentMethod = 'UPI' | 'Credit Card' | 'Debit Card' | 'Online Payment' | 'Cash';

export interface Vehicle {
  id?: number;
  name: string;
  plate?: string;
  fuels: Fuel[];
  cngTankKg?: number;
  petrolTankL?: number;
  make?: string;
  modelYear?: string;
  engine?: string;
  vin?: string;
  emissions?: string;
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
  photo?: string;         // compressed base64 jpeg (pump meter / receipt)
  odoPhoto?: string;      // compressed base64 jpeg (odometer / auto meter)
  petrolLevelPct?: number;// 0..100 analog petrol needle position
  paymentMethod?: PaymentMethod;
  cityPct?: number;       // 0..100
  passengers?: number;    // 1..5
  createdAt: string;      // ISO
}

export interface FuelSwitchEvent {
  at: string;          // ISO timestamp
  from: Fuel;
  to: Fuel;
  odometer: number;    // km
  coolant: number;     // °C
}

export interface Trip {
  id?: number;
  vehicleId: number;
  startOdo: number;
  endOdo: number;
  durationSec: number;
  startedAt: string;
  faults: number;      // fault codes seen during the trip
  peakRpm?: number;
  avgVoltage?: number;
  latStart?: number;
  lngStart?: number;
  latEnd?: number;
  lngEnd?: number;
  gpsKm?: number;      // haversine distance from start to end GPS
  distanceKm?: number; // integrated from OBD speed or odometer delta
  fuelUnits?: number;  // L or kg estimated/burned
  costInr?: number;
  mileage?: number;    // km/L or km/kg
  topSpeed?: number;
  movingSec?: number;
  stillSec?: number;
  speedBuckets?: [number, number, number, number, number]; // stopped, 1-20, 20-40, 40-60, 60+
  cngKm?: number;
  petrolKm?: number;
  cngKg?: number;
  petrolL?: number;
  switches?: FuelSwitchEvent[];
  source?: 'jio';    // imported from a Jio trip report
}

export interface Reminder {
  id?: number;
  vehicleId: number;
  title: string;
  dueOdo?: number;
  dueDate?: string;    // YYYY-MM-DD
  done?: boolean;
  createdAt: string;
}

interface AppDB extends Dexie {
  vehicles: Table<Vehicle, number>;
  refuels: Table<Refuel, number>;
  trips: Table<Trip, number>;
  reminders: Table<Reminder, number>;
}

class TripDB extends Dexie implements AppDB {
  vehicles!: Table<Vehicle, number>;
  refuels!: Table<Refuel, number>;
  trips!: Table<Trip, number>;
  reminders!: Table<Reminder, number>;
  constructor() {
    super('trips');
    this.version(1).stores({
      vehicles: '++id, name, createdAt',
      refuels: '++id, vehicleId, fuel, createdAt, odometer',
      trips: '++id, vehicleId, startedAt',
    });
    this.version(2).stores({
      vehicles: '++id, name, createdAt',
      refuels: '++id, vehicleId, fuel, createdAt, odometer',
      trips: '++id, vehicleId, startedAt',
      reminders: '++id, vehicleId, dueDate, dueOdo',
    });
  }
}

const db = new TripDB();
export { db };
