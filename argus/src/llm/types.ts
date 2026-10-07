import type { z } from "zod";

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
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  /** True when served from a recorded cassette (no live call made). */
  replayed: boolean;
}

export interface LLMResponse<T> {
  data: T;
  usage: LLMUsage;
}

export interface LLMProvider {
  readonly name: string;
  complete<T>(req: LLMRequest<T>): Promise<LLMResponse<T>>;
}

export class BudgetExceededError extends Error {}
export class LLMOutputError extends Error {}
