import { z } from "zod";
import type { ArgusConfig } from "../config.ts";
import { apiSurface, describeFailure, readFiles, type ChangeUnderTest } from "../context.ts";
import type { MeteredLLM } from "../llm/index.ts";
import type { EventLog } from "../metrics/events.ts";
import { runPlaywright, type TestCase } from "../runner/playwright.ts";
import { freePort } from "../util/exec.ts";
import { Workspace } from "../workspace.ts";
import type { Cluster } from "./triage.ts";

const ReproProposal = z.object({
  title: z.string().describe("Bug title stating the broken behavior"),
  severity: z.enum(["critical", "high", "medium", "low"]),
  expectedBehavior: z.string(),
  actualBehavior: z.string(),
  stepsToReproduce: z.array(z.string()),
  specCode: z.string().describe("Complete TypeScript Playwright spec file"),
});
export type ReproProposal = z.infer<typeof ReproProposal>;

const SYSTEM = `You are Argus Repro. Given a suspected product bug in PayFlow, write a minimal, deterministic reproduction as a Playwright test. It must FAIL on the current code because of the bug, and PASS once the bug is fixed. It becomes a permanent regression test.

Rules:
- Output a complete spec file importing from "../fixtures.ts" (exports: test, expect, login(page), openTab(page, name)).
  The database is reset to the seed data before every test automatically.
- Prefer an API-level test: use the \`request\` fixture with relative URLs (e.g. request.post("/api/payroll/preview", { data: {...} })). It's faster and more deterministic.
- Only if the API behaves correctly and the defect lives in the browser (e.g. the UI sends or renders the wrong value), write a UI test using \`page\`: call login(page) first and use role/label/test-id locators.
- Exactly one test, at most 40 lines, no sleeps, no retries, no conditional logic.
- Assert the CORRECT business behavior. Derive expected values from the domain rules, seed data and existing tests, never from the buggy output.
- Make the assertion precise enough that a wrong fix still fails it (e.g. assert exact cents, exact counts, exact status codes).
- The test title states the expected behavior, e.g. "overtime is paid at 1.5x only for hours above 40".`;

export interface ReproResult {
  ok: boolean;
  proposal?: ReproProposal;
  file: string;
  failsOnHead: number;
  runs: number;
  /** null when no base ref was available to compare against. */
  passesOnBase: boolean | null;
  failureMessage?: string;
  attempts: number;
}

export async function reproduce(input: {
  cluster: Cluster;
  failures: TestCase[];
  change: ChangeUnderTest;
  ws: Workspace;
  repo: string;
  baseWorkDir: string;
  llm: MeteredLLM;
  cfg: ArgusConfig;
  events: EventLog;
}): Promise<ReproResult> {
  const { cluster, failures, change, ws, llm, cfg, events } = input;
  const file = `tests/argus-repro/${cluster.id}-regression.spec.ts`;
  const RUNS = 3;
  let feedback = "";
  let result: ReproResult = { ok: false, file, failsOnHead: 0, runs: RUNS, passesOnBase: null, attempts: 0 };

  for (let attempt = 1; attempt <= cfg.agents.maxAttempts; attempt++) {
    await ws.reset();
    const prompt = [
      `## Suspected bug\n${cluster.title}\n${cluster.rootCause}\nEvidence:\n- ${cluster.evidence.join("\n- ")}`,
      `## Failing tests\n${failures.map(describeFailure).join("\n\n")}`,
      `## API surface\n${apiSurface(ws.root)}`,
      `## Change under test\n${change.commits}\n\`\`\`diff\n${change.diff}\n\`\`\``,
      `## Relevant source\n${readFiles(ws.root, [
        ...new Set([...failures.map((f) => f.file), "tests/fixtures.ts", "app/server/store.ts", "app/server/routes.ts", ...cluster.suspectedFiles]),
      ])}`,
      feedback ? `## Your previous attempt was rejected\n${feedback}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const { data } = await llm.complete({ agent: "repro", system: SYSTEM, prompt, schema: ReproProposal, effort: "medium" });
    ws.write(file, data.specCode);

    const head = await runPlaywright({ cwd: ws.root, port: await freePort(cfg.runner.basePort), filters: [file], repeatEach: RUNS });
    const attemptsRun = head.tests.flatMap((t) => t.attempts);
    const assertionFailures = attemptsRun.filter((a) => a.status === "failed" && /expect\(/.test(a.error ?? ""));
    result = { ...result, proposal: data, attempts: attempt, failsOnHead: assertionFailures.length, failureMessage: attemptsRun.find((a) => a.error)?.error };

    if (head.bootError || head.tests.length !== 1) {
      feedback = `The spec did not produce exactly one runnable test. Output:\n${(head.bootError ?? JSON.stringify(head.tests.map((t) => t.title))).slice(-1500)}`;
    } else if (assertionFailures.length === RUNS) {
      break;
    } else if (attemptsRun.every((a) => a.status === "passed")) {
      feedback = "The spec PASSED on the buggy code, so it does not reproduce the bug. Assert the correct behavior more precisely.";
    } else if (assertionFailures.length === 0) {
      feedback = `The spec failed, but not on an assertion (setup/runtime error), so it doesn't demonstrate the bug:\n${(result.failureMessage ?? "").slice(0, 1500)}`;
    } else {
      feedback = `The spec failed ${assertionFailures.length}/${RUNS} runs: it is non-deterministic. Remove any timing dependence.`;
    }
    events.emit({ type: "repro_attempt", clusterId: cluster.id, attempt, ok: false, reason: feedback.split("\n")[0] });
  }

  if (result.failsOnHead !== RUNS || !result.proposal) return result;

  // Differential check: on the base commit the repro should pass. If it fails there too,
  // the bug pre-dates this change (or the repro asserts something wrong).
  if (change.baseRef) {
    const base = await Workspace.create({ repo: input.repo, dir: input.baseWorkDir, ref: change.baseRef });
    try {
      base.write(file, result.proposal.specCode);
      const r = await runPlaywright({ cwd: base.root, port: await freePort(cfg.runner.basePort), filters: [file] });
      result.passesOnBase = !r.bootError && r.tests.length === 1 && r.tests[0].attempts.every((a) => a.status === "passed");
    } finally {
      await base.dispose();
    }
  }

  result.ok = true;
  events.emit({
    type: "repro_validated",
    clusterId: cluster.id,
    ok: true,
    failsOnHead: `${result.failsOnHead}/${RUNS}`,
    passesOnBase: result.passesOnBase,
    title: result.proposal.title,
  });
  return result;
}
