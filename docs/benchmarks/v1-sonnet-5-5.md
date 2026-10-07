# Argus benchmark bench-20261007T193936

Provider: anthropic · Model: claude-sonnet-5-5 · Burn-in: x3 · Scenarios: 12 (12 observed)

| Metric | Value |
|---|---|
| Triage accuracy | 91.7% |
| End-to-end resolved | 91.7% |
| Product-bug recall / precision | 100% / 85.7% |
| False bug reports | 1 |
| Fix success (validated PR) | 100% |
| Heal success (validated PR) | 100% |
| Repro deterministic (3/3 fail) | 100% |
| Repro passes on base commit | 100% |
| Bugs masked by healer | 0 |
| Guardrail blocks (caught & retried) | 0 |
| Total LLM cost | $0.393 |
| Avg time / scenario | 1.2 min |

| Scenario | Expected | Predicted | Resolved | Merge policy | Attempts | Cost | Notes |
|---|---|---|---|---|---|---|---|
| control-docs-only | NONE | NONE | ✅ | - | 0 | $0.000 |  |
| bug-overtime-all-hours | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-senior-approval-required | 2 | $0.063 |  |
| bug-tax-truncation | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-senior-approval-required | 2 | $0.047 |  |
| bug-double-payment | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-review-required | 2 | $0.034 |  |
| bug-week-filter | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-review-required | 2 | $0.057 |  |
| bug-negative-hours | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-review-required | 2 | $0.040 |  |
| bug-rate-input-parsing | PRODUCT_BUG | PRODUCT_BUG | ✅ | pr-review-required | 2 | $0.040 |  |
| drift-run-payroll-renamed | TEST_DRIFT | TEST_DRIFT | ✅ | auto-merge-eligible | 1 | $0.025 |  |
| drift-rate-label | TEST_DRIFT | TEST_DRIFT | ✅ | auto-merge-eligible | 1 | $0.020 |  |
| drift-timesheets-nav | TEST_DRIFT | TEST_DRIFT | ✅ | auto-merge-eligible | 1 | $0.023 |  |
| flaky-payments-latency | FLAKY | PRODUCT_BUG | ❌ | pr-review-required | 2 | $0.044 |  |
| env-missing-secret | ENVIRONMENT | ENVIRONMENT | ✅ | - | 0 | $0.000 |  |