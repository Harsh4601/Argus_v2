# Benchmark history

All runs: Claude Sonnet 5.5 via the Anthropic API, 12 scenarios, burn-in ×3, on a MacBook (v1–v3: 2026-10-07; v4: 2026-12-02). Raw results are in this folder (`v*.md`, `v*.json`).

**Regression gate.** `npm run bench` exits 1 if any scenario aborts (for example a missing or invalid API key, or an exhausted budget) or if results fall below [`baseline.json`](baseline.json): triage accuracy and end-to-end resolved may drop at most 10 points (one scenario in 12), and false bug reports or masked bugs may not rise at all. A missing `ANTHROPIC_API_KEY` is caught before the run starts. Against the recorded runs, v3 and v4 pass the gate and v2 fails it.

| Version | Resolved | Triage acc. | Fix | Heal | False bug reports | Cost | What changed before this run |
|---|---|---|---|---|---|---|---|
| [v1](v1-sonnet-5-5.md) | 11/12 | 91.7% | 6/6 | 3/3 | 1 | $0.39 | — |
| [v2](v2-sonnet-5-5.md) | 9/12* | 75%* | 4/6* | 2/3* | 0 | $0.36 | Escalated flake probing on nondeterministic diffs; FLAKY triage option |
| [v3](v3-sonnet-5-5.md) | 11/11 observed | 100% | 6/6 | 3/3 | 0 | $0.37 | Fixed test-reset transport flake; ground-truth scoring of affected tests |
| [v4](v4-sonnet-5-5.md) | **12/12** | 100% | 6/6 | 3/3 | 0 | $0.39 | v2 work (Effect LLM layer, Fallow clutter check on patches); no changes to the agents. First run where the flaky scenario manifested and was quarantined (2026-12-02) |

\* Scored by the v2 scorer, which failed a scenario if *any* extra cluster appeared. Every LLM decision in v2 was correct.

## v1 → v2: the flaky miss

The flaky endpoint is slow 60% of the time. Its test failed all 5 probe runs, which happens about 8% of the time (0.6⁵), so the statistical detector passed it on as deterministic. Triage called it PRODUCT_BUG at 0.72, just above the 0.70 escalation threshold, and the fixer removed the random delay.

**Change:** when the diff under test adds nondeterminism (randomness, timers, clocks, races, network), the probe budget rises from 5 to 10 runs, which cuts the miss rate to about 0.6%. Those signals are also shown to triage, which gained a FLAKY option. In v2 the flaky scenario was caught by the escalated probe.

## v2 → v3: Argus found a flake in my own test harness

v2 had extra FLAKY clusters on unrelated tests in three scenarios. All of them came from one cause: `POST /api/test/reset` in the auto fixture intermittently timed out.

- Reproduced on clean code: about 1 lost request per 48 fresh-server test runs.
- Server-side request logging showed the request **never reached Express** (47/48 logged).
- Hypothesis "Node keep-alive race" was **ruled out**: it still failed with `keepAliveTimeout` raised to 65s.
- The exact socket-level cause is not isolated. Since reset is idempotent, the fixture now retries with a 2s timeout. Verified: **384/384 runs passed, 3 drops occurred and were recovered**.

The v2 scorer also failed any scenario with an extra cluster, even a correct one on an unrelated, genuinely flaky test. Scenarios now declare the tests they affect. Clusters on other tests are reported as incidental and don't fail the scenario, but any incidental cluster labelled PRODUCT_BUG still counts as a false bug report.

## v3 notes

- The flaky scenario did not manifest in v3's burn-in (passed 3/3, about 6% likely). In 3 extra runs it manifested twice and was quarantined both times by the statistical detector, with no LLM calls and $0.
- **Caveat:** v3 is in-sample. The fixes were made after seeing v1/v2 on the same scenarios. Prompts contain no scenario-specific wording, but a fresh held-out scenario set is the honest next step.
