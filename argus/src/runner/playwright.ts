import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exec, stripAnsi } from "../util/exec.ts";

export interface FailureContext {
  url: string;
  aria: string;
  consoleErrors: string[];
  failedRequests: string[];
}

export interface Attempt {
  status: "passed" | "failed" | "timedOut" | "skipped" | "interrupted";
  error?: string;
  stack?: string;
  context?: FailureContext;
  durationMs: number;
}

export interface TestCase {
  /** Stable id: `file:line`, repo-relative. */
  id: string;
  file: string;
  line: number;
  title: string;
  attempts: Attempt[];
}

export interface SuiteRun {
  tests: TestCase[];
  /** Set when the app or test harness never came up (no test could run). */
  bootError?: string;
  durationMs: number;
}

export interface RunOptions {
  cwd: string;
  port: number;
  /** Playwright location filters, e.g. `tests/e2e/payroll.spec.ts:6`. */
  filters?: string[];
  /** Regex matched against test titles (Playwright --grep). */
  grep?: string;
  repeatEach?: number;
  timeoutMs?: number;
}

export function failed(t: TestCase) {
  return t.attempts.some((a) => a.status === "failed" || a.status === "timedOut");
}

/** Line numbers move when tests are edited; file + title is the identity that survives a heal. */
export function testKey(t: { file: string; title: string }) {
  return `${t.file}::${t.title}`;
}

export function titleGrep(titles: string[]): string {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return titles.map(esc).join("|");
}

export function passCount(t: TestCase) {
  return t.attempts.filter((a) => a.status === "passed").length;
}

/** Run Playwright and parse its JSON report into Argus's model of the suite. */
export async function runPlaywright(opts: RunOptions): Promise<SuiteRun> {
  const reportFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "argus-pw-")), "report.json");
  const args = ["playwright", "test", "--reporter=json", ...(opts.filters ?? [])];
  if (opts.grep) args.push(`--grep=${opts.grep}`);
  if (opts.repeatEach && opts.repeatEach > 1) args.push(`--repeat-each=${opts.repeatEach}`);

  const started = Date.now();
  const r = await exec("npx", args, {
    cwd: opts.cwd,
    env: {
      PORT: String(opts.port),
      ARGUS_FRESH_SERVER: "1",
      PLAYWRIGHT_JSON_OUTPUT_FILE: reportFile,
      PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile,
      FORCE_COLOR: "0",
    },
    timeoutMs: opts.timeoutMs ?? 10 * 60_000,
  });
  const durationMs = Date.now() - started;

  let report: PwReport | undefined;
  try {
    report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  } catch {
    const start = r.stdout.indexOf("{");
    if (start >= 0) {
      try {
        report = JSON.parse(r.stdout.slice(start));
      } catch {
        /* fall through to boot error */
      }
    }
  }

  if (!report) {
    return { tests: [], bootError: stripAnsi(`${r.stderr}\n${r.stdout}`).trim().slice(-4000), durationMs };
  }

  const tests = new Map<string, TestCase>();
  const walk = (suite: PwSuite) => {
    for (const spec of suite.specs ?? []) {
      const file = path.relative(opts.cwd, path.resolve(report!.config.rootDir, spec.file)).split(path.sep).join("/");
      const id = `${file}:${spec.line}`;
      const tc = tests.get(id) ?? { id, file, line: spec.line, title: spec.title, attempts: [] };
      for (const t of spec.tests) {
        for (const res of t.results) tc.attempts.push(toAttempt(res, opts.cwd));
      }
      tests.set(id, tc);
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const s of report.suites) walk(s);

  const globalErrors = (report.errors ?? []).map((e) => stripAnsi(e.message ?? String(e)));
  const bootError =
    tests.size === 0 && globalErrors.length
      ? `${globalErrors.join("\n")}\n--- server/stderr tail ---\n${stripAnsi(r.stderr).slice(-3000)}`
      : undefined;

  return { tests: [...tests.values()], bootError, durationMs };
}

function toAttempt(res: PwResult, cwd: string): Attempt {
  const err = res.error ?? res.errors?.[0];
  let context: FailureContext | undefined;
  const att = res.attachments?.find((a) => a.name === "argus-context");
  if (att?.body) {
    try {
      context = JSON.parse(Buffer.from(att.body, "base64").toString("utf8"));
    } catch {
      /* ignore malformed context */
    }
  }
  return {
    status: res.status,
    error: err?.message ? normalize(err.message, cwd) : undefined,
    stack: err?.stack ? normalize(err.stack, cwd) : undefined,
    context,
    durationMs: res.duration,
  };
}

/** Remove machine-specific noise so prompts (and cassette keys) are stable across worktrees. */
export function normalize(text: string, cwd: string): string {
  return stripAnsi(text)
    .split(cwd + path.sep)
    .join("")
    .split(cwd)
    .join(".")
    .replace(/localhost:\d+/g, "localhost:PORT");
}

// ---- Subset of Playwright's JSON reporter schema we rely on ----------------

interface PwReport {
  config: { rootDir: string };
  suites: PwSuite[];
  errors?: { message?: string }[];
}
interface PwSuite {
  specs?: PwSpec[];
  suites?: PwSuite[];
}
interface PwSpec {
  title: string;
  file: string;
  line: number;
  tests: { results: PwResult[] }[];
}
interface PwResult {
  status: Attempt["status"];
  duration: number;
  error?: { message?: string; stack?: string };
  errors?: { message?: string; stack?: string }[];
  attachments?: { name: string; contentType: string; body?: string; path?: string }[];
}
