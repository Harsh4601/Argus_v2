# Argus: an autonomous QA engine

Argus watches an end-to-end test suite and does what an on-call SDET does when CI goes red: it works out **why** each test failed, then takes the action that cause calls for. It heals tests that drifted, reproduces and fixes real bugs, quarantines flaky tests, and escalates anything it isn't sure about. A policy layer decides how much autonomy each action gets.

It's demonstrated on **PayFlow**, a small payroll and timesheet app (React + Express + Playwright), because money workflows are where AI autonomy needs the strictest guardrails.

```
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
       ├── TEST_DRIFT ──▶ Healer agent ──▶ policy check ──▶ verify in worktree ──▶ PR
       └── PRODUCT_BUG ─▶ Repro agent ──▶ fails 3/3 on HEAD? passes on base? ──┐
                                                                               ▼
                          Fixer agent ──▶ policy check ──▶ repro + full suite green ──▶ PR
                                                                               │
                                   risk zone of touched files ──▶ merge policy ┘
                                   (critical ⇒ 2 human approvals, never auto-merge)
```

## Why it's built this way

| Decision | Rationale |
|---|---|
| **Deterministic signals before the LLM** | A test that passes and fails on the same commit *is* flaky. No model needed. Boot failures are environment issues by definition. The LLM only sees failures that rules can't explain, which cuts cost and removes a whole class of hallucinated triage. |
| **Cluster before acting** | Triage sees every failure at once, so "3 payroll tests fail" becomes *one* renamed button, not three bug reports. |
| **Verification is the only definition of done** | Every patch is applied in an isolated **git worktree**, the target tests must pass repeatedly, and the full suite must show no regressions. Model self-confidence never substitutes for a green run. |
| **Differential repro** | A repro must fail 3/3 on the buggy commit *and* pass on the base commit. That proves it isolates *this* regression, not a pre-existing condition or a bad assertion. It ships in the PR as a permanent regression test. |
| **Guardrails encode the shortcuts agents take** | The healer can't touch app code, delete assertions, add `skip`/timeouts, or **change expected values** (otherwise a misclassified bug gets "healed" by editing `$4,150.00` → `$4,950.00`). The fixer can't edit tests, can't special-case the test environment, and has a diff-size cap. |
| **Risk comes from files, not model opinion** | `argus.config.json` maps paths to risk zones. Payroll math is `critical`: Argus can open a PR but needs 2 human approvals and it's labelled `do-not-auto-merge`. Confidence can only *lower* autonomy. |
| **Budget as a hard stop** | Every LLM call goes through a metered wrapper with a per-run dollar cap. |
| **Search/replace edits, not diffs** | Models produce exact-match edits far more reliably than unified diffs, and an ambiguous edit fails loudly instead of being fuzzily misapplied. |
| **Record/replay for the agents themselves** | LLM calls can be recorded to cassettes (`ARGUS_CASSETTE=record`) and replayed deterministically. Prompts are normalised (no paths/ports) so cassettes are portable across worktrees. |

## What's in the repo

```
app/                 PayFlow: Express API + React UI (money in integer cents)
tests/               Playwright suite (UI + API) with a failure-context fixture
argus/src/
  runner/            Playwright JSON → structured failures (+ARIA snapshot, console, HTTP errors)
  agents/triage.ts   rules → LLM clustering & classification
  agents/healer.ts   repairs drifted tests (policy-checked, verified)
  agents/repro.ts    writes a minimal regression test; checks determinism + differential
  agents/fixer.ts    patches app code; verified against repro + full suite
  agents/explorer.ts LLM drives a browser via the accessibility tree → generates a spec
  guardrails/        autonomy policy: scopes, frozen expectations, risk zones, merge rules
  llm/               Anthropic SDK (structured outputs) · claude CLI · record/replay
  bench/             12 seeded ground-truth scenarios + scorer
  metrics/           JSONL event log → HTML dashboard
argus/test/          unit tests + pipeline contract test (scripted model, no tokens)
argus.config.json    the policy
```

## Quick start

```bash
npm install
npx playwright install chromium
npm run test:e2e          # baseline suite: 12 tests, all green
npm test                  # Argus unit tests (guardrails, edits, cassettes)
npm run test:contract     # full pipeline with a scripted model: no API key needed
```

Run against a real model (pick one):

```bash
export ANTHROPIC_API_KEY=sk-ant-...      # or put it in .env
# or, with a Claude subscription and no key (run from a normal terminal):
export ARGUS_LLM=claude-cli
```

```bash
npm run bench                                   # all 12 scenarios → .argus/bench/latest.md
npm run bench -- --only bug-overtime-all-hours  # one scenario
npm run argus -- run --base main                # on your current branch
npm run argus -- explore "Add an employee named Riya at $31.50/hour and verify she appears in the table"
npm run report                                  # .argus/dashboard.html
```

Record human verdicts so the dashboard tracks AI-PR merge rate and triage false positives:

```bash
npm run argus -- feedback <runId> <clusterId> --kind pr --verdict merged
npm run argus -- feedback <runId> <clusterId> --kind triage --verdict incorrect
```

## The benchmark

`argus/src/bench/scenarios.ts` holds 12 realistic commits applied on top of a green build. Each has an innocuous commit message, because regressions don't announce themselves:

| Kind | Scenarios |
|---|---|
| Product bugs (6) | overtime on all hours · tax truncated not rounded · double payment on replayed approve · payroll includes other weeks · negative hours accepted · UI drops cents from hourly rate |
| Test drift (3) | button renamed + new test id · form label copy change · nav tab renamed (fix belongs in a shared helper) |
| Flaky (1) | payments endpoint intermittently exceeds assertion timeout |
| Environment (1) | server requires a secret CI doesn't provide |
| Control (1) | comment-only change: must produce zero findings |

Scored metrics: triage accuracy, product-bug precision/recall, false bug reports, fix and heal success (validated PRs), repro determinism and differential pass rate, **bugs masked by the healer** (should always be 0), guardrail blocks, cost and time per scenario.

### Latest results (Claude Sonnet 5.5)

v3: **11/11 observed scenarios resolved**: 100% triage accuracy, 6/6 bugs fixed with validated PRs, 3/3 drifted tests healed, 0 false bug reports, 0 bugs masked, **$0.37 for the whole run** (about 1.1 min per scenario). The flaky scenario didn't manifest in that run's burn-in; in 3 extra runs it manifested twice and was quarantined both times. See [docs/benchmarks](docs/benchmarks/README.md) for v1→v3, including the flake Argus found in its own test harness.

## Guardrails at a glance

| Agent | Can write | Blocked |
|---|---|---|
| Healer | `tests/**` | app code · removing assertions/tests · changing expected values · `skip`/`only`/`fixme` · new timeouts/sleeps |
| Fixer | `app/**` | tests & config · env/test special-casing · `@ts-ignore`/`eslint-disable` · > 40 changed lines |
| Merge policy | — | `critical` → 2 approvals, no auto-merge · `high` → 1 approval · `low` + validated + confidence ≥ 0.9 → auto-merge eligible |

## CI

`.github/workflows/argus.yml` runs typecheck, unit tests and the contract test on every PR. It runs the suite with Argus on failure and posts the summary as a PR comment, and runs the full benchmark nightly.
