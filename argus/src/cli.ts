#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { explore } from "./agents/explorer.ts";
import { benchGate, loadBaseline } from "./bench/gate.ts";
import { benchMarkdown, runBench } from "./bench/run.ts";
import { baselineFrom, evalGate, loadEvalBaseline } from "./evals/gate.ts";
import { evalMarkdown, gateMarkdown } from "./evals/report.ts";
import { calibrate, calibrationCassetteDir, calibrationMarkdown, loadCalibration } from "./evals/calibration.ts";
import { runEvals, type EvalMode, type JudgeMode } from "./evals/runner.ts";
import { loadSuite } from "./evals/schema.ts";
import { checkMcpServer, httpTransport, mcpCheckMarkdown } from "./evals/mcp-contract.ts";
import { Layer } from "effect";
import { anthropicLayer } from "./llm/anthropic.ts";
import { cassetteLayer, replayLayer } from "./llm/cassette.ts";
import { loadConfig } from "./config.ts";
import { fallowMarkdown, fallowRecord, judgeFallow, runFallowAudit } from "./fallow.ts";
import { publishSite, resultsMarkdown, updateReadme } from "./release.ts";
import { createProvider, MeteredLLM, missingCredentials, policyFrom } from "./llm/index.ts";
import { buildDashboard } from "./metrics/dashboard.ts";
import { EventLog, log } from "./metrics/events.ts";
import { runArgus, summarize } from "./orchestrator.ts";
import { git } from "./util/exec.ts";

const HELP = `argus: autonomous QA engine

Usage:
  argus run [--base <ref>] [--burn-in <n>] [--keep]   Run the suite, triage failures, heal/fix, prepare PRs
  argus bench [--only <id,id>] [--burn-in <n>] [--keep] [--baseline <file>]
                                                       Score Argus against seeded ground-truth scenarios; exits 1 on
                                                       any aborted scenario or a regression vs docs/benchmarks/baseline.json
  argus explore "<goal>" [--name <slug>]               Generate a Playwright test by exploring the app
  argus feedback <runId> <clusterId> --kind pr|triage --verdict merged|rejected|correct|incorrect
  argus evals [--mode replay|record|live|scripted] [--k <n>] [--only <id,id>] [--model <id>] [--max-usd <n>]
              [--judge gated|always|off] [--update-baseline] [--tools mcp|direct]
                                                       (judge: gated, always when recording; tools: mcp)
                                                       Run the AI evals (golden dataset, k trials per case); exits 1
                                                       on a regression vs argus/evals/<workflow>/baseline.json
  argus evals calibrate [--mode replay|record|live]    Measure the judge's agreement with human labels
  argus mcp-check [--url <url>] [--token <t>] [--deny-token <t>]
                                                       Check an MCP server against the workflow contract (tools,
                                                       schemas, annotations, input and permission enforcement),
                                                       no model, $0. Use a test server: it probes refusals.
  argus fallow [--base <ref>]                          Score the change for agent clutter (unused files, exports,
                                                       dependencies, duplication); exits 1 below the threshold
  argus report                                         Build .argus/dashboard.html
  argus readme                                         Write the latest eval results into README.md
  argus site                                           Build the dashboard into site/index.html (static hosting)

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
      baseline: { type: "string" },
      mode: { type: "string" },
      k: { type: "string" },
      model: { type: "string" },
      "max-usd": { type: "string" },
      tools: { type: "string" },
      url: { type: "string" },
      token: { type: "string" },
      "deny-token": { type: "string" },
      "update-baseline": { type: "boolean" },
      judge: { type: "string" },
    },
  });
  const repo = (await git(process.cwd(), "rev-parse", "--show-toplevel")).trim();
  const outDir = path.join(repo, ".argus");
  const cfg = loadConfig(repo);
  const newRunId = () => `run-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}-${Math.random().toString(36).slice(2, 6)}`;

  switch (cmd) {
    case "run": {
      const events = new EventLog(newRunId(), path.join(outDir, "events.jsonl"), true);
      const llm = new MeteredLLM(createProvider(cfg, repo), cfg.llm.maxUsdPerRun, events, policyFrom(cfg));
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
      // An aborted run (e.g. triage could not reach the model) left failing tests unexplained: never green.
      const blocking = report.outcomes.some((o) => o.cluster.category === "PRODUCT_BUG" || o.cluster.category === "ENVIRONMENT");
      process.exitCode = blocking || report.aborted ? 1 : 0;
      break;
    }
    case "bench": {
      const missing = missingCredentials(cfg);
      if (missing) throw new Error(`bench cannot run: ${missing}`);
      const baselineFile = path.resolve(repo, values.baseline ?? "docs/benchmarks/baseline.json");
      const baseline = loadBaseline(baselineFile);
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
      const gate = benchGate(result, baseline);
      if (!baseline) log("bench", `no baseline at ${baselineFile}; checking aborts only`);
      if (gate.ok) log("bench", "PASS: no aborted scenarios, no regression vs baseline");
      else for (const f of gate.failures) log("bench", `FAIL: ${f}`);
      process.exitCode = gate.ok ? 0 : 1;
      break;
    }
    case "explore": {
      const goal = positionals.join(" ");
      if (!goal) throw new Error('Usage: argus explore "<goal>"');
      const events = new EventLog(newRunId(), path.join(outDir, "events.jsonl"), true);
      const llm = new MeteredLLM(createProvider(cfg, repo), cfg.llm.maxUsdPerRun, events, policyFrom(cfg));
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
    case "evals": {
      const mode = (values.mode ?? "replay") as EvalMode;
      if (!["live", "record", "replay", "scripted"].includes(mode)) throw new Error("--mode must be live, record, replay or scripted");
      if (mode === "live" || mode === "record") {
        const missing = missingCredentials({ ...cfg, llm: { ...cfg.llm, provider: "anthropic" } }, { ...process.env, ARGUS_CASSETTE: "off" });
        if (missing) throw new Error(`evals cannot run live: ${missing}`);
      }
      const suiteDir = path.resolve(repo, cfg.evals.suite);
      const suite = loadSuite(suiteDir);
      const cassetteRoot = path.join(repo, "argus", "cassettes", "evals");

      if (positionals[0] === "calibrate") {
        if (mode === "scripted") throw new Error("calibrate needs the real judge: use --mode replay, record or live");
        const items = loadCalibration(path.join(suiteDir, "calibration.json"));
        if (!items.some((i) => i.human)) {
          log("evals", `0/${items.length} calibration answers are labelled. Score each one in ${path.relative(repo, path.join(suiteDir, "calibration.json"))} (see $instructions), then rerun.`);
          process.exitCode = 1;
          break;
        }
        const report = await calibrate({
          items,
          rubric: suite.rubric ?? "",
          judgeModel: cfg.evals.judgeModel,
          maxUsd: Number(values["max-usd"] ?? 1),
          providerFor: (item) => {
            const dir = calibrationCassetteDir(cassetteRoot, suite.contract.workflow, item);
            if (mode === "replay") return replayLayer(dir);
            const live = anthropicLayer(cfg.evals.judgeModel);
            return mode === "record" ? cassetteLayer(dir, "record").pipe(Layer.provide(live)) : live;
          },
          log: (m) => log("calibrate", m),
        });
        const md = calibrationMarkdown(report);
        fs.mkdirSync(path.join(outDir, "evals"), { recursive: true });
        fs.writeFileSync(path.join(outDir, "evals", "calibration.json"), JSON.stringify(report, null, 2));
        fs.writeFileSync(path.join(outDir, "evals", "calibration.md"), md);
        console.log(`\n${md}`);
        break;
      }

      // How the assistant reaches its tools (default: through PayFlow's MCP server).
      if (values.tools) {
        if (!["mcp", "direct"].includes(values.tools)) throw new Error("--tools must be mcp or direct");
        process.env.ASSISTANT_TOOLS = values.tools;
      }
      const run = await runEvals({
        suite,
        mode,
        // Replayed and scripted trials are deterministic per cassette, so k comes from what was recorded.
        k: Number(values.k ?? cfg.evals.k),
        model: values.model ?? cfg.evals.model,
        only: values.only?.split(",").map((s) => s.trim()),
        maxUsd: Number(values["max-usd"] ?? cfg.evals.maxUsdPerRun),
        cassetteRoot,
        outDir,
        // Recording grades every trial (failing ones too, ~2% more), so a later scorer fix can be
        // re-scored from the cassettes at $0 instead of needing a new live recording.
        judge: (values.judge ?? (mode === "record" ? "always" : "gated")) as JudgeMode,
        judgeModel: cfg.evals.judgeModel,
        log: (m) => log("evals", m),
      });
      const baselineFile = path.join(suiteDir, "baseline.json");
      const baseline = loadEvalBaseline(baselineFile);
      const gate = evalGate(run, baseline);
      const md = `${evalMarkdown(run, baseline)}\n\n${gateMarkdown(gate, !!baseline)}`;
      fs.writeFileSync(path.join(outDir, "evals", `${run.runId}.md`), md);
      fs.writeFileSync(path.join(outDir, "evals", "latest.md"), md);
      console.log(`\n${md}`);
      log("evals", `dashboard: ${buildDashboard(outDir, { evalBaseline: baseline })}`);

      if (values["update-baseline"]) {
        const next = baselineFrom(run, baseline);
        fs.writeFileSync(baselineFile, `${JSON.stringify(next, null, 2)}\n`);
        log("evals", `baseline written to ${path.relative(repo, baselineFile)}: review the diff, then commit it`);
      }
      for (const w of gate.warnings) log("evals", `warning: ${w}`);
      for (const f of gate.failures) log("evals", `FAIL: ${f}`);
      log("evals", gate.ok ? `PASS${baseline ? " (no regression vs baseline)" : ""}` : "FAIL");
      process.exitCode = gate.ok ? 0 : 1;
      break;
    }
    case "mcp-check": {
      const suite = loadSuite(path.resolve(repo, cfg.evals.suite));
      const url = values.url ?? cfg.mcp.url;
      const token = values.token ?? cfg.mcp.token;
      const denyToken = values["deny-token"] ?? cfg.mcp.denyToken;
      const report = await checkMcpServer({
        contract: suite.contract,
        connect: async () => httpTransport(url, token),
        connectDenied: denyToken ? async () => httpTransport(url, denyToken) : undefined,
      });
      const md = mcpCheckMarkdown(report, url);
      fs.mkdirSync(path.join(outDir, "mcp"), { recursive: true });
      fs.writeFileSync(path.join(outDir, "mcp", "latest.json"), JSON.stringify({ url, at: new Date().toISOString(), ...report }, null, 2));
      fs.writeFileSync(path.join(outDir, "mcp", "latest.md"), md);
      new EventLog(`mcp-${Date.now()}`, path.join(outDir, "events.jsonl")).emit({ type: "mcp_check", ok: report.ok, url, tools: report.tools, failed: report.checks.filter((x) => !x.pass).map((x) => x.id) });
      console.log(`\n${md}`);
      process.exitCode = report.ok ? 0 : 1;
      break;
    }
    case "fallow": {
      const audit = await runFallowAudit({ cwd: repo, base: values.base });
      const judgement = judgeFallow(audit, cfg.fallow);
      const md = fallowMarkdown(audit, judgement, cfg.fallow);
      const dir = path.join(outDir, "fallow");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "latest.json"), JSON.stringify(fallowRecord(audit, judgement, cfg.fallow), null, 2));
      fs.writeFileSync(path.join(dir, "latest.md"), md);
      new EventLog(`fallow-${Date.now()}`, path.join(outDir, "events.jsonl")).emit({
        type: "fallow_audit",
        ok: judgement.ok,
        cleanFilesPct: audit.cleanFilesPct,
        changedFiles: audit.changedFiles,
        introduced: audit.introduced,
        inherited: audit.inherited,
        baseRef: audit.baseRef,
      });
      console.log(`\n${md}`);
      log("fallow", `dashboard: ${buildDashboard(outDir, { evalBaseline: loadEvalBaseline(path.resolve(repo, cfg.evals.suite, "baseline.json")) })}`);
      process.exitCode = judgement.ok ? 0 : 1;
      break;
    }
    case "readme": {
      updateReadme(path.join(repo, "README.md"), resultsMarkdown(outDir));
      log("readme", "results block updated in README.md: review the diff, then commit");
      break;
    }
    case "site": {
      const dashboard = buildDashboard(outDir, { evalBaseline: loadEvalBaseline(path.resolve(repo, cfg.evals.suite, "baseline.json")) });
      log("site", `${publishSite(dashboard, path.join(repo, "site"))} (deploy with Vercel; see vercel.json)`);
      break;
    }
    case "report": {
      const evalBaseline = loadEvalBaseline(path.resolve(repo, cfg.evals.suite, "baseline.json"));
      log("report", buildDashboard(outDir, { evalBaseline }));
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
