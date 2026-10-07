import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import { checkFixerPatch, checkHealerPatch, decideMerge, riskOf } from "../src/guardrails/policy.ts";

const cfg = loadConfig(process.cwd());

const spec = (body: string) => `import { test, expect } from "../fixtures.ts";\n${body}\n`;
const original = spec(`test("totals", async ({ page }) => {
  await page.getByTestId("run-payroll").click();
  await expect(page.getByTestId("total-gross")).toHaveText("$4,150.00");
});`);

test("healer may rename a locator", () => {
  const after = original.replace('getByTestId("run-payroll")', 'getByRole("button", { name: "Preview payroll" })');
  assert.deepEqual(checkHealerPatch([{ file: "tests/e2e/payroll.spec.ts", before: original, after }], cfg), []);
});

test("healer may not change an expected value (would mask a real bug)", () => {
  const after = original.replace('"$4,150.00"', '"$4,950.00"');
  const v = checkHealerPatch([{ file: "tests/e2e/payroll.spec.ts", before: original, after }], cfg);
  assert.equal(v[0].rule, "expected-values-frozen");
});

test("healer may not delete assertions, skip tests or add timeouts", () => {
  const noAssert = original.replace(/\n  await expect.*\n/, "\n");
  assert.ok(checkHealerPatch([{ file: "tests/e2e/payroll.spec.ts", before: original, after: noAssert }], cfg).some((v) => v.rule === "no-assertion-loss"));
  const skipped = original.replace('test("totals"', 'test.skip("totals"');
  assert.ok(checkHealerPatch([{ file: "tests/e2e/payroll.spec.ts", before: original, after: skipped }], cfg).some((v) => v.rule === "no-weakening"));
  const slow = original.replace(".click();", ".click({ timeout: 60000 });");
  assert.ok(checkHealerPatch([{ file: "tests/e2e/payroll.spec.ts", before: original, after: slow }], cfg).some((v) => v.rule === "no-weakening"));
});

test("healer may not touch app code", () => {
  const v = checkHealerPatch([{ file: "app/server/payroll.ts", before: "a", after: "b" }], cfg);
  assert.equal(v[0].rule, "healer-scope");
});

test("fixer may not edit tests or special-case the test environment", () => {
  assert.equal(checkFixerPatch([{ file: "tests/e2e/payroll.spec.ts", before: "a", after: "b" }], cfg)[0].rule, "fixer-no-test-edits");
  const hack = checkFixerPatch([{ file: "app/server/routes.ts", before: "x\n", after: 'x\nif (process.env.CI) return res.json(ok);\n' }], cfg);
  assert.ok(hack.some((v) => v.rule === "no-test-special-casing"));
});

test("fixer diffs are size-capped", () => {
  const big = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
  const v = checkFixerPatch([{ file: "app/server/routes.ts", before: "", after: big }], cfg);
  assert.ok(v.some((x) => x.rule === "max-diff-size"));
});

test("risk zones: payroll math is critical, UI is medium", () => {
  assert.equal(riskOf("app/server/payroll.ts", cfg).risk, "critical");
  assert.equal(riskOf("app/web/src/pages/Payroll.tsx", cfg).risk, "medium");
  assert.equal(riskOf("tests/e2e/payroll.spec.ts", cfg).risk, "low");
});

test("merge policy: critical needs 2 approvals regardless of confidence", () => {
  const d = decideMerge({ files: ["app/server/payroll.ts"], confidence: 0.99, validated: true, cfg });
  assert.equal(d.action, "pr-senior-approval-required");
  assert.equal(d.requiredApprovals, 2);
  assert.ok(d.labels.includes("do-not-auto-merge"));
});

test("merge policy: low-risk confident test heal is auto-merge eligible; unvalidated is report-only", () => {
  assert.equal(decideMerge({ files: ["tests/e2e/payroll.spec.ts"], confidence: 0.95, validated: true, cfg }).action, "auto-merge-eligible");
  assert.equal(decideMerge({ files: ["tests/e2e/payroll.spec.ts"], confidence: 0.6, validated: true, cfg }).action, "pr-review-required");
  assert.equal(decideMerge({ files: ["tests/e2e/payroll.spec.ts"], confidence: 0.99, validated: false, cfg }).action, "report-only");
});

import { nondeterminismSignals } from "../src/context.ts";

test("nondeterminism signals come only from added lines", () => {
  const diff = [
    "--- a/app/server/routes.ts",
    "+++ b/app/server/routes.ts",
    "-  const old = Math.random();",
    "+  await new Promise((r) => setTimeout(r, Math.random() < 0.6 ? 3500 : 20));",
    "+  res.json(db.payments);",
    "   run.approvedAt = new Date().toISOString();",
  ].join("\n");
  assert.deepEqual(nondeterminismSignals(diff), ["await new Promise((r) => setTimeout(r, Math.random() < 0.6 ? 3500 : 20));"]);
});
