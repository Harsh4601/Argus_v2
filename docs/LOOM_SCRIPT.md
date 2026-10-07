# 5-minute Loom walkthrough

Before recording: run `npm run bench` once so `.argus/dashboard.html` and the results exist. Pre-open the files below in tabs. Keep a terminal ready.

**0:00–0:30 · The problem (face cam, no screen)**
"When E2E goes red, someone has to decide: real bug, drifted test, flake, or broken infra. I built Argus to do that autonomously, with guardrails strict enough for payroll."

**0:30–1:15 · Architecture (README diagram)**
Walk the pipeline top to bottom. Stress two ideas:
1. Deterministic signals come before the LLM: flakes and boot failures never reach the model.
2. Verification is the only definition of done: every patch runs in an isolated git worktree.

**1:15–2:45 · Live demo (terminal)**
```bash
npm run bench -- --only bug-overtime-all-hours,drift-run-payroll-renamed
```
While it runs, open `argus/src/bench/scenarios.ts` and show that the overtime bug hides behind an innocent commit message ("refactor: simplify overtime calculation"). Then show:
- triage clustering 3 failing tests into one root cause
- the repro failing 3/3 on HEAD and passing on base
- the generated PR body (`.argus/runs/<run>/c1-pr.md`): evidence, repro, verified diff, **critical zone → 2 approvals, do-not-auto-merge**
- the drift scenario healed with a role-based locator, eligible for auto-merge

**2:45–3:45 · Guardrails (code + contract test)**
Open `argus/src/guardrails/policy.ts` and show `expected-values-frozen`. Explain: "If triage misclassifies a bug as drift, the cheapest way to go green is to edit the expected total. The policy makes that impossible." Show the adversarial case in `argus/test/contract.ts` and the guardrail blocks on the dashboard.

**3:45–4:30 · Results (dashboard)**
Open `.argus/dashboard.html` and read the real numbers: triage accuracy, fix/heal success, bugs masked = 0, cost per scenario. Mention one thing that failed and what you learned from it.

**4:30–5:00 · Failure modes and what's next**
Name the frozen-expectations trade-off, the flake-detection floor, and scale (test-impact analysis). Close: "This is how I'd start the autonomous QA engine at your company: rules first, verify everything, autonomy earned per risk zone."
