import { z } from "zod";
import type { ArgusConfig } from "../config.ts";
import { describeFailure, readFiles, type ChangeUnderTest } from "../context.ts";
import type { MeteredLLM } from "../llm/index.ts";
import { failed, passCount, type SuiteRun, type TestCase } from "../runner/playwright.ts";

export const Category = z.enum(["PRODUCT_BUG", "TEST_DRIFT", "FLAKY", "ENVIRONMENT", "UNKNOWN"]);
export type Category = z.infer<typeof Category>;

export interface Cluster {
  id: string;
  testIds: string[];
  category: Category;
  confidence: number;
  title: string;
  rootCause: string;
  evidence: string[];
  suspectedFiles: string[];
  severity: "critical" | "high" | "medium" | "low";
  decidedBy: "rules" | "llm";
}

const LlmTriage = z.object({
  clusters: z.array(
    z.object({
      testIds: z.array(z.string()).describe("Ids (file:line) of the failures sharing this root cause"),
      category: z.enum(["PRODUCT_BUG", "TEST_DRIFT", "FLAKY", "ENVIRONMENT", "UNKNOWN"]),
      confidence: z.number().describe("Calibrated probability (0-1) that the category is correct"),
      title: z.string().describe("One-line headline, e.g. 'Overtime paid at 1.5x on all hours'"),
      rootCause: z.string().describe("What is wrong and why, in 1-3 sentences"),
      evidence: z.array(z.string()).describe("Concrete observations: diff lines, error text, ARIA nodes"),
      suspectedFiles: z.array(z.string()).describe("Repo-relative files most likely containing the root cause"),
      severity: z.enum(["critical", "high", "medium", "low"]),
    }),
  ),
});

const SYSTEM = `You are Argus Triage, a senior SDET triaging end-to-end test failures in CI for PayFlow, a payroll web app (React + Express, money stored as integer cents).

Every failure you see was re-run several times and failed every time. A statistical check already filtered out tests that passed at least once, but a flaky test that fails most of the time can still fail every probe run by chance.

Group failures that share one root cause into a cluster, then classify each cluster:
- PRODUCT_BUG: the application behaves incorrectly (wrong amounts/counts/statuses, missing validation, broken flow, server error). The test's expectation is correct.
- TEST_DRIFT: the application changed intentionally (copy, labels, test ids, navigation, layout) and the test still targets the old UI. Business behavior is unchanged; only how the test finds or reaches elements is stale.
- FLAKY: the outcome depends on timing, randomness, ordering or load rather than on the code's logic, e.g. variable latency racing a timeout, randomness, or unsynchronized async work. The right action is quarantine plus a reliability ticket, not a code patch.
- ENVIRONMENT: infrastructure or configuration (service unreachable, missing env var or secret, browser crash) rather than app logic or test code.
- UNKNOWN: evidence is insufficient or contradictory.

Decision rules:
1. A wrong number, amount, count or status in an assertion is a PRODUCT_BUG even when the change under test looks like a harmless refactor. Money discrepancies are never drift.
2. A locator timing out where the ARIA snapshot shows an equivalent element under a new name/label/test id, and the diff shows a deliberate rename, is TEST_DRIFT.
3. A locator timing out because an element that should exist is missing entirely, with no deliberate rename in the diff, is a PRODUCT_BUG.
4. The diff of the change under test is your primary evidence. Quote the specific lines.
5. Consider FLAKY when the failure is a timeout or wait and the change introduces nondeterminism (listed under "Nondeterminism signals"). Choose PRODUCT_BUG over FLAKY only when the failure would happen on every run regardless of timing (a fixed, always-exceeded delay, or wrong values).
6. Confidence is a calibrated probability. Go below 0.7 when you are guessing; the pipeline escalates those to a human.
7. suspectedFiles: app files for PRODUCT_BUG and FLAKY, test files (including shared helpers) for TEST_DRIFT.
8. Every failure id must appear in exactly one cluster.`;

export async function triage(input: {
  run: SuiteRun;
  probes: Map<string, TestCase>;
  change: ChangeUnderTest;
  repo: string;
  llm: MeteredLLM;
  cfg: ArgusConfig;
}): Promise<Cluster[]> {
  const { run, probes, change, repo, llm, cfg } = input;
  const clusters: Cluster[] = [];
  let n = 0;
  const id = () => `c${++n}`;

  // Stage 0: the app never came up. No test signal exists; don't ask a model to guess.
  if (run.bootError) {
    clusters.push({
      id: id(),
      testIds: [],
      category: "ENVIRONMENT",
      confidence: 0.95,
      title: "Application failed to boot; no tests could run",
      rootCause: firstMeaningfulLine(run.bootError),
      evidence: [run.bootError.slice(-1500)],
      suspectedFiles: [],
      severity: "critical",
      decidedBy: "rules",
    });
    return clusters;
  }

  const failing = run.tests.filter(failed);
  const deterministic: TestCase[] = [];

  // Stage 1: statistical flake detection. A test that both passed and failed on the
  // same commit is flaky by definition; no LLM opinion needed.
  for (const t of failing) {
    const probe = probes.get(t.id) ?? t;
    const passes = passCount(probe);
    if (passes > 0) {
      clusters.push({
        id: id(),
        testIds: [t.id],
        category: "FLAKY",
        confidence: 0.95,
        title: `Flaky: "${t.title}" passed ${passes}/${probe.attempts.length} runs on the same commit`,
        rootCause: `Non-deterministic outcome on identical code. First failure: ${firstMeaningfulLine(
          probe.attempts.find((a) => a.status !== "passed")?.error ?? "",
        )}`,
        evidence: probe.attempts.map((a, i) => `run ${i + 1}: ${a.status} (${a.durationMs}ms)`),
        suspectedFiles: [t.file],
        severity: "medium",
        decidedBy: "rules",
      });
    } else {
      deterministic.push(probe);
    }
  }

  // Stage 1b: blanket network failures are environment, not product.
  const allConnRefused =
    deterministic.length > 0 && deterministic.every((t) => /ECONNREFUSED|ERR_CONNECTION_REFUSED/.test(errorOf(t)));
  if (allConnRefused) {
    clusters.push({
      id: id(),
      testIds: deterministic.map((t) => t.id),
      category: "ENVIRONMENT",
      confidence: 0.9,
      title: "Application unreachable during the run",
      rootCause: "Every failing test hit a refused connection.",
      evidence: deterministic.slice(0, 3).map((t) => firstMeaningfulLine(errorOf(t))),
      suspectedFiles: [],
      severity: "critical",
      decidedBy: "rules",
    });
    return clusters;
  }

  if (deterministic.length === 0) return clusters;

  // Stage 2: LLM triage over all deterministic failures at once, so it can see that
  // five failures are one renamed button instead of five separate bugs.
  const specFiles = [...new Set(deterministic.map((t) => t.file)), "tests/fixtures.ts"];
  const prompt = [
    "## Change under test",
    `Commits:\n${change.commits}`,
    change.diff ? `Diff (app/ and tests/):\n\`\`\`diff\n${change.diff}\n\`\`\`` : "(no diff available)",
    `Nondeterminism signals (added lines using randomness, timers, clocks, races or network):\n${
      change.nondeterminism.length ? change.nondeterminism.map((l) => `- ${l}`).join("\n") : "(none)"
    }`,
    "",
    `## Deterministic failures (${deterministic.length})`,
    ...deterministic.map(describeFailure),
    "",
    "## Test source",
    readFiles(repo, specFiles),
  ].join("\n");

  const res = await llm.complete({ agent: "triage", system: SYSTEM, prompt, schema: LlmTriage, effort: "medium" });

  const known = new Set(deterministic.map((t) => t.id));
  const assigned = new Set<string>();
  for (const c of res.data.clusters) {
    const testIds = c.testIds.filter((t) => known.has(t) && !assigned.has(t));
    if (!testIds.length) continue;
    testIds.forEach((t) => assigned.add(t));
    const confidence = Math.max(0, Math.min(1, c.confidence));
    clusters.push({
      id: id(),
      ...c,
      testIds,
      confidence,
      // Low confidence demotes to UNKNOWN: a wrong autonomous action costs more than a human glance.
      category: confidence < cfg.agents.minTriageConfidence ? "UNKNOWN" : c.category,
      decidedBy: "llm",
    });
  }
  const orphans = [...known].filter((t) => !assigned.has(t));
  if (orphans.length) {
    clusters.push({
      id: id(),
      testIds: orphans,
      category: "UNKNOWN",
      confidence: 0,
      title: "Failures the triage model did not classify",
      rootCause: "Model output omitted these failures.",
      evidence: [],
      suspectedFiles: [],
      severity: "medium",
      decidedBy: "rules",
    });
  }
  return clusters;
}

function errorOf(t: TestCase): string {
  return t.attempts.find((a) => a.status !== "passed")?.error ?? "";
}

function firstMeaningfulLine(s: string): string {
  return (
    s
      .split("\n")
      .map((l) => l.trim())
      .find((l) => /error|fail|missing|required|refused|cannot|timeout/i.test(l)) ??
    s.split("\n")[0] ??
    ""
  ).slice(0, 300);
}
