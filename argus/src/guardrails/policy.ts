import { RISK_ORDER, type ArgusConfig, type RiskLevel } from "../config.ts";
import { matchesAny, globToRegExp } from "../util/glob.ts";
import type { FileChange } from "../workspace.ts";

/**
 * The autonomy policy. Agents propose; this module decides what they're allowed to
 * do. Every rule here exists because an unconstrained agent would happily take the
 * shortcut it blocks (e.g. "fix" a failing payroll test by editing the expected total).
 */

export interface Violation {
  rule: string;
  file?: string;
  detail: string;
}

export function riskOf(file: string, cfg: ArgusConfig): { risk: RiskLevel; reason: string } {
  for (const z of cfg.riskZones) {
    if (globToRegExp(z.pattern).test(file)) return { risk: z.risk, reason: z.reason };
  }
  return { risk: "medium", reason: "Unclassified path" };
}

export function maxRisk(files: string[], cfg: ArgusConfig): RiskLevel {
  return files.reduce<RiskLevel>((acc, f) => {
    const r = riskOf(f, cfg).risk;
    return RISK_ORDER.indexOf(r) > RISK_ORDER.indexOf(acc) ? r : acc;
  }, "low");
}

const ASSERTION_RE = /\bexpect(?:\.soft)?\s*\(/g;
const TEST_DECL_RE = /\btest\s*\(/g;
const MATCHER_ARGS_RE = /\.(toHaveText|toContainText|toBe|toEqual|toStrictEqual|toHaveCount|toHaveLength|toHaveValue|toHaveURL)\(([^)]*)\)/g;
const WEAKENING_RE = /\.(skip|only|fixme|fail)\s*\(|test\.slow\s*\(|\btimeout\s*:|setTimeout\s*\(|waitForTimeout\s*\(/;

const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;
const matcherArgs = (s: string) => [...s.matchAll(MATCHER_ARGS_RE)].map((m) => `${m[1]}(${m[2].trim()})`).sort();

function addedLines(c: FileChange): string[] {
  const before = new Set(c.before.split("\n"));
  return c.after.split("\n").filter((l) => !before.has(l));
}

export function changedLineCount(changes: FileChange[]): number {
  let n = 0;
  for (const c of changes) {
    const a = c.before.split("\n");
    const b = c.after.split("\n");
    const setA = new Set(a);
    const setB = new Set(b);
    n += a.filter((l) => !setB.has(l)).length + b.filter((l) => !setA.has(l)).length;
  }
  return n;
}

/** Healer: may touch tests only, and must verify exactly the same behavior afterwards. */
export function checkHealerPatch(changes: FileChange[], cfg: ArgusConfig): Violation[] {
  const v: Violation[] = [];
  for (const c of changes) {
    if (!matchesAny(c.file, cfg.guardrails.healerWritableGlobs)) {
      v.push({ rule: "healer-scope", file: c.file, detail: "Healer may only edit test files" });
      continue;
    }
    if (count(c.after, ASSERTION_RE) < count(c.before, ASSERTION_RE)) {
      v.push({ rule: "no-assertion-loss", file: c.file, detail: "Patch removes assertions" });
    }
    if (count(c.after, TEST_DECL_RE) < count(c.before, TEST_DECL_RE)) {
      v.push({ rule: "no-test-deletion", file: c.file, detail: "Patch deletes tests" });
    }
    const before = matcherArgs(c.before);
    const after = matcherArgs(c.after);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      const removed = before.filter((x) => !after.includes(x));
      v.push({
        rule: "expected-values-frozen",
        file: c.file,
        detail: `Patch changes expected values: ${removed.slice(0, 3).join(", ") || "(matcher set changed)"}`,
      });
    }
    const weakening = addedLines(c).filter((l) => WEAKENING_RE.test(l));
    if (weakening.length) {
      v.push({ rule: "no-weakening", file: c.file, detail: `Adds skip/only/timeouts: ${weakening[0].trim()}` });
    }
  }
  return v;
}

const TEST_SPECIAL_CASING_RE = /process\.env\.(CI|NODE_ENV|PLAYWRIGHT)|NODE_ENV\s*===?\s*["']test|\/api\/test\/|playwright|@payflow\.test/i;

/** Fixer: may touch app code only, small diffs, and must not special-case the tests. */
export function checkFixerPatch(changes: FileChange[], cfg: ArgusConfig): Violation[] {
  const v: Violation[] = [];
  const g = cfg.guardrails;
  for (const c of changes) {
    if (matchesAny(c.file, g.fixerForbiddenGlobs)) {
      v.push({ rule: "fixer-no-test-edits", file: c.file, detail: "Fixer may not modify tests or configuration" });
    } else if (!matchesAny(c.file, g.fixerWritableGlobs)) {
      v.push({ rule: "fixer-scope", file: c.file, detail: "Fixer may only edit application code" });
    }
    const hack = addedLines(c).find((l) => TEST_SPECIAL_CASING_RE.test(l));
    if (hack) v.push({ rule: "no-test-special-casing", file: c.file, detail: `Suspicious line: ${hack.trim()}` });
    const suppress = addedLines(c).find((l) => /@ts-(ignore|nocheck)|eslint-disable/.test(l));
    if (suppress) v.push({ rule: "no-suppressions", file: c.file, detail: `Adds a suppression: ${suppress.trim()}` });
  }
  const n = changedLineCount(changes);
  if (n > g.maxChangedLinesPerPatch) {
    v.push({ rule: "max-diff-size", detail: `${n} changed lines exceeds limit of ${g.maxChangedLinesPerPatch}` });
  }
  return v;
}

export type MergeAction = "auto-merge-eligible" | "pr-review-required" | "pr-senior-approval-required" | "report-only";

export interface MergeDecision {
  action: MergeAction;
  risk: RiskLevel;
  requiredApprovals: number;
  labels: string[];
  reasons: string[];
}

/**
 * Human-in-the-loop routing. Risk comes from the files touched, not from the model's
 * opinion of its own patch; confidence can only lower autonomy, never raise it past
 * what the risk zone allows.
 */
export function decideMerge(input: {
  files: string[];
  confidence: number;
  validated: boolean;
  cfg: ArgusConfig;
}): MergeDecision {
  const { cfg } = input;
  const g = cfg.guardrails;
  const risk = maxRisk(input.files, cfg);
  const labels = [...cfg.pr.labels, `risk:${risk}`];
  const reasons: string[] = [];
  const at = (r: RiskLevel) => RISK_ORDER.indexOf(r);

  if (!input.validated) {
    return { action: "report-only", risk, requiredApprovals: 0, labels, reasons: ["Patch failed validation; no PR opened"] };
  }
  if (risk === "critical") {
    reasons.push(`Touches a critical zone (${input.files.filter((f) => riskOf(f, cfg).risk === "critical").join(", ")})`);
    return {
      action: "pr-senior-approval-required",
      risk,
      requiredApprovals: g.requiredApprovalsCritical,
      labels: [...labels, "needs-human-approval", "do-not-auto-merge"],
      reasons,
    };
  }
  if (at(risk) >= at(g.humanApprovalAtOrAbove)) {
    reasons.push(`Risk ${risk} is at or above the human-approval threshold (${g.humanApprovalAtOrAbove})`);
    return { action: "pr-review-required", risk, requiredApprovals: 1, labels: [...labels, "needs-human-approval"], reasons };
  }
  if (at(risk) <= at(g.autoMergeMaxRisk) && input.confidence >= g.autoMergeMinConfidence) {
    reasons.push(`Low risk, validated, confidence ${input.confidence.toFixed(2)} >= ${g.autoMergeMinConfidence}`);
    return { action: "auto-merge-eligible", risk, requiredApprovals: 0, labels: [...labels, "auto-merge-eligible"], reasons };
  }
  reasons.push(`Confidence ${input.confidence.toFixed(2)} or risk ${risk} below auto-merge bar`);
  return { action: "pr-review-required", risk, requiredApprovals: 1, labels, reasons };
}
