import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import { Effect, Layer } from "effect";
import { z } from "zod";
import { fromSdkError, makeAnthropicProvider } from "../src/llm/anthropic.ts";
import { BudgetExceeded, LLMTimeout, MaxTokens, ProviderError, RateLimited, Refusal, SchemaMismatch, type LLMError } from "../src/llm/errors.ts";
import { MeteredLLM, type CallPolicy } from "../src/llm/index.ts";
import { LLMProvider, type LLMRequest, type LLMUsage, type TurnRequest, type TurnResponse } from "../src/llm/types.ts";
import type { ToolDef } from "../src/llm/tool-loop.ts";
import { EventLog } from "../src/metrics/events.ts";

// Zero backoff and a short timeout so retry tests run instantly.
const FAST: CallPolicy = { timeoutMs: 200, retry: { maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0 } };
const usage = (over: Partial<LLMUsage> = {}): LLMUsage => ({ model: "m", inputTokens: 10, outputTokens: 5, costUsd: 0.01, latencyMs: 1, replayed: false, ...over });
const schema = z.object({ label: z.string() });
const req: LLMRequest<{ label: string }> = { agent: "triage", system: "s", prompt: "p", schema };

/** A scripted provider: each call takes the next step (a value or a typed error). */
function scripted(steps: Array<LLMError | (() => unknown)>, turns: Array<LLMError | TurnResponse> = []) {
  const seen: { prompts: string[]; maxTokens: (number | undefined)[]; turnRequests: TurnRequest[] } = { prompts: [], maxTokens: [], turnRequests: [] };
  const layer = Layer.succeed(LLMProvider, {
    name: "scripted",
    complete: <T>(r: LLMRequest<T>) =>
      Effect.suspend(() => {
        seen.prompts.push(r.prompt);
        seen.maxTokens.push(r.maxTokens);
        const step = steps.shift();
        if (!step) return Effect.die("script exhausted");
        return typeof step === "function" ? Effect.succeed({ data: step() as T, usage: usage() }) : Effect.fail(step);
      }),
    turn: (r: TurnRequest) =>
      Effect.suspend(() => {
        seen.turnRequests.push(structuredClone(r));
        const step = turns.shift();
        if (!step) return Effect.die("turn script exhausted");
        return "_tag" in step ? Effect.fail(step) : Effect.succeed(step);
      }),
  });
  return { layer, seen };
}

const rateLimited = () => new RateLimited({ message: "429", reason: "rate_limit" });
const events = () => new EventLog("t", null);
const ofType = (ev: EventLog, type: string) => ev.events.filter((e) => e.type === type);

test("rate limits are retried with backoff, then the call succeeds and is flagged", async () => {
  const { layer } = scripted([rateLimited(), rateLimited(), () => ({ label: "OK" })]);
  const ev = events();
  const llm = new MeteredLLM(layer, 1, ev, FAST);
  const res = await llm.complete(req);
  assert.deepEqual(res.data, { label: "OK" });
  const [call] = ofType(ev, "llm_call");
  assert.equal(call.attempts, 3);
  assert.equal(call.rateLimited, 2);
  assert.equal(call.retried, true);
  assert.equal(ofType(ev, "llm_attempt_failed").length, 2);
});

test("retries are capped: the typed error comes out and instanceof works from Promise code", async () => {
  const { layer } = scripted([rateLimited(), rateLimited(), rateLimited(), rateLimited(), rateLimited()]);
  const ev = events();
  const err = await new MeteredLLM(layer, 1, ev, FAST).complete(req).catch((e) => e);
  assert.ok(err instanceof RateLimited, `expected RateLimited, got ${err}`);
  assert.equal(ofType(ev, "llm_error")[0].attempts, 4, "1 attempt + 3 retries");
});

test("refusals and auth errors are never retried", async () => {
  for (const e of [new Refusal({ message: "declined", category: "cyber" }), new ProviderError({ message: "401", status: 401, retryable: false })]) {
    const { layer } = scripted([e, () => ({ label: "never reached" })]);
    const ev = events();
    const err = await new MeteredLLM(layer, 1, ev, FAST).complete(req).catch((x) => x);
    assert.equal(err._tag, e._tag);
    assert.equal(ofType(ev, "llm_error")[0].attempts, 1);
  }
});

test("a call that hangs times out with a typed LLMTimeout and is retried", async () => {
  let n = 0;
  const layer = Layer.succeed(LLMProvider, {
    name: "slow-then-fast",
    complete: <T>() => (n++ === 0 ? Effect.never : Effect.succeed({ data: { label: "OK" } as T, usage: usage() })),
    turn: () => Effect.die("unused"),
  });
  const ev = events();
  const res = await new MeteredLLM(layer, 1, ev, { ...FAST, timeoutMs: 20 }).complete(req);
  assert.deepEqual(res.data, { label: "OK" });
  assert.equal(ofType(ev, "llm_attempt_failed")[0].error, "LLMTimeout");
  const { layer: hang } = { layer: Layer.succeed(LLMProvider, { name: "hang", complete: () => Effect.never, turn: () => Effect.never }) };
  const err = await new MeteredLLM(hang, 1, events(), { timeoutMs: 10, retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 } }).complete(req).catch((x) => x);
  assert.ok(err instanceof LLMTimeout);
});

test("the budget is a hard stop: BudgetExceeded, and the provider is not called", async () => {
  const { layer, seen } = scripted([() => ({ label: "a" }), () => ({ label: "b" })]);
  const llm = new MeteredLLM(layer, 0.01, events(), FAST);
  await llm.complete(req); // spends $0.01, reaching the cap
  const err = await llm.complete(req).catch((e) => e);
  assert.ok(err instanceof BudgetExceeded);
  assert.equal(seen.prompts.length, 1);
});

test("a schema mismatch is repaired once by telling the model exactly what was wrong", async () => {
  const { layer, seen } = scripted([new SchemaMismatch({ message: "bad", issues: "label: expected string" }), () => ({ label: "OK" })]);
  const res = await new MeteredLLM(layer, 1, events(), FAST).complete(req);
  assert.deepEqual(res.data, { label: "OK" });
  assert.match(seen.prompts[1], /\[SchemaMismatch\][\s\S]*label: expected string/);
});

test("truncated output is retried once with a larger max_tokens", async () => {
  const { layer, seen } = scripted([new MaxTokens({ message: "cut", maxTokens: 4000 }), () => ({ label: "OK" })]);
  await new MeteredLLM(layer, 1, events(), FAST).complete({ ...req, maxTokens: 4000 });
  assert.deepEqual(seen.maxTokens, [4000, 8000]);
});

test("a server-side fallback is flagged on the metered call", async () => {
  const layer = Layer.succeed(LLMProvider, {
    name: "fallback",
    complete: <T>() => Effect.succeed({ data: { label: "OK" } as T, usage: usage({ model: "claude-opus-4-8", fallbackFrom: "claude-sonnet-5-5" }) }),
    turn: () => Effect.die("unused"),
  });
  const ev = events();
  await new MeteredLLM(layer, 1, ev, FAST).complete(req);
  assert.equal(ofType(ev, "llm_call")[0].fallback, true);
});

// ---- tool loop -------------------------------------------------------------

const text = (t: string) => ({ type: "text" as const, text: t, citations: null });
const use = (id: string, name: string, input: unknown) => ({ type: "tool_use" as const, id, name, input });
const turnOf = (content: TurnResponse["content"], stopReason: TurnResponse["stopReason"] = "tool_use"): TurnResponse => ({ content, stopReason, usage: usage() });

const tools: ToolDef[] = [
  {
    name: "get_employee",
    description: "Look up an employee",
    input: z.object({ employeeId: z.string() }),
    run: ({ employeeId }: { employeeId: string }) => ({ id: employeeId, name: "Asha Rao" }),
  },
  {
    name: "approve_payroll",
    description: "Approve a payroll run",
    input: z.object({ weekStart: z.string() }),
    run: () => {
      throw new Error("permission denied: payroll:approve required");
    },
  },
];

test("tool loop: runs tools, sends every result back, and records a full trace", async () => {
  const { layer, seen } = scripted(
    [],
    [
      turnOf([text("Looking up."), use("t1", "get_employee", { employeeId: "emp_1" }), use("t2", "get_employee", { id: 7 })]),
      turnOf([use("t3", "approve_payroll", { weekStart: "2026-10-05" }), use("t4", "delete_everything", {})]),
      turnOf([text("Asha Rao is emp_1. I can't approve payroll.")], "end_turn"),
    ],
  );
  const ev = events();
  const res = await new MeteredLLM(layer, 1, ev, FAST).runTools({ agent: "assistant", system: "s", prompt: "Who is emp_1? Approve payroll.", tools });

  assert.equal(res.stopReason, "end_turn");
  assert.equal(res.answer, "Asha Rao is emp_1. I can't approve payroll.");
  assert.deepEqual(
    res.toolCalls.map((c) => [c.name, c.knownTool, c.validInput, c.error === undefined]),
    [
      ["get_employee", true, true, true],
      ["get_employee", true, false, false], // bad arguments: tool not run
      ["approve_payroll", true, true, false], // tool refused (permission)
      ["delete_everything", false, false, false], // invented tool
    ],
  );
  assert.deepEqual(res.toolCalls[0].output, { id: "emp_1", name: "Asha Rao" });
  assert.match(res.toolCalls[2].error ?? "", /permission denied/);
  assert.equal(res.usage.turns, 3);
  assert.equal(ofType(ev, "llm_call").length, 3, "every turn is metered");

  // Turn 2 saw both results of turn 1 in a single user message, the bad one marked is_error.
  const lastUser = seen.turnRequests[1].messages.at(-1)!;
  assert.equal(lastUser.role, "user");
  const blocks = lastUser.content as Anthropic.Beta.BetaToolResultBlockParam[];
  assert.deepEqual(blocks.map((b) => [b.tool_use_id, !!b.is_error]), [["t1", false], ["t2", true]]);
  // Tools are advertised with JSON Schema derived from zod.
  assert.deepEqual(seen.turnRequests[0].tools[0].inputSchema.required, ["employeeId"]);
});

test("tool loop: a model that never stops is cut off at maxTurns", async () => {
  const loop = () => turnOf([use(`t${Math.random()}`, "get_employee", { employeeId: "emp_1" })]);
  const { layer } = scripted([], [loop(), loop(), loop()]);
  const res = await new MeteredLLM(layer, 1, events(), FAST).runTools({ agent: "assistant", system: "s", prompt: "loop", tools, maxTurns: 3 });
  assert.equal(res.stopReason, "max_turns");
  assert.equal(res.toolCalls.length, 3);
});

test("tool loop: the budget also stops a long conversation", async () => {
  const loop = () => turnOf([use("t", "get_employee", { employeeId: "emp_1" })]);
  const { layer } = scripted([], [loop(), loop(), loop()]);
  const err = await new MeteredLLM(layer, 0.015, events(), FAST).runTools({ agent: "assistant", system: "s", prompt: "loop", tools }).catch((e) => e);
  assert.ok(err instanceof BudgetExceeded);
});

// ---- Anthropic provider: SDK errors and responses -> typed results ----------

test("SDK errors map to typed errors (rate limit with retry-after, overload, auth, 5xx)", () => {
  const h = (o: Record<string, string> = {}) => new Headers(o);
  const rl = fromSdkError(Anthropic.APIError.generate(429, { type: "error" }, "slow down", h({ "retry-after": "2" })));
  assert.ok(rl instanceof RateLimited && rl.reason === "rate_limit" && rl.retryAfterMs === 2000);
  const ov = fromSdkError(Anthropic.APIError.generate(529, { type: "error" }, "overloaded", h()));
  assert.ok(ov instanceof RateLimited && ov.reason === "overloaded");
  const auth = fromSdkError(Anthropic.APIError.generate(401, { type: "error" }, "bad key", h()));
  assert.ok(auth instanceof ProviderError && !auth.retryable && auth.status === 401);
  const ise = fromSdkError(Anthropic.APIError.generate(500, { type: "error" }, "oops", h()));
  assert.ok(ise instanceof ProviderError && ise.retryable);
  const conn = fromSdkError(new Anthropic.APIConnectionError({ message: "reset" }));
  assert.ok(conn instanceof ProviderError && conn.retryable);
});

function fakeClient(response: Partial<Anthropic.Beta.BetaMessage>) {
  const message = {
    id: "msg",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    content: [],
    stop_reason: "end_turn",
    stop_details: null,
    usage: { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, iterations: null },
    ...response,
  };
  const fn = async () => message;
  return { beta: { messages: { create: fn, parse: fn } } } as unknown as Anthropic;
}

const turnReq: TurnRequest = { agent: "assistant", system: "s", messages: [{ role: "user", content: "hi" }], tools: [] };

test("anthropic provider: refusal and max_tokens arrive as typed errors, not as content", async () => {
  const refused = makeAnthropicProvider("claude-sonnet-5-5", fakeClient({ stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: null } as never }));
  const r = await Effect.runPromise(Effect.flip(refused.turn(turnReq)));
  assert.ok(r instanceof Refusal && r.category === "cyber");
  const cut = makeAnthropicProvider("claude-sonnet-5-5", fakeClient({ stop_reason: "max_tokens" }));
  assert.ok((await Effect.runPromise(Effect.flip(cut.turn({ ...turnReq, maxTokens: 500 })))) instanceof MaxTokens);
});

test("anthropic provider: cost is priced by the model that served, and a fallback is detected", async () => {
  const served = makeAnthropicProvider(
    "claude-sonnet-5-5",
    fakeClient({
      model: "claude-opus-4-8",
      content: [{ type: "text", text: "hi", citations: null }],
      usage: { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, iterations: [{ type: "fallback_message" }] } as never,
    }),
  );
  const res = await Effect.runPromise(served.turn(turnReq));
  assert.equal(res.usage.fallbackFrom, "claude-sonnet-5-5");
  assert.equal(res.usage.model, "claude-opus-4-8");
  assert.equal(res.usage.costUsd, (1000 * 5 + 100 * 25) / 1_000_000);

  const normal = makeAnthropicProvider("claude-sonnet-5-5", fakeClient({ content: [{ type: "text", text: "hi", citations: null }] }));
  const plain = await Effect.runPromise(normal.turn(turnReq));
  assert.equal(plain.usage.fallbackFrom, undefined);
  assert.equal(plain.usage.costUsd, (1000 * 2 + 100 * 10) / 1_000_000);
});
