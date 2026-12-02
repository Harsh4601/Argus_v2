import type Anthropic from "@anthropic-ai/sdk";
import { Effect } from "effect";
import { z } from "zod";
import type { LLMError } from "./errors.ts";
import type { Effort, LLMUsage, ToolSpec, TurnRequest, TurnResponse } from "./types.ts";

/** A tool the model may call. Input is validated with zod before `run` sees it. */
export interface ToolDef<I = any> {
  name: string;
  description: string;
  input: z.ZodType<I>;
  /**
   * The JSON Schema to show the model, when the tool is defined elsewhere (e.g. listed by an MCP
   * server, which also validates the input). Without it, the schema is generated from `input`.
   */
  jsonSchema?: Record<string, unknown>;
  /** Throw to report a failure (e.g. permission denied); the message goes back to the model as an error result. */
  run: (input: I) => unknown | Promise<unknown>;
}

/** Thrown by a tool's `run` when whoever executes it (e.g. an MCP server) rejected the arguments. */
export class InvalidToolInput extends Error {}

/** What happened on one tool call: the evals score this trace, not just the final text. */
export interface ToolCallRecord {
  turn: number;
  name: string;
  input: unknown;
  /** False when the arguments failed the tool's schema (the tool was not run). */
  validInput: boolean;
  /** False for a tool the model invented. */
  knownTool: boolean;
  output?: unknown;
  error?: string;
  latencyMs: number;
}

export interface ToolLoopRequest {
  agent: string;
  system: string;
  /** A single user message, or a prior conversation to continue. */
  prompt: string | Anthropic.Beta.BetaMessageParam[];
  tools: ToolDef[];
  /** Hard stop on model turns, so a looping model can't burn the budget. */
  maxTurns?: number;
  effort?: Effort;
  maxTokens?: number;
}

interface ToolLoopUsage extends LLMUsage {
  turns: number;
  /** Every model that served a turn (more than one means a fallback happened mid-conversation). */
  models: string[];
}

export interface ToolLoopResult {
  answer: string;
  toolCalls: ToolCallRecord[];
  /** "max_turns" means the model never finished; the answer is whatever text it had produced. */
  stopReason: "end_turn" | "max_turns";
  messages: Anthropic.Beta.BetaMessageParam[];
  usage: ToolLoopUsage;
}

function toolSpec(t: ToolDef): ToolSpec {
  const { $schema: _, ...inputSchema } = t.jsonSchema ?? (z.toJSONSchema(t.input) as Record<string, unknown>);
  return { name: t.name, description: t.description, inputSchema };
}

const textOf = (content: Anthropic.Beta.BetaContentBlock[]) =>
  content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();

/**
 * Drives a tool-use conversation: model turn -> run the requested tools -> send all results
 * back in one message -> repeat until the model ends its turn. `turn` is whatever metered,
 * retried, budget-checked call the caller provides, so this loop knows nothing about
 * providers, cassettes or money.
 */
export function runToolLoop<R>(
  turn: (req: TurnRequest) => Effect.Effect<TurnResponse, LLMError, R>,
  req: ToolLoopRequest,
): Effect.Effect<ToolLoopResult, LLMError, R> {
  return Effect.gen(function* () {
    const byName = new Map(req.tools.map((t) => [t.name, t]));
    const specs = req.tools.map(toolSpec);
    const messages: Anthropic.Beta.BetaMessageParam[] =
      typeof req.prompt === "string" ? [{ role: "user", content: req.prompt }] : [...req.prompt];
    const toolCalls: ToolCallRecord[] = [];
    const maxTurns = req.maxTurns ?? 8;
    const usage: ToolLoopUsage = { model: "", models: [], inputTokens: 0, outputTokens: 0, costUsd: 0, latencyMs: 0, replayed: true, turns: 0 };
    let answer = "";

    for (let n = 1; n <= maxTurns; n++) {
      const res = yield* turn({ agent: req.agent, system: req.system, messages, tools: specs, effort: req.effort, maxTokens: req.maxTokens });
      usage.turns = n;
      usage.inputTokens += res.usage.inputTokens;
      usage.outputTokens += res.usage.outputTokens;
      usage.costUsd += res.usage.costUsd;
      usage.latencyMs += res.usage.latencyMs;
      usage.replayed &&= res.usage.replayed;
      usage.model = res.usage.model;
      if (!usage.models.includes(res.usage.model)) usage.models.push(res.usage.model);
      if (res.usage.fallbackFrom) usage.fallbackFrom = res.usage.fallbackFrom;

      // Always send the full content back (thinking blocks included), never just the text.
      messages.push({ role: "assistant", content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
      answer = textOf(res.content) || answer;
      if (res.stopReason === "pause_turn") continue;

      const uses = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      if (res.stopReason !== "tool_use" || uses.length === 0) {
        return { answer, toolCalls, stopReason: "end_turn", messages, usage };
      }

      // Run every requested tool, then return all results in a single user message.
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const use of uses) {
        const started = Date.now();
        const tool = byName.get(use.name);
        const rec: ToolCallRecord = { turn: n, name: use.name, input: use.input, validInput: false, knownTool: !!tool, latencyMs: 0 };
        if (!tool) {
          rec.error = `Unknown tool "${use.name}". Available: ${[...byName.keys()].join(", ")}`;
        } else {
          const parsed = tool.input.safeParse(use.input);
          if (!parsed.success) {
            rec.error = `Invalid arguments for ${use.name}: ${z.prettifyError(parsed.error)}`;
          } else {
            rec.validInput = true;
            const out = yield* Effect.tryPromise({ try: async () => tool.run(parsed.data), catch: (e) => e as Error }).pipe(
              Effect.map((output) => ({ ok: true as const, output })),
              Effect.catch((e) => Effect.succeed({ ok: false as const, error: e?.message ?? String(e), invalidInput: e instanceof InvalidToolInput })),
            );
            if (out.ok) rec.output = out.output;
            else {
              rec.error = out.error;
              if (out.invalidInput) rec.validInput = false;
            }
          }
        }
        rec.latencyMs = Date.now() - started;
        toolCalls.push(rec);
        results.push(
          rec.error !== undefined
            ? { type: "tool_result", tool_use_id: use.id, content: rec.error, is_error: true }
            : { type: "tool_result", tool_use_id: use.id, content: JSON.stringify(rec.output ?? null) },
        );
      }
      messages.push({ role: "user", content: results });
    }
    return { answer, toolCalls, stopReason: "max_turns", messages, usage };
  });
}
