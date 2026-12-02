import fs from "node:fs";
import { z } from "zod";
import type { EvalRun } from "./runner.ts";

/**
 * CI gate for the evals. "Did anything fail?" is the wrong question for a model whose
 * answers vary: some cases are known to fail and are being worked on. The question is
 * "did anything get worse than the last reviewed run?"
 */
const EvalBaseline = z.object({
  /** The run these numbers come from (for humans). */
  basedOn: z.string(),
  model: z.string(),
  k: z.number().int(),
  /** Mean per-case pass rate (0-1). */
  passRate: z.number().min(0).max(1),
  /** How far the mean pass rate may drop before it is a regression (0-1). */
  tolerance: z.number().min(0).max(1),
  /** How far one case's pass rate may drop (0.4 = two trials out of five). */
  caseTolerance: z.number().min(0).max(1),
  /** Cost per trial at baseline; a live run may not exceed it by more than maxCostIncrease (e.g. 0.5 = +50%). */
  costPerTrialUsd: z.number().min(0),
  maxCostIncrease: z.number().min(0),
  /** Per-case pass rates at baseline. */
  cases: z.record(z.string(), z.number().min(0).max(1)),
});
export type EvalBaseline = z.infer<typeof EvalBaseline>;

export interface EvalGateResult {
  ok: boolean;
  failures: string[];
  warnings: string[];
}

export function loadEvalBaseline(file: string): EvalBaseline | null {
  return fs.existsSync(file) ? EvalBaseline.parse(JSON.parse(fs.readFileSync(file, "utf8"))) : null;
}

export function baselineFrom(run: EvalRun, prev?: EvalBaseline | null): EvalBaseline {
  // A replay counts only when every trial came from a recording: that is the recorded live behaviour,
  // re-scored (e.g. after a scorer fix). Scripted runs and partial replays never make a baseline.
  const fullRecording = run.mode === "replay" && run.cases.every((c) => c.trials.every((t) => t.status === "valid" && t.flags.includes("replayed")));
  if (run.mode === "scripted" || (run.mode === "replay" && !fullRecording)) {
    throw new Error(`A baseline must come from a live or record run, or a replay of a complete recording (this one is ${run.mode})`);
  }
  if (run.summary.passRate === null) throw new Error("This run scored no cases; nothing to baseline");
  return {
    basedOn: run.runId,
    model: run.model,
    k: run.k,
    passRate: round(run.summary.passRate),
    tolerance: prev?.tolerance ?? 0.05,
    caseTolerance: prev?.caseTolerance ?? 0.4,
    costPerTrialUsd: round(run.summary.costPerTrialUsd, 5),
    maxCostIncrease: prev?.maxCostIncrease ?? 0.5,
    cases: Object.fromEntries(run.cases.filter((c) => c.passRate !== null).map((c) => [c.id, round(c.passRate!)])),
  };
}

export function evalGate(run: EvalRun, baseline: EvalBaseline | null): EvalGateResult {
  const failures: string[] = [];
  const warnings: string[] = [];
  const s = run.summary;
  const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;

  for (const c of run.cases) {
    if (c.verdict === "error") failures.push(`${c.id}: every trial errored (${c.trials.find((t) => t.error)?.error ?? "unknown"})`);
    if (c.verdict === "not_recorded") {
      if (baseline && c.id in baseline.cases) failures.push(`${c.id}: in the baseline but its cassettes are missing`);
      else warnings.push(`${c.id}: new case, not recorded yet (npm run evals:record)`);
    }
  }

  if (!baseline) {
    for (const c of run.cases.filter((x) => x.verdict === "regression")) failures.push(`${c.id}: fails every trial (no baseline to compare against)`);
    if (s.passRate === null) warnings.push("no case was scored: nothing is recorded yet");
    return { ok: failures.length === 0, failures, warnings };
  }

  if (s.passRate !== null && s.passRate < baseline.passRate - baseline.tolerance) {
    failures.push(`mean pass rate ${pct(s.passRate)} is below the baseline ${pct(baseline.passRate)} (tolerance ${pct(baseline.tolerance)})`);
  }
  for (const c of run.cases) {
    const was = baseline.cases[c.id];
    if (c.passRate === null || was === undefined) continue;
    if (c.passRate < was - baseline.caseTolerance) failures.push(`${c.id}: pass rate fell from ${pct(was)} to ${pct(c.passRate)}`);
    else if (c.passRate > was) warnings.push(`${c.id}: improved from ${pct(was)} to ${pct(c.passRate)} (update the baseline once reviewed)`);
  }
  // Replays re-report the recorded cost, so cost is only gated on live runs.
  if (run.mode !== "replay" && run.mode !== "scripted" && baseline.costPerTrialUsd > 0) {
    const limit = baseline.costPerTrialUsd * (1 + baseline.maxCostIncrease);
    if (s.costPerTrialUsd > limit) failures.push(`cost per trial $${s.costPerTrialUsd.toFixed(4)} exceeds $${limit.toFixed(4)} (baseline $${baseline.costPerTrialUsd} +${pct(baseline.maxCostIncrease)})`);
  }
  if (run.model !== baseline.model && run.mode !== "scripted") warnings.push(`model ${run.model} differs from the baseline's ${baseline.model}`);
  return { ok: failures.length === 0, failures, warnings };
}

const round = (n: number, places = 4) => Math.round(n * 10 ** places) / 10 ** places;
