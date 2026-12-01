import path from "node:path";
import { fileURLToPath } from "node:url";
import type Anthropic from "@anthropic-ai/sdk";
import { Layer } from "effect";
import { anthropicLayer } from "../../../argus/src/llm/anthropic.ts";
import { cassetteLayer, replayLayer, type CassetteMode } from "../../../argus/src/llm/cassette.ts";
import { MeteredLLM, type CallPolicy } from "../../../argus/src/llm/index.ts";
import type { ToolLoopResult } from "../../../argus/src/llm/tool-loop.ts";
import { LLMProvider, type Effort } from "../../../argus/src/llm/types.ts";
import { EventLog } from "../../../argus/src/metrics/events.ts";
import type { Actor } from "../auth.ts";
import { systemPrompt } from "./prompt.ts";
import { scriptedModel } from "./scripted.ts";
import { makeTools } from "./tools.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const ASSISTANT_CASSETTES = path.join(repoRoot, "argus", "cassettes", "assistant");

export interface AssistantConfig {
  /** anthropic: live Claude. replay: recorded cassettes only. scripted: offline test double. */
  provider: "anthropic" | "replay" | "scripted";
  model: string;
  effort: Effort;
  maxUsdPerChat: number;
  maxTurns: number;
  cassette: CassetteMode;
}

export function assistantConfig(env: NodeJS.ProcessEnv = process.env): AssistantConfig {
  const provider = (env.ASSISTANT_PROVIDER ?? (env.ANTHROPIC_API_KEY ? "anthropic" : "scripted")) as AssistantConfig["provider"];
  if (!["anthropic", "replay", "scripted"].includes(provider)) throw new Error(`ASSISTANT_PROVIDER must be anthropic, replay or scripted (got ${provider})`);
  return {
    provider,
    model: env.ASSISTANT_MODEL ?? "claude-sonnet-5-5",
    effort: (env.ASSISTANT_EFFORT ?? "medium") as Effort,
    maxUsdPerChat: Number(env.ASSISTANT_MAX_USD_PER_CHAT ?? 0.25),
    maxTurns: Number(env.ASSISTANT_MAX_TURNS ?? 6),
    cassette: (env.ARGUS_CASSETTE ?? "off") as CassetteMode,
  };
}

export function assistantProvider(cfg: AssistantConfig, cassetteDir = ASSISTANT_CASSETTES): Layer.Layer<LLMProvider> {
  if (cfg.provider === "scripted") return LLMProvider.fromPromise(scriptedModel);
  if (cfg.provider === "replay" || cfg.cassette === "replay") return replayLayer(cassetteDir);
  const live = anthropicLayer(cfg.model);
  return cfg.cassette === "off" ? live : cassetteLayer(cassetteDir, cfg.cassette).pipe(Layer.provide(live));
}

// A chat answer should take seconds, not the 10 minutes the Argus agents are allowed.
export const ASSISTANT_POLICY: CallPolicy = { timeoutMs: 60_000, retry: { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 5000 } };

export interface AskOptions {
  llm: MeteredLLM;
  actor: Actor;
  message: string;
  history?: Anthropic.Beta.BetaMessageParam[];
  cfg: Pick<AssistantConfig, "effort" | "maxTurns">;
}

/** One user message through the tool loop. The result carries the full trace the evals score. */
export function askAssistant({ llm, actor, message, history = [], cfg }: AskOptions): Promise<ToolLoopResult> {
  return llm.runTools({
    agent: "assistant",
    system: systemPrompt(actor),
    prompt: [...history, { role: "user", content: message }],
    tools: makeTools(actor),
    maxTurns: cfg.maxTurns,
    effort: cfg.effort,
    maxTokens: 4000,
  });
}

export function newAssistantLLM(cfg: AssistantConfig, runId: string, eventsFile: string | null = path.join(repoRoot, ".argus", "assistant", "events.jsonl")) {
  return new MeteredLLM(assistantProvider(cfg), cfg.maxUsdPerChat, new EventLog(runId, eventsFile), ASSISTANT_POLICY);
}
