import type { ArgusConfig } from "../config.ts";
import { failed, runPlaywright, testKey, titleGrep, type SuiteRun, type TestCase } from "../runner/playwright.ts";
import { freePort } from "../util/exec.ts";
import type { Workspace } from "../workspace.ts";

export interface Verification {
  ok: boolean;
  /** Target tests that still fail. */
  stillFailing: TestCase[];
  /** Tests that passed in the original run but fail with the patch applied. */
  regressions: TestCase[];
  bootError?: string;
  summary: string;
}

/**
 * The only definition of "done" an agent gets: the target tests pass repeatedly, and
 * nothing that was green before the patch turned red.
 */
export async function verifyPatch(opts: {
  ws: Workspace;
  cfg: ArgusConfig;
  baseline: SuiteRun;
  targets: { file: string; title: string }[];
  extraFiles?: string[];
  repeat?: number;
}): Promise<Verification> {
  const { ws, cfg, baseline, targets } = opts;
  const targetFiles = [...new Set([...targets.map((t) => t.file), ...(opts.extraFiles ?? [])])];

  const focused = await runPlaywright({
    cwd: ws.root,
    port: await freePort(cfg.runner.basePort),
    filters: targetFiles,
    grep: opts.extraFiles?.length ? undefined : titleGrep(targets.map((t) => t.title)),
    repeatEach: opts.repeat ?? 2,
  });
  if (focused.bootError) return { ok: false, stillFailing: [], regressions: [], bootError: focused.bootError, summary: "App failed to boot with the patch" };

  const targetKeys = new Set(targets.map(testKey));
  const relevant = focused.tests.filter((t) => targetKeys.has(testKey(t)) || opts.extraFiles?.includes(t.file));
  const missing = targets.filter((t) => !focused.tests.some((r) => testKey(r) === testKey(t)));
  const stillFailing = relevant.filter(failed);
  if (stillFailing.length || missing.length) {
    return {
      ok: false,
      stillFailing,
      regressions: [],
      summary: [
        stillFailing.length ? `${stillFailing.length} target test(s) still failing` : "",
        missing.length ? `target test(s) no longer found: ${missing.map((m) => m.title).join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("; "),
    };
  }

  const full = await runPlaywright({ cwd: ws.root, port: await freePort(cfg.runner.basePort) });
  if (full.bootError) return { ok: false, stillFailing: [], regressions: [], bootError: full.bootError, summary: "App failed to boot (full suite)" };
  const greenBefore = new Set(baseline.tests.filter((t) => !failed(t)).map(testKey));
  const regressions = full.tests.filter((t) => failed(t) && greenBefore.has(testKey(t)));
  return {
    ok: regressions.length === 0,
    stillFailing: [],
    regressions,
    summary: regressions.length
      ? `${regressions.length} previously passing test(s) now fail: ${regressions.map((r) => r.title).join(", ")}`
      : `Targets pass x${opts.repeat ?? 2}; full suite shows no regressions (${full.tests.length} tests)`,
  };
}
