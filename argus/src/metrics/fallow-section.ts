import fs from "node:fs";
import path from "node:path";
import type { ArgusEvent } from "./events.ts";
import { esc } from "./html.ts";

// Fallow on the dashboard: the clean-change score of the latest audited change, what it
// introduced, and how often Argus's own patches were rejected for clutter.

interface LatestFallow {
  cleanFilesPct: number;
  changedFiles: number;
  baseRef: string | null;
  verdict: string;
  introduced: { deadCode: number; duplication: number; complexity: number };
  inherited: { deadCode: number; duplication: number; complexity: number };
  findings: { category: string; path: string; line?: number; name?: string; introduced: boolean }[];
  judgement: { ok: boolean; reasons: string[] };
  thresholds: { minCleanFilesPct: number; maxIntroducedComplexity: number };
  at: string;
}

export function fallowSection(outDir: string, events: ArgusEvent[]): string {
  const file = path.join(outDir, "fallow", "latest.json");
  const patchBlocks = events.filter((e) => e.type === "guardrail_block").flatMap((e) => (e.violations as { rule: string }[]).filter((v) => v.rule.startsWith("fallow:")));
  if (!fs.existsSync(file)) {
    return `<h2>Fallow: agent clutter</h2><p class="note">No fallow audit yet. <code>npm run fallow</code> scores the current change.${patchBlocks.length ? ` Argus rejected ${patchBlocks.length} patch finding(s) for clutter.` : ""}</p>`;
  }
  const f: LatestFallow = JSON.parse(fs.readFileSync(file, "utf8"));
  const kpis: [string, string, string][] = [
    ["Clean-change score", `${f.cleanFilesPct}%`, `${f.judgement.ok ? "✅ pass" : "❌ fail"} · threshold ${f.thresholds.minCleanFilesPct}%`],
    ["New dead code", String(f.introduced.deadCode), `${f.inherited.deadCode} already in the codebase`],
    ["New duplicated blocks", String(f.introduced.duplication), `${f.inherited.duplication} already there`],
    ["New complex functions", String(f.introduced.complexity), `max ${f.thresholds.maxIntroducedComplexity} · ${f.inherited.complexity} already there`],
    ["Argus patches rejected for clutter", String(patchBlocks.length), "unused code or dependencies an agent added"],
  ];
  const added = f.findings.filter((x) => x.introduced);
  return `<h2>Fallow: agent clutter · ${f.changedFiles} changed files vs ${esc(f.baseRef ?? "base")} · ${esc(f.at.slice(0, 16).replace("T", " "))}</h2>
<div class="grid">${kpis.map(([k, v, s]) => `<div class="kpi"><span>${esc(k)}</span><b>${esc(v)}</b><span>${esc(s)}</span></div>`).join("")}</div>
<div class="wrap" style="margin-top:12px"><table><thead><tr><th>Introduced by this change</th><th>Where</th><th>What</th></tr></thead><tbody>
${added.map((x) => `<tr><td><code>${esc(x.category)}</code></td><td>${esc(x.path)}${x.line ? `:${x.line}` : ""}</td><td>${esc(x.name ?? "")}</td></tr>`).join("") || `<tr><td colspan="3" class="muted">Nothing introduced</td></tr>`}
</tbody></table></div>`;
}
