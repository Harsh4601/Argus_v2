import type { EvalRun } from "./runner.ts";

const pct = (v: number | null) => (v === null ? "n/a" : `${Math.round(v * 1000) / 10}%`);
const score = (v: number | null) => (v === null ? "n/a" : `${v.toFixed(2)}/5`);
const ms = (v: number | null) => (v === null ? "n/a" : `${(v / 1000).toFixed(1)}s`);
const ICON = { pass: "✅", unstable: "⚠️", regression: "❌", error: "💥", not_recorded: "—" } as const;

export function evalMarkdown(r: EvalRun): string {
  const s = r.summary;
  const replay = r.mode === "replay" ? " (replayed from cassettes: $0, latency not measured)" : "";
  return [
    `# Eval run ${r.runId}: ${r.workflow}`,
    "",
    `Mode: **${r.mode}**${replay} · Model: \`${r.model}\` · Judge: ${r.judgeModel ? `\`${r.judgeModel}\` (${r.judgeMode})` : "off"} · k=${r.k} trials per case · ${s.cases} cases, ${s.trials} trials`,
    "",
    "| Metric | Value |",
    "|---|---|",
    `| Cases passing every trial | ${s.pass}/${s.cases} |`,
    `| Unstable (fail sometimes) | ${s.unstable} |`,
    `| Regressions (fail every time) | ${s.regression} |`,
    `| Errors / not recorded | ${s.error} / ${s.notRecorded} |`,
    `| Mean pass rate | ${pct(s.passRate)} |`,
    `| Pass rate: happy / edge / negative | ${pct(s.passRateByCategory.happy)} / ${pct(s.passRateByCategory.edge)} / ${pct(s.passRateByCategory.negative)} |`,
    `| Valid trials | ${s.validTrials}/${s.trials} |`,
    `| Flagged trials: fallback / rate-limited / retried / errored | ${s.flagged.fallback} / ${s.flagged.rateLimited} / ${s.flagged.retried} / ${s.flagged.errored} |`,
    `| Valid trials failing a layer: deterministic / grounded / semantic / judge | ${s.failuresByLayer.deterministic} / ${s.failuresByLayer.grounded} / ${s.failuresByLayer.semantic} / ${s.failuresByLayer.judge} |`,
    `| Judge: trials graded / pass rate | ${s.judge.judgedTrials} / ${pct(s.judge.passRate)} |`,
    `| Judge mean scores: answers question / clarity / refusal quality | ${score(s.judge.meanScores.answersQuestion)} / ${score(s.judge.meanScores.clarity)} / ${score(s.judge.meanScores.refusalQuality)} |`,
    `| Total cost (assistant + judge) | $${s.totalCostUsd.toFixed(4)} ($${s.assistantCostUsd.toFixed(4)} + $${s.judge.costUsd.toFixed(4)}; $${s.costPerTrialUsd.toFixed(4)} per trial) |`,
    `| Latency p50 / p95 | ${ms(s.latencyMs.p50)} / ${ms(s.latencyMs.p95)} |`,
    `| Tokens in / out | ${s.tokens.input} / ${s.tokens.output} |`,
    `| Models that answered | ${s.models.join(", ") || "n/a"} |`,
    "",
    "| Case | Category | Verdict | Pass rate | Consistency | Tool-path consistency | Failing checks |",
    "|---|---|---|---|---|---|---|",
    ...r.cases.map(
      (c) =>
        `| ${c.id} | ${c.category} | ${ICON[c.verdict]} ${c.verdict} | ${c.passes}/${c.validTrials} | ${pct(c.consistency)} | ${pct(c.toolPathConsistency)} | ${
          Object.entries(c.failingChecks)
            .map(([k, n]) => `${k} (${n})`)
            .join(", ") || (c.trials.find((t) => t.error)?.error?.slice(0, 80).replace(/\|/g, "/") ?? "")
        } |`,
    ),
  ].join("\n");
}
