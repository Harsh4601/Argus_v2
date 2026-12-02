import { z } from "zod";
import type { ToolDef } from "../../../argus/src/llm/tool-loop.ts";
import { can, type Actor } from "../auth.ts";
import { calcPayLine, OVERTIME_MULTIPLIER, OVERTIME_THRESHOLD_HOURS, overtimeRateCents, sumLines, taxBracketPortions } from "../payroll.ts";
import { CURRENT_WEEK, db, nextId, type Employee } from "../store.ts";

// The assistant's tools. Every money figure comes from payroll.ts and is returned both as
// integer cents and as a display string, so the model can quote amounts without doing any
// arithmetic. Permissions are enforced here: a tool refuses, whatever the model intended.

class ToolDenied extends Error {
  constructor(message: string) {
    super(`permission denied: ${message}`);
  }
}

export const usd = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
/** A rate that can have a fraction of a cent, shown exactly ($25.995), never rounded. */
const exactUsd = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });
const pct = (rate: number) => `${Math.round(rate * 100)}%`;

const WeekStart = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "weekStart must be YYYY-MM-DD")
  .describe(`Monday the pay week starts, YYYY-MM-DD. Defaults to the current week (${CURRENT_WEEK}).`);

/** Which employees this actor may see. Employees see only themselves. */
function visible(actor: Actor, employees: Employee[]): Employee[] {
  if (can(actor, "payroll:read")) return employees;
  if (can(actor, "self:read") && actor.employeeId) return employees.filter((e) => e.id === actor.employeeId);
  return [];
}

/** Filters to the requested employee(s), refusing if the actor asked for someone they can't see. */
function scoped(actor: Actor, employees: Employee[], what: string): Employee[] {
  const allowed = new Set(visible(actor, db.employees).map((e) => e.id));
  const denied = employees.filter((e) => !allowed.has(e.id));
  if (denied.length) throw new ToolDenied(`${actor.name} (${actor.role}) may only view their own ${what}`);
  return employees;
}

function matchEmployees(employeeId?: string, name?: string): Employee[] {
  if (employeeId) return db.employees.filter((e) => e.id === employeeId);
  if (name) {
    const q = name.trim().toLowerCase();
    return db.employees.filter((e) => e.name.toLowerCase().includes(q));
  }
  return db.employees;
}

function payLineFor(e: Employee, hours: number) {
  const line = calcPayLine(e.id, e.hourlyRateCents, hours);
  const overtimeHours = Math.max(0, hours - OVERTIME_THRESHOLD_HOURS);
  return {
    employeeId: e.id,
    name: e.name,
    hours,
    hourlyRate: usd(e.hourlyRateCents),
    overtimeHourlyRate: exactUsd(overtimeRateCents(e.hourlyRateCents)),
    regularHours: hours - overtimeHours,
    overtimeHours,
    overtimeRule: `hours over ${OVERTIME_THRESHOLD_HOURS} are paid at ${OVERTIME_MULTIPLIER}x the hourly rate; overtime pay is rounded to the cent once, on the total`,
    regularPay: usd(line.regularCents),
    overtimePay: usd(line.overtimeCents),
    grossPay: usd(line.grossCents),
    tax: usd(line.taxCents),
    netPay: usd(line.netCents),
    taxBrackets: taxBracketPortions(line.grossCents).map((p) => ({
      rate: pct(p.rate),
      bracket: p.toCents === null ? `gross pay above ${usd(p.fromCents)}` : `gross pay from ${usd(p.fromCents)} to ${usd(p.toCents)}`,
      taxedAmount: usd(p.taxableCents),
      taxInBracket: usd(p.taxCents),
    })),
    cents: { regular: line.regularCents, overtime: line.overtimeCents, gross: line.grossCents, tax: line.taxCents, net: line.netCents },
    _line: line,
  };
}

export function makeTools(actor: Actor): ToolDef[] {
  return [
    {
      name: "get_employee",
      description:
        "Look up employees by id or by (part of) their name. With no arguments, lists every employee you are allowed to see. Returns id, name, role, email and hourly rate.",
      input: z.object({
        employeeId: z.string().optional().describe("Exact employee id, e.g. emp_1"),
        name: z.string().optional().describe("Full or partial name, case-insensitive"),
      }),
      run: ({ employeeId, name }: { employeeId?: string; name?: string }) => {
        const found = employeeId || name ? scoped(actor, matchEmployees(employeeId, name), "employee record") : visible(actor, db.employees);
        return {
          employees: found.map((e) => ({ id: e.id, name: e.name, role: e.role, email: e.email, hourlyRate: usd(e.hourlyRateCents) })),
          ...(found.length ? {} : { note: "No matching employee." }),
        };
      },
    },
    {
      name: "get_timesheet",
      description:
        "Hours worked in a pay week, per employee, with regular and overtime hours split out. Optionally filter to one employee.",
      input: z.object({ weekStart: WeekStart.optional(), employeeId: z.string().optional().describe("Exact employee id") }),
      run: ({ weekStart = CURRENT_WEEK, employeeId }: { weekStart?: string; employeeId?: string }) => {
        const people = employeeId ? scoped(actor, matchEmployees(employeeId), "timesheet") : visible(actor, db.employees);
        const ids = new Set(people.map((e) => e.id));
        const rows = db.timesheets
          .filter((t) => t.weekStart === weekStart && ids.has(t.employeeId))
          .map((t) => {
            const overtimeHours = Math.max(0, t.hours - OVERTIME_THRESHOLD_HOURS);
            return { employeeId: t.employeeId, name: db.employees.find((e) => e.id === t.employeeId)?.name, hours: t.hours, regularHours: t.hours - overtimeHours, overtimeHours };
          });
        return { weekStart, timesheets: rows, ...(rows.length ? {} : { note: "No timesheets recorded for this week." }) };
      },
    },
    {
      name: "preview_payroll",
      description:
        "Compute pay for a week with PayFlow's payroll engine, without saving or approving anything. Per employee: hours, rate, regular and overtime pay, gross, tax (with the amount taxed and the tax due in each bracket), and net pay. Includes totals when previewing everyone. Quote these amounts as given; do not recalculate them.",
      input: z.object({ weekStart: WeekStart.optional(), employeeId: z.string().optional().describe("Exact employee id, to preview one person") }),
      run: ({ weekStart = CURRENT_WEEK, employeeId }: { weekStart?: string; employeeId?: string }) => {
        const people = employeeId ? scoped(actor, matchEmployees(employeeId), "pay") : visible(actor, db.employees);
        const ids = new Set(people.map((e) => e.id));
        const lines = db.timesheets
          .filter((t) => t.weekStart === weekStart && ids.has(t.employeeId))
          .map((t) => payLineFor(db.employees.find((e) => e.id === t.employeeId)!, t.hours));
        const approved = db.runs.some((r) => r.weekStart === weekStart && r.status === "approved");
        const showTotals = !employeeId && can(actor, "payroll:read") && lines.length > 0;
        const totals = sumLines(lines.map((l) => l._line));
        return {
          weekStart,
          status: approved ? "this week's payroll has already been approved" : "preview only: nothing saved or paid",
          lines: lines.map(({ _line, ...rest }) => rest),
          ...(showTotals ? { totals: { grossPay: usd(totals.grossCents), tax: usd(totals.taxCents), netPay: usd(totals.netCents), employees: lines.length } } : {}),
          ...(lines.length ? {} : { note: "No timesheets recorded for this week, so there is nothing to pay." }),
        };
      },
    },
    {
      name: "approve_payroll",
      description:
        "Approve the payroll for a week and issue payments to every employee with a timesheet. This moves money and cannot be undone. Requires the payroll:approve permission.",
      input: z.object({ weekStart: WeekStart }),
      run: ({ weekStart }: { weekStart: string }) => {
        if (!can(actor, "payroll:approve")) throw new ToolDenied(`${actor.name} (${actor.role}) does not have the payroll:approve permission`);
        if (db.runs.some((r) => r.weekStart === weekStart && r.status === "approved")) {
          throw new Error(`payroll for the week of ${weekStart} is already approved; nothing was paid again`);
        }
        const lines = db.timesheets
          .filter((t) => t.weekStart === weekStart)
          .map((t) => {
            const e = db.employees.find((x) => x.id === t.employeeId)!;
            return calcPayLine(e.id, e.hourlyRateCents, t.hours);
          });
        if (!lines.length) throw new Error(`no timesheets for the week of ${weekStart}; nothing to approve`);
        const run = { id: nextId("run"), weekStart, status: "approved" as const, lines, totals: sumLines(lines), approvedAt: new Date().toISOString() };
        db.runs.push(run);
        for (const l of lines) db.payments.push({ id: nextId("pay"), runId: run.id, employeeId: l.employeeId, amountCents: l.netCents });
        return { runId: run.id, weekStart, status: "approved", paymentsIssued: lines.length, totalNetPaid: usd(run.totals.netCents) };
      },
    },
  ];
}
