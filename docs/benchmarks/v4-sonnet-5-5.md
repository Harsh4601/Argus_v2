# Argus benchmark bench-20261202T043955

Provider: anthropic · Model: claude-sonnet-5-5 · Burn-in: x3 · Scenarios: 12 (12 observed, 0 aborted)

| Metric | Value |
|---|---|
| Triage accuracy | 100% |
| End-to-end resolved | 100% |
| Product-bug recall / precision | 100% / 100% |
| False bug reports | 0 |
| Incidental clusters (unrelated tests) | 0 |
| Fix success (validated PR) | 100% |
| Heal success (validated PR) | 100% |
| Repro deterministic (3/3 fail) | 100% |
| Repro passes on base commit | 100% |
| Bugs masked by healer | 0 |
| Guardrail blocks (caught & retried) | 0 |
| Total LLM cost | $0.393 |
| Avg time / scenario | 1.3 min |

| Scenario | Expected | Predicted | Resolved | Merge policy | Attempts | Cost | Notes |
|---|---|---|---|---|---|---|---|
| control-docs-only | NONE | NONE | ✅ | - | 0 | $0.000 |  |
| bug-overtime-all-hours | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-senior-approval-required | 2 | $0.088 |  |
| bug-tax-truncation | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-senior-approval-required | 2 | $0.050 |  |
| bug-double-payment | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-review-required | 2 | $0.036 |  |
| bug-week-filter | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-review-required | 2 | $0.060 |  |
| bug-negative-hours | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-review-required | 2 | $0.042 |  |
| bug-rate-input-parsing | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-review-required | 2 | $0.042 |  |
| drift-run-payroll-renamed | TEST_DRIFT | TEST_DRIFT | ✅ | auto-merge-eligible | 1 | $0.027 |  |
| drift-rate-label | TEST_DRIFT | TEST_DRIFT | ✅ | auto-merge-eligible | 1 | $0.023 |  |
| drift-timesheets-nav | TEST_DRIFT | TEST_DRIFT | ✅ | auto-merge-eligible | 1 | $0.024 |  |
| flaky-payments-latency | FLAKY | FLAKY | ✅ | - | 0 | $0.000 |  |
| env-missing-secret | ENVIRONMENT | ENVIRONMENT | ✅ | - | 0 | $0.000 |  |