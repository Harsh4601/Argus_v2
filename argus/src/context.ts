import fs from "node:fs";
import path from "node:path";
import { git, truncate } from "./util/exec.ts";
import type { TestCase } from "./runner/playwright.ts";

/** Evidence the agents reason over. Everything is repo-relative and size-capped. */

export interface ChangeUnderTest {
  baseRef: string | null;
  commits: string;
  diff: string;
  changedFiles: string[];
  /** Added lines that introduce nondeterminism: the usual source of new flakes. */
  nondeterminism: string[];
}

const NONDETERMINISM_RE =
  /Math\.random|crypto\.random|randomUUID|setTimeout|setInterval|Date\.now|new Date\(\)|performance\.now|process\.hrtime|Promise\.race|\bfetch\(|\bsleep\(|\bretry/;

export function nondeterminismSignals(diff: string): string[] {
  return diff
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++") && NONDETERMINISM_RE.test(l))
    .map((l) => l.slice(1).trim())
    .slice(0, 10);
}

export async function changeUnderTest(repo: string, baseRef: string | null): Promise<ChangeUnderTest> {
  if (!baseRef) return { baseRef: null, commits: "(no base ref provided)", diff: "", changedFiles: [], nondeterminism: [] };
  const commits = await git(repo, "log", "--format=%h %s%n%b", `${baseRef}..HEAD`).catch(() => "");
  const diff = await git(repo, "diff", baseRef, "HEAD", "--", "app", "tests").catch(() => "");
  const changedFiles = (await git(repo, "diff", "--name-only", baseRef, "HEAD").catch(() => ""))
    .split("\n")
    .filter(Boolean);
  return { baseRef, commits: commits.trim() || "(none)", diff: truncate(diff, 12_000), changedFiles, nondeterminism: nondeterminismSignals(diff) };
}

export function readFiles(repo: string, files: string[], maxEach = 8_000): string {
  return [...new Set(files)]
    .filter((f) => fs.existsSync(path.join(repo, f)))
    .map((f) => `--- ${f} ---\n${truncate(fs.readFileSync(path.join(repo, f), "utf8"), maxEach)}`)
    .join("\n\n");
}

export function apiSurface(repo: string): string {
  const routes = fs.readFileSync(path.join(repo, "app/server/routes.ts"), "utf8");
  return [...routes.matchAll(/api\.(get|post|put|patch|delete)\("([^"]+)"/g)]
    .map((m) => `${m[1].toUpperCase()} /api${m[2]}`)
    .join("\n");
}

export function describeFailure(t: TestCase): string {
  const f = t.attempts.find((a) => a.status !== "passed")!;
  const ctx = f.context;
  return [
    `### ${t.id} — "${t.title}"`,
    `Result: failed ${t.attempts.length - t.attempts.filter((a) => a.status === "passed").length}/${t.attempts.length} attempts`,
    "Error:",
    "```",
    truncate(f.error ?? "(no message)", 2_500),
    "```",
    ctx ? `Page URL: ${ctx.url}` : "",
    ctx?.consoleErrors.length ? `Console errors: ${ctx.consoleErrors.slice(0, 5).join(" | ")}` : "",
    ctx?.failedRequests.length ? `HTTP errors: ${ctx.failedRequests.slice(0, 8).join(" | ")}` : "",
    ctx ? `ARIA snapshot at failure:\n\`\`\`yaml\n${truncate(ctx.aria, 3_000)}\n\`\`\`` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
