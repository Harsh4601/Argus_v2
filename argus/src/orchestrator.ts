import fs from "node:fs";
import path from "node:path";
import { fix, type FixResult } from "./agents/fixer.ts";
import { heal, type HealResult } from "./agents/healer.ts";
import { reproduce, type ReproResult } from "./agents/repro.ts";
import { triage, type Cluster } from "./agents/triage.ts";
import type { ArgusConfig } from "./config.ts";
import { changeUnderTest } from "./context.ts";
import { decideMerge, type MergeDecision } from "./guardrails/policy.ts";
import type { MeteredLLM } from "./llm/index.ts";
import { BudgetExceededError } from "./llm/types.ts";
import { log, type EventLog } from "./metrics/events.ts";
import { failed, passCount, runPlaywright, testKey, titleGrep, type TestCase } from "./runner/playwright.ts";
import { exec, freePort, git } from "./util/exec.ts";
import { Workspace } from "./workspace.ts";

export type Action = "heal" | "fix" | "quarantine" | "incident" | "escalate";

export interface ClusterOutcome {
  cluster: Cluster;
  action: Action;
  heal?: HealResult;
  repro?: ReproResult;
  fix?: FixResult;
  decision?: MergeDecision;
  pr?: { branch: string | null; commit: string; bodyFile: string; patchFile: string; url?: string };
  note?: string;
}

export interface RunReport {
  runId: string;
  repo: string;
  baseRef: string | null;
  startedAt: string;
  durationMs: number;
  tests: number;
  failedTests: number;
  bootError?: string;
  outcomes: ClusterOutcome[];
  /** Test id (file:line) -> title, for every test in the run. */
  testTitles: Record<string, string>;
  failedTestIds: string[];
  llm: { provider: string; calls: number; costUsd: number };
  aborted?: string;
}

export interface RunOptions {
  repo: string;
  baseRef: string | null;
  outDir: string;
  cfg: ArgusConfig;
  llm: MeteredLLM;
  events: EventLog;
  /** Run the whole suite N times up front (burn-in) to surface flakes on this commit. */
  burnIn?: number;
  /** Create named branches for patches (false in benchmarks, which use detached worktrees). */
  branches?: boolean;
  keepWorktrees?: boolean;
}

export async function runArgus(opts: RunOptions): Promise<RunReport> {
  const { repo, cfg, llm, events } = opts;
  const runId = events.runId;
  const started = Date.now();
  const runDir = path.join(opts.outDir, "runs", runId);
  const workDir = path.join(opts.outDir, "work", runId);
  fs.mkdirSync(runDir, { recursive: true });
  events.emit({ type: "run_started", repo: path.basename(repo), baseRef: opts.baseRef, provider: llm.providerName });

  // 1. Run the suite.
  log("run", `running suite${opts.burnIn && opts.burnIn > 1 ? ` (burn-in x${opts.burnIn})` : ""}…`);
  const baseline = await runPlaywright({ cwd: repo, port: await freePort(cfg.runner.basePort), repeatEach: opts.burnIn });
  const failing = baseline.tests.filter(failed);
  events.emit({ type: "suite_completed", tests: baseline.tests.length, failed: failing.length, bootError: !!baseline.bootError, durationMs: baseline.durationMs });
  log("run", baseline.bootError ? "app failed to boot" : `${baseline.tests.length} tests, ${failing.length} failing`);

  // 2. Probe every consistently-failing test until it has enough attempts to call it
  //    deterministic. If the change introduces nondeterminism (random, timers, races),
  //    a test that is slow 60% of the time fails 5/5 runs ~8% of the time, so escalate
  //    the budget for that change (10 runs: ~0.6%).
  const change = await changeUnderTest(repo, opts.baseRef);
  const probeRuns = change.nondeterminism.length ? cfg.runner.flakeProbeRunsEscalated : cfg.runner.flakeProbeRuns;
  if (change.nondeterminism.length) {
    events.emit({ type: "nondeterminism_detected", signals: change.nondeterminism, probeRuns });
    log("probe", `change introduces nondeterminism (${change.nondeterminism.length} signal(s)); probe budget raised to ${probeRuns}`);
  }
  const probes = new Map<string, TestCase>();
  const needProbe = failing.filter((t) => passCount(t) === 0 && t.attempts.length < probeRuns);
  if (needProbe.length) {
    const extra = probeRuns - Math.min(...needProbe.map((t) => t.attempts.length));
    log("probe", `re-running ${needProbe.length} failing test(s) x${extra} to separate flaky from deterministic`);
    const probe = await runPlaywright({
      cwd: repo,
      port: await freePort(cfg.runner.basePort),
      filters: [...new Set(needProbe.map((t) => t.file))],
      grep: titleGrep(needProbe.map((t) => t.title)),
      repeatEach: extra,
    });
    for (const t of needProbe) {
      const p = probe.tests.find((x) => testKey(x) === testKey(t));
      probes.set(t.id, { ...t, attempts: [...t.attempts, ...(p?.attempts ?? [])] });
    }
  }
  for (const t of failing) {
    const p = probes.get(t.id) ?? t;
    events.emit({ type: "flake_probe", testId: t.id, passed: passCount(p), runs: p.attempts.length });
  }

  const report: RunReport = {
    runId,
    repo,
    baseRef: opts.baseRef,
    startedAt: new Date(started).toISOString(),
    durationMs: 0,
    tests: baseline.tests.length,
    failedTests: failing.length,
    bootError: baseline.bootError,
    outcomes: [],
    testTitles: Object.fromEntries(baseline.tests.map((t) => [t.id, t.title])),
    failedTestIds: failing.map((t) => t.id),
    llm: { provider: llm.providerName, calls: 0, costUsd: 0 },
  };

  if (!failing.length && !baseline.bootError) {
    log("run", "suite is green; nothing to do");
    return finish(report, runDir, llm, events, started);
  }

  // 3. Triage.
  let clusters: Cluster[] = [];
  try {
    clusters = await triage({ run: baseline, probes, change, repo, llm, cfg });
  } catch (err) {
    report.aborted = `Triage failed: ${(err as Error).message}`;
    events.emit({ type: "run_aborted", reason: report.aborted });
    return finish(report, runDir, llm, events, started);
  }
  for (const c of clusters) {
    events.emit({ type: "triage", clusterId: c.id, category: c.category, confidence: c.confidence, decidedBy: c.decidedBy, testIds: c.testIds, title: c.title, severity: c.severity });
  }

  // 4. Route each cluster to the agent allowed to handle it.
  const byId = new Map(baseline.tests.map((t) => [t.id, probes.get(t.id) ?? t]));
  for (const cluster of clusters) {
    const failures = cluster.testIds.map((id) => byId.get(id)!).filter(Boolean);
    const outcome: ClusterOutcome = { cluster, action: routeFor(cluster) };
    report.outcomes.push(outcome);
    log("route", `${cluster.id} ${cluster.category} (${cluster.confidence.toFixed(2)}) -> ${outcome.action}: ${cluster.title}`);

    if (outcome.action === "quarantine") {
      outcome.note = "Quarantine recommended: tag the test @flaky and file a reliability ticket. No code changes proposed for flaky failures.";
      continue;
    }
    if (outcome.action === "incident") {
      outcome.note = "Environment incident: page the on-call / fix CI configuration. Agents do not modify code for environment failures.";
      continue;
    }
    if (outcome.action === "escalate") {
      outcome.note = "Escalated to a human: triage confidence below threshold or category unknown.";
      continue;
    }

    const branch = opts.branches ? `argus/${outcome.action}-${runId}-${cluster.id}` : undefined;
    const ws = await Workspace.create({ repo, dir: path.join(workDir, cluster.id), ref: "HEAD", branch });
    try {
      if (outcome.action === "heal") {
        outcome.heal = await heal({ cluster, failures, baseline, change, ws, llm, cfg, events });
        if (outcome.heal.ok) {
          outcome.decision = decideMerge({ files: (await ws.changes()).map((c) => c.file), confidence: outcome.heal.confidence, validated: true, cfg });
          outcome.pr = await preparePr(ws, runDir, outcome, cfg);
        } else {
          outcome.note = outcome.heal.abstained ? `Healer abstained: ${outcome.heal.explanation}` : "Healer could not produce a valid patch; escalated.";
        }
      } else {
        outcome.repro = await reproduce({ cluster, failures, change, ws, repo, baseWorkDir: path.join(workDir, `${cluster.id}-base`), llm, cfg, events });
        if (!outcome.repro.ok) {
          outcome.note = "Could not build a deterministic reproduction; bug report filed for a human.";
        } else {
          outcome.fix = await fix({ cluster, failures, repro: outcome.repro, baseline, change, ws, llm, cfg, events });
          if (outcome.fix.ok) {
            const files = (await ws.changes()).map((c) => c.file).filter((f) => f !== outcome.repro!.file);
            outcome.decision = decideMerge({ files, confidence: outcome.fix.confidence, validated: true, cfg });
            outcome.pr = await preparePr(ws, runDir, outcome, cfg);
          } else {
            outcome.note = "Validated repro, but no fix passed verification and policy; filed as a bug with the repro attached.";
          }
        }
      }
      if (outcome.decision) {
        events.emit({ type: "pr_proposed", clusterId: cluster.id, agent: outcome.action, action: outcome.decision.action, risk: outcome.decision.risk, branch: outcome.pr?.branch });
      }
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        report.aborted = err.message;
        outcome.note = err.message;
        events.emit({ type: "run_aborted", reason: err.message });
        break;
      }
      outcome.note = `Agent error: ${(err as Error).message}`;
      events.emit({ type: "agent_error", clusterId: cluster.id, message: (err as Error).message });
    } finally {
      if (!opts.keepWorktrees) await ws.dispose();
    }
  }

  return finish(report, runDir, llm, events, started);
}

function routeFor(c: Cluster): Action {
  switch (c.category) {
    case "FLAKY":
      return "quarantine";
    case "ENVIRONMENT":
      return "incident";
    case "TEST_DRIFT":
      return "heal";
    case "PRODUCT_BUG":
      return "fix";
    default:
      return "escalate";
  }
}

async function preparePr(ws: Workspace, runDir: string, o: ClusterOutcome, cfg: ArgusConfig) {
  const title = o.action === "heal" ? `test: heal locators — ${o.cluster.title}` : `fix: ${o.repro!.proposal!.title}`;
  const body = prBody(o, title);
  const bodyFile = path.join(runDir, `${o.cluster.id}-pr.md`);
  const patchFile = path.join(runDir, `${o.cluster.id}.patch`);
  fs.writeFileSync(patchFile, await ws.diff());
  const commit = await ws.commit(`${title}\n\nGenerated by Argus. See PR description for evidence and validation.`);
  fs.writeFileSync(bodyFile, body);

  let url: string | undefined;
  if (cfg.pr.open && ws.branch && o.decision) {
    const hasGh = (await exec("which", ["gh"], { cwd: ws.root })).code === 0;
    const hasRemote = (await git(ws.root, "remote").catch(() => "")).trim().length > 0;
    if (hasGh && hasRemote) {
      await git(ws.root, "push", "-u", "origin", ws.branch);
      const r = await exec("gh", ["pr", "create", "--title", title, "--body-file", bodyFile, "--head", ws.branch, ...o.decision.labels.flatMap((l) => ["--label", l])], { cwd: ws.root });
      url = r.stdout.trim() || undefined;
    }
  }
  return { branch: ws.branch, commit, bodyFile, patchFile, url };
}

function prBody(o: ClusterOutcome, title: string): string {
  const d = o.decision!;
  const c = o.cluster;
  const lines = [
    `# ${title}`,
    "",
    `> 🤖 Opened by **Argus** (${o.action === "heal" ? "Healer" : "Repro + Fixer"} agent). Policy decision: **${d.action}**, risk **${d.risk}**, approvals required: **${d.requiredApprovals}**.`,
    "",
    "## Triage",
    `- Category: \`${c.category}\` (confidence ${c.confidence.toFixed(2)}, decided by ${c.decidedBy})`,
    `- Affected tests: ${c.testIds.map((t) => `\`${t}\``).join(", ")}`,
    `- Root cause: ${c.rootCause}`,
    ...c.evidence.slice(0, 5).map((e) => `- Evidence: ${e}`),
  ];
  if (o.repro?.proposal) {
    const p = o.repro.proposal;
    lines.push(
      "",
      "## Bug report",
      `**Expected:** ${p.expectedBehavior}`,
      `**Actual:** ${p.actualBehavior}`,
      "",
      "Steps to reproduce:",
      ...p.stepsToReproduce.map((s, i) => `${i + 1}. ${s}`),
      "",
      `Regression test added: \`${o.repro.file}\`. It fails ${o.repro.failsOnHead}/${o.repro.runs} on the buggy commit${
        o.repro.passesOnBase === null ? "" : o.repro.passesOnBase ? " and passes on the base commit (regression confirmed)" : ". It also fails on the base commit, so the bug pre-dates this change"
      }.`,
    );
  }
  const agent = o.fix ?? o.heal!;
  lines.push(
    "",
    "## Change",
    agent.explanation,
    o.fix ? `\n**Reviewer notes:** ${o.fix.riskNotes}` : "",
    "",
    "## Validation",
    `- ${agent.verification}`,
    `- Agent attempts: ${agent.attempts}; self-reported confidence ${agent.confidence.toFixed(2)}`,
    "",
    "## Guardrails",
    ...d.reasons.map((r) => `- ${r}`),
    `- Labels: ${d.labels.map((l) => `\`${l}\``).join(" ")}`,
  );
  return lines.join("\n");
}

function finish(report: RunReport, runDir: string, llm: MeteredLLM, events: EventLog, started: number): RunReport {
  report.durationMs = Date.now() - started;
  report.llm = { provider: llm.providerName, calls: llm.calls, costUsd: llm.spentUsd };
  fs.writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(runDir, "summary.md"), summarize(report));
  events.emit({ type: "run_completed", durationMs: report.durationMs, clusters: report.outcomes.length, costUsd: report.llm.costUsd });
  return report;
}

export function summarize(r: RunReport): string {
  const rows = r.outcomes.map((o) => {
    const result = o.pr
      ? `PR prepared (${o.decision!.action})`
      : o.note ?? "-";
    return `| ${o.cluster.id} | ${o.cluster.category} | ${o.cluster.confidence.toFixed(2)} | ${o.cluster.testIds.length} | ${o.cluster.title.replace(/\|/g, "/")} | ${result.replace(/\|/g, "/")} |`;
  });
  return [
    `# Argus run ${r.runId}`,
    "",
    `- Tests: ${r.tests}, failing: ${r.failedTests}${r.bootError ? " (app failed to boot)" : ""}`,
    `- Duration: ${(r.durationMs / 1000).toFixed(1)}s, LLM: ${r.llm.calls} calls, $${r.llm.costUsd.toFixed(3)} (${r.llm.provider})`,
    r.aborted ? `- **Aborted:** ${r.aborted}` : null,
    "",
    "| Cluster | Category | Conf. | Tests | Headline | Outcome |",
    "|---|---|---|---|---|---|",
    ...rows,
  ]
    .filter((l) => l !== null)
    .join("\n");
}
