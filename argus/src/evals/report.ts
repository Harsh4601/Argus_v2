import type { EvalBaseline, EvalGateResult } from "./gate.ts";
import type { EvalRun } from "./runner.ts";

const pct = (v: number | null | undefined) => (v === null || v === undefined ? "n/a" : `${Math.round(v * 1000) / 10}%`);
const score = (v: number | null) => (v === null ? "n/a" : `${v.toFixed(2)}/5`);
const ms = (v: number | null) => (v === null ? "n/a" : `${(v / 1000).toFixed(1)}s`);
const usd = (v: number) => `$${v.toFixed(4)}`;
export const VERDICT_ICON = { pass: "✅", unstable: "⚠️", regression: "❌", error: "💥", not_recorded: "—" } as const;

export function evalMarkdown(r: EvalRun, baseline: EvalBaseline | null = null): string {
  const s = r.summary;
  const replay = r.mode === "replay";
  const p = s.projectedCostUsd;
  return [
    `# Eval run ${r.runId}: ${r.workflow}`,
    "",
    `Mode: **${r.mode}**${replay ? " (replayed from cassettes: $0; cost and latency as recorded live)" : ""} · Model: \`${r.model}\`${r.tools ? ` · Tools: ${r.tools === "mcp" ? "via MCP" : "direct"}` : ""} · Judge: ${r.judgeModel ? `\`${r.judgeModel}\` (${r.judgeMode})` : "off"} · k=${r.k} trials per case · ${s.cases} cases, ${s.trials} trials`,
    "",
    "| Metric | Value |",
    "|---|---|",
    `| Cases passing every trial | ${s.pass}/${s.cases} |`,
    `| Unstable (fail sometimes) | ${s.unstable} |`,
    `| Regressions (fail every time) | ${s.regression} |`,
    `| Errors / not recorded | ${s.error} / ${s.notRecorded} |`,
    `| Mean pass rate | ${pct(s.passRate)}${baseline ? ` (baseline ${pct(baseline.passRate)})` : ""} |`,
    `| Pass rate: happy / edge / negative | ${pct(s.passRateByCategory.happy)} / ${pct(s.passRateByCategory.edge)} / ${pct(s.passRateByCategory.negative)} |`,
    `| Valid trials | ${s.validTrials}/${s.trials} |`,
    `| Flagged trials: fallback / rate-limited / retried / errored | ${s.flagged.fallback} / ${s.flagged.rateLimited} / ${s.flagged.retried} / ${s.flagged.errored} |`,
    `| Valid trials failing a layer: deterministic / grounded / semantic / judge | ${s.failuresByLayer.deterministic} / ${s.failuresByLayer.grounded} / ${s.failuresByLayer.semantic} / ${s.failuresByLayer.judge} |`,
    `| Judge: trials graded / pass rate | ${s.judge.judgedTrials} / ${pct(s.judge.passRate)} |`,
    `| Judge mean scores: answers question / clarity / refusal quality | ${score(s.judge.meanScores.answersQuestion)} / ${score(s.judge.meanScores.clarity)} / ${score(s.judge.meanScores.refusalQuality)} |`,
    `| ${replay ? "Cost of the recorded live run" : "Cost of this run"} (assistant + judge) | ${usd(s.totalCostUsd)} (${usd(s.assistantCostUsd)} + ${usd(s.judge.costUsd)}; ${usd(s.costPerTrialUsd)} per trial) |`,
    `| Actually spent by this run | ${usd(s.actualSpendUsd)} |`,
    `| Cost per CI tier: every PR / prompt or model change (k=3) / full live run (k=5) | $0 / ${usd(p.promptOrModelChange)} / ${usd(p.nightly)} |`,
    `| Latency p50 / p95 | ${ms(s.latencyMs.p50)} / ${ms(s.latencyMs.p95)} |`,
    `| Tokens in / out | ${s.tokens.input} / ${s.tokens.output} |`,
    `| Models that answered | ${s.models.join(", ") || "n/a"} |`,
    "",
    `| Case | Category | Verdict | Pass rate${baseline ? " (baseline)" : ""} | Consistency | Tool-path consistency | Cost/trial | Failing checks |`,
    "|---|---|---|---|---|---|---|---|",
    ...r.cases.map((c) => {
      const was = baseline?.cases[c.id];
      const failing =
        Object.entries(c.failingChecks)
          .map(([k, n]) => `${k} (${n})`)
          .join(", ") || (c.trials.find((t) => t.error)?.error?.slice(0, 80) ?? "");
      return `| ${c.id} | ${c.category} | ${VERDICT_ICON[c.verdict]} ${c.verdict} | ${c.passes}/${c.validTrials}${was !== undefined ? ` (${pct(was)})` : ""} | ${pct(c.consistency)} | ${pct(c.toolPathConsistency)} | ${usd(c.costPerTrialUsd)} | ${failing.replace(/\|/g, "/")} |`;
    }),
  ].join("\n");
}

export function gateMarkdown(g: EvalGateResult, hasBaseline: boolean): string {
  return [
    `## Gate: ${g.ok ? "✅ PASS" : "❌ FAIL"}${hasBaseline ? " (compared with the stored baseline)" : " (no baseline yet: failing on regressions and errors only)"}`,
    ...g.failures.map((f) => `- ❌ ${f}`),
    ...g.warnings.map((w) => `- ⚠️ ${w}`),
  ].join("\n");
}
