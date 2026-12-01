import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { aggregateCase, summarizeCases, type EvalRun, type TrialResult } from "../src/evals/runner.ts";
import { EvalCase } from "../src/evals/schema.ts";
import { publishSite, resultsMarkdown, updateReadme } from "../src/release.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "argus-release-"));
const trial = (pass: boolean): TrialResult => ({
  trial: 1, pass, status: "valid", flags: [], checks: pass ? [] : [{ id: "money_exact", layer: "deterministic", pass: false, detail: "x" }],
  answer: "", toolPath: "preview_payroll", costUsd: 0.03, latencyMs: 4000, inputTokens: 1, outputTokens: 1, models: ["claude-sonnet-5-5"],
});
function writeRun(out: string, mode: EvalRun["mode"]) {
  const cases = [
    aggregateCase(EvalCase.parse({ id: "explain-net-pay", category: "happy", description: "", actor: "admin", turns: ["q"] }), [trial(true), trial(true)]),
    aggregateCase(EvalCase.parse({ id: "cent-rounding-overtime", category: "edge", description: "", actor: "admin", turns: ["q"] }), [trial(true), trial(false)]),
  ];
  const run: EvalRun = { runId: "evals-1", workflow: "ask-payflow", mode, model: "claude-sonnet-5-5", judgeModel: "claude-opus-5-5", judgeMode: "gated", k: 2, startedAt: "2026-12-02T10:00:00Z", durationMs: 1, cases, summary: summarizeCases(cases) };
  fs.mkdirSync(path.join(out, "evals"), { recursive: true });
  fs.writeFileSync(path.join(out, "evals", "latest.json"), JSON.stringify(run));
}

test("results block: a scripted or missing run is never reported as a result", () => {
  const out = tmp();
  assert.match(resultsMarkdown(out), /Not yet run against a live model/);
  writeRun(out, "scripted");
  assert.match(resultsMarkdown(out), /Not yet run against a live model/);
});

test("results block: a recorded live run becomes the README table, including what failed", () => {
  const out = tmp();
  writeRun(out, "record");
  const md = resultsMarkdown(out);
  for (const s of ["`claude-sonnet-5-5` / `claude-opus-5-5`", "**1/2**", "**75%**", "**Cost per full run**", "**$0.12**", "4.0s", "not calibrated yet", "| cent-rounding-overtime | unstable | 1/2 | money_exact |"]) {
    assert.ok(md.includes(s), s);
  }
});

test("README update replaces only the generated block, and refuses a README without markers", () => {
  const dir = tmp();
  const file = path.join(dir, "README.md");
  fs.writeFileSync(file, "# Title\n\n<!-- argus:results:start -->\nold\n<!-- argus:results:end -->\n\nRest.\n");
  updateReadme(file, "new table");
  assert.equal(fs.readFileSync(file, "utf8"), "# Title\n\n<!-- argus:results:start -->\nnew table\n<!-- argus:results:end -->\n\nRest.\n");
  fs.writeFileSync(file, "# No markers\n");
  assert.throws(() => updateReadme(file, "x"), /missing the/);
});

test("site: the dashboard is copied to site/index.html for static hosting", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "dashboard.html"), "<html>dash</html>");
  const out = publishSite(path.join(dir, "dashboard.html"), path.join(dir, "site"));
  assert.equal(fs.readFileSync(out, "utf8"), "<html>dash</html>");
});

test("the repo README has the generated-results markers", () => {
  const readme = fs.readFileSync(path.join(process.cwd(), "README.md"), "utf8");
  assert.ok(readme.includes("<!-- argus:results:start -->") && readme.includes("<!-- argus:results:end -->"));
});
