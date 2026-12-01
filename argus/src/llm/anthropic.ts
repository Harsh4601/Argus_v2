import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { Effect, Layer } from "effect";
import { LLMTimeout, MaxTokens, ProviderError, RateLimited, Refusal, SchemaMismatch, type LLMError } from "./errors.ts";
import { LLMProvider, type LLMUsage, type TurnResponse } from "./types.ts";

// $ per million tokens (input, output, cache read). Used for the cost metrics.
const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1 },
};

// Models that accept the server-side refusal fallback chain (`fallbacks: "default"`).
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-fable-5-1", "claude-fable-5-2"]);

/** Map an SDK exception to a typed error. Most specific first. */
export function fromSdkError(err: unknown): LLMError {
  if (err instanceof Anthropic.RateLimitError) {
    const after = Number(err.headers?.get("retry-after"));
    return new RateLimited({
      message: err.message,
      reason: "rate_limit",
      ...(Number.isFinite(after) && after > 0 ? { retryAfterMs: after * 1000 } : {}),
    });
  }
  if (err instanceof Anthropic.APIError && err.status === 529) {
    return new RateLimited({ message: err.message, reason: "overloaded" });
  }
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new LLMTimeout({ message: err.message, afterMs: 0 });
  if (err instanceof Anthropic.APIConnectionError) return new ProviderError({ message: err.message, retryable: true });
  if (err instanceof Anthropic.APIError) {
    const status = err.status ?? undefined;
    return new ProviderError({ message: err.message, ...(status ? { status } : {}), retryable: status === 408 || status === 409 || (status ?? 0) >= 500 });
  }
  return new ProviderError({ message: (err as Error)?.message ?? String(err), retryable: false });
}

function usageOf(requested: string, res: Anthropic.Beta.BetaMessage, started: number): LLMUsage {
  const price = PRICES[res.model] ?? PRICES[requested] ?? PRICES["claude-opus-5-5"];
  const u = res.usage;
  const cacheWrite = u.cache_creation_input_tokens ?? 0;
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const costUsd = (u.input_tokens * price.input + cacheWrite * price.input * 1.25 + cacheRead * price.cacheRead + u.output_tokens * price.output) / 1_000_000;
  // Served-by signal for server-side fallbacks: a `fallback_message` entry in usage.iterations.
  const fellBack = (u.iterations ?? []).some((i) => i.type === "fallback_message");
  return {
    model: res.model,
    inputTokens: u.input_tokens + cacheWrite + cacheRead,
    outputTokens: u.output_tokens,
    costUsd,
    latencyMs: Date.now() - started,
    replayed: false,
    ...(fellBack ? { fallbackFrom: requested } : {}),
  };
}

/** Refusals and truncation come back as HTTP 200; turn them into typed errors. */
function checkStop(res: Anthropic.Beta.BetaMessage, maxTokens: number): LLMError | null {
  if (res.stop_reason === "refusal") {
    const category = res.stop_details?.category ?? null;
    return new Refusal({ message: `Model declined the request (${category ?? "unknown"})`, category });
  }
  if (res.stop_reason === "max_tokens") return new MaxTokens({ message: `Model output hit max_tokens (${maxTokens})`, maxTokens });
  if (res.stop_reason === "model_context_window_exceeded") {
    return new ProviderError({ message: "Conversation exceeded the model's context window", retryable: false });
  }
  return null;
}

export function makeAnthropicProvider(model: string, client = new Anthropic({ maxRetries: 0 })): LLMProvider["Service"] {
  // Retries are owned by MeteredLLM's policy (maxRetries: 0 above), so every rate limit is
  // seen, counted and flagged instead of being absorbed silently inside the SDK.
  const useFallback = FALLBACK_MODELS.has(model);
  const fallback = useFallback ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {};
  const call = <A>(f: (signal: AbortSignal) => Promise<A>) => Effect.tryPromise({ try: f, catch: fromSdkError });

  return {
    name: "anthropic",

    complete: (req) =>
      Effect.gen(function* () {
        const started = Date.now();
        const maxTokens = req.maxTokens ?? 16000;
        const res = yield* call((signal) =>
          client.beta.messages.parse(
            {
              model,
              max_tokens: maxTokens,
              ...fallback,
              // The system prompt is stable per agent, so cache it across the many calls in a run.
              system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
              messages: [{ role: "user", content: req.prompt }],
              output_config: { format: betaZodOutputFormat(req.schema), effort: req.effort ?? "medium" },
            },
            { signal },
          ),
        );
        const stopped = checkStop(res, maxTokens);
        if (stopped) return yield* Effect.fail(stopped);
        if (!res.parsed_output) {
          return yield* Effect.fail(new SchemaMismatch({ message: "Model output did not match the schema", issues: "no parsable structured output" }));
        }
        return { data: res.parsed_output as never, usage: usageOf(model, res, started) };
      }),

    turn: (req) =>
      Effect.gen(function* () {
        const started = Date.now();
        const maxTokens = req.maxTokens ?? 16000;
        const res = yield* call((signal) =>
          client.beta.messages.create(
            {
              model,
              max_tokens: maxTokens,
              ...fallback,
              system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
              tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema })),
              messages: req.messages,
              output_config: { effort: req.effort ?? "medium" },
            },
            { signal },
          ),
        );
        const stopped = checkStop(res, maxTokens);
        if (stopped) return yield* Effect.fail(stopped);
        return { content: res.content, stopReason: (res.stop_reason ?? "end_turn") as TurnResponse["stopReason"], usage: usageOf(model, res, started) };
      }),
  };
}

export const anthropicLayer = (model: string) => Layer.sync(LLMProvider, () => makeAnthropicProvider(model));
