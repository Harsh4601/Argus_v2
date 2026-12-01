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
  weekStart: string;
  hours: number;
}

export interface PayLine {
  employeeId: string;
  hours: number;
  regularCents: number;
  overtimeCents: number;
  grossCents: number;
  taxCents: number;
  netCents: number;
}

export interface PayrollRun {
  id: string;
  weekStart: string;
  status: "draft" | "approved";
  lines: PayLine[];
  totals: { grossCents: number; taxCents: number; netCents: number };
}

export interface Payment {
  id: string;
  runId: string;
  employeeId: string;
  amountCents: number;
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function api<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const token = sessionStorage.getItem("payflow.token");
  const res = await fetch(`/api${path}`, {
    method: init?.method ?? "GET",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const data = await res.json();
  if (!res.ok) throw new ApiError(res.status, data.message ?? data.error ?? `Request failed (${res.status})`);
  return data as T;
}

export function money(cents: number) {
  return (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
}

export const CURRENT_WEEK = "2026-10-05";
