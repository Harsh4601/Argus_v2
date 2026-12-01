import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { benchGate, loadBaseline, type BenchBaseline } from "../src/bench/gate.ts";
import { aggregate, scoreScenario, type BenchResult, type ScenarioScore } from "../src/bench/run.ts";
import type { Scenario } from "../src/bench/scenarios.ts";
import { loadConfig } from "../src/config.ts";
import { missingCredentials } from "../src/llm/index.ts";
import { EventLog } from "../src/metrics/events.ts";
import type { RunReport } from "../src/orchestrator.ts";

const repo = process.cwd();
const BASELINE: BenchBaseline = {
  basedOn: "test",
  triageAccuracyPct: 100,
  resolvedPct: 100,
  falseBugReports: 0,
  maskedBugs: 0,
  tolerancePct: 10,
};

function score(over: Partial<ScenarioScore> = {}): ScenarioScore {
  return {
    scenario: "s",
    expected: "PRODUCT_BUG",
    predicted: ["PRODUCT_BUG"],
    observed: true,
    triageCorrect: true,
    resolved: true,
    maskedBug: false,
    incidentalClusters: 0,
    incidentalBugReports: 0,
    reproDeterministic: true,
    reproPassesOnBase: true,
    guardrailBlocks: 0,
    agentAttempts: 1,
    mergeAction: null,
    costUsd: 0,
    llmCalls: 0,
    durationMs: 0,
    aborted: null,
    notes: "",
    ...over,
  };
}

function bench(scores: ScenarioScore[]): BenchResult {
  return { benchId: "b", startedAt: "", provider: "test", model: "test", burnIn: 1, scores, aggregate: aggregate(scores) };
}

const twelve = (n: number, over: Partial<ScenarioScore>) =>
  Array.from({ length: 12 }, (_, i) => score({ scenario: `s${i}`, ...(i < n ? over : {}) }));

test("bench gate: every scenario aborted (e.g. no API key) fails, even though the run finished", () => {
  const aborted = score({ aborted: "Triage failed: Could not resolve authentication method", triageCorrect: false, resolved: false, predicted: [] });
  const g = benchGate(bench([aborted, { ...aborted, scenario: "t" }]), null);
  assert.equal(g.ok, false);
  assert.match(g.failures[0], /2\/2 scenario\(s\) aborted/);
});

test("bench gate: a single aborted scenario fails even when the others are perfect", () => {
  const g = benchGate(bench(twelve(1, { aborted: "LLM budget of $3.00 exhausted" })), BASELINE);
  assert.equal(g.ok, false);
  assert.ok(g.failures.some((f) => f.includes("budget")));
});

test("bench gate: no scenarios, or none observed, fails", () => {
  assert.equal(benchGate(bench([]), null).ok, false);
  assert.equal(benchGate(bench([score({ observed: false })]), null).ok, false);
});

test("bench gate: one miss in 12 is within tolerance, two is a regression", () => {
  const miss = { triageCorrect: false, resolved: false, predicted: ["TEST_DRIFT" as const] };
  assert.equal(benchGate(bench(twelve(1, miss)), BASELINE).ok, true);
  const g = benchGate(bench(twelve(2, miss)), BASELINE);
  assert.equal(g.ok, false);
  assert.ok(g.failures.some((f) => f.startsWith("triage accuracy 83.3%")));
});

test("bench gate: any new masked bug or false bug report is a regression, regardless of accuracy", () => {
  assert.equal(benchGate(bench(twelve(1, { maskedBug: true })), BASELINE).ok, false);
  assert.equal(benchGate(bench(twelve(1, { incidentalBugReports: 1 })), BASELINE).ok, false);
});

test("bench gate: without a baseline only aborts are checked", () => {
  const miss = { triageCorrect: false, resolved: false };
  assert.equal(benchGate(bench(twelve(6, miss)), null).ok, true);
});

test("bench scoring carries the run's abort reason into the score", () => {
  const scenario: Scenario = { id: "x", expected: "PRODUCT_BUG", description: "", commitMessage: "", edits: [], affects: ["t1"] };
  const report: RunReport = {
    runId: "r", repo, baseRef: null, startedAt: "", durationMs: 0, tests: 1, failedTests: 1,
    outcomes: [], testTitles: { "a.spec.ts:1": "t1" }, failedTestIds: ["a.spec.ts:1"],
    llm: { provider: "anthropic", calls: 0, costUsd: 0 }, aborted: "Triage failed: no key",
  };
  const s = scoreScenario(scenario, report, new EventLog("r", null));
  assert.equal(s.aborted, "Triage failed: no key");
  assert.equal(benchGate(bench([s]), null).ok, false);
});

test("repo baseline parses, and the recorded runs gate as expected (v2 regressed, v3 passes)", () => {
  const baseline = loadBaseline(path.join(repo, "docs/benchmarks/baseline.json"));
  assert.ok(baseline);
  const load = (f: string) => JSON.parse(fs.readFileSync(path.join(repo, "docs/benchmarks", f), "utf8")) as BenchResult;
  assert.equal(benchGate(load("v3-sonnet-5-5.json"), baseline).ok, true);
  assert.equal(benchGate(load("v2-sonnet-5-5.json"), baseline).ok, false);
});

test("missing API key is caught before a live run starts; offline modes don't need one", () => {
  const cfg = loadConfig(repo);
  cfg.llm.provider = "anthropic";
  assert.match(missingCredentials(cfg, {}) ?? "", /ANTHROPIC_API_KEY is not set/);
  assert.equal(missingCredentials(cfg, { ANTHROPIC_API_KEY: "k" }), null);
  assert.equal(missingCredentials(cfg, { ARGUS_CASSETTE: "replay" }), null);
  assert.equal(missingCredentials({ ...cfg, llm: { ...cfg.llm, provider: "replay" } }, {}), null);
  assert.equal(missingCredentials({ ...cfg, llm: { ...cfg.llm, provider: "claude-cli" } }, {}), null);
});
