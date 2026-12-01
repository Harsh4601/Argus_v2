import { Router } from "express";
import { db, nextId, reset, type PayrollRun } from "./store.ts";
import { calcPayLine, sumLines } from "./payroll.ts";
import { authenticate } from "./auth.ts";
import { assistantRoutes, clearConversations } from "./assistant/routes.ts";

export const api = Router();

api.get("/health", (_req, res) => {
  res.json({ ok: true });
});

api.post("/login", (req, res) => {
  const { email, password } = req.body ?? {};
  const user = authenticate(email, password);
  if (user) return res.json({ token: user.token, name: user.name, role: user.role });
  res.status(401).json({ error: "Invalid email or password" });
});

// ---- Employees ---------------------------------------------------------

api.get("/employees", (_req, res) => {
  res.json(db.employees);
});

api.post("/employees", (req, res) => {
  const { name, email, role, hourlyRateCents } = req.body ?? {};
  if (!name || typeof name !== "string") return res.status(400).json({ error: "Name is required" });
  if (!email || !/^[^@\s]+@[^@\s]+$/.test(email)) return res.status(400).json({ error: "A valid email is required" });
  if (!Number.isInteger(hourlyRateCents) || hourlyRateCents <= 0) {
    return res.status(400).json({ error: "Hourly rate must be a positive amount" });
  }
  if (db.employees.some((e) => e.email === email)) return res.status(409).json({ error: "Email already exists" });
  const employee = { id: nextId("emp"), name, email, role: role || "Staff", hourlyRateCents };
  db.employees.push(employee);
  res.status(201).json(employee);
});

// ---- Timesheets --------------------------------------------------------

api.get("/timesheets", (req, res) => {
  const { weekStart } = req.query;
  res.json(weekStart ? db.timesheets.filter((t) => t.weekStart === weekStart) : db.timesheets);
});

api.post("/timesheets", (req, res) => {
  const { employeeId, weekStart, hours } = req.body ?? {};
  if (!db.employees.some((e) => e.id === employeeId)) return res.status(400).json({ error: "Unknown employee" });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart ?? "")) return res.status(400).json({ error: "weekStart must be YYYY-MM-DD" });
  if (typeof hours !== "number" || !Number.isFinite(hours) || hours < 0 || hours > 80) {
    return res.status(400).json({ error: "Hours must be between 0 and 80" });
  }
  const existing = db.timesheets.find((t) => t.employeeId === employeeId && t.weekStart === weekStart);
  if (existing) {
    existing.hours = hours;
    return res.json(existing);
  }
  const ts = { id: nextId("ts"), employeeId, weekStart, hours };
  db.timesheets.push(ts);
  res.status(201).json(ts);
});

// ---- Payroll -----------------------------------------------------------

api.post("/payroll/preview", (req, res) => {
  const { weekStart } = req.body ?? {};
  if (!weekStart) return res.status(400).json({ error: "weekStart is required" });
  const lines = db.timesheets
    .filter((t) => t.weekStart === weekStart)
    .map((t) => {
      const emp = db.employees.find((e) => e.id === t.employeeId)!;
      return calcPayLine(emp.id, emp.hourlyRateCents, t.hours);
    });
  const run: PayrollRun = { id: nextId("run"), weekStart, status: "draft", lines, totals: sumLines(lines) };
  db.runs.push(run);
  res.status(201).json(run);
});

api.get("/payroll/:id", (req, res) => {
  const run = db.runs.find((r) => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Run not found" });
  res.json(run);
});

// Approving a run issues payments. Must be idempotent: a double-submit (double click,
// client retry, network replay) must never pay anyone twice.
api.post("/payroll/:id/approve", (req, res) => {
  const run = db.runs.find((r) => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Run not found" });
  if (run.status === "approved") return res.status(409).json({ error: "Run already approved", run });
  run.status = "approved";
  run.approvedAt = new Date().toISOString();
  for (const line of run.lines) {
    db.payments.push({ id: nextId("pay"), runId: run.id, employeeId: line.employeeId, amountCents: line.netCents });
  }
  res.json(run);
});

api.get("/payments", (_req, res) => {
  res.json(db.payments);
});

// ---- Test support ------------------------------------------------------

api.post("/test/reset", (req, res) => {
  const fixture = req.body?.fixture === "evals" ? "evals" : "default";
  reset(fixture);
  clearConversations();
  res.json({ ok: true, fixture });
});

// ---- Ask PayFlow assistant ---------------------------------------------

api.use(assistantRoutes);
