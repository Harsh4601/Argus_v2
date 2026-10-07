# Argus: autonomous triage, repro and repair for E2E failures

> **Draft.** Fill every `⟨…⟩` with numbers from your own `npm run bench` (`.argus/bench/latest.md`). Don't submit any number you didn't measure.

**Problem.** When an E2E suite goes red, someone has to decide whether it's a real bug, a test that drifted from an intentional UI change, a flake, or broken infrastructure, and then act. That triage is repetitive, slow, and where AI autonomy is most dangerous: an agent that "fixes" a payroll test by editing the expected total hides a real money bug.

**What I built.** Argus is a TypeScript pipeline around Playwright that classifies every failure, routes it to a specialised agent, verifies each proposed change in an isolated git worktree, and lets a risk policy decide how much autonomy that change gets. I demonstrate it on PayFlow, a payroll and timesheet app (React/Express), with a 12-scenario ground-truth benchmark.

## Architecture

1. **Runner.** Runs the suite (optional burn-in), parses Playwright's JSON report, and captures failure context through a fixture: ARIA snapshot, console errors, 4xx/5xx responses.
2. **Deterministic triage first.** A test that both passes and fails on the same commit is classified FLAKY statistically. A boot failure is ENVIRONMENT. No LLM is involved, so neither class can be hallucinated.
3. **LLM triage.** One structured-output call (Claude, zod schema) over *all* deterministic failures plus the diff under test. It clusters failures by root cause and classifies each cluster as PRODUCT_BUG, TEST_DRIFT or ENVIRONMENT with a calibrated confidence. Below 0.7 the cluster escalates to a human.
4. **Healer** (drift). Proposes exact search/replace edits to tests. A policy rejects edits that touch app code, remove assertions, add skips or timeouts, or **change expected values**. The patch must pass repeatedly with no full-suite regressions. Rejections feed back into the next attempt (max 3).
5. **Repro → Fixer** (bugs). The repro agent writes a minimal regression test that must fail 3/3 on HEAD **and pass on the base commit** (differential check). The fixer patches only `app/**`, can't special-case tests, has a 40-line cap, and is done only when the repro and the full suite pass.
6. **Merge policy.** Risk comes from the touched files (`argus.config.json`), not from model confidence. Payroll math is `critical`: a PR plus two human approvals, never auto-merged. Low-risk validated test heals with confidence ≥ 0.9 are auto-merge eligible.
7. **Ops.** Per-run dollar budget, a JSONL event log feeding a dashboard (bugs caught, false positives, AI-PR merge rate from human feedback, cost per agent), LLM record/replay for deterministic tests of the agents themselves, and a GitHub Actions workflow.

## Results (⟨model⟩, ⟨date⟩, 12 scenarios, burn-in ×3)

| Triage accuracy | Bug recall / precision | Fix success | Heal success | Repro deterministic + differential | Bugs masked | Cost / scenario |
|---|---|---|---|---|---|---|
| ⟨x%⟩ | ⟨x% / y%⟩ | ⟨x/6⟩ | ⟨x/3⟩ | ⟨x/6⟩ | **⟨0⟩** | ⟨$⟩ |

⟨Two or three sentences on what stood out. Example shape: "The healer fixed the nav rename in the shared helper rather than per test. The tax-truncation bug was the hardest: one failing test, a one-character diff."⟩

A scripted-model **contract test** runs the whole pipeline in CI without spending tokens. It includes an adversarial case where the model misclassifies a rounding bug as drift and tries to edit the expected amount; the guardrails block it every time.

## Failure modes and mitigations

- **Triage is only as good as the diff.** Without a base ref, telling a rename from a regression gets harder. Mitigation: confidence threshold and escalation. Future work: feed design-change tickets in as evidence.
- **Frozen expectations block legitimate copy changes.** If a success message is reworded, the healer can't update `toHaveText` and the cluster escalates. That's deliberate: false negatives cost a human minute, false positives hide bugs.
- **Statistical flake detection has a floor.** A test that fails 5% of the time usually passes a 5-run probe. Burn-in trades CI minutes for recall.
- **A weak repro allows a wrong fix.** Fix quality is bounded by the repro's assertions. Mitigated by the differential check, the full-suite gate and human approval on critical zones.
- **Prompt-injection surface.** Page text reaches the model via ARIA snapshots. Agents have no tools; they can only return edits, and every edit goes through the policy and verification.
- **Scale.** Every patch reruns the full suite. That's fine for this suite; larger suites need test-impact analysis and sharding.
- **Self-authored benchmark.** Risk of overfitting prompts to scenarios. Prompts contain no scenario-specific hints; the next step is mining real regressions from git history.
