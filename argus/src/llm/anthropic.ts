import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { LLMOutputError, type LLMProvider, type LLMRequest, type LLMResponse } from "./types.ts";

// $ per million tokens (input, output, cache read). Used for the cost metrics.
const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.2 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1 },
};

// Models that accept the server-side refusal fallback chain (`fallbacks: "default"`).
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-fable-5-1"]);

export class AnthropicProvider implements LLMProvider {
  readonly name = "anthropic";
  private client = new Anthropic();

  constructor(private model: string) {}

  async complete<T>(req: LLMRequest<T>): Promise<LLMResponse<T>> {
    const started = Date.now();
    const useFallback = FALLBACK_MODELS.has(this.model);
    const res = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: req.maxTokens ?? 16000,
      ...(useFallback ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      // The system prompt is stable per agent, so cache it across the many calls in a run.
      system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: req.prompt }],
      output_config: { format: betaZodOutputFormat(req.schema), effort: req.effort ?? "medium" },
    });

    if (res.stop_reason === "refusal") {
      throw new LLMOutputError(`Model declined the request (${res.stop_details?.category ?? "unknown"})`);
    }
    if (res.stop_reason === "max_tokens") throw new LLMOutputError("Model output hit max_tokens");
    if (!res.parsed_output) throw new LLMOutputError("Model output did not match the schema");

    const price = PRICES[this.model] ?? PRICES["claude-opus-5-5"];
    const u = res.usage;
    const inputTokens = u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
    const costUsd =
      (u.input_tokens * price.input +
        (u.cache_creation_input_tokens ?? 0) * price.input * 1.25 +
        (u.cache_read_input_tokens ?? 0) * price.cacheRead +
        u.output_tokens * price.output) /
      1_000_000;

    return {
      data: res.parsed_output as T,
      usage: {
        model: res.model,
        inputTokens,
        outputTokens: u.output_tokens,
        costUsd,
        latencyMs: Date.now() - started,
        replayed: false,
      },
    };
  }
}
