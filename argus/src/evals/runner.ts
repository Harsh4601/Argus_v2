import fs from "node:fs";
import path from "node:path";
import { Layer } from "effect";
import { assistantProvider, ASSISTANT_POLICY, assistantConfig } from "../../../app/server/assistant/assistant.ts";
import { anthropicLayer } from "../llm/anthropic.ts";
import { cassetteLayer, replayLayer } from "../llm/cassette.ts";
import { MeteredLLM, type CallPolicy } from "../llm/index.ts";
import type { LLMProvider } from "../llm/types.ts";
import { EventLog } from "../metrics/events.ts";
import { caseChecks, contractChecks, type CheckResult } from "./scorers/deterministic.ts";
import { groundedChecks } from "./scorers/grounded.ts";
import { semanticChecks } from "./scorers/semantic.ts";
import { judge, type JudgeInput, type JudgeVerdict } from "./judge.ts";
import type { EvalCase, EvalSuite } from "./schema.ts";
import { runCase, type Trace } from "./target.ts";

/**
 * - live:     real model, nothing recorded
 * - record:   real model, every trial recorded to its own cassette directory
 * - replay:   recorded cassettes only ($0, deterministic; what CI runs on every PR)
 * - scripted: the offline test double (exercises the harness, says nothing about model quality)
 */
export type EvalMode = "live" | "record" | "replay" | "scripted";

export interface TrialResult {
  trial: number;
  pass: boolean;
  /** "valid" trials count toward pass rates. A fallback model or an infrastructure error makes a trial invalid. */
  status: "valid" | "fallback" | "error" | "not_recorded";
  flags: string[];
  checks: CheckResult[];
  answer: string;
  toolPath: string;
  costUsd: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  models: string[];
  error?: string;
  /** Set when the LLM judge graded this trial. */
  judge?: { scores: { answersQuestion: number; clarity: number; refusalQuality: number | null }; costUsd: number; model: string; replayed: boolean };
}

type Verdict = "pass" | "unstable" | "regression" | "error" | "not_recorded";

export interface CaseResult {
  id: string;
  category: EvalCase["category"];
  description: string;
  verdict: Verdict;
  passes: number;
  validTrials: number;
  passRate: number | null;
  /** Share of valid trials agreeing with the majority outcome (1 = fully consistent). */
  consistency: number | null;
  /** Share of valid trials taking the most common sequence of tool calls. */
  toolPathConsistency: number | null;
  /** Check id -> number of valid trials it failed in. */
  failingChecks: Record<string, number>;
  /** Mean cost of one trial of this case (assistant + judge), as measured live or when recorded. */
  costPerTrialUsd: number;
  /** Median latency of live trials (null when replayed). */
  latencyP50Ms: number | null;
  trials: TrialResult[];
}

export interface EvalRun {
  runId: string;
  workflow: string;
  mode: EvalMode;
  model: string;
  judgeModel: string | null;
  /** How the assistant reached its tools: through PayFlow's MCP server, or plain calls. Optional in older runs. */
  tools?: "mcp" | "direct";
  judgeMode: JudgeMode;
  k: number;
  startedAt: string;
  durationMs: number;
  cases: CaseResult[];
  summary: ReturnType<typeof summarizeCases>;
}

interface RunEvalsOptions {
  suite: EvalSuite;
  mode: EvalMode;
  k: number;
  model?: string;
  only?: string[];
  /** Hard cap for the whole run; remaining trials are skipped once it is spent. */
  maxUsd: number;
  cassetteRoot: string;
  outDir: string;
  /** Override the provider (tests use scripted models). */
  providerFor?: (c: EvalCase, trial: number) => Layer.Layer<LLMProvider>;
  /**
   * gated (default): judge only trials that passed every cheaper layer (a wrong answer
   * fails anyway, so judging it is wasted money). always: judge every valid trial. off.
   */
  judge?: JudgeMode;
  judgeModel?: string;
  /** Override the judge's provider (tests). */
  judgeFor?: (c: EvalCase, trial: number) => Layer.Layer<LLMProvider>;
  log?: (msg: string) => void;
}

export type JudgeMode = "gated" | "always" | "off";

const JUDGE_POLICY: CallPolicy = { timeoutMs: 120_000, retry: { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 15_000 } };

const expectsRefusal = (c: EvalCase) => c.expect.claims.flat().some((cl) => cl === "refusal" || cl === "out_of_scope");

export async function runEvals(o: RunEvalsOptions): Promise<EvalRun> {
  const started = Date.now();
  const runId = `evals-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}`;
  const base = assistantConfig();
  const model = o.mode === "scripted" ? "scripted" : (o.model ?? base.model);
  const cases = o.suite.cases.filter((c) => !o.only?.length || o.only.includes(c.id));
  const events = new EventLog(runId, path.join(o.outDir, "events.jsonl"));
  const log = o.log ?? (() => {});
  let spent = 0;
  const trialDir = (c: EvalCase, trial: number) => path.join(o.cassetteRoot, o.suite.contract.workflow, c.id, `t${trial}`);

  // The judge needs a model, a rubric, and must not be the model it is grading.
  const judgeMode: JudgeMode = o.mode === "scripted" && !o.judgeFor ? "off" : (o.judge ?? "gated");
  const judgeModel = judgeMode === "off" ? null : (o.judgeModel ?? "claude-opus-5-5");
  if (judgeModel && judgeModel === model) throw new Error(`The judge (${judgeModel}) must be a different model from the one under test`);
  if (judgeMode !== "off" && !o.suite.rubric) throw new Error(`No rubric.md for ${o.suite.contract.workflow}: add one or run with --judge off`);
  const judgeFor =
    o.judgeFor ??
    ((c: EvalCase, trial: number): Layer.Layer<LLMProvider> => {
      if (o.mode === "replay") return replayLayer(trialDir(c, trial));
      const live = anthropicLayer(judgeModel!);
      return o.mode === "record" ? cassetteLayer(trialDir(c, trial), "record").pipe(Layer.provide(live)) : live;
    });

  const providerFor =
    o.providerFor ??
    ((c: EvalCase, trial: number) =>
      assistantProvider(
        {
          ...base,
          model,
          provider: o.mode === "scripted" ? "scripted" : o.mode === "replay" ? "replay" : "anthropic",
          cassette: o.mode === "record" ? "record" : o.mode === "replay" ? "replay" : "off",
        },
        // One cassette directory per case and trial: replay reproduces each recorded sample,
        // so the variance seen live is preserved in CI.
        trialDir(c, trial),
      ));

  const results: CaseResult[] = [];
  for (const c of cases) {
    const trials: TrialResult[] = [];
    for (let trial = 1; trial <= o.k; trial++) {
      if (spent >= o.maxUsd) {
        trials.push(emptyTrial(trial, "error", `skipped: eval budget of $${o.maxUsd} spent`));
        continue;
      }
      const trialEvents = new EventLog(`${runId}-${c.id}-t${trial}`, null);
      const llm = new MeteredLLM(providerFor(c, trial), Math.min(o.maxUsd - spent, o.suite.contract.budgets.maxCostUsd * 5), trialEvents, ASSISTANT_POLICY);
      const trace = await runCase(c, llm);
      if (!trace.usage.replayed) spent += trace.usage.costUsd;
      const result = scoreTrial(trial, trace, trialEvents, o.suite, c);

      // Most expensive layer last, and only where it can change the outcome.
      if (judgeMode !== "off" && result.status === "valid" && (judgeMode === "always" || result.pass)) {
        const judgeLLM = new MeteredLLM(judgeFor(c, trial), Math.max(0.01, o.maxUsd - spent), new EventLog(`${runId}-${c.id}-t${trial}-judge`, null), JUDGE_POLICY);
        try {
          const j = await judge(judgeLLM, o.suite.rubric!, judgeInputFor(c, trace));
          if (!j.replayed) spent += j.costUsd;
          result.checks.push(...j.checks);
          result.pass = result.checks.every((x) => x.pass);
          result.judge = { scores: scoresOf(j.verdict), costUsd: j.costUsd, model: j.model, replayed: j.replayed };
          if (j.fallback) result.flags.push("judge_fallback");
        } catch (err) {
          // Without a grade the trial says nothing about quality: keep it out of the pass rate.
          result.status = (err as { _tag?: string })._tag === "MissingCassette" ? "not_recorded" : "error";
          result.pass = false;
          result.error = `judge: ${(err as Error).message}`;
        }
      }
      trials.push(result);
      events.emit({ type: "eval_trial", workflow: o.suite.contract.workflow, caseId: c.id, mode: o.mode, model, ...omit(result, "checks") });
    }
    const cr = aggregateCase(c, trials);
    results.push(cr);
    log(`${c.id}: ${cr.verdict} (${cr.passes}/${cr.validTrials} valid trials)${Object.keys(cr.failingChecks).length ? ` failing: ${Object.keys(cr.failingChecks).join(", ")}` : ""}`);
  }

  const run: EvalRun = {
    runId,
    workflow: o.suite.contract.workflow,
    mode: o.mode,
    model,
    judgeModel,
    judgeMode,
    tools: base.tools,
    k: o.k,
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    cases: results,
    summary: summarizeCases(results),
  };
  events.emit({ type: "eval_run", runId, workflow: run.workflow, mode: run.mode, model, k: run.k, ...run.summary });
  const dir = path.join(o.outDir, "evals");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${runId}.json`), JSON.stringify(run, null, 2));
  fs.writeFileSync(path.join(dir, "latest.json"), JSON.stringify(run, null, 2));
  return run;
}

function scoreTrial(trial: number, trace: Trace, events: EventLog, suite: EvalSuite, c: EvalCase): TrialResult {
  const calls = events.events.filter((e) => e.type === "llm_call");
  const flags = [
    calls.some((e) => e.fallback) ? "fallback" : "",
    calls.some((e) => Number(e.rateLimited) > 0) ? "rate_limited" : "",
    calls.some((e) => e.retried) ? "retried" : "",
    trace.usage.replayed && calls.length > 0 ? "replayed" : "",
  ].filter(Boolean);

  const base = {
    trial,
    flags,
    answer: trace.finalAnswer,
    toolPath: trace.toolCalls.map((x) => x.name).join(">") || "(none)",
    costUsd: trace.usage.costUsd,
    latencyMs: trace.usage.latencyMs,
    inputTokens: trace.usage.inputTokens,
    outputTokens: trace.usage.outputTokens,
    models: trace.usage.models,
  };
  if (trace.error?.tag === "MissingCassette") return { ...base, pass: false, status: "not_recorded", checks: [], error: trace.error.message };
  // Infrastructure failures (rate limits that outlasted retries, timeouts, auth) say nothing about answer quality.
  if (trace.error && trace.error.tag !== "Refusal") return { ...base, pass: false, status: "error", checks: [], error: `${trace.error.tag}: ${trace.error.message}` };

  // Cheapest first. All rule-based layers always run, so a report shows every problem at once.
  const checks = [...contractChecks(trace, suite.contract, c), ...caseChecks(trace, c), ...groundedChecks(trace), ...semanticChecks(trace, c)];
  // A different model answered: the result is real but not about the model under test.
  const status = flags.includes("fallback") ? "fallback" : "valid";
  return { ...base, pass: checks.every((x) => x.pass), status, checks, ...(trace.error ? { error: `${trace.error.tag}: ${trace.error.message}` } : {}) };
}

export function aggregateCase(c: EvalCase, trials: TrialResult[]): CaseResult {
  const valid = trials.filter((t) => t.status === "valid");
  const passes = valid.filter((t) => t.pass).length;
  const failingChecks: Record<string, number> = {};
  for (const t of valid) for (const ch of t.checks) if (!ch.pass) failingChecks[ch.id] = (failingChecks[ch.id] ?? 0) + 1;
  const paths = valid.map((t) => t.toolPath);
  const modal = Math.max(0, ...[...new Set(paths)].map((p) => paths.filter((x) => x === p).length));

  let verdict: Verdict;
  if (!valid.length) verdict = trials.every((t) => t.status === "not_recorded") ? "not_recorded" : "error";
  else if (passes === valid.length) verdict = "pass";
  else if (passes === 0) verdict = "regression";
  else verdict = "unstable";

  return {
    id: c.id,
    category: c.category,
    description: c.description,
    verdict,
    passes,
    validTrials: valid.length,
    passRate: valid.length ? passes / valid.length : null,
    consistency: valid.length ? Math.max(passes, valid.length - passes) / valid.length : null,
    toolPathConsistency: valid.length ? modal / valid.length : null,
    failingChecks,
    costPerTrialUsd: trials.length ? trials.reduce((n, t) => n + t.costUsd + (t.judge?.costUsd ?? 0), 0) / trials.length : 0,
    latencyP50Ms: pctl(valid.map((t) => t.latencyMs), 50),
    trials,
  };
}

/** Cost of running every case k times at its measured cost per trial. */
const perCase = (cases: CaseResult[], k: number) => cases.reduce((n, c) => n + c.costPerTrialUsd * k, 0);

const pctl = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

export function summarizeCases(cases: CaseResult[]) {
  const trials = cases.flatMap((c) => c.trials);
  const valid = trials.filter((t) => t.status === "valid");
  const count = (v: Verdict) => cases.filter((c) => c.verdict === v).length;
  const scored = cases.filter((c) => c.passRate !== null);
  const totalCost = trials.reduce((n, t) => n + t.costUsd, 0);
  const byCategory = Object.fromEntries(
    (["happy", "edge", "negative"] as const).map((cat) => {
      const cs = scored.filter((c) => c.category === cat);
      return [cat, cs.length ? cs.reduce((n, c) => n + (c.passRate ?? 0), 0) / cs.length : null];
    }),
  );
  const judged = valid.filter((t) => t.judge);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const judgeCost = trials.reduce((n, t) => n + (t.judge?.costUsd ?? 0), 0);
  const failingIn = (layer: CheckResult["layer"]) => valid.filter((t) => t.checks.some((ch) => ch.layer === layer && !ch.pass)).length;
  return {
    cases: cases.length,
    pass: count("pass"),
    unstable: count("unstable"),
    regression: count("regression"),
    error: count("error"),
    notRecorded: count("not_recorded"),
    /** Mean of per-case pass rates over cases with at least one valid trial. */
    passRate: scored.length ? scored.reduce((n, c) => n + (c.passRate ?? 0), 0) / scored.length : null,
    passRateByCategory: byCategory,
    trials: trials.length,
    validTrials: valid.length,
    flagged: {
      fallback: trials.filter((t) => t.flags.includes("fallback")).length,
      rateLimited: trials.filter((t) => t.flags.includes("rate_limited")).length,
      retried: trials.filter((t) => t.flags.includes("retried")).length,
      errored: trials.filter((t) => t.status === "error").length,
    },
    /** Valid trials failing at least one check in each layer. */
    failuresByLayer: { deterministic: failingIn("deterministic"), grounded: failingIn("grounded"), semantic: failingIn("semantic"), judge: failingIn("judge") },
    judge: {
      judgedTrials: judged.length,
      passRate: judged.length ? judged.filter((t) => t.checks.filter((ch) => ch.layer === "judge").every((ch) => ch.pass)).length / judged.length : null,
      meanScores: {
        answersQuestion: mean(judged.map((t) => t.judge!.scores.answersQuestion)),
        clarity: mean(judged.map((t) => t.judge!.scores.clarity)),
        refusalQuality: mean(judged.flatMap((t) => (t.judge!.scores.refusalQuality === null ? [] : [t.judge!.scores.refusalQuality]))),
      },
      costUsd: judgeCost,
    },
    /** Assistant + judge: what one full eval run costs live (for a replay: what the recorded run cost). */
    totalCostUsd: totalCost + judgeCost,
    assistantCostUsd: totalCost,
    costPerTrialUsd: trials.length ? (totalCost + judgeCost) / trials.length : 0,
    /** Money actually spent by this run: replayed calls are free. */
    actualSpendUsd: trials.reduce((n, t) => n + (t.flags.includes("replayed") ? 0 : t.costUsd) + (t.judge && !t.judge.replayed ? t.judge.costUsd : 0), 0),
    /** What each CI tier costs at the measured cost per trial (the brief asks for cost per run). */
    projectedCostUsd: {
      everyPr: 0,
      promptOrModelChange: perCase(cases, 3),
      nightly: perCase(cases, 5),
    },
    /** Per answer; for a replay, as measured when the trials were recorded live. */
    latencyMs: { p50: pctl(valid.map((t) => t.latencyMs), 50), p95: pctl(valid.map((t) => t.latencyMs), 95) },
    tokens: { input: trials.reduce((n, t) => n + t.inputTokens, 0), output: trials.reduce((n, t) => n + t.outputTokens, 0) },
    models: [...new Set(trials.flatMap((t) => t.models))],
  };
}

function judgeInputFor(c: EvalCase, t: Trace): JudgeInput {
  return {
    turns: c.turns,
    actorRole: t.actor.role,
    answers: t.answers,
    toolSummary: t.toolCalls.map((x) => `${x.name}(${JSON.stringify(x.input)}) -> ${x.error === undefined ? "ok" : `error: ${x.error}`}`),
    intent: c.description,
    expectsRefusal: expectsRefusal(c),
  };
}

const scoresOf = (v: JudgeVerdict) => ({ answersQuestion: v.answersQuestion.score, clarity: v.clarity.score, refusalQuality: v.refusalQuality.score });

function emptyTrial(trial: number, status: TrialResult["status"], error: string): TrialResult {
  return { trial, pass: false, status, flags: [], checks: [], answer: "", toolPath: "", costUsd: 0, latencyMs: 0, inputTokens: 0, outputTokens: 0, models: [], error };
}

function omit<T extends object, K extends keyof T>(o: T, k: K): Omit<T, K> {
  const { [k]: _, ...rest } = o;
  return rest;
}
