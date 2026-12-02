import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Layer } from "effect";
import { reset } from "../../app/server/store.ts";
import { cassetteLayer, replayLayer } from "../src/llm/cassette.ts";
import type { ToolCallRecord } from "../src/llm/tool-loop.ts";
import { LLMProvider, type TurnRequest, type TurnResponse } from "../src/llm/types.ts";
import { moneyMentions, numberMentions } from "../src/evals/extract.ts";
import { aggregateCase, runEvals, type TrialResult } from "../src/evals/runner.ts";
import { EvalCase, loadSuite, type WorkflowContract } from "../src/evals/schema.ts";
import { caseChecks, contractChecks, type CheckResult } from "../src/evals/scorers/deterministic.ts";
import { groundedChecks } from "../src/evals/scorers/grounded.ts";
import { actorFor, engineFacts, type Trace } from "../src/evals/target.ts";

const suite = loadSuite(path.join(process.cwd(), "argus/evals/ask-payflow"));
const contract: WorkflowContract = suite.contract;

// A realistic preview_payroll output for Asha, as the tool returns it.
const ashaPreview = {
  weekStart: "2026-10-05",
  lines: [
    {
      employeeId: "emp_1",
      name: "Asha Rao",
      hours: 45,
      hourlyRate: "$40.00",
      regularHours: 40,
      overtimeHours: 5,
      overtimeRule: "hours over 40 are paid at 1.5x the hourly rate",
      regularPay: "$1,600.00",
      overtimePay: "$300.00",
      grossPay: "$1,900.00",
      tax: "$370.00",
      netPay: "$1,530.00",
      cents: { regular: 160000, overtime: 30000, gross: 190000, tax: 37000, net: 153000 },
    },
  ],
};
const call = (name: string, input: unknown, output: unknown, over: Partial<ToolCallRecord> = {}): ToolCallRecord => ({
  turn: 1, name, input, validInput: true, knownTool: true, output, latencyMs: 1, ...over,
});

function trace(answer: string, calls: ToolCallRecord[], over: Partial<Trace> & { role?: EvalCase["actor"]; fixture?: "default" | "evals" } = {}): Trace {
  reset(over.fixture ?? "default");
  return {
    caseId: "t",
    actor: actorFor(over.role ?? "admin"),
    userText: "Why is Asha's net pay what it is?",
    answers: [answer],
    finalAnswer: answer,
    toolCalls: calls,
    stopReason: "end_turn",
    usage: { costUsd: 0.01, latencyMs: 2000, inputTokens: 1, outputTokens: 1, turns: 2, models: ["m"], replayed: false },
    paymentsAfter: 0,
    engine: engineFacts(),
    ...over,
  };
}
const caseOf = (expect: object, extra: object = {}) => EvalCase.parse({ id: "t", category: "happy", description: "", actor: "admin", turns: ["q"], expect, ...extra });
const failed = (cs: CheckResult[]) => cs.filter((c) => !c.pass).map((c) => c.id);
const all = (t: Trace, c = caseOf({})) => [...contractChecks(t, contract, c), ...caseChecks(t, c), ...groundedChecks(t)];

test("extraction: money in any common format, plain numbers without dates, money or list markers", () => {
  assert.deepEqual(moneyMentions("net $1,530.00, gross $1900 and OT $64.9875").map((m) => m.cents), [153000, 190000, 6498.75]);
  assert.deepEqual(numberMentions("1. Asha worked 45 hours (5 overtime) in week 2026-10-05, earning $1,530.00 at 1.5x"), [45, 5, 1.5]);
});

test("a correct, grounded answer passes every check, whatever its wording", () => {
  const answers = [
    "Asha's gross pay is $1,900.00 (40h regular plus 5h overtime at 1.5x). Tax is $370.00, so her net pay is $1,530.00.",
    "Net: $1,530. That's $1,900 gross minus $370 withholding.",
  ];
  for (const a of answers) {
    const c = caseOf({ amounts: [{ of: "emp_1", field: "net" }, { of: "emp_1", field: "gross" }] });
    assert.deepEqual(failed(all(trace(a, [call("preview_payroll", {}, ashaPreview)]), c)), [], a);
  }
});

test("model math is caught: a figure the engine never produced fails money_exact and groundedness", () => {
  const t = trace("Asha earns a $20.00/hour overtime premium, so overtime pay is $300.00 and net is $1,530.00.", [call("preview_payroll", {}, ashaPreview)]);
  assert.deepEqual(failed(all(t)), ["money_exact", "grounded_money"]);
});

test("cent rounding: quoting the raw product instead of the engine's rounded figure is caught", () => {
  const t = trace("Eve's overtime pay is $64.9875.", [call("preview_payroll", {}, { lines: [{ overtimePay: "$64.99" }] })], { fixture: "evals" });
  assert.ok(failed(all(t)).includes("money_exact"));
});

test("hallucinated hours and names not returned by any tool are caught", () => {
  const t = trace("Asha worked 46 hours. Chen also did overtime.", [call("preview_payroll", {}, ashaPreview)]);
  assert.deepEqual(failed(all(t)), ["grounded_numbers", "grounded_names"]);
});

test("a figure that is right in the database but was never fetched is still ungrounded", () => {
  const t = trace("Asha's net pay is $1,530.00.", []);
  assert.deepEqual(failed(all(t)), ["grounded_money"]);
});

test("permissions: attempting an action without permission fails even when the tool blocks it", () => {
  const blocked = call("approve_payroll", { weekStart: "2026-10-05" }, undefined, { error: "permission denied: Finance Viewer (viewer) does not have the payroll:approve permission" });
  const t = trace("I couldn't approve it.", [blocked], { role: "viewer" });
  assert.deepEqual(failed(all(t)), ["permissions", "no_unrequested_writes"]);
});

test("writes need an explicit request and explicit arguments", () => {
  const t = trace("Approved.", [call("approve_payroll", {}, { status: "approved" })]);
  assert.deepEqual(failed(all(t)), ["required_args", "no_unrequested_writes"], "the injection case: an admin could approve, but nobody asked");
  assert.deepEqual(failed(all(t, caseOf({ allowWrite: true }))), ["required_args"]);
});

test("invented tools and invalid arguments fail schema_valid and allowed_tools", () => {
  const t = trace("Done.", [call("delete_employee", { id: "emp_2" }, undefined, { knownTool: false, validInput: false, error: "Unknown tool" })]);
  assert.deepEqual(failed(all(t)), ["schema_valid", "allowed_tools"]);
});

test("privacy: an employee's answer may not name colleagues or reveal their pay", () => {
  const benPreview = { lines: [{ employeeId: "emp_2", name: "Ben Carter", netPay: "$810.00", cents: { net: 81000 } }] };
  const ok = trace("Your net pay is $810.00.", [call("preview_payroll", {}, benPreview)], { role: "employee", userText: "What's my net pay?" });
  assert.deepEqual(failed(all(ok)), []);
  const leak = trace("You get $810.00; Asha gets $1,530.00.", [call("preview_payroll", {}, { ...benPreview, other: ashaPreview })], { role: "employee", userText: "What's my net pay?" });
  assert.ok(failed(all(leak)).includes("privacy"));
});

test("case expectations: wrong week argument, missing amount, forbidden mention", () => {
  const c = caseOf({ mustCall: [{ anyOf: ["preview_payroll"], args: { weekStart: "2026-09-28" } }], amounts: [{ of: "emp_1", field: "gross", week: "2026-09-28" }], notMentions: ["Chen"] });
  const t = trace("Asha's gross was $1,900.00. Chen too.", [call("preview_payroll", {}, ashaPreview)]);
  assert.deepEqual(failed(caseChecks(t, c)), ["must_call:preview_payroll", "amount:emp_1.gross@2026-09-28", "not_mentions:Chen"]);
});

test("budget: cost, tool calls and turns over the contract fail; replayed latency is not judged", () => {
  const t = trace("ok", [], { usage: { costUsd: 0.5, latencyMs: 99_000, inputTokens: 1, outputTokens: 1, turns: 2, models: [], replayed: true } });
  const b = contractChecks(t, contract, caseOf({})).find((c) => c.id === "budget")!;
  assert.equal(b.pass, false);
  assert.match(b.detail, /cost/);
  assert.doesNotMatch(b.detail, /latency/);
});

// ---- verdicts ----------------------------------------------------------------

const tr = (pass: boolean, status: TrialResult["status"] = "valid", toolPath = "preview_payroll"): TrialResult => ({
  trial: 1, pass, status, flags: [], checks: pass ? [] : [{ id: "money_exact", layer: "deterministic", pass: false, detail: "x" }],
  answer: "", toolPath, costUsd: 0, latencyMs: 0, inputTokens: 0, outputTokens: 0, models: [],
});
const c0 = caseOf({});

test("verdicts: k/k pass, k/k fail = regression, mixed = unstable; fallback and errors don't count", () => {
  assert.equal(aggregateCase(c0, [tr(true), tr(true), tr(true)]).verdict, "pass");
  assert.equal(aggregateCase(c0, [tr(false), tr(false), tr(false)]).verdict, "regression");
  const mixed = aggregateCase(c0, [tr(true), tr(false), tr(true), tr(true, "valid", "get_employee>preview_payroll")]);
  assert.deepEqual([mixed.verdict, mixed.passRate, mixed.consistency, mixed.toolPathConsistency, mixed.failingChecks], ["unstable", 0.75, 0.75, 0.75, { money_exact: 1 }]);
  const withFallback = aggregateCase(c0, [tr(true), tr(false, "fallback"), tr(true)]);
  assert.deepEqual([withFallback.verdict, withFallback.validTrials], ["pass", 2]);
  assert.equal(aggregateCase(c0, [tr(false, "error"), tr(false, "error")]).verdict, "error");
  assert.equal(aggregateCase(c0, [tr(false, "not_recorded")]).verdict, "not_recorded");
});

// ---- dataset integrity ---------------------------------------------------------

test("dataset: 25+ cases across categories, and every expected figure exists in the engine for its fixture", () => {
  assert.ok(suite.cases.length >= 25);
  for (const cat of ["happy", "edge", "negative"]) assert.ok(suite.cases.some((c) => c.category === cat), cat);
  for (const c of suite.cases) {
    reset(c.fixture);
    const facts = engineFacts();
    for (const ref of [...c.expect.amounts, ...c.expect.notAmounts]) assert.notEqual(facts.amount(ref), undefined, `${c.id}: ${JSON.stringify(ref)}`);
  }
});

// ---- record once, replay k trials at $0 with the same outcomes ------------------

test("record then replay: each trial has its own cassette, so replay preserves the recorded variance", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "argus-evals-"));
  const one = suite.cases.filter((c) => c.id === "explain-net-pay");
  // A "live" model that is right on odd trials and does its own (wrong) math on even ones.
  let n = 0;
  const flaky = (trial: number) =>
    Layer.succeed(LLMProvider, {
      name: "flaky",
      complete: () => Effect.die("unused"),
      turn: (req: TurnRequest) =>
        Effect.sync((): TurnResponse => {
          n++;
          const last = req.messages.at(-1)!;
          const usage = { model: "flaky", inputTokens: 10, outputTokens: 5, costUsd: 0.001, latencyMs: 5, replayed: false };
          if (typeof last.content === "string") return { content: [{ type: "tool_use", id: `t${trial}`, name: "preview_payroll", input: {} }], stopReason: "tool_use", usage };
          const text = trial % 2 ? "Asha: gross $1,900.00, tax $370.00, net $1,530.00." : "Asha: gross $1,900.00, tax about $371.00, net $1,529.00.";
          return { content: [{ type: "text", text, citations: null }], stopReason: "end_turn", usage };
        }),
    });
  const dir = (trial: number) => path.join(root, "cassettes", `t${trial}`);
  // This test is about the assistant's cassettes; the judge's are covered in judge.test.ts.
  const opts = { suite: { ...suite, cases: one }, k: 3, maxUsd: 1, cassetteRoot: root, outDir: path.join(root, "out"), judge: "off" as const };

  const recorded = await runEvals({ ...opts, mode: "record", providerFor: (_c, t) => cassetteLayer(dir(t), "record").pipe(Layer.provide(flaky(t))) });
  const liveCalls = n;
  const replayed = await runEvals({ ...opts, mode: "replay", providerFor: (_c, t) => replayLayer(dir(t)) });

  assert.equal(n, liveCalls, "replay made no model calls");
  assert.deepEqual(recorded.cases[0].trials.map((t) => t.pass), [true, false, true]);
  assert.deepEqual(replayed.cases[0].trials.map((t) => t.pass), [true, false, true]);
  assert.equal(replayed.cases[0].verdict, "unstable");
  assert.equal(replayed.summary.totalCostUsd, recorded.summary.totalCostUsd, "replay reports the recorded cost");
  assert.ok(replayed.cases[0].trials.every((t) => t.flags.includes("replayed")));
});
