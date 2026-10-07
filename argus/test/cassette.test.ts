import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { CassetteProvider } from "../src/llm/cassette.ts";
import { normalize } from "../src/runner/playwright.ts";
import type { LLMProvider, LLMRequest } from "../src/llm/types.ts";

const schema = z.object({ label: z.string() });
const req: LLMRequest<{ label: string }> = { agent: "triage", system: "s", prompt: "p", schema };

test("record then replay returns identical data without a live call", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-cass-"));
  let calls = 0;
  const live: LLMProvider = {
    name: "fake",
    async complete<T>() {
      calls++;
      return { data: { label: "PRODUCT_BUG" } as T, usage: { model: "m", inputTokens: 1, outputTokens: 1, costUsd: 0.01, latencyMs: 5, replayed: false } };
    },
  };
  await new CassetteProvider(live, dir, "record").complete(req);
  const replayed = await new CassetteProvider(null, dir, "replay").complete(req);
  assert.equal(calls, 1);
  assert.deepEqual(replayed.data, { label: "PRODUCT_BUG" });
  assert.equal(replayed.usage.replayed, true);
});

test("replay without a cassette fails loudly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-cass-"));
  await assert.rejects(new CassetteProvider(null, dir, "replay").complete(req), /No cassette/);
});

test("prompt normalisation strips worktree paths and ports so keys are portable", () => {
  const a = normalize("at /tmp/wt-a/tests/x.spec.ts:3 http://localhost:4412/api", "/tmp/wt-a");
  const b = normalize("at /tmp/wt-b/tests/x.spec.ts:3 http://localhost:4977/api", "/tmp/wt-b");
  assert.equal(a, b);
  assert.equal(CassetteProvider.key({ ...req, prompt: a }), CassetteProvider.key({ ...req, prompt: b }));
});
