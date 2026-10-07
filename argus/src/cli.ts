#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { explore } from "./agents/explorer.ts";
import { benchMarkdown, runBench } from "./bench/run.ts";
import { loadConfig } from "./config.ts";
import { createProvider, MeteredLLM } from "./llm/index.ts";
import { buildDashboard } from "./metrics/dashboard.ts";
import { EventLog, log } from "./metrics/events.ts";
import { runArgus, summarize } from "./orchestrator.ts";
import { git } from "./util/exec.ts";

const HELP = `argus: autonomous QA engine

Usage:
  argus run [--base <ref>] [--burn-in <n>] [--keep]   Run the suite, triage failures, heal/fix, prepare PRs
  argus bench [--only <id,id>] [--burn-in <n>] [--keep] Score Argus against seeded ground-truth scenarios
  argus explore "<goal>" [--name <slug>]               Generate a Playwright test by exploring the app
  argus feedback <runId> <clusterId> --kind pr|triage --verdict merged|rejected|correct|incorrect
  argus report                                         Build .argus/dashboard.html

LLM provider (argus.config.json, or env):
  ARGUS_LLM=anthropic|claude-cli|replay   ARGUS_MODEL=claude-opus-5-5   ARGUS_CASSETTE=off|record|replay|auto`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      base: { type: "string" },
      "burn-in": { type: "string" },
      keep: { type: "boolean" },
      only: { type: "string" },
      name: { type: "string" },
      kind: { type: "string" },
      verdict: { type: "string" },
    },
  });
  const repo = (await git(process.cwd(), "rev-parse", "--show-toplevel")).trim();
  const outDir = path.join(repo, ".argus");
  const cfg = loadConfig(repo);
  const newRunId = () => `run-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}-${Math.random().toString(36).slice(2, 6)}`;

  switch (cmd) {
    case "run": {
      const events = new EventLog(newRunId(), path.join(outDir, "events.jsonl"), true);
      const llm = new MeteredLLM(createProvider(cfg, repo), cfg.llm.maxUsdPerRun, events);
      const base = values.base ?? (await git(repo, "rev-parse", "--verify", "-q", "HEAD~1").then(() => "HEAD~1").catch(() => null));
      const report = await runArgus({
        repo,
        baseRef: base,
        outDir,
        cfg,
        llm,
        events,
        burnIn: Number(values["burn-in"] ?? 1),
        branches: true,
        keepWorktrees: values.keep,
      });
      console.log(`\n${summarize(report)}\n\nArtifacts: ${path.join(outDir, "runs", report.runId)}`);
      buildDashboard(outDir);
      process.exitCode = report.outcomes.some((o) => o.cluster.category === "PRODUCT_BUG" || o.cluster.category === "ENVIRONMENT") ? 1 : 0;
      break;
    }
    case "bench": {
      const result = await runBench({
        mainRepo: repo,
        cfg,
        provider: createProvider(cfg, repo),
        only: values.only?.split(",").map((s) => s.trim()),
        burnIn: Number(values["burn-in"] ?? 3),
        keep: values.keep,
      });
      console.log(`\n${benchMarkdown(result)}`);
      log("bench", `dashboard: ${buildDashboard(outDir)}`);
      break;
    }
    case "explore": {
      const goal = positionals.join(" ");
      if (!goal) throw new Error('Usage: argus explore "<goal>"');
      const events = new EventLog(newRunId(), path.join(outDir, "events.jsonl"), true);
      const llm = new MeteredLLM(createProvider(cfg, repo), cfg.llm.maxUsdPerRun, events);
      const name = values.name ?? goal.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);
      const res = await explore({ goal, name, repoRoot: repo, cfg, llm, events });
      log("explore", res.ok ? `stable test written: ${res.file}` : `no stable test (${res.outcome}); see ${res.file ?? "log above"}`);
      process.exitCode = res.ok ? 0 : 1;
      break;
    }
    case "feedback": {
      const [runId, clusterId] = positionals;
      if (!runId || !clusterId || !values.kind || !values.verdict) throw new Error("Usage: argus feedback <runId> <clusterId> --kind pr|triage --verdict <v>");
      new EventLog(runId, path.join(outDir, "events.jsonl")).emit({ type: "human_feedback", clusterId, kind: values.kind, verdict: values.verdict });
      log("feedback", `recorded ${values.kind}=${values.verdict} for ${runId}/${clusterId}`);
      buildDashboard(outDir);
      break;
    }
    case "report": {
      log("report", buildDashboard(outDir));
      break;
    }
    default:
      console.log(HELP);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
});
