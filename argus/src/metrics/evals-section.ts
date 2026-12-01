import fs from "node:fs";
import path from "node:path";
import type { CalibrationReport } from "../evals/calibration.ts";
import type { EvalBaseline } from "../evals/gate.ts";
import { VERDICT_ICON } from "../evals/report.ts";
import type { CaseResult, EvalRun, TrialResult } from "../evals/runner.ts";
import type { ArgusEvent } from "./events.ts";

// The AI-evals part of the dashboard. Status (pass / unstable / regression) always pairs
// its color with an icon and a word; every mark has a hover title; exact numbers live in
// the tables next to the bars.

export const EVALS_CSS = `
.pill{display:inline-flex;gap:4px;align-items:center;font-size:12px;padding:1px 8px;border-radius:999px;border:1px solid var(--line);white-space:nowrap}
.pill.pass{color:var(--ok)}.pill.regression,.pill.error{color:var(--bad)}.pill.unstable{color:var(--warn)}.pill.not_recorded{color:var(--muted)}
.dots{display:flex;gap:3px}.dot{display:inline-grid;place-items:center;width:18px;height:18px;border-radius:4px;font-size:11px;border:1px solid var(--line);cursor:default}
.dot.ok{color:var(--ok)}.dot.bad{color:var(--bad)}.dot.na{color:var(--muted)}
.delta{font-size:12px}.cases td{font-size:13px}.cases .desc{color:var(--muted);font-size:12px}
.cases td:first-child{min-width:260px;max-width:320px}.cases td:last-child{min-width:220px}
.checks{display:grid;gap:2px}.checks code{font-size:12px;overflow-wrap:anywhere}
.note{background:var(--card);border:1px dashed var(--line);border-radius:10px;padding:12px 14px;color:var(--muted)}`;

export function evalsSection(outDir: string, events: ArgusEvent[], baseline: EvalBaseline | null): string {
  const file = path.join(outDir, "evals", "latest.json");
  if (!fs.existsSync(file)) {
    return `<h2>AI evals</h2><p class="note">No eval run yet. <code>npm run evals:record</code> runs the golden dataset live and records it; <code>npm run evals</code> replays it for $0.</p>`;
  }
  const run: EvalRun = JSON.parse(fs.readFileSync(file, "utf8"));
  const calFile = path.join(outDir, "evals", "calibration.json");
  const cal: CalibrationReport | null = fs.existsSync(calFile) ? JSON.parse(fs.readFileSync(calFile, "utf8")) : null;
  const s = run.summary;
  const replay = run.mode === "replay";

  const delta = baseline && s.passRate !== null ? s.passRate - baseline.passRate : null;
  const kpis: [string, string, string][] = [
    ["Cases passing every trial", `${s.pass}/${s.cases}`, `${s.unstable} unstable · ${s.regression} regressions`],
    ["Mean pass rate", pct(s.passRate), baseline ? `baseline ${pct(baseline.passRate)} (${delta! >= 0 ? "+" : ""}${pp(delta!)})` : "no baseline yet"],
    ["Judge pass rate", pct(s.judge.passRate), s.judge.judgedTrials ? `${s.judge.judgedTrials} graded · clarity ${num(s.judge.meanScores.clarity)}/5` : "judge off or nothing graded"],
    [replay ? "Cost per run (recorded)" : "Cost per run", money(s.totalCostUsd), `${money(s.costPerTrialUsd)} per trial · spent now ${money(s.actualSpendUsd)}`],
    ["Nightly run (k=5)", money(s.projectedCostUsd.nightly), `prompt change (k=3) ${money(s.projectedCostUsd.promptOrModelChange)} · PR $0`],
    ["Latency p50 / p95", `${sec(s.latencyMs.p50)} / ${sec(s.latencyMs.p95)}`, replay ? "replay: latency from the live run is not re-measured" : "per answer, live"],
    ["Flagged trials", String(s.flagged.fallback + s.flagged.rateLimited + s.flagged.retried + s.flagged.errored), `${s.flagged.fallback} fallback · ${s.flagged.rateLimited} rate-limited · ${s.flagged.retried} retried · ${s.flagged.errored} errored`],
  ];
  if (cal) kpis.push(["Judge vs human", pct(cal.passAgreement), `kappa ${cal.kappa === null ? "n/a" : cal.kappa.toFixed(2)} · ${cal.labeled} labelled answers`]);

  const byCategory = Object.fromEntries(Object.entries(s.passRateByCategory).map(([k, v]) => [k, v ?? 0]));
  const byLayer = s.failuresByLayer as Record<string, number>;
  const history = events.filter((e) => e.type === "eval_run").slice(-15).reverse();

  return `<h2>AI evals · ${esc(run.workflow)} · ${esc(run.model)} · judge ${esc(run.judgeModel ?? "off")} · ${esc(run.mode)} · k=${run.k}</h2>
<div class="grid">${kpis.map(([k, v, sub]) => `<div class="kpi"><span>${esc(k)}</span><b>${esc(v)}</b><span>${esc(sub)}</span></div>`).join("")}</div>
<div class="two">
<div><h2>Pass rate by category</h2><div class="card">${hbars(byCategory, (v) => pct(v), 1)}</div></div>
<div><h2>Valid trials failing each layer (cheapest first)</h2><div class="card">${hbars(byLayer, String)}</div></div>
</div>
<h2>Cases (${run.k} trials each)</h2>
<div class="wrap"><table class="cases"><thead><tr><th>Case</th><th>Verdict</th><th>Trials</th><th>Pass rate</th><th>Consistency</th><th>Same tools</th><th>Judge (aq/cl/rq)</th><th>Cost/trial</th><th>p50</th><th>Failing checks</th></tr></thead><tbody>
${run.cases.map((c) => caseRow(c, baseline)).join("")}
</tbody></table></div>
<h2>Eval run history</h2>
<div class="wrap"><table><thead><tr><th>Run</th><th>When</th><th>Mode</th><th>Model</th><th>k</th><th>Pass rate</th><th>Passing cases</th><th>Cost per run</th><th>Spent</th></tr></thead><tbody>
${history.map((e) => `<tr><td>${esc(String(e.runId))}</td><td>${esc(e.ts.slice(0, 16).replace("T", " "))}</td><td>${esc(String(e.mode))}</td><td>${esc(String(e.model))}</td><td>${e.k}</td><td>${pct(e.passRate as number | null)}</td><td>${e.pass}/${e.cases}</td><td>${money(Number(e.totalCostUsd ?? 0))}</td><td>${money(Number(e.actualSpendUsd ?? 0))}</td></tr>`).join("") || `<tr><td colspan="9" class="muted">No runs logged</td></tr>`}
</tbody></table></div>`;
}

function caseRow(c: CaseResult, baseline: EvalBaseline | null): string {
  const was = baseline?.cases[c.id];
  const judged = c.trials.filter((t) => t.judge);
  const avg = (f: (t: TrialResult) => number | null) => {
    const xs = judged.map(f).filter((x): x is number => x !== null);
    return xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1) : "-";
  };
  const judge = judged.length ? `${avg((t) => t.judge!.scores.answersQuestion)}/${avg((t) => t.judge!.scores.clarity)}/${avg((t) => t.judge!.scores.refusalQuality)}` : "—";
  const failing = Object.keys(c.failingChecks).length
    ? `<div class="checks">${Object.entries(c.failingChecks).map(([k, n]) => `<span><code>${esc(k)}</code> ×${n}</span>`).join("")}</div>`
    : `<span class="muted">${esc(c.trials.find((t) => t.error)?.error?.slice(0, 90) ?? "")}</span>`;
  const flags = [...new Set(c.trials.flatMap((t) => t.flags.filter((f) => f !== "replayed")))];
  return `<tr><td><b>${esc(c.id)}</b> <span class="muted">${esc(c.category)}</span><div class="desc">${esc(c.description)}</div></td>
<td><span class="pill ${c.verdict}">${VERDICT_ICON[c.verdict]} ${esc(c.verdict.replace("_", " "))}</span>${flags.length ? `<div class="desc">${esc(flags.join(", "))}</div>` : ""}</td>
<td><div class="dots">${c.trials.map(dot).join("")}</div></td>
<td>${c.passes}/${c.validTrials}${was !== undefined ? `<div class="delta muted">baseline ${pct(was)}</div>` : ""}</td>
<td>${pct(c.consistency)}</td><td>${pct(c.toolPathConsistency)}</td><td>${judge}</td><td>${money(c.costPerTrialUsd)}</td><td>${sec(c.latencyP50Ms)}</td><td>${failing}</td></tr>`;
}

/** One square per trial: ✓ / ✗ / – with the trial's failing checks and answer on hover. */
function dot(t: TrialResult): string {
  const failed = t.checks.filter((ch) => !ch.pass).map((ch) => `${ch.id}: ${ch.detail}`);
  const tip = [`Trial ${t.trial}: ${t.status === "valid" ? (t.pass ? "pass" : "fail") : t.status}`, `Tools: ${t.toolPath}`, ...failed, t.error ?? "", `Answer: ${t.answer.slice(0, 300)}`].filter(Boolean).join("\n");
  const [cls, glyph] = t.status !== "valid" ? ["na", "–"] : t.pass ? ["ok", "✓"] : ["bad", "✗"];
  return `<span class="dot ${cls}" title="${esc(tip)}" aria-label="${esc(tip.split("\n")[0])}">${glyph}</span>`;
}

function hbars(data: Record<string, number>, fmt: (v: number) => string, max?: number): string {
  const entries = Object.entries(data);
  if (!entries.length) return `<p class="muted">No data yet</p>`;
  const top = max ?? Math.max(1, ...entries.map(([, v]) => v));
  return entries
    .map(([k, v]) => `<div class="bar" title="${esc(`${k}: ${fmt(v)}`)}"><em>${esc(k)}</em><i style="width:${Math.max(4, (200 * v) / top)}px"></i><span>${fmt(v)}</span></div>`)
    .join("");
}

const pct = (v: number | null | undefined) => (v === null || v === undefined ? "n/a" : `${Math.round(v * 1000) / 10}%`);
const pp = (v: number) => `${Math.round(v * 1000) / 10} pts`;
const num = (v: number | null) => (v === null ? "n/a" : v.toFixed(1));
const money = (v: number) => (v === 0 ? "$0" : v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`);
const sec = (v: number | null) => (v === null ? "n/a" : `${(v / 1000).toFixed(1)}s`);

function esc(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}
