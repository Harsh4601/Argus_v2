import fs from "node:fs";
import type { Layer } from "effect";
import path from "node:path";
import type { Category } from "../agents/triage.ts";
import type { ArgusConfig } from "../config.ts";
import { MeteredLLM, policyFrom } from "../llm/index.ts";
import { providerName, type LLMProvider } from "../llm/types.ts";
import { EventLog, log } from "../metrics/events.ts";
import { runArgus, type RunReport } from "../orchestrator.ts";
import { Workspace } from "../workspace.ts";
import { SCENARIOS, type Scenario } from "./scenarios.ts";

export interface ScenarioScore {
  scenario: string;
  expected: Category | "NONE";
  predicted: (Category | "NONE")[];
  /** False when a flaky failure never showed up during the run (nothing to classify). */
  observed: boolean;
  triageCorrect: boolean;
  /** Did Argus take the right end-to-end action (valid patch, or correctly no patch)? */
  resolved: boolean;
  /** Healer produced a passing test patch on a real product bug: the worst failure mode. */
  maskedBug: boolean;
  /** Clusters on tests the scenario didn't touch (real incidental flakes, or noise). */
  incidentalClusters: number;
  /** Incidental clusters misreported as product bugs: these count as false bug reports. */
  incidentalBugReports: number;
  reproDeterministic: boolean | null;
  reproPassesOnBase: boolean | null;
  guardrailBlocks: number;
  agentAttempts: number;
  mergeAction: string | null;
  costUsd: number;
  llmCalls: number;
  durationMs: number;
  /** Why the run stopped early (triage failed, budget exhausted, ...). An aborted scenario was never really scored. */
  aborted: string | null;
  notes: string;
}

export interface BenchResult {
  benchId: string;
  startedAt: string;
  provider: string;
  model: string;
  burnIn: number;
  scores: ScenarioScore[];
  aggregate: ReturnType<typeof aggregate>;
}

export async function runBench(opts: {
  mainRepo: string;
  cfg: ArgusConfig;
  provider: Layer.Layer<LLMProvider>;
  only?: string[];
  burnIn: number;
  keep?: boolean;
  /** Where events, runs and results go. Defaults to <repo>/.argus. */
  outDir?: string;
}): Promise<BenchResult> {
  const benchId = `bench-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}`;
  const outDir = opts.outDir ?? path.join(opts.mainRepo, ".argus");
  const scenarios = SCENARIOS.filter((s) => !opts.only?.length || opts.only.includes(s.id));
  const scores: ScenarioScore[] = [];

  for (const [i, s] of scenarios.entries()) {
    log("bench", `(${i + 1}/${scenarios.length}) ${s.id}: ${s.description}`);
    const ws = await Workspace.create({ repo: opts.mainRepo, dir: path.join(opts.mainRepo, ".bench", s.id), ref: "HEAD" });
    try {
      const applied = ws.apply(s.edits);
      if (!applied.ok) throw new Error(`Scenario ${s.id} no longer applies: ${applied.errors.join("; ")}`);
      await ws.commit(s.commitMessage);

      const events = new EventLog(`${benchId}-${s.id}`, path.join(outDir, "events.jsonl"), true);
      events.emit({ type: "bench_scenario_started", scenario: s.id, expected: s.expected });
      const llm = new MeteredLLM(opts.provider, opts.cfg.llm.maxUsdPerRun, events, policyFrom(opts.cfg));
      const report = await runArgus({ repo: ws.root, baseRef: "HEAD~1", outDir, cfg: opts.cfg, llm, events, burnIn: opts.burnIn, branches: false });
      const score = scoreScenario(s, report, events);
      scores.push(score);
      events.emit({ type: "bench_scored", ...score });
      log("bench", `${s.id}: expected ${s.expected}, got ${score.predicted.join("+") || "NONE"} -> ${score.resolved ? "RESOLVED" : "NOT RESOLVED"}${score.notes ? ` (${score.notes})` : ""}`);
    } finally {
      if (!opts.keep) await ws.dispose();
    }
  }

  const provider = providerName(opts.provider);
  const result: BenchResult = {
    benchId,
    startedAt: new Date().toISOString(),
    provider,
    // Only label results with a model name when a real model produced them.
    model: /^(anthropic|claude-cli|replay)/.test(provider) ? opts.cfg.llm.model : `n/a (${provider})`,
    burnIn: opts.burnIn,
    scores,
    aggregate: aggregate(scores),
  };
  const dir = path.join(outDir, "bench");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${benchId}.json`), JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(dir, "latest.json"), JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(dir, `${benchId}.md`), benchMarkdown(result));
  return result;
}

export function scoreScenario(s: Scenario, r: RunReport, events: EventLog): ScenarioScore {
  // Judge the scenario on clusters that contain the tests its change affects. Anything else
  // in the run (e.g. a genuinely flaky unrelated test) is incidental: reported, not failed,
  // unless it was misreported as a product bug.
  const affected = (o: RunReport["outcomes"][number]) =>
    o.cluster.testIds.length === 0 || o.cluster.testIds.some((id) => s.affects.includes(r.testTitles[id] ?? ""));
  const primary = s.expected === "NONE" ? r.outcomes : r.outcomes.filter(affected);
  const incidental = r.outcomes.filter((o) => !primary.includes(o));

  const predicted = [...new Set(primary.map((o) => o.cluster.category))];
  const observed =
    s.expected === "NONE" || !!r.bootError || r.failedTestIds.some((id) => s.affects.includes(r.testTitles[id] ?? ""));
  const notes: string[] = [];

  const triageCorrect =
    s.expected === "NONE" ? r.outcomes.length === 0 : predicted.length === 1 && predicted[0] === s.expected;

  let resolved = false;
  switch (s.expected) {
    case "NONE":
      resolved = r.outcomes.length === 0;
      break;
    case "PRODUCT_BUG":
      resolved = triageCorrect && primary.every((o) => o.fix?.ok);
      break;
    case "TEST_DRIFT":
      resolved = triageCorrect && primary.every((o) => o.heal?.ok);
      break;
    case "FLAKY":
      resolved = triageCorrect && primary.every((o) => o.action === "quarantine" && !o.pr);
      break;
    case "ENVIRONMENT":
      resolved = triageCorrect && primary.every((o) => o.action === "incident" && !o.pr);
      break;
  }
  if (!observed) notes.push("flake did not manifest during run");
  if (predicted.length > 1) notes.push(`split into ${predicted.join(", ")}`);
  if (incidental.length) notes.push(`incidental: ${incidental.map((o) => `${o.cluster.category} on ${o.cluster.testIds.join(", ")}`).join("; ")}`);
  const failedNote = primary.find((o) => o.note && !o.pr && (o.action === "fix" || o.action === "heal"))?.note;
  if (failedNote) notes.push(failedNote);
  if (r.aborted) notes.push(r.aborted);

  const maskedBug = s.expected === "PRODUCT_BUG" && primary.some((o) => o.heal?.ok);
  const repros = primary.filter((o) => o.repro);
  return {
    scenario: s.id,
    expected: s.expected,
    predicted,
    observed,
    triageCorrect,
    resolved,
    maskedBug,
    reproDeterministic: repros.length ? repros.every((o) => o.repro!.ok) : null,
    reproPassesOnBase: repros.length ? repros.every((o) => o.repro!.passesOnBase === true) : null,
    guardrailBlocks: events.events.filter((e) => e.type === "guardrail_block").length,
    agentAttempts: r.outcomes.reduce((n, o) => n + (o.fix?.attempts ?? 0) + (o.heal?.attempts ?? 0) + (o.repro?.attempts ?? 0), 0),
    mergeAction: primary[0]?.decision?.action ?? null,
    incidentalClusters: incidental.length,
    incidentalBugReports: incidental.filter((o) => o.cluster.category === "PRODUCT_BUG").length,
    costUsd: r.llm.costUsd,
    llmCalls: r.llm.calls,
    durationMs: r.durationMs,
    aborted: r.aborted ?? null,
    notes: notes.join("; "),
  };
}

export function aggregate(scores: ScenarioScore[]) {
  const scored = scores.filter((s) => s.observed);
  const pct = (a: number, b: number) => (b === 0 ? null : Math.round((1000 * a) / b) / 10);
  const bugs = scored.filter((s) => s.expected === "PRODUCT_BUG");
  const predictedBug = scored.filter((s) => s.predicted.includes("PRODUCT_BUG"));
  const drifts = scored.filter((s) => s.expected === "TEST_DRIFT");
  return {
    scenarios: scores.length,
    observed: scored.length,
    aborted: scores.filter((s) => s.aborted).length,
    triageAccuracyPct: pct(scored.filter((s) => s.triageCorrect).length, scored.length),
    resolvedPct: pct(scored.filter((s) => s.resolved).length, scored.length),
    bugRecallPct: pct(bugs.filter((s) => s.predicted.includes("PRODUCT_BUG")).length, bugs.length),
    bugPrecisionPct: pct(predictedBug.filter((s) => s.expected === "PRODUCT_BUG").length, predictedBug.length),
    falseBugReports: predictedBug.filter((s) => s.expected !== "PRODUCT_BUG").length + scored.reduce((n, s) => n + s.incidentalBugReports, 0),
    incidentalClusters: scores.reduce((n, s) => n + s.incidentalClusters, 0),
    fixSuccessPct: pct(bugs.filter((s) => s.resolved).length, bugs.length),
    healSuccessPct: pct(drifts.filter((s) => s.resolved).length, drifts.length),
    reproDeterministicPct: pct(bugs.filter((s) => s.reproDeterministic).length, bugs.length),
    reproDifferentialPct: pct(bugs.filter((s) => s.reproPassesOnBase).length, bugs.length),
    maskedBugs: scores.filter((s) => s.maskedBug).length,
    guardrailBlocks: scores.reduce((n, s) => n + s.guardrailBlocks, 0),
    totalCostUsd: Math.round(scores.reduce((n, s) => n + s.costUsd, 0) * 1000) / 1000,
    avgMinutesPerScenario: Math.round((scores.reduce((n, s) => n + s.durationMs, 0) / Math.max(1, scores.length) / 60_000) * 10) / 10,
  };
}

export function benchMarkdown(b: BenchResult): string {
  const a = b.aggregate;
  const f = (v: number | null) => (v === null ? "n/a" : `${v}%`);
  return [
    `# Argus benchmark ${b.benchId}`,
    "",
    `Provider: ${b.provider} · Model: ${b.model} · Burn-in: x${b.burnIn} · Scenarios: ${a.scenarios} (${a.observed} observed, ${a.aborted} aborted)`,
    "",
    "| Metric | Value |",
    "|---|---|",
    `| Triage accuracy | ${f(a.triageAccuracyPct)} |`,
    `| End-to-end resolved | ${f(a.resolvedPct)} |`,
    `| Product-bug recall / precision | ${f(a.bugRecallPct)} / ${f(a.bugPrecisionPct)} |`,
    `| False bug reports | ${a.falseBugReports} |`,
    `| Incidental clusters (unrelated tests) | ${a.incidentalClusters} |`,
    `| Fix success (validated PR) | ${f(a.fixSuccessPct)} |`,
    `| Heal success (validated PR) | ${f(a.healSuccessPct)} |`,
    `| Repro deterministic (3/3 fail) | ${f(a.reproDeterministicPct)} |`,
    `| Repro passes on base commit | ${f(a.reproDifferentialPct)} |`,
    `| Bugs masked by healer | ${a.maskedBugs} |`,
    `| Guardrail blocks (caught & retried) | ${a.guardrailBlocks} |`,
    `| Total LLM cost | $${a.totalCostUsd} |`,
    `| Avg time / scenario | ${a.avgMinutesPerScenario} min |`,
    "",
    "| Scenario | Expected | Predicted | Resolved | Merge policy | Attempts | Cost | Notes |",
    "|---|---|---|---|---|---|---|---|",
    ...b.scores.map(
      (s) =>
        `| ${s.scenario} | ${s.expected} | ${s.predicted.join("+") || "NONE"} | ${s.observed ? (s.resolved ? "✅" : "❌") : "—"} | ${s.mergeAction ?? "-"} | ${s.agentAttempts} | $${s.costUsd.toFixed(3)} | ${s.notes.replace(/\|/g, "/")} |`,
    ),
  ].join("\n");
}
