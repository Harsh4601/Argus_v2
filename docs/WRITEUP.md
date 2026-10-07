# Argus: autonomous triage, repro and repair for E2E failures

**Problem.** When an E2E suite goes red, someone has to decide whether it's a real bug, a test that drifted from an intentional UI change, a flake, or broken infrastructure, and then act. That triage is repetitive, slow, and where AI autonomy is most dangerous: an agent that "fixes" a payroll test by editing the expected total hides a real money bug.

**What I built.** Argus is a TypeScript pipeline around Playwright that classifies every failure, routes it to a specialised agent, verifies each proposed change in an isolated git worktree, and lets a risk policy decide how much autonomy the change gets. I demonstrate it on PayFlow, a payroll and timesheet app (React/Express), against a 12-scenario ground-truth benchmark.

## Architecture

1. **Runner.** Runs the suite with burn-in, parses Playwright's JSON report, and captures failure context through a fixture: ARIA snapshot, console errors, 4xx/5xx responses.
2. **Rules before the LLM.** A test that passes and fails on the same commit is FLAKY. A boot failure is ENVIRONMENT. When the diff adds nondeterminism (random, timers, races), the probe budget rises from 5 to 10 runs. Neither class can be hallucinated.
3. **LLM triage.** One structured-output call (Claude, zod schema) over *all* remaining failures plus the diff. It clusters failures by root cause and classifies each cluster as PRODUCT_BUG, TEST_DRIFT, FLAKY or ENVIRONMENT. Confidence below 0.7 escalates to a human.
4. **Healer** (drift). Proposes exact search/replace edits to tests. The policy rejects edits that touch app code, remove assertions, add skips or timeouts, or **change expected values**. The patch must pass repeatedly with no full-suite regressions. Rejections feed back into the next attempt (max 3).
5. **Repro → Fixer** (bugs). The repro test must fail 3/3 on HEAD **and pass on the base commit** (differential check). The fixer may edit only `app/**`, can't special-case tests, and has a 40-line cap. It's done only when the repro and the full suite pass.
6. **Merge policy.** Risk comes from the touched files, not from model confidence. Payroll math is `critical`: a PR plus 2 human approvals, never auto-merged. Validated low-risk test heals with confidence ≥ 0.9 are auto-merge eligible.
7. **Ops.** Per-run dollar cap, a JSONL event log feeding a dashboard (bugs caught, false positives, AI-PR merge rate from human verdicts, cost per agent), LLM record/replay, CI workflow, and a scripted-model contract test that exercises the whole pipeline without spending tokens.

## Results (Claude Sonnet 5.5, 12 scenarios, three iterations)

| | Resolved | Triage | Fixes (validated PR) | Heals | Repro 3/3 + passes on base | False bug reports | Bugs masked | Cost |
|---|---|---|---|---|---|---|---|---|
| v1 | 11/12 | 91.7% | 6/6 | 3/3 | 6/6 | 1 | 0 | $0.39 |
| **v3** | **11/11 observed** | **100%** | **6/6** | **3/3** | **6/6** | **0** | **0** | **$0.37** |

Each scenario took about 1.1 min and cost $0.02–0.07; every fix and heal passed verification on its first attempt. The merge policy sent 2 money-math fixes to two-approver review, 4 backend/UI fixes to single review, and marked 3 test heals auto-merge eligible. In the contract test, an adversarial scripted model misclassifies a rounding bug as drift and tries to edit the expected amount; the guardrails block it every time.

**What the iterations taught me.** v1 missed the flake: it failed 5/5 probes by chance (about 8% odds), triage called it a bug at 0.72, and the fixer "fixed" it. Escalated probing closed that gap. In v2, Argus then flagged flakes in *my own harness*: the DB-reset request was silently dropped about once in 50 runs. I proved it never reached the server, ruled out a keep-alive race, and added an idempotent retry (384/384 runs passed afterwards). Full history: `docs/benchmarks/`.

## Failure modes and mitigations

- **Probabilistic flake detection.** Escalation needs a visible nondeterminism signal; flakes from load or infrastructure still rely on burn-in volume. In v3 the flake didn't manifest in the burn-in at all (it showed up in 2 of 3 extra runs and was quarantined each time).
- **Frozen expectations block legitimate copy changes.** A reworded success message escalates instead of auto-healing. That's deliberate: a false negative costs a human minute, a false positive hides a bug.
- **A weak repro allows a wrong fix.** Mitigated by the differential check, the full-suite gate and human approval on critical zones.
- **Unexplained transport drop.** The reset-request drop is mitigated, not root-caused.
- **Prompt-injection surface.** Page text reaches the model via ARIA snapshots. Agents have no tools; they only return edits, and every edit goes through the policy and verification.
- **Scale and evaluation.** Every patch reruns the full suite, so large suites need test-impact analysis. v3 is in-sample (the fixes came after seeing these scenarios); the next step is a held-out set mined from real regressions.
