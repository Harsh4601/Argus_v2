// In-memory data store with a deterministic seed. `reset()` is exposed over
// POST /api/test/reset so every E2E test starts from the same state.
import type { PayLine } from "./payroll.ts";

export interface Employee {
  id: string;
  name: string;
  email: string;
  role: string;
  hourlyRateCents: number;
}

export interface Timesheet {
  id: string;
  employeeId: string;
  weekStart: string; // ISO date (Monday)
  hours: number;
}

export interface PayrollRun {
  id: string;
  weekStart: string;
  status: "draft" | "approved";
  lines: PayLine[];
  totals: { grossCents: number; taxCents: number; netCents: number };
  approvedAt?: string;
}

export interface Payment {
  id: string;
  runId: string;
  employeeId: string;
  amountCents: number;
}

export interface Db {
  employees: Employee[];
  timesheets: Timesheet[];
  runs: PayrollRun[];
  payments: Payment[];
  seq: number;
}

export const CURRENT_WEEK = "2026-10-05";
export const PREVIOUS_WEEK = "2026-09-28";

function seed(): Db {
  return {
    employees: [
      { id: "emp_1", name: "Asha Rao", email: "asha@payflow.test", role: "Engineer", hourlyRateCents: 4000 },
      { id: "emp_2", name: "Ben Carter", email: "ben@payflow.test", role: "Support", hourlyRateCents: 2500 },
      { id: "emp_3", name: "Chen Wei", email: "chen@payflow.test", role: "Operations", hourlyRateCents: 3250 },
    ],
    timesheets: [
      { id: "ts_1", employeeId: "emp_1", weekStart: CURRENT_WEEK, hours: 45 },
      { id: "ts_2", employeeId: "emp_2", weekStart: CURRENT_WEEK, hours: 38 },
      { id: "ts_3", employeeId: "emp_3", weekStart: CURRENT_WEEK, hours: 40 },
      { id: "ts_4", employeeId: "emp_1", weekStart: PREVIOUS_WEEK, hours: 40 },
    ],
    runs: [],
    payments: [],
    seq: 100,
  };
}

export let db: Db = seed();

export function reset() {
  db = seed();
}

export function nextId(prefix: string) {
  db.seq += 1;
  return `${prefix}_${db.seq}`;
}
