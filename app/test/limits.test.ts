import { test } from "node:test";
import assert from "node:assert/strict";
import { limitsFromEnv, SpendGuard } from "../server/assistant/limits.ts";

const start = Date.parse("2026-12-03T10:00:00Z");

test("daily budget: once spent, every client is refused until midnight UTC", () => {
  let now = start;
  const g = new SpendGuard({ dailyUsd: 1, perClient: 100, windowMs: 60_000 }, () => now);
  assert.equal(g.check("a"), null);
  g.record(0.6);
  g.record(0.5);
  assert.match(g.check("b")?.error ?? "", /daily budget \(\$1\.00\) is used up/);
  now = Date.parse("2026-12-04T00:00:01Z");
  assert.equal(g.check("b"), null, "a new UTC day resets the budget");
  assert.equal(g.spentToday, 0);
});

test("rate limit: per client, within a sliding window", () => {
  let now = start;
  const g = new SpendGuard({ dailyUsd: 100, perClient: 2, windowMs: 60_000 }, () => now);
  assert.equal(g.check("a"), null);
  assert.equal(g.check("a"), null);
  assert.equal(g.check("a")?.status, 429);
  assert.equal(g.check("b"), null, "other clients are unaffected");
  now += 61_000;
  assert.equal(g.check("a"), null, "the window slides");
});

test("limits come from the environment with safe defaults", () => {
  assert.deepEqual(limitsFromEnv({}), { dailyUsd: 5, perClient: 20, windowMs: 600_000 });
  assert.deepEqual(limitsFromEnv({ ASSISTANT_DAILY_USD: "2", ASSISTANT_RATE_LIMIT: "5" }).dailyUsd, 2);
});
