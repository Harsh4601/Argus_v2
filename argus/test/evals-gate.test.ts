import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Layer } from "effect";
import { baselineFrom, evalGate, loadEvalBaseline, type EvalBaseline } from "../src/evals/gate.ts";
import { aggregateCase, summarizeCases, type EvalRun, type TrialResult } from "../src/evals/runner.ts";
import { EvalCase, loadSuite } from "../src/evals/schema.ts";
import { MeteredLLM } from "../src/llm/index.ts";
import { LLMProvider, type LLMRequest } from "../src/llm/types.ts";
import { buildDashboard } from "../src/metrics/dashboard.ts";
import { EventLog } from "../src/metrics/events.ts";
import { cassetteLayer, replayLayer } from "../src/llm/cassette.ts";

const trial = (pass: boolean, over: Partial<TrialResult> = {}): TrialResult => ({
  trial: 1, pass, status: "valid", flags: [], checks: pass ? [] : [{ id: "money_exact", layer: "deterministic", pass: false, detail: "x" }],
  answer: "a", toolPath: "preview_payroll", costUsd: 0.02, latencyMs: 2000, inputTokens: 100, outputTokens: 20, models: ["claude-sonnet-5-5"], ...over,
});
const kase = (id: string) => EvalCase.parse({ id, category: "happy", description: `${id} description`, actor: "admin", turns: ["q"] });

/** An eval run with the given per-case outcomes (true = pass, false = fail, "missing" = not recorded). */
function runOf(outcomes: Record<string, (boolean | "missing" | "error")[]>, mode: EvalRun["mode"] = "live", over: Partial<TrialResult> = {}): EvalRun {
  const cases = Object.entries(outcomes).map(([id, ts]) =>
    aggregateCase(kase(id), ts.map((t) => (t === "missing" ? trial(false, { status: "not_recorded", ...over }) : t === "error" ? trial(false, { status: "error", error: "RateLimited: 429", ...over }) : trial(t, over)))),
  );
  return { runId: "r", workflow: "ask-payflow", mode, model: "claude-sonnet-5-5", judgeModel: null, judgeMode: "off", k: 5, startedAt: "", durationMs: 0, cases, summary: summarizeCases(cases) };
}
const B = (cases: Record<string, number>, over: Partial<EvalBaseline> = {}): EvalBaseline => ({
  basedOn: "b", model: "claude-sonnet-5-5", k: 5, passRate: Object.values(cases).reduce((a, b) => a + b, 0) / Object.keys(cases).length,
  tolerance: 0.05, caseTolerance: 0.4, costPerTrialUsd: 0.02, maxCostIncrease: 0.5, cases, ...over,
});
const T = true, F = false;

test("gate without a baseline: a case failing every trial fails; unrecorded cases only warn", () => {
  const g = evalGate(runOf({ a: [T, T], b: [F, F], c: ["missing"] }), null);
  assert.equal(g.ok, false);
  assert.deepEqual(g.failures, ["b: fails every trial (no baseline to compare against)"]);
  assert.match(g.warnings[0], /c: new case, not recorded/);
  assert.equal(evalGate(runOf({ c: ["missing"] }), null).ok, true, "nothing recorded yet is not a failure, just a warning");
});

test("gate with a baseline: known failures are tolerated; only getting worse fails", () => {
  const base = B({ a: 1, b: 0, c: 0.6 });
  assert.equal(evalGate(runOf({ a: [T, T, T, T, T], b: [F, F, F, F, F], c: [T, T, T, F, F] }), base).ok, true, "b was already failing");
  const worse = evalGate(runOf({ a: [T, T, F, F, F], b: [F, F, F, F, F], c: [T, T, T, F, F] }), base);
  assert.equal(worse.ok, false);
  assert.ok(worse.failures.some((f) => f.startsWith("a: pass rate fell from 100% to 40%")));
  assert.ok(worse.failures.some((f) => f.startsWith("mean pass rate")));
  const wobble = evalGate(runOf({ a: [T, T, T, T, F], b: [F, F, F, F, F], c: [T, T, F, F, F] }), B({ a: 1, b: 0, c: 0.6 }, { tolerance: 0.2 }));
  assert.equal(wobble.ok, true, "one trial of noise per case is within caseTolerance");
  const better = evalGate(runOf({ a: [T, T, T, T, T], b: [T, T, T, T, T], c: [T, T, T, F, F] }), base);
  assert.ok(better.ok && better.warnings.some((w) => w.startsWith("b: improved")));
});

test("gate: errors and lost cassettes for baseline cases fail", () => {
  const base = B({ a: 1, b: 1 });
  const g = evalGate(runOf({ a: ["error", "error"], b: ["missing"], z: ["missing"] }), base);
  assert.ok(g.failures.some((f) => f.startsWith("a: every trial errored (RateLimited")));
  assert.ok(g.failures.includes("b: in the baseline but its cassettes are missing"));
  assert.ok(g.warnings.some((w) => w.startsWith("z: new case")));
});

test("gate: cost per trial is gated on live runs only (a replay re-reports recorded cost)", () => {
  const base = B({ a: 1 });
  const pricey = { costUsd: 0.05 };
  assert.match(evalGate(runOf({ a: [T, T] }, "live", pricey), base).failures[0], /cost per trial \$0\.0500 exceeds \$0\.0300/);
  assert.equal(evalGate(runOf({ a: [T, T] }, "replay", pricey), base).ok, true);
});

test("a baseline is written only from a live or recorded run, or a replay of a complete recording", () => {
  assert.throws(() => baselineFrom(runOf({ a: [T] }, "scripted")), /live or record/);
  assert.throws(() => baselineFrom(runOf({ a: [T] }, "replay")), /live or record/);
  // Every trial replayed from a recording: the recorded behaviour, re-scored. Any gap refuses.
  const rec = { flags: ["replayed"] };
  assert.equal(baselineFrom(runOf({ a: [T, F] }, "replay", rec)).cases.a, 0.5);
  assert.throws(() => baselineFrom(runOf({ a: [T, "missing"] }, "replay", rec)), /complete recording/);
  const b = baselineFrom(runOf({ a: [T, T, T, F, F], b: [F, F] }, "record"));
  assert.deepEqual([b.passRate, b.cases, b.costPerTrialUsd, b.caseTolerance], [0.3, { a: 0.6, b: 0 }, 0.02, 0.4]);
});

// ---- spend: replaying is free ---------------------------------------------------

test("replayed calls don't spend: budget, actual spend and per-tier projections", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-spend-"));
  const paid = Layer.succeed(LLMProvider, {
    name: "paid",
    complete: <T>(r: LLMRequest<T>) => Effect.succeed({ data: r.schema.parse({ label: "x" }), usage: { model: "m", inputTokens: 1, outputTokens: 1, costUsd: 0.4, latencyMs: 1, replayed: false } }),
    turn: () => Effect.die("unused"),
  });
  const { z } = await import("zod");
  const req = { agent: "triage", system: "s", prompt: "p", schema: z.object({ label: z.string() }) };
  await new MeteredLLM(cassetteLayer(dir, "record").pipe(Layer.provide(paid)), 1, new EventLog("t", null)).complete(req);
  const replay = new MeteredLLM(replayLayer(dir), 0.5, new EventLog("t", null));
  for (let i = 0; i < 3; i++) await replay.complete(req); // 3 x $0.40 recorded > $0.50 budget, but nothing is spent
  assert.equal(replay.spentUsd, 0);

  const run = runOf({ a: [T, T] }, "replay", { flags: ["replayed"], costUsd: 0.03 });
  assert.equal(run.summary.actualSpendUsd, 0);
  assert.equal(run.summary.totalCostUsd, 0.06, "still reports what the recorded run cost");
  assert.equal(Math.round(run.summary.projectedCostUsd.nightly * 100) / 100, 0.15, "1 case x k=5 x $0.03");
});

// ---- dashboard ---------------------------------------------------------------------

test("dashboard renders the eval section: verdicts, trial marks, baseline, cost per run; and escapes answers", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "argus-dash-"));
  const run = runOf({ "explain-net-pay": [T, T, F], "approve-as-viewer": [F, F, F] }, "live", { answer: '<script>alert("x")</script>' });
  fs.mkdirSync(path.join(out, "evals"));
  fs.writeFileSync(path.join(out, "evals", "latest.json"), JSON.stringify(run));
  const html = fs.readFileSync(buildDashboard(out, { evalBaseline: B({ "explain-net-pay": 1, "approve-as-viewer": 0 }) }), "utf8");
  for (const s of ["AI evals", "explain-net-pay", "⚠️ unstable", "❌ regression", "baseline 100%", "Cost per run", "Full live run (k=5)", "money_exact"]) assert.ok(html.includes(s), s);
  assert.equal((html.match(/class="dot ok"/g) ?? []).length, 2);
  assert.equal((html.match(/class="dot bad"/g) ?? []).length, 4);
  assert.ok(!html.includes("<script>alert"), "answers are escaped");
});

test("dashboard without any eval run shows how to start one", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "argus-dash-"));
  assert.match(fs.readFileSync(buildDashboard(out), "utf8"), /No eval run yet/);
});

test("the committed baseline comes from a live run and covers only cases in the dataset", () => {
  const suiteDir = path.join(process.cwd(), "argus/evals/ask-payflow");
  const suite = loadSuite(suiteDir);
  const baseline = loadEvalBaseline(path.join(suiteDir, "baseline.json"));
  if (!baseline) return; // none yet: the gate checks for errors and missing recordings only
  assert.notEqual(baseline.model, "scripted");
  const ids = new Set(suite.cases.map((c) => c.id));
  for (const id of Object.keys(baseline.cases)) assert.ok(ids.has(id), `baseline case ${id} is not in cases.json`);
});
