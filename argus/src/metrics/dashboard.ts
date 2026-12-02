import fs from "node:fs";
import path from "node:path";
import type { BenchResult } from "../bench/run.ts";
import type { EvalBaseline } from "../evals/gate.ts";
import { readEvents, type ArgusEvent } from "./events.ts";
import { esc } from "./html.ts";
import { EVALS_CSS, evalsSection } from "./evals-section.ts";
import { fallowSection } from "./fallow-section.ts";
import { mcpSection } from "./mcp-section.ts";

/**
 * Builds a single self-contained HTML dashboard from the event log and the latest
 * benchmark. Production metrics (AI-PR merge rate, human-confirmed false positives)
 * come from `argus feedback` events recorded when humans act on Argus's output.
 */
export function buildDashboard(outDir: string, opts: { evalBaseline?: EvalBaseline | null } = {}): string {
  const events = readEvents(path.join(outDir, "events.jsonl"));
  const benchFile = path.join(outDir, "bench", "latest.json");
  const bench: BenchResult | null = fs.existsSync(benchFile) ? JSON.parse(fs.readFileSync(benchFile, "utf8")) : null;

  const by = (t: string) => events.filter((e) => e.type === t);
  const triage = by("triage");
  const prs = by("pr_proposed");
  const feedback = by("human_feedback");
  const llm = by("llm_call");
  const runs = by("run_completed");

  const catCounts = countBy(triage, (e) => String(e.category));
  const costByAgent = sumBy(llm, (e) => String(e.agent), (e) => Number(e.costUsd ?? 0));
  const prActions = countBy(prs, (e) => String(e.action));
  const prFeedback = feedback.filter((e) => e.kind === "pr");
  const merged = prFeedback.filter((e) => e.verdict === "merged").length;
  const triageFeedback = feedback.filter((e) => e.kind === "triage");
  const wrongTriage = triageFeedback.filter((e) => e.verdict === "incorrect").length;
  const latencies = llm.map((e) => Number(e.latencyMs ?? 0)).filter((n) => n > 0).sort((a, b) => a - b);
  const p50 = latencies.length ? latencies[Math.floor(latencies.length / 2)] : 0;
  const totalCost = llm.reduce((n, e) => n + Number(e.costUsd ?? 0), 0);
  const bugsCaught = triage.filter((e) => e.category === "PRODUCT_BUG").length;
  const reproOk = by("repro_validated").length;
  const blocks = by("guardrail_block");

  const kpis: [string, string, string][] = [
    ["Runs", String(runs.length), "Argus pipeline executions"],
    ["Bug clusters caught", String(bugsCaught), `${reproOk} with validated repro`],
    ["PRs proposed", String(prs.length), Object.entries(prActions).map(([k, v]) => `${v} ${k}`).join(", ") || "—"],
    ["AI-PR merge rate", prFeedback.length ? `${Math.round((100 * merged) / prFeedback.length)}%` : "—", `${merged}/${prFeedback.length} with human verdict`],
    ["Triage false positives", triageFeedback.length ? `${Math.round((100 * wrongTriage) / triageFeedback.length)}%` : "—", `${wrongTriage}/${triageFeedback.length} marked incorrect`],
    ["Guardrail blocks", String(blocks.length), "Unsafe patches rejected"],
    ["LLM spend", `$${totalCost.toFixed(2)}`, `${llm.length} calls, p50 ${(p50 / 1000).toFixed(1)}s`],
  ];

  const recent = runs.slice(-15).reverse();
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Argus Dashboard</title>
<style>${EVALS_CSS}
:root{--bg:#f7f8fa;--card:#fff;--ink:#141a26;--muted:#5d6678;--line:#e3e6ec;--accent:#3355e0;--ok:#11845b;--bad:#c23b2e;--warn:#a86400}
@media (prefers-color-scheme:dark){:root{--bg:#0f131a;--card:#171c25;--ink:#e7eaf0;--muted:#98a1b3;--line:#2a313d;--accent:#7d97ff;--ok:#4cc38a;--bad:#ff7b6e;--warn:#e0a54a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:1100px;margin:0 auto;padding:24px 16px}h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;margin:28px 0 10px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.sub{color:var(--muted);margin:0 0 20px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px}
.kpi{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px}.kpi b{display:block;font-size:24px;margin:2px 0}.kpi span{color:var(--muted);font-size:12px}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{padding:8px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}th{font-size:12px;color:var(--muted);font-weight:600}
.wrap{overflow-x:auto}.bar{display:flex;align-items:center;gap:8px;margin:6px 0}.bar i{display:block;height:10px;border-radius:5px;background:var(--accent)}
.bar em{font-style:normal;color:var(--muted);min-width:110px}.ok{color:var(--ok)}.bad{color:var(--bad)}.muted{color:var(--muted)}
.two{display:grid;grid-template-columns:1fr 1fr;gap:12px}@media(max-width:720px){.two{grid-template-columns:1fr}}.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px}
</style></head><body><main>
<h1>Argus: autonomous QA and AI evals</h1>
<p class="sub">Generated ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC from ${events.length} events</p>
<div class="grid">${kpis.map(([k, v, s]) => `<div class="kpi"><span>${esc(k)}</span><b>${esc(v)}</b><span>${esc(s)}</span></div>`).join("")}</div>
${evalsSection(outDir, events, opts.evalBaseline ?? null)}
${mcpSection(outDir)}
${fallowSection(outDir, events)}
${bench ? benchSection(bench) : `<h2>Benchmark</h2><p class="muted">No benchmark yet. Run <code>npm run bench</code>.</p>`}
<div class="two">
<div><h2>Failure categories (triage)</h2><div class="card">${bars(catCounts)}</div></div>
<div><h2>LLM cost by agent</h2><div class="card">${bars(costByAgent, (v) => `$${v.toFixed(3)}`)}</div></div>
</div>
<h2>Recent runs</h2>
<div class="wrap"><table><thead><tr><th>Run</th><th>When</th><th>Clusters</th><th>Duration</th><th>Cost</th></tr></thead><tbody>
${recent.map((r) => `<tr><td>${esc(r.runId)}</td><td>${esc(r.ts.slice(0, 16).replace("T", " "))}</td><td>${r.clusters}</td><td>${(Number(r.durationMs) / 1000).toFixed(0)}s</td><td>$${Number(r.costUsd).toFixed(3)}</td></tr>`).join("") || `<tr><td colspan="5" class="muted">No runs yet</td></tr>`}
</tbody></table></div>
<h2>Guardrail interventions</h2>
<div class="wrap"><table><thead><tr><th>Run</th><th>Agent</th><th>Rule</th><th>Detail</th></tr></thead><tbody>
${blocks.slice(-20).reverse().flatMap((b) => (b.violations as { rule: string; detail: string }[]).map((v) => `<tr><td>${esc(b.runId)}</td><td>${esc(String(b.agent))}</td><td><code>${esc(v.rule)}</code></td><td>${esc(v.detail)}</td></tr>`)).join("") || `<tr><td colspan="4" class="muted">None recorded</td></tr>`}
</tbody></table></div>
</main></body></html>`;
  const file = path.join(outDir, "dashboard.html");
  fs.writeFileSync(file, html);
  return file;
}

function benchSection(b: BenchResult): string {
  const a = b.aggregate;
  const f = (v: number | null) => (v === null ? "n/a" : `${v}%`);
  const cells: [string, string][] = [
    ["Triage accuracy", f(a.triageAccuracyPct)],
    ["Resolved end-to-end", f(a.resolvedPct)],
    ["Bug recall / precision", `${f(a.bugRecallPct)} / ${f(a.bugPrecisionPct)}`],
    ["Fix success", f(a.fixSuccessPct)],
    ["Heal success", f(a.healSuccessPct)],
    ["Repro deterministic", f(a.reproDeterministicPct)],
    ["Bugs masked by healer", String(a.maskedBugs)],
    ["Bench cost", `$${a.totalCostUsd}`],
  ];
  return `<h2>Benchmark · ${esc(b.benchId)} · ${esc(b.provider)} · ${esc(b.model)}</h2>
<div class="grid">${cells.map(([k, v]) => `<div class="kpi"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join("")}</div>
<div class="wrap" style="margin-top:12px"><table><thead><tr><th>Scenario</th><th>Expected</th><th>Predicted</th><th>Result</th><th>Merge policy</th><th>Cost</th><th>Notes</th></tr></thead><tbody>
${b.scores.map((s) => `<tr><td>${esc(s.scenario)}</td><td>${s.expected}</td><td>${s.predicted.join(" + ") || "NONE"}</td><td class="${s.resolved ? "ok" : s.observed ? "bad" : "muted"}">${s.observed ? (s.resolved ? "resolved" : "not resolved") : "not observed"}</td><td>${s.mergeAction ?? "—"}</td><td>$${s.costUsd.toFixed(3)}</td><td class="muted">${esc(s.notes)}</td></tr>`).join("")}
</tbody></table></div>`;
}

function bars(data: Record<string, number>, fmt: (v: number) => string = String): string {
  const entries = Object.entries(data).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return `<p class="muted">No data yet</p>`;
  const max = Math.max(...entries.map(([, v]) => v));
  return entries.map(([k, v]) => `<div class="bar"><em>${esc(k)}</em><i style="width:${Math.max(4, (200 * v) / max)}px"></i><span>${fmt(v)}</span></div>`).join("");
}

function countBy(events: ArgusEvent[], key: (e: ArgusEvent) => string) {
  return events.reduce<Record<string, number>>((acc, e) => ((acc[key(e)] = (acc[key(e)] ?? 0) + 1), acc), {});
}

function sumBy(events: ArgusEvent[], key: (e: ArgusEvent) => string, val: (e: ArgusEvent) => number) {
  return events.reduce<Record<string, number>>((acc, e) => ((acc[key(e)] = (acc[key(e)] ?? 0) + val(e)), acc), {});
}
