import fs from "node:fs";
import path from "node:path";
import type { ArgusConfig } from "./config.ts";
import type { Violation } from "./guardrails/policy.ts";
import { exec } from "./util/exec.ts";

/**
 * Fallow (static analysis for TS/JS) applied to the clutter coding agents tend to leave:
 * files nothing imports, exports nobody uses, dependencies nothing needs, copy-pasted
 * blocks. `fallow audit` compares a change with its base and attributes every finding as
 * introduced or inherited, so a change is judged only on what it adds.
 */

interface FallowFinding {
  /** e.g. unused_files, unused_exports, unused_dependencies, duplication, complexity */
  category: string;
  path: string;
  line?: number;
  name?: string;
  introduced: boolean;
}

interface Counts {
  deadCode: number;
  duplication: number;
  complexity: number;
}

interface FallowAudit {
  verdict: "pass" | "warn" | "fail";
  baseRef: string | null;
  changedFiles: number;
  findings: FallowFinding[];
  introduced: Counts;
  inherited: Counts;
  /** Changed files that add no clutter (dead code or duplication), as a percentage. */
  cleanFilesPct: number;
  elapsedMs: number;
}

interface FallowJudgement {
  ok: boolean;
  reasons: string[];
}

type Json = Record<string, any>;

const CLUTTER = (f: FallowFinding) => f.introduced && f.category !== "complexity";

/** Dead-code findings: every array under `dead_code` whose items carry an `introduced` flag. */
function deadCodeFindings(deadCode: Json = {}): FallowFinding[] {
  return Object.entries(deadCode).flatMap(([category, items]) =>
    Array.isArray(items)
      ? items
          .filter((it: Json) => it && typeof it === "object" && "introduced" in it)
          .map((it: Json) => {
            const at = it.locations?.[0] ?? it;
            return { category, path: at.path ?? "", line: at.line, name: it.export_name ?? it.package_name ?? it.name, introduced: !!it.introduced };
          })
      : [],
  );
}

function cloneFindings(groups: Json[] = []): FallowFinding[] {
  return groups.flatMap((g) =>
    (g.instances ?? []).map((inst: Json) => ({ category: "duplication", path: inst.file, line: inst.start_line, name: `${g.line_count}-line clone ${g.fingerprint}`, introduced: !!g.introduced })),
  );
}

function complexityFindings(findings: Json[] = []): FallowFinding[] {
  return findings.map((f) => ({ category: "complexity", path: f.path, line: f.line, name: `${f.name} (cyclomatic ${f.cyclomatic}, cognitive ${f.cognitive})`, introduced: !!f.introduced }));
}

const counts = (a: Json, kind: "introduced" | "inherited"): Counts => ({
  deadCode: a[`dead_code_${kind}`] ?? 0,
  duplication: a[`duplication_${kind}`] ?? 0,
  complexity: a[`complexity_${kind}`] ?? 0,
});

/** Turns fallow's audit JSON into findings with a category, a location and an introduced flag. */
export function parseAudit(r: Json): FallowAudit {
  const findings = [...deadCodeFindings(r.dead_code), ...cloneFindings(r.duplication?.clone_groups), ...complexityFindings(r.complexity?.findings)];
  const changed = Number(r.changed_files_count ?? 0);
  const dirty = new Set(findings.filter(CLUTTER).map((f) => f.path)).size;
  return {
    verdict: r.verdict,
    baseRef: r.base_ref ?? null,
    changedFiles: changed,
    findings,
    introduced: counts(r.attribution ?? {}, "introduced"),
    inherited: counts(r.attribution ?? {}, "inherited"),
    cleanFilesPct: changed === 0 ? 100 : Math.round((1000 * Math.max(0, changed - dirty)) / changed) / 10,
    elapsedMs: Number(r.elapsed_ms ?? 0),
  };
}

/** Runs `fallow audit` in a checkout. `base` defaults to fallow's own resolution (merge-base with main). */
export async function runFallowAudit(opts: { cwd: string; base?: string }): Promise<FallowAudit> {
  const bin = path.join(opts.cwd, "node_modules", ".bin", "fallow");
  if (!fs.existsSync(bin)) throw new Error(`fallow is not installed at ${bin} (npm install)`);
  const args = ["audit", "--quiet", "--format", "json", ...(opts.base ? ["--base", opts.base] : [])];
  const r = await exec(bin, args, { cwd: opts.cwd, timeoutMs: 120_000 });
  // 0 = pass/warn, 1 = fail (findings), 2 = invalid input or runtime error.
  let json: Record<string, any>;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    throw new Error(`fallow audit failed (exit ${r.code}): ${(r.stderr || r.stdout).slice(0, 500)}`);
  }
  if (json.error) throw new Error(`fallow audit error (exit ${json.exit_code ?? r.code}): ${json.message}`);
  return parseAudit(json);
}

/** The PR gate: a clean-change score with an acceptable threshold, plus a cap on new complexity. */
export function judgeFallow(a: FallowAudit, t: ArgusConfig["fallow"]): FallowJudgement {
  const reasons: string[] = [];
  if (a.cleanFilesPct < t.minCleanFilesPct) {
    reasons.push(`clean-change score ${a.cleanFilesPct}% is below ${t.minCleanFilesPct}% (${a.introduced.deadCode} new dead-code finding(s), ${a.introduced.duplication} new clone group(s))`);
  }
  if (a.introduced.complexity > t.maxIntroducedComplexity) {
    reasons.push(`${a.introduced.complexity} new high-complexity function(s), more than ${t.maxIntroducedComplexity}`);
  }
  return { ok: reasons.length === 0, reasons };
}

/** For Argus's own patches: any clutter the patch adds is a guardrail violation, like editing a frozen expectation. */
export function clutterViolations(a: FallowAudit): Violation[] {
  return a.findings.filter(CLUTTER).map((f) => ({
    rule: `fallow:${f.category.replace(/_/g, "-")}`,
    file: f.path,
    detail: `${describe(f)} added by this patch. Remove it, or use it.`,
  }));
}

function describe(f: FallowFinding): string {
  const at = f.line ? `:${f.line}` : "";
  switch (f.category) {
    case "unused_files":
      return `${f.path} is a new file nothing imports`;
    case "unused_exports":
    case "unused_types":
      return `export \`${f.name}\` (${f.path}${at}) is never imported`;
    case "unused_dependencies":
    case "unused_dev_dependencies":
      return `dependency \`${f.name}\` is not used by any code`;
    case "duplication":
      return `duplicated code at ${f.path}${at} (${f.name})`;
    default:
      return `${f.category.replace(/_/g, " ")}: ${f.name ?? ""} at ${f.path}${at}`;
  }
}

export function fallowMarkdown(a: FallowAudit, j: FallowJudgement, t: ArgusConfig["fallow"]): string {
  const added = a.findings.filter((f) => f.introduced);
  return [
    `## Fallow: ${j.ok ? "✅ PASS" : "❌ FAIL"} · clean-change score ${a.cleanFilesPct}% (threshold ${t.minCleanFilesPct}%)`,
    "",
    `Base \`${a.baseRef ?? "auto"}\` · ${a.changedFiles} changed file(s) · fallow verdict: ${a.verdict}`,
    "",
    "| | Introduced by this change | Already there |",
    "|---|---|---|",
    `| Dead code (unused files, exports, types, dependencies) | ${a.introduced.deadCode} | ${a.inherited.deadCode} |`,
    `| Duplicated blocks | ${a.introduced.duplication} | ${a.inherited.duplication} |`,
    `| High-complexity functions | ${a.introduced.complexity} (max ${t.maxIntroducedComplexity}) | ${a.inherited.complexity} |`,
    "",
    ...(added.length ? ["**Introduced:**", ...added.slice(0, 30).map((f) => `- \`${f.category}\` ${describe(f)}`)] : ["Nothing introduced."]),
    ...j.reasons.map((r) => `- ❌ ${r}`),
  ].join("\n");
}

/**
 * Patch-time check used by the healer and fixer, inside the patch's worktree: the patch is
 * the uncommitted diff against the worktree's HEAD. A fallow failure is reported as a
 * violation too, so a broken analyser can't silently wave patches through.
 */
export async function clutterCheck(worktree: string, cfg: ArgusConfig): Promise<Violation[]> {
  if (!cfg.fallow.rejectPatchesWithClutter) return [];
  try {
    return clutterViolations(await runFallowAudit({ cwd: worktree, base: "HEAD" }));
  } catch (err) {
    return [{ rule: "fallow:error", detail: `fallow could not analyse the patch: ${(err as Error).message}` }];
  }
}

/** What `argus fallow` saves for the dashboard (.argus/fallow/latest.json). */
export function fallowRecord(a: FallowAudit, judgement: FallowJudgement, thresholds: ArgusConfig["fallow"]) {
  return { ...a, judgement, thresholds, at: new Date().toISOString() };
}
