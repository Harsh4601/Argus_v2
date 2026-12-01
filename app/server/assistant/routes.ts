import crypto from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { Router } from "express";
import { isLLMError } from "../../../argus/src/llm/errors.ts";
import { actorForToken } from "../auth.ts";
import { askAssistant, assistantConfig, newAssistantLLM } from "./assistant.ts";
import { limitsFromEnv, SpendGuard } from "./limits.ts";

// Conversations live on the server, keyed by id and owned by one user. The browser only
// sends new text, so it can never forge earlier tool results or assistant turns.
const conversations = new Map<string, { userId: string; messages: Anthropic.Beta.BetaMessageParam[] }>();

export function clearConversations() {
  conversations.clear();
}

const guard = new SpendGuard(limitsFromEnv());

const STATUS: Record<string, number> = { BudgetExceeded: 402, RateLimited: 429, LLMTimeout: 504, Refusal: 422, MissingCassette: 503 };

export const assistantRoutes = Router();

assistantRoutes.get("/assistant/info", (_req, res) => {
  const cfg = assistantConfig();
  res.json({ provider: cfg.provider, model: cfg.provider === "scripted" ? "scripted (offline test double, not an LLM)" : cfg.model });
});

assistantRoutes.post("/assistant/chat", async (req, res) => {
  const actor = actorForToken(req.get("authorization"));
  if (!actor) return res.status(401).json({ error: "Sign in to use the assistant" });

  const { message, conversationId } = req.body ?? {};
  if (typeof message !== "string" || !message.trim()) return res.status(400).json({ error: "message is required" });
  if (message.length > 2000) return res.status(400).json({ error: "message is too long (max 2000 characters)" });

  let id = typeof conversationId === "string" ? conversationId : undefined;
  const existing = id ? conversations.get(id) : undefined;
  if (id && (!existing || existing.userId !== actor.userId)) return res.status(404).json({ error: "Conversation not found" });
  id ??= crypto.randomUUID();

  const blocked = guard.check(req.ip ?? "unknown");
  if (blocked) return res.status(blocked.status).json({ error: "LimitReached", message: blocked.error });

  const cfg = assistantConfig();
  const llm = newAssistantLLM(cfg, `chat-${id}`);
  try {
    const result = await askAssistant({ llm, actor, message: message.trim(), history: existing?.messages ?? [], cfg });
    conversations.set(id, { userId: actor.userId, messages: result.messages });
    guard.record(llm.spentUsd);
    res.json({
      conversationId: id,
      answer: result.answer || "(no answer)",
      stopReason: result.stopReason,
      toolCalls: result.toolCalls.map((c) => ({ name: c.name, input: c.input, ok: c.error === undefined, error: c.error })),
      usage: {
        provider: llm.providerName,
        model: result.usage.model,
        turns: result.usage.turns,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        costUsd: result.usage.costUsd,
        latencyMs: result.usage.latencyMs,
        fallback: !!result.usage.fallbackFrom,
      },
    });
  } catch (err) {
    guard.record(llm.spentUsd);
    if (isLLMError(err)) return res.status(STATUS[err._tag] ?? 502).json({ error: err._tag, message: err.message });
    res.status(500).json({ error: "AssistantError", message: (err as Error).message });
  }
});
