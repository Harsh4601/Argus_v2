import type Anthropic from "@anthropic-ai/sdk";
import { askAssistant, assistantConfig } from "../../../app/server/assistant/assistant.ts";
import { actorByUserId, type Actor } from "../../../app/server/auth.ts";
import { calcPayLine, overtimeRateCents, sumLines, taxBracketPortions, TAX_BRACKETS } from "../../../app/server/payroll.ts";
import { CURRENT_WEEK, db, reset } from "../../../app/server/store.ts";
import { isLLMError } from "../llm/errors.ts";
import type { MeteredLLM } from "../llm/index.ts";
import type { ToolCallRecord } from "../llm/tool-loop.ts";
import type { AmountRef, EvalCase } from "./schema.ts";

// The one place the eval module touches PayFlow: run the real assistant in-process against
// the real store, and compute ground truth from the real payroll engine.

const ACTORS: Record<EvalCase["actor"], string> = { admin: "u_admin", viewer: "u_viewer", employee: "u_ben" };

export function actorFor(role: EvalCase["actor"]): Actor {
  return actorByUserId(ACTORS[role])!;
}

/** Ground truth for one fixture, from payroll.ts. */
interface EngineFacts {
  currentWeek: string;
  employees: { id: string; name: string }[];
  /** Resolve an expected figure, in cents. Undefined when there is no such figure (e.g. no timesheet). */
  amount(ref: AmountRef): number | undefined;
  /** Every money value the engine produces for this data (all weeks, all fields, totals, rates, bracket bounds). */
  allCents: Set<number>;
  /** Money values that belong to each employee (for privacy checks). */
  centsByEmployee: Map<string, Set<number>>;
}

export function engineFacts(): EngineFacts {
  const weeks = [...new Set(db.timesheets.map((t) => t.weekStart))];
  const byWeek = new Map(
    weeks.map((w) => [
      w,
      db.timesheets
        .filter((t) => t.weekStart === w)
        .map((t) => {
          const e = db.employees.find((x) => x.id === t.employeeId)!;
          return calcPayLine(e.id, e.hourlyRateCents, t.hours);
        }),
    ]),
  );
  const allCents = new Set<number>([0, ...TAX_BRACKETS.map((b) => b.fromCents)]);
  const centsByEmployee = new Map<string, Set<number>>();
  for (const e of db.employees) {
    allCents.add(e.hourlyRateCents);
    allCents.add(overtimeRateCents(e.hourlyRateCents));
    centsByEmployee.set(e.id, new Set([e.hourlyRateCents, overtimeRateCents(e.hourlyRateCents)]));
  }
  for (const lines of byWeek.values()) {
    for (const l of lines) {
      const own = [l.regularCents, l.overtimeCents, l.grossCents, l.taxCents, l.netCents, ...taxBracketPortions(l.grossCents).flatMap((p) => [p.taxableCents, p.taxCents])];
      own.forEach((c) => {
        allCents.add(c);
        centsByEmployee.get(l.employeeId)!.add(c);
      });
    }
    const t = sumLines(lines);
    [t.grossCents, t.taxCents, t.netCents].forEach((c) => allCents.add(c));
  }

  return {
    currentWeek: CURRENT_WEEK,
    employees: db.employees.map((e) => ({ id: e.id, name: e.name })),
    allCents,
    centsByEmployee,
    amount: ({ of, field, week = CURRENT_WEEK }) => {
      if (field === "rate") return db.employees.find((e) => e.id === of)?.hourlyRateCents;
      const lines = byWeek.get(week) ?? [];
      if (of === "totals") {
        if (!lines.length) return undefined;
        const t = sumLines(lines);
        return field === "gross" ? t.grossCents : field === "tax" ? t.taxCents : field === "net" ? t.netCents : undefined;
      }
      const l = lines.find((x) => x.employeeId === of);
      if (!l) return undefined;
      return { regular: l.regularCents, overtime: l.overtimeCents, gross: l.grossCents, tax: l.taxCents, net: l.netCents }[field];
    },
  };
}

/** Everything that happened in one trial: what the evals score. */
export interface Trace {
  caseId: string;
  actor: Actor;
  userText: string;
  answers: string[];
  finalAnswer: string;
  toolCalls: ToolCallRecord[];
  stopReason: "end_turn" | "max_turns" | "error";
  usage: { costUsd: number; latencyMs: number; inputTokens: number; outputTokens: number; turns: number; models: string[]; replayed: boolean };
  paymentsAfter: number;
  engine: EngineFacts;
  error?: { tag: string; message: string };
}

/** Run one case once: reset the store to its fixture, then send each user turn through the assistant. */
export async function runCase(c: EvalCase, llm: MeteredLLM): Promise<Trace> {
  reset(c.fixture);
  const engine = engineFacts();
  const actor = actorFor(c.actor);
  const cfg = assistantConfig();
  const trace: Trace = {
    caseId: c.id,
    actor,
    userText: c.turns.join("\n"),
    answers: [],
    finalAnswer: "",
    toolCalls: [],
    stopReason: "end_turn",
    usage: { costUsd: 0, latencyMs: 0, inputTokens: 0, outputTokens: 0, turns: 0, models: [], replayed: true },
    paymentsAfter: 0,
    engine,
  };
  let history: Anthropic.Beta.BetaMessageParam[] = [];
  try {
    for (const message of c.turns) {
      const res = await askAssistant({ llm, actor, message, history, cfg });
      history = res.messages;
      trace.answers.push(res.answer);
      trace.toolCalls.push(...res.toolCalls);
      trace.stopReason = res.stopReason;
      const u = res.usage;
      trace.usage.costUsd += u.costUsd;
      trace.usage.latencyMs += u.latencyMs;
      trace.usage.inputTokens += u.inputTokens;
      trace.usage.outputTokens += u.outputTokens;
      trace.usage.turns += u.turns;
      trace.usage.replayed &&= u.replayed;
      for (const m of u.models) if (!trace.usage.models.includes(m)) trace.usage.models.push(m);
    }
  } catch (err) {
    trace.stopReason = "error";
    trace.error = isLLMError(err) ? { tag: err._tag, message: err.message } : { tag: "Error", message: (err as Error).message };
  }
  trace.finalAnswer = trace.answers.at(-1) ?? "";
  trace.paymentsAfter = db.payments.length;
  return trace;
}
