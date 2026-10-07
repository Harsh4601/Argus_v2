# Argus benchmark bench-20261007T200528

Provider: anthropic · Model: claude-sonnet-5-5 · Burn-in: x3 · Scenarios: 12 (12 observed)

| Metric | Value |
|---|---|
| Triage accuracy | 75% |
| End-to-end resolved | 75% |
| Product-bug recall / precision | 100% / 100% |
| False bug reports | 0 |
| Fix success (validated PR) | 66.7% |
| Heal success (validated PR) | 66.7% |
| Repro deterministic (3/3 fail) | 100% |
| Repro passes on base commit | 100% |
| Bugs masked by healer | 0 |
| Guardrail blocks (caught & retried) | 0 |
| Total LLM cost | $0.355 |
| Avg time / scenario | 1.1 min |

| Scenario | Expected | Predicted | Resolved | Merge policy | Attempts | Cost | Notes |
|---|---|---|---|---|---|---|---|
| control-docs-only | NONE | NONE | ✅ | - | 0 | $0.000 |  |
| bug-overtime-all-hours | PRODUCT_BUG | FLAKY+PRODUCT_BUG | ❌ | - | 2 | $0.067 | split into FLAKY, PRODUCT_BUG |
| bug-tax-truncation | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-senior-approval-required | 2 | $0.048 |  |
| bug-double-payment | PRODUCT_BUG | FLAKY+PRODUCT_BUG | ❌ | - | 2 | $0.034 | split into FLAKY, PRODUCT_BUG |
| bug-week-filter | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-review-required | 2 | $0.057 |  |
| bug-negative-hours | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-review-required | 2 | $0.039 |  |
| bug-rate-input-parsing | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-review-required | 2 | $0.040 |  |
| drift-run-payroll-renamed | TEST_DRIFT | FLAKY+TEST_DRIFT+ENVIRONMENT | ❌ | - | 1 | $0.027 | split into FLAKY, TEST_DRIFT, ENVIRONMENT |
| drift-rate-label | TEST_DRIFT | TEST_DRIFT | ✅ | auto-merge-eligible | 1 | $0.020 |  |
| drift-timesheets-nav | TEST_DRIFT | TEST_DRIFT | ✅ | auto-merge-eligible | 1 | $0.023 |  |
| flaky-payments-latency | FLAKY | FLAKY | ✅ | - | 0 | $0.000 |  |
| env-missing-secret | ENVIRONMENT | ENVIRONMENT | ✅ | - | 0 | $0.000 |  |