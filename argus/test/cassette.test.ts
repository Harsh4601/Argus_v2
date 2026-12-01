import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Exit } from "effect";
import { z } from "zod";
import { cassetteKey, makeCassetteProvider } from "../src/llm/cassette.ts";
import { normalize } from "../src/runner/playwright.ts";
import type { LLMProvider, LLMRequest, TurnRequest } from "../src/llm/types.ts";

const schema = z.object({ label: z.string() });
const req: LLMRequest<{ label: string }> = { agent: "triage", system: "s", prompt: "p", schema };
const usage = { model: "m", inputTokens: 1, outputTokens: 1, costUsd: 0.01, latencyMs: 5, replayed: false };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "argus-cass-"));

function fakeLive(counter: { calls: number }): LLMProvider["Service"] {
  return {
    name: "fake",
    complete: <T>() => Effect.sync(() => (counter.calls++, { data: { label: "PRODUCT_BUG" } as T, usage })),
    turn: () =>
      Effect.sync(() => {
        counter.calls++;
        return { content: [{ type: "text" as const, text: "Asha worked 45 hours.", citations: null }], stopReason: "end_turn" as const, usage };
      }),
  };
}

test("record then replay returns identical data without a live call", async () => {
  const dir = tmp();
  const counter = { calls: 0 };
  await Effect.runPromise(makeCassetteProvider(fakeLive(counter), dir, "record").complete(req));
  const replayed = await Effect.runPromise(makeCassetteProvider(null, dir, "replay").complete(req));
  assert.equal(counter.calls, 1);
  assert.deepEqual(replayed.data, { label: "PRODUCT_BUG" });
  assert.equal(replayed.usage.replayed, true);
});

test("tool-use turns are recorded and replayed too", async () => {
  const dir = tmp();
  const counter = { calls: 0 };
  const turn: TurnRequest = { agent: "assistant", system: "s", messages: [{ role: "user", content: "hours?" }], tools: [] };
  await Effect.runPromise(makeCassetteProvider(fakeLive(counter), dir, "record").turn(turn));
  const replayed = await Effect.runPromise(makeCassetteProvider(null, dir, "replay").turn(turn));
  assert.equal(counter.calls, 1);
  assert.deepEqual(replayed.content, [{ type: "text", text: "Asha worked 45 hours.", citations: null }]);
  assert.equal(replayed.usage.replayed, true);
});

test("replay without a cassette fails loudly, with a typed error", async () => {
  const exit = await Effect.runPromiseExit(makeCassetteProvider(null, tmp(), "replay").complete(req));
  assert.ok(Exit.isFailure(exit));
  const err = Exit.findErrorOption(exit);
  assert.equal(err._tag === "Some" && err.value._tag, "MissingCassette");
  assert.match(err._tag === "Some" ? err.value.message : "", /No cassette/);
});

test("prompt normalisation strips worktree paths and ports so keys are portable", () => {
  const a = normalize("at /tmp/wt-a/tests/x.spec.ts:3 http://localhost:4412/api", "/tmp/wt-a");
  const b = normalize("at /tmp/wt-b/tests/x.spec.ts:3 http://localhost:4977/api", "/tmp/wt-b");
  assert.equal(a, b);
  assert.equal(cassetteKey({ ...req, prompt: a }), cassetteKey({ ...req, prompt: b }));
});
