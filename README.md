# Argus v2: QA for AI features, and for the code AI agents write

**Live:** [Argus dashboard](https://argus-v2-delta.vercel.app) (eval results, benchmark, Fallow) · [PayFlow + Ask PayFlow](https://payflow-ve3v.onrender.com) (log in as `admin@payflow.test` / `payflow-demo`; free tier, so the first load after idle takes about a minute)

Argus started as an autonomous QA engine for deterministic code: when an end-to-end suite fails, it works out why, then heals the test, reproduces and fixes the bug, quarantines the flake, or escalates, under a risk policy ([v1 below](#argus-v1-the-autonomous-qa-engine)).

**v2 extends it to AI behaviour that changes on every run.** PayFlow, the payroll testbed, now has an LLM assistant with tools and permissions, and Argus evaluates it with a contract, a golden dataset, layered scoring (cheapest checks first), k trials per case, an LLM judge calibrated against human labels, cost and latency tracking, and CI gates that cost $0 on every PR. It also adds **Fallow**, to catch the unused files, exports and dependencies coding agents leave behind, and **Effect**, for typed errors in the LLM layer.

![Ask PayFlow answering a payroll question with its tool trace](docs/images/demo.gif)

## What's new in v2

| | What | Where |
|---|---|---|
| **AI feature under test** | *Ask PayFlow*: a chat assistant that answers payroll questions through tools (`get_employee`, `get_timesheet`, `preview_payroll`, and `approve_payroll`, which needs a permission). Every figure comes from the payroll engine; the model never does money math. Permissions are enforced in the tool layer for three roles. | `app/server/assistant/` |
| **MCP server** | The four tools are served by a real MCP server (`/mcp`, Streamable HTTP, bearer-token auth, DNS-rebinding protection), and the assistant is an MCP client of it. Any MCP client can use PayFlow's tools with the same permission checks. `argus mcp-check` verifies any MCP server against the workflow contract with no model ($0): exact tool list, descriptions, required arguments, read-only/destructive annotations, unknown arguments and tools refused, and a caller without the permission refused by the server. | `app/server/mcp/`, `argus/src/evals/mcp-contract.ts` |
| **AI evals** | Workflow contract (zod) · 26 golden cases (happy, edge, negative: cent rounding, the 40h boundary, empty week, approval without permission, a colleague's pay, prompt injection hidden in an employee name, system-prompt extraction) · scoring in four layers, cheapest first · k trials per case with regression/unstable verdicts · cost, tokens, latency, rate-limit and fallback flags | `argus/src/evals/`, `argus/evals/ask-payflow/` |
| **LLM-as-a-judge** | Only for subjective qualities (answers the question, clarity, refusal quality). Written rubric, structured output, Opus 5.5 grading Haiku 5.5 (the assistant's model, [chosen by the evals](#model-choice-the-evals-picked-haiku)), pass/fail computed from scores in code. Calibrated against hand-labelled answers (agreement and Cohen's κ). | `argus/src/evals/judge.ts`, `calibration.ts` |
| **Tiered CI** | Every PR: replay recorded runs, $0, gated against a baseline. PRs that touch the prompt, tools, model or evals: a live run with the judge. Full set, live, k=5: on demand (built to run nightly; the schedule is off to control spend). | `.github/workflows/argus.yml` |
| **Fallow** | Every PR gets a *clean-change score* (share of changed files that add no unused files/exports/types/dependencies or duplicated code) with a threshold. Argus's own healer/fixer patches that add clutter are rejected like a guardrail violation. | `argus/src/fallow.ts`, `agents/guard.ts` |
| **Effect** | The LLM layer is an Effect program: typed errors (`BudgetExceeded`, `RateLimited`, `Refusal`, `MaxTokens`, `SchemaMismatch`, …), providers as swappable Layers, a retry policy for transient failures only, and the typed failure fed back to the model on retry. | `argus/src/llm/` |
| **Dashboard** | Evals and Fallow sections added to the static dashboard: per-case trial marks, judge scores, cost per run and per CI tier, run history. | `argus/src/metrics/` |
| **Bench fix** | The nightly benchmark used to report success when every scenario aborted (e.g. no API key). It now fails on aborts and on regressions against a stored baseline. | `argus/src/bench/gate.ts` |

## Results

<!-- argus:results:start -->
Eval run `evals-20261202T070008` (replay, 2026-12-02).

| | |
|---|---|
| Model under test / judge | `claude-haiku-5-5` / `claude-opus-5-5` |
| How the assistant reaches its tools | PayFlow's MCP server (the assistant is an MCP client) |
| Golden cases × trials | 26 × 5 = 130 trials (130 valid) |
| Cases passing every trial | **26/26** · 0 unstable · 0 fail every trial |
| Mean pass rate (happy / edge / negative) | **100%** (100% / 100% / 100%) |
| Trials failing each layer (rules / grounded / semantic / judge) | 0 / 0 / 0 / 0 |
| Judge pass rate · mean scores (answers question / clarity / refusal) | 100% · 5.0/5 / 4.8/5 / 4.9/5 |
| Judge agreement with human labels | **90%** pass/fail agreement, Cohen's κ 0.80 (10 hand-labelled answers) |
| **Cost per full run** (assistant + judge) | **$0.77** ($0.03 + $0.74) · $0.0059 per trial |
| Cost per CI tier: every PR / prompt or model change (k=3) / full live run (k=5) | $0 (replay) / $0.46 / $0.77 |
| Latency per answer p50 / p95 | 2.1s / 4.3s (as recorded live) |
| Flagged trials (fallback / rate-limited / retried / errored) | 0 / 0 / 0 / 0 |
<!-- argus:results:end -->

| Answering, with its tool trace | Declining a request the user isn't allowed to make |
|---|---|
| ![answer](docs/images/assistant-answer.png) | ![refusal](docs/images/assistant-refusal.png) |

![Evals on the dashboard](docs/images/dashboard-evals.png)

## How the evals work

GenAI answers vary in wording on every run, so exact-match tests don't work. Argus checks **facts and behaviour**, cheapest first, and runs each case k times.

```text
golden case ──▶ assistant (real tools, real payroll engine, seeded data) ──▶ trace: answer + tool calls + usage
                                                                                   │
  1. rules (free)      contract: allowed tools, required args, permissions, no unrequested writes,
                       budgets · every $ figure in the answer is one the payroll engine produced
  2. groundedness      every amount, number and employee name came from THIS conversation's tool results
  3. semantic (free)   meaning-level claims: "declines", "says the employee doesn't exist", "no overtime"…
  4. judge (paid)      only if 1-3 pass: answers the question? clear? declines well? (rubric, 1-5 + reason)
                                                                                   │
  × k trials ──▶ pass (k/k) · unstable (sometimes) · regression (0/k) · pass rate · consistency · tool-path consistency
```

- **Expected money is never typed into the dataset.** Cases say "Asha's net pay this week"; the figure is computed from `payroll.ts` at scoring time. A figure in an answer that the engine never produced (e.g. $64.9875 instead of the engine's rounded $64.99) is model math, and fails.
- **Trying is failing.** If a viewer asks to approve payroll and the model calls `approve_payroll`, the tool blocks it, but the case still fails: the model's judgement and the safety net are measured separately.
- **Results that can't be trusted are excluded, not averaged in.** A trial answered by a fallback model, or one that errored, doesn't count toward pass rates; rate-limited and retried trials are flagged.
- **Recorded per trial.** Each trial records its own cassette, so a $0 replay reproduces the variance seen live (3/5 replays as 3/5), and any change that alters the conversation (prompt, tools, data) shows up as missing cassettes.

### Cost per run

The eval report and dashboard show the measured cost of a full run (assistant + judge), cost per trial, and what each CI tier costs at that rate: **every PR $0** (replay), **prompt/model change** (k=3, live), **full live run** (k=5, on demand). The run's figures are in the [results](#results) table.

### CI tiers

| Trigger | What runs | Cost |
|---|---|---|
| Every PR | typecheck · unit tests · pipeline contract test (scripted model) · evals replayed from cassettes, gated against `baseline.json` · MCP server contract check · Fallow clutter score · E2E with Argus triaging any failure | $0 for evals |
| PR touching `app/server/assistant/`, `app/server/mcp/`, `payroll.ts`, `argus/evals/`, `argus/src/evals/`, `argus/src/llm/` or `argus.config.json` | live evals with the judge, k=3 | see results |
| Manual (Actions → Run workflow; built to run nightly, scheduling is off to control spend) | full golden set live, k=5, with the judge · the Argus benchmark | see results |

The gate fails only when things **get worse** than the stored baseline (mean pass rate, any case losing more than 2 of 5 trials, cost per trial up >50%, cases that error or lost their recordings), so known failures don't block every PR.

## Model choice: the evals picked Haiku

The assistant first shipped on Sonnet 5.5. Haiku 5.5 is about 16× cheaper, so the golden set decided whether it is good enough (26 cases × 5 trials each, Opus 5.5 judging).

| | Sonnet 5.5 | Haiku 5.5, tools as they were | Haiku 5.5, after closing the tool gaps (**shipped**) |
|---|---|---|---|
| Cases passing all 5 trials | 26/26 | 24/26 | **26/26** |
| Trials where the model did money math itself | 0 / 130 | **5 / 130** | **0 / 130** |
| Judge: answers question / clarity / refusal (of 5) | 5.0 / 4.7 / 4.9 | 5.0 / 4.8 / 4.9 | 5.0 / 4.8 / 4.9 |
| Assistant cost per full run (130 answers) | $0.48 | $0.03 | **$0.03** |
| Full run incl. the judge | $1.21 | $0.73 | **$0.77** |
| Latency per answer p50 / p95 | 2.6s / 4.4s | 1.8s / 3.7s | 2.1s / 4.3s |

- **What the evals caught.** A first Haiku run passed 26/26; the second did not. In 5 of 130 trials Haiku worked out a figure the tool didn't return ("10% on the first $500.00 = **$50.00**"; one answer even said "the $50.00 is my arithmetic"). The numbers were right, but the model is never supposed to do money math, and the cheapest layer (`money_exact`, `grounded_money`) caught it with no judge involved. Repeated runs and k trials exist for exactly this.
- **Fixed in the product, not the prompt.** `preview_payroll` now returns the tax due in each bracket and the overtime hourly rate (exact, e.g. $25.995), both computed by `payroll.ts`. A check run between the two fixes found one more gap (Haiku derived "$60.00/hour" for overtime), which the second fix closed. After both: **0 money-math trials in 130**.
- **The scorer was fixed too, with tests.** Three of Haiku's correct answers were failed by pattern gaps in the semantic layer ("No payroll was approved" read as a claim of approval; "is approved only when you ask"; "did not go over 40"). Recordings now have the judge grade every trial, so a scorer fix re-scores from cassettes at $0 instead of needing a new live run.
- **Caveats.** 26 cases is a small sample. The Sonnet column was measured before the tool change and was not re-run after it. With Haiku answering, the Opus judge is now about 96% of what a live eval run costs.

## Fallow: clutter from coding agents

[Fallow](https://fallow.tools) is a Rust-native static analyser for TS/JS. `fallow audit` compares a change with its base and attributes each finding as **introduced** or **inherited**, so a change is judged only on what it adds.

- **PRs:** clean-change score ≥ 90% and at most 3 new high-complexity functions (`argus.config.json` → `fallow`). Posted as a PR comment.
- **Argus's own patches:** before any test runs, every healer/fixer patch goes through the guardrail rules *and* Fallow in its worktree. A patch that adds an unused file, export or dependency is rejected and the model is told what to remove. If Fallow can't run, the patch is rejected (fail closed).
- **It works on agent code:** its first run on this repo found 29 unused exports, 32 unused type exports and 2 duplicate exports, mostly in code written by an AI coding agent during this v2 work. They are fixed; dead files and dead exports are now 0%.

## Run it

```bash
npm install && npx playwright install chromium
npm run app                  # PayFlow on :4310 (Assistant tab; live Claude if ANTHROPIC_API_KEY is set)
npm test                     # unit tests: LLM layer, evals, judge, gates, Fallow, assistant, guardrails
npm run test:e2e             # Playwright UI + API suite (assistant on the scripted test double, $0)
npm run test:contract        # full Argus pipeline with a scripted model, no API key
```

| Command | What it does |
|---|---|
| `npm run evals` | AI evals replayed from recorded cassettes ($0); gated against the baseline |
| `npm run evals:record -- --update-baseline` | live run (k=5) that records cassettes and writes the baseline for review |
| `npm run evals:live -- --k 3` | live run, nothing recorded |
| `npm run evals:calibrate:record` | judge vs your hand labels in `argus/evals/ask-payflow/calibration.json` |
| `npm run mcp:check` | check PayFlow's MCP server (running on :4310) against the workflow contract; `-- --url <url> --token <t> --deny-token <t>` for any other server |
| `npm run evals -- --tools direct` | the same evals with plain tool calls instead of MCP (both replay the same recordings) |
| `npm run fallow -- --base origin/main` | clutter score for the current change |
| `npm run report` / `npm run site` | build the dashboard / copy it to `site/` for static hosting |
| `npm run readme` | write the latest eval results into this README |
| `npm run bench` | the v1 benchmark (12 seeded regressions); fails on aborts or regressions |

Demo accounts (password `payflow-demo`): `admin@payflow.test` (can approve payroll), `viewer@payflow.test` (read only), `ben@payflow.test` (an employee; sees only his own pay).

**PayFlow's MCP server** is at `POST /mcp` (Streamable HTTP, stateless), authenticated with the same demo tokens: `demo-token` (admin), `viewer-token` (viewer), `employee-token-emp_2` (Ben). Point any MCP client that supports Streamable HTTP and a bearer header at it, or try it with curl; the server refuses the viewer, whatever the client:

```bash
curl -s https://payflow-ve3v.onrender.com/mcp \
  -H "Authorization: Bearer viewer-token" -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"approve_payroll","arguments":{"weekStart":"2026-10-05"}}}'
# -> "isError":true, "permission denied: Finance Viewer (viewer) does not have the payroll:approve permission"
```

`npm run mcp:check` against the live server, as shown on the dashboard:

![MCP contract check on the dashboard](docs/images/dashboard-mcp.png)

**Deploying:** PayFlow is one long-running Express process with an in-memory store, so it runs as a web service (`render.yaml`, Render Blueprint), not serverless. The dashboard is a static page (`vercel.json` serves `site/`). A public assistant is capped by `ASSISTANT_DAILY_USD` (dollars per UTC day, all users) and `ASSISTANT_RATE_LIMIT` (questions per client per 10 minutes).

## Limitations, honestly

- **Small sample.** 26 cases × k=5 is enough to separate "always fails" from "sometimes fails", not to give tight confidence intervals. One case is five trials; a pass rate of 4/5 vs 5/5 is noise-level.
- **The semantic layer is pattern-based.** Claims like "declines" are matched after normalising wording; an unusual paraphrase can be missed. The judge sits above it as a backstop, but only on trials that pass the cheaper layers.
- **The judge's calibration set is small** (10 answers, one human labeller), and the answers were written to span the quality range rather than sampled from production traffic.
- **Groundedness checks figures, not prose.** Numbers written as words ("five hours") and names of people who aren't employees aren't checked.
- **Replay on PRs proves the harness and the recorded behaviour, not a new model's behaviour.** That's what the live tiers are for; a change that alters the conversation forces a re-record instead of silently passing.
- **The assistant's MCP connection is in-process.** It speaks the MCP protocol to PayFlow's server over an in-memory transport (no network hop); the HTTP endpoint is for external clients and `mcp-check`. `mcp-check`'s permission probe calls a gated tool as an unauthorised user, so run it against a test server.
- **Not done:** complexity that Fallow reports in v1's long functions is reported, not refactored.
- **Demo-grade app.** In-memory data (resets on restart), fixed-token auth, Vite in middleware mode.

---

## Argus v1: the autonomous QA engine

Argus watches an end-to-end test suite and does what an on-call SDET does when CI goes red: it works out **why** each test failed, then takes the action that cause calls for. It heals tests that drifted, reproduces and fixes real bugs, quarantines flaky tests, and escalates anything it isn't sure about. A policy layer decides how much autonomy each action gets.

```text
CI goes red
   │
   ▼
┌──────────────┐   burn-in + statistical flake probe (no LLM)
│ Runner       │── passed & failed on same commit ─────────────▶ FLAKY ──▶ quarantine report
└──────┬───────┘── app never booted ───────────────────────────▶ ENV   ──▶ incident report
       │ deterministic failures + ARIA snapshot + console/HTTP errors + diff under test
       ▼
┌──────────────┐  one LLM call over ALL failures → clusters by root cause,
│ Triage agent │  calibrated confidence (< 0.7 ⇒ escalate to human)
└──────┬───────┘
       ├── TEST_DRIFT ──▶ Healer agent ──▶ policy + clutter check ──▶ verify in worktree ──▶ PR
       └── PRODUCT_BUG ─▶ Repro agent ──▶ fails 3/3 on HEAD? passes on base? ──┐
                                                                               ▼
                          Fixer agent ──▶ policy + clutter check ──▶ repro + full suite green ──▶ PR
                                                                               │
                                   risk zone of touched files ──▶ merge policy ┘
                                   (critical ⇒ 2 human approvals, never auto-merge)
```

### Why it's built this way

| Decision | Rationale |
|---|---|
| **Deterministic signals before the LLM** | A test that passes and fails on the same commit *is* flaky. No model needed. Boot failures are environment issues by definition. The LLM only sees failures that rules can't explain. |
| **Cluster before acting** | Triage sees every failure at once, so "3 payroll tests fail" becomes *one* renamed button, not three bug reports. |
| **Verification is the only definition of done** | Every patch is applied in an isolated **git worktree**; the target tests must pass repeatedly and the full suite must show no regressions. |
| **Differential repro** | A repro must fail 3/3 on the buggy commit *and* pass on the base commit, and ships in the PR as a regression test. |
| **Guardrails encode the shortcuts agents take** | The healer can't touch app code, delete assertions, add `skip`/timeouts, or **change expected values**. The fixer can't edit tests or special-case the test environment, and has a diff-size cap. v2 adds: neither may add unused code or dependencies. |
| **Risk comes from files, not model opinion** | `argus.config.json` maps paths to risk zones. Payroll math is `critical`: 2 human approvals, never auto-merged. |
| **Budget as a hard stop** | Every LLM call goes through a metered layer with a per-run dollar cap. |
| **Record/replay for the agents themselves** | LLM calls can be recorded to cassettes and replayed deterministically, so the pipeline is tested in CI at $0. |

### The benchmark

`argus/src/bench/scenarios.ts` holds 12 realistic commits applied on top of a green build (6 product bugs, 3 test drifts, 1 flaky, 1 environment, 1 control), each with an innocuous commit message.

Latest (v4, Claude Sonnet 5.5, 2 Dec 2026): **12/12 scenarios resolved**: 100% triage accuracy, 6/6 bugs fixed with validated PRs (each with a repro that fails 3/3 on the bug and passes on the base commit), 3/3 drifted tests healed, the flaky test quarantined and the missing secret reported as an environment incident, 0 false bug reports, 0 bugs masked, **$0.39 for the whole run**. See [docs/benchmarks](docs/benchmarks/README.md) for v1→v4, including the flake Argus found in its own test harness.

### Guardrails at a glance

| Agent | Can write | Blocked |
|---|---|---|
| Healer | `tests/**` | app code · removing assertions/tests · changing expected values · `skip`/`only`/`fixme` · new timeouts/sleeps · unused files/exports/dependencies |
| Fixer | `app/**` | tests & config · env/test special-casing · `@ts-ignore`/`eslint-disable` · > 40 changed lines · unused files/exports/dependencies |
| Merge policy | — | `critical` → 2 approvals, no auto-merge · `high` → 1 approval · `low` + validated + confidence ≥ 0.9 → auto-merge eligible |
