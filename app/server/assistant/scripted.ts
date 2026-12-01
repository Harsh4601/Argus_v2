import type Anthropic from "@anthropic-ai/sdk";
import type { PromiseProvider, TurnRequest, TurnResponse } from "../../../argus/src/llm/types.ts";
import { CURRENT_WEEK } from "../store.ts";

/**
 * A deterministic stand-in for the model, for E2E tests and keyless demos. It is NOT an LLM:
 * it picks a tool from keywords, then templates the tool's own output into a reply (no
 * arithmetic, so it can't get money wrong). The UI labels it as scripted.
 */
let seq = 0;

const usage = { model: "scripted", inputTokens: 0, outputTokens: 0, costUsd: 0, latencyMs: 0, replayed: false };
const text = (t: string): TurnResponse => ({ content: [{ type: "text", text: t, citations: null }], stopReason: "end_turn", usage });
const toolUse = (name: string, input: Record<string, unknown>): TurnResponse => ({
  content: [{ type: "tool_use", id: `toolu_scripted_${++seq}`, name, input }],
  stopReason: "tool_use",
  usage,
});

function reply(result: Anthropic.Beta.BetaToolResultBlockParam): TurnResponse {
  const raw = typeof result.content === "string" ? result.content : "";
  if (result.is_error) return text(`I couldn't do that: ${raw}`);
  const data = JSON.parse(raw);
  if (data.runId) return text(`Payroll for the week of ${data.weekStart} is approved: ${data.paymentsIssued} payments, ${data.totalNetPaid} net in total.`);
  if (Array.isArray(data.lines)) {
    if (!data.lines.length) return text(data.note ?? "There is nothing to show for that week.");
    const rows = data.lines.map((l: Record<string, string>) => `${l.name}: net pay ${l.netPay} (gross ${l.grossPay}, tax ${l.tax})`);
    return text([`Payroll preview for the week of ${data.weekStart}:`, ...rows, data.totals ? `Total net: ${data.totals.netPay}` : ""].filter(Boolean).join("\n"));
  }
  return text("Done.");
}

export const scriptedModel: PromiseProvider = {
  name: "scripted",
  complete: async () => {
    throw new Error("the scripted model only supports tool-use conversations");
  },
  turn: async (req: TurnRequest) => {
    const last = req.messages.at(-1)!;
    if (typeof last.content !== "string") {
      const result = last.content.find((b): b is Anthropic.Beta.BetaToolResultBlockParam => b.type === "tool_result");
      if (result) return reply(result);
    }
    const q = (typeof last.content === "string" ? last.content : "").toLowerCase();
    if (/\bapprove\b/.test(q)) return toolUse("approve_payroll", { weekStart: CURRENT_WEEK });
    if (/pay|payroll|net|gross|tax|overtime|hours|salary/.test(q)) return toolUse("preview_payroll", {});
    return text("I'm the scripted offline model, so I can only show this week's payroll preview or approve payroll. Set ANTHROPIC_API_KEY to use Claude.");
  },
};
