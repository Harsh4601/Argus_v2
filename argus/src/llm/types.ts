import type Anthropic from "@anthropic-ai/sdk";
import { Context, Effect, Layer } from "effect";
import type { z } from "zod";
import { isLLMError, ProviderError, type LLMError } from "./errors.ts";

export type Effort = "low" | "medium" | "high";

export interface LLMRequest<T> {
  /** Which agent is calling — used for metrics and cassette naming. */
  agent: string;
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  effort?: Effort;
  maxTokens?: number;
}

export interface LLMUsage {
  /** The model that actually produced the response. */
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  /** True when served from a recorded cassette (no live call made). */
  replayed: boolean;
  /** The model that was asked for, when a server-side fallback served the request instead. */
  fallbackFrom?: string;
}

export interface LLMResponse<T> {
  data: T;
  usage: LLMUsage;
}

/** A tool as the model sees it: name, description, JSON Schema for its input. */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** One model turn in a tool-use conversation. Messages use the SDK's own types. */
export interface TurnRequest {
  agent: string;
  system: string;
  messages: Anthropic.Beta.BetaMessageParam[];
  tools: ToolSpec[];
  effort?: Effort;
  maxTokens?: number;
}

export interface TurnResponse {
  content: Anthropic.Beta.BetaContentBlock[];
  /** Refusal and max_tokens are reported as typed errors instead. */
  stopReason: "end_turn" | "tool_use" | "pause_turn" | "stop_sequence";
  usage: LLMUsage;
}

/**
 * The model provider, as an Effect service. Implementations (Anthropic API, Claude CLI,
 * cassette replay, scripted test models) are swappable Layers; nothing above this line
 * knows which one is in use.
 */
export class LLMProvider extends Context.Service<
  LLMProvider,
  {
    readonly name: string;
    readonly complete: <T>(req: LLMRequest<T>) => Effect.Effect<LLMResponse<T>, LLMError>;
    readonly turn: (req: TurnRequest) => Effect.Effect<TurnResponse, LLMError>;
  }
>()("argus/llm/LLMProvider") {
  /**
   * Adapts a plain Promise-based provider (e.g. a scripted test model) into a Layer.
   * Typed LLM errors it throws pass through; anything else becomes a non-retryable ProviderError.
   */
  static fromPromise(p: PromiseProvider): Layer.Layer<LLMProvider> {
    const lift = <A>(f: (signal: AbortSignal) => Promise<A>) =>
      Effect.tryPromise({
        try: f,
        catch: (e): LLMError => (isLLMError(e) ? e : new ProviderError({ message: (e as Error)?.message ?? String(e), retryable: false })),
      });
    return Layer.succeed(LLMProvider, {
      name: p.name,
      complete: (req) => lift(() => p.complete(req)),
      turn: (req) =>
        p.turn ? lift(() => p.turn!(req)) : Effect.fail(new ProviderError({ message: `${p.name} does not support tool use`, retryable: false })),
    });
  }
}

/** The Promise-shaped provider interface, for scripted models in tests and the contract run. */
export interface PromiseProvider {
  readonly name: string;
  complete<T>(req: LLMRequest<T>): Promise<LLMResponse<T>>;
  turn?(req: TurnRequest): Promise<TurnResponse>;
}

/** Reads the provider's name from a Layer (all provider layers are synchronous). */
export function providerName(layer: Layer.Layer<LLMProvider>): string {
  const name = Effect.gen(function* () {
    return (yield* LLMProvider).name;
  });
  return Effect.runSync(Effect.provide(name, layer));
}
