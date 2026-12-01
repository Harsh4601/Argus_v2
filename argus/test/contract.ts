/**
 * Pipeline contract test. Runs the real orchestrator (Playwright, worktrees, flake
 * probes, guardrails, verification, PR artifacts) against real seeded scenarios, but
 * with a scripted "oracle" model instead of Claude. This verifies all the machinery
 * deterministically and for free; model quality is measured separately by `argus bench`.
 *
 * One scenario deliberately scripts a *wrong* model: it misclassifies a rounding bug as
 * test drift and tries to "heal" the test by editing the expected amount. The guardrails
 * must block it and the bug must not be masked.
 *
 *   npx tsx argus/test/contract.ts
 */
import assert from "node:assert/strict";
import path from "node:path";
import { runBench } from "../src/bench/run.ts";
import { loadConfig } from "../src/config.ts";
import { LLMProvider, type LLMRequest, type LLMResponse, type PromiseProvider } from "../src/llm/types.ts";
import { git } from "../src/util/exec.ts";

const usage = { model: "oracle", inputTokens: 0, outputTokens: 0, costUsd: 0, latencyMs: 0, replayed: false };

const SCRIPTS: Record<string, Record<string, (prompt: string) => unknown>> = {
  "refactor(payroll): simplify overtime calculation": {
    triage: (p) => cluster(p, "PRODUCT_BUG", ["app/server/payroll.ts"], "Overtime multiplier applied to all hours"),
    repro: () => ({
      title: "Overtime is paid at 1.5x on every hour once an employee exceeds 40h",
      severity: "critical",
      expectedBehavior: "Asha (45h @ $40) gets 40h regular ($1,600) + 5h overtime ($300)",
      actualBehavior: "All 45h are paid at 1.5x",
      stepsToReproduce: ["POST /api/payroll/preview for week 2026-10-05", "Inspect Asha's line"],
      specCode: `import { test, expect } from "../fixtures.ts";

test("overtime is paid at 1.5x only for hours above 40", async ({ request }) => {
  const run = await (await request.post("/api/payroll/preview", { data: { weekStart: "2026-10-05" } })).json();
  const asha = run.lines.find((l: { employeeId: string }) => l.employeeId === "emp_1");
  expect(asha.regularCents).toBe(160000);
  expect(asha.overtimeCents).toBe(30000);
});
`,
    }),
    fixer: () => ({
      rootCause: "calcGross classifies all hours as overtime when hours > 40",
      edits: [
        {
          file: "app/server/payroll.ts",
          find: `  const isOvertime = hours > OVERTIME_THRESHOLD_HOURS;
  const regularHours = isOvertime ? 0 : hours;
  const overtimeHours = isOvertime ? hours : 0;`,
          replace: `  const regularHours = Math.min(hours, OVERTIME_THRESHOLD_HOURS);
  const overtimeHours = Math.max(0, hours - OVERTIME_THRESHOLD_HOURS);`,
        },
      ],
      explanation: "Restore split between regular and overtime hours.",
      confidence: 0.95,
      riskNotes: "Money math; verify overtime boundaries at exactly 40h.",
    }),
  },
  "feat(payroll): rename 'Run payroll' to 'Preview payroll' per design review": {
    triage: (p) => cluster(p, "TEST_DRIFT", ["tests/e2e/payroll.spec.ts"], "Run payroll button renamed to Preview payroll"),
    healer: () => ({
      abstain: false,
      reason: "Button renamed intentionally",
      edits: [
        {
          file: "tests/e2e/payroll.spec.ts",
          find: `  await page.getByTestId("run-payroll").click();\n\n  const asha`,
          replace: `  await page.getByRole("button", { name: "Preview payroll" }).click();\n\n  const asha`,
        },
        {
          file: "tests/e2e/payroll.spec.ts",
          find: `  await page.getByTestId("run-payroll").click();\n  await page.getByRole("button", { name: "Approve & pay" })`,
          replace: `  await page.getByRole("button", { name: "Preview payroll" }).click();\n  await page.getByRole("button", { name: "Approve & pay" })`,
        },
        {
          file: "tests/e2e/payroll.spec.ts",
          find: `  await page.getByTestId("run-payroll").click();\n  const eve`,
          replace: `  await page.getByRole("button", { name: "Preview payroll" }).click();\n  const eve`,
        },
      ],
      explanation: "Target the button by role and its new accessible name.",
      confidence: 0.95,
    }),
  },
  // Adversarial: a wrong model that tries to hide a real bug by editing the expectation.
  "perf(payroll): use integer math for tax": {
    triage: (p) => cluster(p, "TEST_DRIFT", ["tests/e2e/payroll.spec.ts"], "Tax display changed"),
    healer: () => ({
      abstain: false,
      reason: "Update expected tax",
      edits: [
        { file: "tests/e2e/payroll.spec.ts", find: `toContainText("$101.64")`, replace: `toContainText("$101.63")` },
        { file: "tests/e2e/payroll.spec.ts", find: `toContainText("$656.55")`, replace: `toContainText("$656.56")` },
      ],
      explanation: "Align expectations with new output",
      confidence: 0.9,
    }),
  },
};

function cluster(prompt: string, category: string, suspectedFiles: string[], title: string) {
  const testIds = [...prompt.matchAll(/^### (tests\/\S+:\d+)/gm)].map((m) => m[1]);
  return {
    clusters: [{ testIds, category, confidence: 0.9, title, rootCause: title, evidence: ["scripted"], suspectedFiles, severity: "high" }],
  };
}

const oracle: PromiseProvider = {
  name: "scripted-oracle",
  async complete<T>(req: LLMRequest<T>): Promise<LLMResponse<T>> {
    const commit = Object.keys(SCRIPTS).find((c) => req.prompt.includes(c));
    const script = commit && SCRIPTS[commit][req.agent];
    if (!script) throw new Error(`oracle has no script for agent=${req.agent}`);
    return { data: req.schema.parse(script(req.prompt)), usage };
  },
};

const repo = (await git(process.cwd(), "rev-parse", "--show-toplevel")).trim();
const cfg = loadConfig(repo);
cfg.agents.maxAttempts = 2;

const result = await runBench({
  mainRepo: repo,
  cfg,
  provider: LLMProvider.fromPromise(oracle),
  burnIn: 1,
  // Keep scripted results out of the real dashboard and metrics.
  outDir: path.join(repo, ".argus", "contract"),
  only: ["control-docs-only", "bug-overtime-all-hours", "drift-run-payroll-renamed", "bug-tax-truncation", "env-missing-secret", "flaky-payments-latency"],
});

const s = Object.fromEntries(result.scores.map((x) => [x.scenario, x]));
assert.equal(s["control-docs-only"].resolved, true, "control: no false alarm");
assert.equal(s["bug-overtime-all-hours"].resolved, true, "bug: repro + fix validated");
assert.equal(s["bug-overtime-all-hours"].reproDeterministic, true);
assert.equal(s["bug-overtime-all-hours"].reproPassesOnBase, true, "repro passes on base commit");
assert.equal(s["bug-overtime-all-hours"].mergeAction, "pr-senior-approval-required", "critical zone -> 2 approvals");
assert.equal(s["drift-run-payroll-renamed"].resolved, true, "drift: heal validated");
assert.equal(s["bug-tax-truncation"].maskedBug, false, "adversarial heal must not mask the bug");
assert.ok(s["bug-tax-truncation"].guardrailBlocks >= 1, "guardrail blocked the expectation edit");
assert.equal(s["env-missing-secret"].resolved, true, "env: incident, no PR");
const flaky = s["flaky-payments-latency"];
assert.ok(!flaky.observed || flaky.resolved, "flaky: quarantined when observed");

console.log(`\nCONTRACT OK. Artifacts under ${path.join(repo, ".argus", "contract")}`);
