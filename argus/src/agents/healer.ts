import { z } from "zod";
import type { ArgusConfig } from "../config.ts";
import { describeFailure, readFiles, type ChangeUnderTest } from "../context.ts";
import { EditSchema, type Edit } from "../edits.ts";
import { checkHealerPatch, type Violation } from "../guardrails/policy.ts";
import type { MeteredLLM } from "../llm/index.ts";
import type { EventLog } from "../metrics/events.ts";
import type { SuiteRun, TestCase } from "../runner/playwright.ts";
import type { Workspace } from "../workspace.ts";
import type { Cluster } from "./triage.ts";
import { verifyPatch } from "./verify.ts";

const HealProposal = z.object({
  abstain: z.boolean().describe("true if this is not test drift and the tests should not be changed"),
  reason: z.string().describe("Why you abstained, or a one-line summary of the heal"),
  edits: z.array(EditSchema),
  explanation: z.string().describe("What changed in the UI and how the tests now target it"),
  confidence: z.number().describe("0-1"),
});

const SYSTEM = `You are Argus Healer. Some Playwright tests fail because the PayFlow UI changed intentionally. Update the test code so it targets the new UI while verifying exactly the same behavior.

Hard rules. An automated policy rejects any patch that breaks them:
- Edit only files under tests/.
- Never change expected values in assertions (arguments to toHaveText, toContainText, toBe, toHaveCount, etc.).
- Never remove assertions or tests, never add skip/only/fixme, never add or raise timeouts or sleeps.
- Prefer user-facing, resilient locators: getByRole with an accessible name, getByLabel, or getByTestId when a test id exists. The ARIA snapshot captured at failure is the ground truth for current names.
- If a shared helper (tests/fixtures.ts) or a repeated locator is the cause, fix every occurrence. Don't leave half the suite on the old locator.
- Each edit replaces an exact \`find\` string that occurs exactly once in its file. Include enough surrounding text to make it unique. Keep edits minimal.

If the evidence shows the application is actually broken (wrong values, missing behavior) and not merely renamed, set abstain=true and return no edits. Healing a real bug would hide it.`;

export interface HealResult {
  ok: boolean;
  abstained: boolean;
  edits: Edit[];
  explanation: string;
  confidence: number;
  attempts: number;
  violations: Violation[];
  verification?: string;
  diff?: string;
}

export async function heal(input: {
  cluster: Cluster;
  failures: TestCase[];
  baseline: SuiteRun;
  change: ChangeUnderTest;
  ws: Workspace;
  llm: MeteredLLM;
  cfg: ArgusConfig;
  events: EventLog;
}): Promise<HealResult> {
  const { cluster, failures, baseline, change, ws, llm, cfg, events } = input;
  const specFiles = [...new Set([...failures.map((f) => f.file), ...cluster.suspectedFiles.filter((f) => f.startsWith("tests/")), "tests/fixtures.ts"])];
  let feedback = "";
  let last: HealResult = { ok: false, abstained: false, edits: [], explanation: "", confidence: 0, attempts: 0, violations: [] };

  for (let attempt = 1; attempt <= cfg.agents.maxAttempts; attempt++) {
    await ws.reset();
    const prompt = [
      `## Triage summary\n${cluster.title}\n${cluster.rootCause}\nEvidence:\n- ${cluster.evidence.join("\n- ")}`,
      `## Change under test\n${change.commits}\n\`\`\`diff\n${change.diff}\n\`\`\``,
      `## Failing tests\n${failures.map(describeFailure).join("\n\n")}`,
      `## Current test source\n${readFiles(ws.root, specFiles)}`,
      feedback ? `## Your previous attempt was rejected\n${feedback}\nFix the problems and try again.` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const { data } = await llm.complete({ agent: "healer", system: SYSTEM, prompt, schema: HealProposal, effort: "medium" });
    last = { ...last, edits: data.edits, explanation: data.explanation, confidence: clamp(data.confidence), attempts: attempt };

    if (data.abstain) {
      events.emit({ type: "heal_abstained", clusterId: cluster.id, reason: data.reason });
      return { ...last, abstained: true, explanation: data.reason };
    }

    const applied = ws.apply(data.edits);
    if (!applied.ok) {
      feedback = `Edits could not be applied:\n- ${applied.errors.join("\n- ")}`;
      events.emit({ type: "heal_attempt", clusterId: cluster.id, attempt, ok: false, reason: "apply_failed" });
      continue;
    }

    const violations = checkHealerPatch(await ws.changes(), cfg);
    if (violations.length) {
      last.violations = violations;
      feedback = `Policy violations:\n- ${violations.map((v) => `[${v.rule}] ${v.file ?? ""}: ${v.detail}`).join("\n- ")}`;
      events.emit({ type: "guardrail_block", agent: "healer", clusterId: cluster.id, attempt, violations });
      continue;
    }

    const v = await verifyPatch({ ws, cfg, baseline, targets: failures });
    events.emit({ type: "heal_attempt", clusterId: cluster.id, attempt, ok: v.ok, reason: v.summary });
    if (v.ok) {
      return { ...last, ok: true, violations: [], verification: v.summary, diff: await ws.diff() };
    }
    feedback = [
      `Verification failed: ${v.summary}`,
      v.bootError ? `Boot error:\n${v.bootError.slice(-1500)}` : "",
      ...[...v.stillFailing, ...v.regressions].slice(0, 4).map(describeFailure),
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  return last;
}

function clamp(n: number) {
  return Math.max(0, Math.min(1, n));
}
