import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { clutterCheck, clutterViolations, fallowRecord, judgeFallow, parseAudit } from "../src/fallow.ts";
import { buildDashboard } from "../src/metrics/dashboard.ts";
import { git } from "../src/util/exec.ts";
import { Workspace } from "../src/workspace.ts";

const repo = process.cwd();
const cfg = loadConfig(repo);

// A trimmed fallow audit envelope, in the shape fallow 3.51 emits.
const audit = (over: Record<string, unknown> = {}) => ({
  kind: "audit",
  verdict: "fail",
  changed_files_count: 4,
  base_ref: "origin/main",
  elapsed_ms: 120,
  attribution: { dead_code_introduced: 3, dead_code_inherited: 2, duplication_introduced: 1, duplication_inherited: 0, complexity_introduced: 1, complexity_inherited: 9 },
  dead_code: {
    unused_files: [{ path: "app/server/payslip.ts", introduced: true }],
    unused_exports: [
      { path: "app/server/store.ts", export_name: "payrollDebugDump", line: 80, introduced: true },
      { path: "app/server/store.ts", export_name: "OLD", line: 3, introduced: false },
    ],
    unused_dependencies: [{ package_name: "left-pad", path: "package.json", line: 30, introduced: true }],
    summary: { total: 3 },
  },
  duplication: { clone_groups: [{ introduced: true, line_count: 10, fingerprint: "dup:1", instances: [{ file: "app/server/store.ts", start_line: 90 }, { file: "app/server/routes.ts", start_line: 12 }] }] },
  complexity: { findings: [{ path: "app/server/routes.ts", name: "handler", line: 5, cyclomatic: 30, cognitive: 40, introduced: true }] },
  ...over,
});

test("parse: findings carry category, location and introduced; complexity is not clutter", () => {
  const a = parseAudit(audit());
  assert.deepEqual(a.introduced, { deadCode: 3, duplication: 1, complexity: 1 });
  assert.equal(a.findings.filter((f) => f.introduced).length, 6);
  // Clutter touches payslip.ts, store.ts, package.json and routes.ts (the clone): 4 of 4 changed files dirty.
  assert.equal(a.cleanFilesPct, 0);
  const v = clutterViolations(a);
  assert.deepEqual([...new Set(v.map((x) => x.rule))], ["fallow:unused-files", "fallow:unused-exports", "fallow:unused-dependencies", "fallow:duplication"]);
  assert.ok(v.every((x) => !x.rule.includes("complexity")), "complexity is reported, never a patch violation");
  assert.match(v.find((x) => x.rule === "fallow:unused-exports")!.detail, /payrollDebugDump/);
  assert.ok(!v.some((x) => x.detail.includes("OLD")), "inherited findings are not the patch's fault");
});

test("clean-change score: share of changed files that add no clutter, judged against the threshold", () => {
  const one = parseAudit(audit({ changed_files_count: 20, duplication: { clone_groups: [] }, dead_code: { unused_files: [{ path: "a.ts", introduced: true }] } }));
  assert.equal(one.cleanFilesPct, 95);
  assert.equal(judgeFallow(one, { ...cfg.fallow, minCleanFilesPct: 90, maxIntroducedComplexity: 3 }).ok, true);
  const strict = judgeFallow(one, { ...cfg.fallow, minCleanFilesPct: 100, maxIntroducedComplexity: 3 });
  assert.match(strict.reasons[0], /clean-change score 95% is below 100%/);
  const complex = judgeFallow(parseAudit(audit({ changed_files_count: 20, dead_code: {}, duplication: {}, attribution: { complexity_introduced: 5 } })), cfg.fallow);
  assert.match(complex.reasons[0], /5 new high-complexity function\(s\)/);
  assert.equal(parseAudit(audit({ changed_files_count: 0, dead_code: {}, duplication: {}, complexity: {} })).cleanFilesPct, 100);
});

test("clutter check fails closed: if fallow can't run, the patch is not waved through", async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "argus-nofallow-"));
  const v = await clutterCheck(empty, cfg);
  assert.equal(v[0].rule, "fallow:error");
  assert.deepEqual(await clutterCheck(empty, { ...cfg, fallow: { ...cfg.fallow, rejectPatchesWithClutter: false } }), []);
});

test("dashboard shows the clean-change score with the right pass/fail, and what the change introduced", () => {
  for (const [changed, expected] of [[40, "✅ pass"], [4, "❌ fail"]] as const) {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "argus-fallow-dash-"));
    const a = parseAudit(audit({ changed_files_count: changed, duplication: { clone_groups: [] }, dead_code: { unused_files: [{ path: "app/server/payslip.ts", introduced: true }] } }));
    fs.mkdirSync(path.join(out, "fallow"));
    fs.writeFileSync(path.join(out, "fallow", "latest.json"), JSON.stringify(fallowRecord(a, judgeFallow(a, cfg.fallow), cfg.fallow)));
    const html = fs.readFileSync(buildDashboard(out), "utf8");
    assert.ok(html.includes(`${expected} · threshold 90%`), `${changed} files -> ${expected}`);
    assert.ok(html.includes("app/server/payslip.ts"));
  }
});

// ---- the real thing: fallow on an Argus worktree --------------------------------

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-fallow-ws-"));
const ws = await Workspace.create({ repo, dir: path.join(dir, "ws"), ref: "HEAD" });
// The worktree is at HEAD; commit the current fallow config so it matches what CI sees.
fs.copyFileSync(path.join(repo, ".fallowrc.json"), path.join(ws.root, ".fallowrc.json"));
await git(ws.root, "add", ".fallowrc.json");
await git(ws.root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "fallow config", "--allow-empty");
after(() => ws.dispose());

test("real fallow on a worktree: an agent patch that adds an unused file, export and dependency is rejected", async () => {
  const applied = ws.apply([
    { file: "app/server/payslip.ts", find: "", replace: "export function formatPayslip(cents: number) {\n  return `$${(cents / 100).toFixed(2)}`;\n}\n" },
    { file: "app/server/payroll.ts", find: "export function sumLines(", replace: "export function payrollDebugDump(lines: PayLine[]) {\n  return JSON.stringify(lines);\n}\n\nexport function sumLines(" },
    { file: "package.json", find: '"zod":', replace: '"left-pad": "^1.3.0",\n    "zod":' },
  ]);
  assert.ok(applied.ok, applied.errors?.join("; "));
  const rules = (await clutterCheck(ws.root, cfg)).map((v) => `${v.rule} ${v.file}`).sort();
  assert.deepEqual(rules, ["fallow:unused-dependencies package.json", "fallow:unused-exports app/server/payroll.ts", "fallow:unused-files app/server/payslip.ts"]);
  await ws.reset();
});

test("real fallow on a worktree: a clean fix passes", async () => {
  const applied = ws.apply([{ file: "app/server/payroll.ts", find: "  return Math.round(tax);", replace: "  // Round half away from zero to whole cents.\n  return Math.round(tax);" }]);
  assert.ok(applied.ok);
  assert.deepEqual(await clutterCheck(ws.root, cfg), []);
  await ws.reset();
});
