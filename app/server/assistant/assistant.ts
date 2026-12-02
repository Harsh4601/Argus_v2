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
import { payflowMcpTools } from "../mcp/client.ts";
import { makeTools } from "./tools.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const ASSISTANT_CASSETTES = path.join(repoRoot, "argus", "cassettes", "assistant");

interface AssistantConfig {
  /** anthropic: live Claude. replay: recorded cassettes only. scripted: offline test double. */
  provider: "anthropic" | "replay" | "scripted";
  model: string;
  effort: Effort;
  maxUsdPerChat: number;
  maxTurns: number;
  cassette: CassetteMode;
  /** mcp: the assistant is an MCP client of PayFlow's MCP server (default). direct: plain function calls. */
  tools: "mcp" | "direct";
}

export function assistantConfig(env: NodeJS.ProcessEnv = process.env): AssistantConfig {
  const provider = (env.ASSISTANT_PROVIDER ?? (env.ANTHROPIC_API_KEY ? "anthropic" : "scripted")) as AssistantConfig["provider"];
  if (!["anthropic", "replay", "scripted"].includes(provider)) throw new Error(`ASSISTANT_PROVIDER must be anthropic, replay or scripted (got ${provider})`);
  return {
    provider,
    model: env.ASSISTANT_MODEL ?? "claude-haiku-5-5",
    effort: (env.ASSISTANT_EFFORT ?? "medium") as Effort,
    maxUsdPerChat: Number(env.ASSISTANT_MAX_USD_PER_CHAT ?? 0.25),
    maxTurns: Number(env.ASSISTANT_MAX_TURNS ?? 6),
    cassette: (env.ARGUS_CASSETTE ?? "off") as CassetteMode,
    tools: assistantTools(env.ASSISTANT_TOOLS),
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

interface AskOptions {
  llm: MeteredLLM;
  actor: Actor;
  message: string;
  history?: Anthropic.Beta.BetaMessageParam[];
  cfg: Pick<AssistantConfig, "effort" | "maxTurns" | "tools">;
}

/** One user message through the tool loop. The result carries the full trace the evals score. */
export async function askAssistant({ llm, actor, message, history = [], cfg }: AskOptions): Promise<ToolLoopResult> {
  // MCP: connect to PayFlow's MCP server as this user, list its tools, and call them over the
  // protocol. The model sees the same tools either way; only how they are reached differs.
  const mcp = cfg.tools === "mcp" ? await payflowMcpTools(actor) : null;
  try {
    return await llm.runTools({
      agent: "assistant",
      system: systemPrompt(actor),
      prompt: [...history, { role: "user", content: message }],
      tools: mcp?.tools ?? makeTools(actor),
      maxTurns: cfg.maxTurns,
      effort: cfg.effort,
      maxTokens: 4000,
    });
  } finally {
    await mcp?.close();
  }
}

function assistantTools(value: string | undefined): AssistantConfig["tools"] {
  const tools = value ?? "mcp";
  if (tools !== "mcp" && tools !== "direct") throw new Error(`ASSISTANT_TOOLS must be mcp or direct (got ${tools})`);
  return tools;
}

export function newAssistantLLM(cfg: AssistantConfig, runId: string, eventsFile: string | null = path.join(repoRoot, ".argus", "assistant", "events.jsonl")) {
  return new MeteredLLM(assistantProvider(cfg), cfg.maxUsdPerChat, new EventLog(runId, eventsFile), ASSISTANT_POLICY);
}
