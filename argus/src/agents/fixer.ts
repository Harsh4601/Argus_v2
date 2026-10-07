import { z } from "zod";
import type { ArgusConfig } from "../config.ts";
import { describeFailure, readFiles, type ChangeUnderTest } from "../context.ts";
import { EditSchema, type Edit } from "../edits.ts";
import { checkFixerPatch, riskOf, type Violation } from "../guardrails/policy.ts";
import type { MeteredLLM } from "../llm/index.ts";
import type { EventLog } from "../metrics/events.ts";
import type { SuiteRun, TestCase } from "../runner/playwright.ts";
import type { Workspace } from "../workspace.ts";
import type { ReproResult } from "./repro.ts";
import type { Cluster } from "./triage.ts";
import { verifyPatch } from "./verify.ts";

const FixProposal = z.object({
  rootCause: z.string().describe("The precise defect, referencing file and code"),
  edits: z.array(EditSchema),
  explanation: z.string().describe("Why this change fixes the bug and doesn't break anything else"),
  confidence: z.number().describe("0-1"),
  riskNotes: z.string().describe("What a reviewer should double-check"),
});

const SYSTEM = `You are Argus Fixer, a careful senior engineer on PayFlow (payroll; money is integer cents). Make the smallest correct change to the application that fixes the bug demonstrated by the reproduction test, without changing any other behavior.

Hard rules. An automated policy rejects any patch that breaks them:
- Edit only files under app/. Never edit tests, Playwright config or Argus config. The tests define correct behavior.
- Never special-case tests: no checks for test environments, test routes, test emails or specific seed data.
- Keep the diff minimal (at most 40 changed lines) and match the surrounding code style. No suppressions (@ts-ignore, eslint-disable).
- The change under test probably introduced the regression. Reverting the faulty hunk is often right, but revert only what is needed and keep the intended parts of the change.
- Each edit replaces an exact \`find\` string that occurs exactly once in its file.`;

export interface FixResult {
  ok: boolean;
  edits: Edit[];
  rootCause: string;
  explanation: string;
  riskNotes: string;
  confidence: number;
  attempts: number;
  violations: Violation[];
  verification?: string;
  diff?: string;
}

export async function fix(input: {
  cluster: Cluster;
  failures: TestCase[];
  repro: ReproResult;
  baseline: SuiteRun;
  change: ChangeUnderTest;
  ws: Workspace;
  llm: MeteredLLM;
  cfg: ArgusConfig;
  events: EventLog;
}): Promise<FixResult> {
  const { cluster, failures, repro, baseline, change, ws, llm, cfg, events } = input;
  const appFiles = [...new Set([...cluster.suspectedFiles, ...change.changedFiles].filter((f) => f.startsWith("app/")))];
  if (!appFiles.length) appFiles.push("app/server/routes.ts", "app/server/payroll.ts");
  const zones = appFiles.map((f) => `${f}: ${riskOf(f, cfg).risk} (${riskOf(f, cfg).reason})`).join("\n");

  let feedback = "";
  let last: FixResult = { ok: false, edits: [], rootCause: "", explanation: "", riskNotes: "", confidence: 0, attempts: 0, violations: [] };

  for (let attempt = 1; attempt <= cfg.agents.maxAttempts; attempt++) {
    await ws.reset();
    ws.write(repro.file, repro.proposal!.specCode);

    const prompt = [
      `## Bug report\n${repro.proposal!.title}\nExpected: ${repro.proposal!.expectedBehavior}\nActual: ${repro.proposal!.actualBehavior}\nTriage: ${cluster.rootCause}`,
      `## Reproduction test (${repro.file}), currently failing\n\`\`\`ts\n${repro.proposal!.specCode}\n\`\`\`\nFailure:\n\`\`\`\n${(repro.failureMessage ?? "").slice(0, 2000)}\n\`\`\``,
      `## Other failing tests\n${failures.map(describeFailure).join("\n\n")}`,
      `## Change under test\n${change.commits}\n\`\`\`diff\n${change.diff}\n\`\`\``,
      `## Risk zones of candidate files\n${zones}`,
      `## Source\n${readFiles(ws.root, appFiles)}`,
      feedback ? `## Your previous attempt was rejected\n${feedback}\nFix the problems and try again.` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const { data } = await llm.complete({ agent: "fixer", system: SYSTEM, prompt, schema: FixProposal, effort: "high" });
    last = {
      ...last,
      edits: data.edits,
      rootCause: data.rootCause,
      explanation: data.explanation,
      riskNotes: data.riskNotes,
      confidence: Math.max(0, Math.min(1, data.confidence)),
      attempts: attempt,
    };

    const applied = ws.apply(data.edits);
    if (!applied.ok) {
      feedback = `Edits could not be applied:\n- ${applied.errors.join("\n- ")}`;
      events.emit({ type: "fix_attempt", clusterId: cluster.id, attempt, ok: false, reason: "apply_failed" });
      continue;
    }

    // The repro file is Argus's own validated artifact; the fixer's edits are judged without it.
    const changes = (await ws.changes()).filter((c) => c.file !== repro.file);
    const violations = checkFixerPatch(changes, cfg);
    if (violations.length) {
      last.violations = violations;
      feedback = `Policy violations:\n- ${violations.map((v) => `[${v.rule}] ${v.file ?? ""}: ${v.detail}`).join("\n- ")}`;
      events.emit({ type: "guardrail_block", agent: "fixer", clusterId: cluster.id, attempt, violations });
      continue;
    }

    const v = await verifyPatch({ ws, cfg, baseline, targets: failures, extraFiles: [repro.file] });
    events.emit({ type: "fix_attempt", clusterId: cluster.id, attempt, ok: v.ok, reason: v.summary });
    if (v.ok) return { ...last, ok: true, violations: [], verification: v.summary, diff: await ws.diff() };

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
