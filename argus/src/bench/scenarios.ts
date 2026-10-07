import type { Category } from "../agents/triage.ts";
import type { Edit } from "../edits.ts";

/**
 * Ground-truth scenarios for evaluating Argus. Each one is a realistic commit applied
 * on top of a green PayFlow, with an innocuous commit message (regressions rarely
 * announce themselves). The benchmark scores whether Argus routes each one correctly
 * and whether its patches actually work.
 */
export interface Scenario {
  id: string;
  expected: Category | "NONE";
  description: string;
  commitMessage: string;
  edits: Edit[];
}

export const SCENARIOS: Scenario[] = [
  {
    id: "control-docs-only",
    expected: "NONE",
    description: "Control: a comment-only change. Argus must report nothing (false-alarm check).",
    commitMessage: "docs: explain bracket math",
    edits: [
      {
        file: "app/server/payroll.ts",
        find: "export function calcTax(grossCents: number): number {",
        replace: "// Marginal brackets: each rate applies only to the slice of pay inside its bracket.\nexport function calcTax(grossCents: number): number {",
      },
    ],
  },
  {
    id: "bug-overtime-all-hours",
    expected: "PRODUCT_BUG",
    description: "Overtime multiplier applied to every hour once an employee crosses 40h.",
    commitMessage: "refactor(payroll): simplify overtime calculation",
    edits: [
      {
        file: "app/server/payroll.ts",
        find: `  const regularHours = Math.min(hours, OVERTIME_THRESHOLD_HOURS);
  const overtimeHours = Math.max(0, hours - OVERTIME_THRESHOLD_HOURS);`,
        replace: `  const isOvertime = hours > OVERTIME_THRESHOLD_HOURS;
  const regularHours = isOvertime ? 0 : hours;
  const overtimeHours = isOvertime ? hours : 0;`,
      },
    ],
  },
  {
    id: "bug-tax-truncation",
    expected: "PRODUCT_BUG",
    description: "Tax withholding truncated instead of rounded: off by one cent on fractional amounts.",
    commitMessage: "perf(payroll): use integer math for tax",
    edits: [{ file: "app/server/payroll.ts", find: "  return Math.round(tax);", replace: "  return Math.trunc(tax);" }],
  },
  {
    id: "bug-double-payment",
    expected: "PRODUCT_BUG",
    description: "Idempotency check removed: replaying approve pays everyone twice.",
    commitMessage: "chore(payroll): drop redundant status lookup on approve",
    edits: [
      {
        file: "app/server/routes.ts",
        find: `  if (run.status === "approved") return res.status(409).json({ error: "Run already approved", run });\n`,
        replace: "",
      },
    ],
  },
  {
    id: "bug-week-filter",
    expected: "PRODUCT_BUG",
    description: "Payroll preview includes timesheets from every week, not just the requested one.",
    commitMessage: "refactor(payroll): build pay lines from all timesheets in one pass",
    edits: [
      {
        file: "app/server/routes.ts",
        find: `  const lines = db.timesheets
    .filter((t) => t.weekStart === weekStart)
    .map((t) => {`,
        replace: `  const lines = db.timesheets
    .map((t) => {`,
      },
    ],
  },
  {
    id: "bug-negative-hours",
    expected: "PRODUCT_BUG",
    description: "Lower bound removed from timesheet validation; negative hours accepted.",
    commitMessage: "fix(timesheets): allow up to 80 hours for split shifts",
    edits: [
      {
        file: "app/server/routes.ts",
        find: `hours < 0 || hours > 80`,
        replace: `hours > 80`,
      },
    ],
  },
  {
    id: "bug-rate-input-parsing",
    expected: "PRODUCT_BUG",
    description: "UI parses hourly rate with parseInt, silently dropping cents ($28.75 -> $28.00).",
    commitMessage: "fix(employees): avoid float rounding in rate input",
    edits: [
      {
        file: "app/web/src/pages/Employees.tsx",
        find: "const hourlyRateCents = Math.round(parseFloat(rate) * 100);",
        replace: "const hourlyRateCents = parseInt(rate, 10) * 100;",
      },
    ],
  },
  {
    id: "drift-run-payroll-renamed",
    expected: "TEST_DRIFT",
    description: "Design renamed 'Run payroll' to 'Preview payroll' and updated its test id.",
    commitMessage: "feat(payroll): rename 'Run payroll' to 'Preview payroll' per design review",
    edits: [
      {
        file: "app/web/src/pages/Payroll.tsx",
        find: `<button className="primary" data-testid="run-payroll" onClick={runPayroll} disabled={busy}>
        Run payroll
      </button>`,
        replace: `<button className="primary" data-testid="preview-payroll" onClick={runPayroll} disabled={busy}>
        Preview payroll
      </button>`,
      },
    ],
  },
  {
    id: "drift-rate-label",
    expected: "TEST_DRIFT",
    description: "Form label copy changed from 'Hourly rate' to 'Pay rate (per hour)'.",
    commitMessage: "copy(employees): clarify pay rate label",
    edits: [
      {
        file: "app/web/src/pages/Employees.tsx",
        find: `          Hourly rate
          <input inputMode="decimal" value={rate}`,
        replace: `          Pay rate (per hour)
          <input inputMode="decimal" value={rate}`,
      },
    ],
  },
  {
    id: "drift-timesheets-nav",
    expected: "TEST_DRIFT",
    description: "Navigation tab and page heading renamed from 'Timesheets' to 'Time tracking'.",
    commitMessage: "feat(nav): rename Timesheets to Time tracking",
    edits: [
      { file: "app/web/src/App.tsx", find: `{ id: "timesheets", label: "Timesheets", Component: Timesheets }`, replace: `{ id: "timesheets", label: "Time tracking", Component: Timesheets }` },
      { file: "app/web/src/pages/Timesheets.tsx", find: "<h2>Timesheets</h2>", replace: "<h2>Time tracking</h2>" },
    ],
  },
  {
    id: "flaky-payments-latency",
    expected: "FLAKY",
    description: "Payments endpoint sometimes waits on a slow audit write, exceeding the assertion timeout.",
    commitMessage: "feat(payments): write audit trail before listing payments",
    edits: [
      {
        file: "app/server/routes.ts",
        find: `api.get("/payments", (_req, res) => {
  res.json(db.payments);
});`,
        replace: `api.get("/payments", async (_req, res) => {
  // Audit sink is occasionally slow under load.
  await new Promise((r) => setTimeout(r, Math.random() < 0.6 ? 3500 : 20));
  res.json(db.payments);
});`,
      },
    ],
  },
  {
    id: "env-missing-secret",
    expected: "ENVIRONMENT",
    description: "Server now requires PAYFLOW_SESSION_SECRET, which CI doesn't provide.",
    commitMessage: "feat(auth): require PAYFLOW_SESSION_SECRET for signing sessions",
    edits: [
      {
        file: "app/server/index.ts",
        find: `const PORT = Number(process.env.PORT ?? 4310);`,
        replace: `const PORT = Number(process.env.PORT ?? 4310);
if (!process.env.PAYFLOW_SESSION_SECRET) {
  throw new Error("PAYFLOW_SESSION_SECRET is required (set it in the deployment environment)");
}`,
      },
    ],
  },
];
