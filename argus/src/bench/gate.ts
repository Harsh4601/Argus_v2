import fs from "node:fs";
import { z } from "zod";
import type { BenchResult } from "./run.ts";

/**
 * Pass/fail gate for a benchmark run. A bench that "finishes" is not a bench that passed:
 * an aborted scenario (no API key, budget exhausted, triage crash) was never scored, and a
 * drop in accuracy is a regression even when every scenario ran.
 */
export const BenchBaseline = z.object({
  /** Which recorded run these numbers come from (for humans; not used by the gate). */
  basedOn: z.string(),
  triageAccuracyPct: z.number().min(0).max(100),
  resolvedPct: z.number().min(0).max(100),
  falseBugReports: z.number().int().min(0),
  maskedBugs: z.number().int().min(0),
  /**
   * How far a percentage may fall below the baseline before it counts as a regression.
   * The model is nondeterministic and one scenario out of 12 is ~8.3 points, so a single
   * miss is tolerated; two are not.
   */
  tolerancePct: z.number().min(0).max(100),
});
export type BenchBaseline = z.infer<typeof BenchBaseline>;

export interface GateResult {
  ok: boolean;
  failures: string[];
}

export function loadBaseline(file: string): BenchBaseline | null {
  if (!fs.existsSync(file)) return null;
  return BenchBaseline.parse(JSON.parse(fs.readFileSync(file, "utf8")));
}

export function benchGate(result: BenchResult, baseline: BenchBaseline | null): GateResult {
  const failures: string[] = [];
  const a = result.aggregate;

  const aborted = result.scores.filter((s) => s.aborted);
  if (aborted.length) {
    failures.push(
      `${aborted.length}/${result.scores.length} scenario(s) aborted: ${aborted.map((s) => `${s.scenario} (${s.aborted})`).join("; ")}`,
    );
  }
  if (result.scores.length === 0) failures.push("no scenarios ran");
  else if (a.observed === 0) failures.push("no scenario could be scored (none observed)");

  if (baseline) {
    const floor = (metric: "triageAccuracyPct" | "resolvedPct", label: string) => {
      const value = a[metric];
      const min = baseline[metric] - baseline.tolerancePct;
      if (value !== null && value < min) failures.push(`${label} ${value}% is below the baseline floor of ${min}% (${baseline.basedOn})`);
    };
    floor("triageAccuracyPct", "triage accuracy");
    floor("resolvedPct", "end-to-end resolved");
    if (a.falseBugReports > baseline.falseBugReports) {
      failures.push(`false bug reports rose to ${a.falseBugReports} (baseline ${baseline.falseBugReports})`);
    }
    if (a.maskedBugs > baseline.maskedBugs) {
      failures.push(`healer masked ${a.maskedBugs} real bug(s) (baseline ${baseline.maskedBugs})`);
    }
  }
  return { ok: failures.length === 0, failures };
}
