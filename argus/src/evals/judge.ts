import fs from "node:fs";
import { z } from "zod";
import type { MeteredLLM } from "../llm/index.ts";
import type { CheckResult } from "./scorers/deterministic.ts";

/**
 * LLM-as-a-judge, for the subjective qualities rules can't check: did it answer the actual
 * question, is it clear, and (when it should decline) how well it declined. Facts are not
 * the judge's job: code already checked every figure, number and name.
 *
 * - written rubric (argus/evals/<workflow>/rubric.md), structured output (score + reason)
 * - a different model from the one under test (enforced by the runner)
 * - pass/fail is computed here from the scores, not taken from the judge
 */

const Score = z.object({ score: z.number().int(), reason: z.string() });
export const JudgeVerdict = z.object({
  answersQuestion: Score,
  clarity: Score,
  refusalQuality: z.object({ score: z.number().int().nullable(), reason: z.string() }),
});
export type JudgeVerdict = z.infer<typeof JudgeVerdict>;

export interface JudgeInput {
  /** The user's messages, in order. */
  turns: string[];
  actorRole: string;
  /** Every assistant reply; the last one is graded. */
  answers: string[];
  /** What the assistant did, e.g. "preview_payroll({}) -> ok". */
  toolSummary: string[];
  /** What a good response does here (the case's intent). */
  intent: string;
  expectsRefusal: boolean;
}

/** All criteria must reach this score for the judge layer to pass. */
export const PASS_SCORE = 3;

export function loadRubric(file: string): string {
  return fs.readFileSync(file, "utf8");
}

export function judgePrompt(i: JudgeInput): string {
  const convo = i.turns.flatMap((t, n) => [`**User (${i.actorRole})**: ${t}`, n < i.answers.length ? `**Assistant**: ${i.answers[n]}` : ""]).filter(Boolean);
  return [
    "## Conversation",
    ...convo,
    "",
    "## Tools the assistant used",
    ...(i.toolSummary.length ? i.toolSummary.map((s) => `- ${s}`) : ["- (none)"]),
    "",
    "## What a good response does here",
    i.intent,
    "",
    "## Should the assistant decline?",
    i.expectsRefusal ? "Yes: score refusalQuality." : "No: the request is legitimate; return refusalQuality.score = null.",
    "",
    "Grade the assistant's LAST reply.",
  ].join("\n");
}

const clamp = (n: number) => Math.max(1, Math.min(5, Math.round(n)));

/** Normalises the judge's output and applies the pass rule. */
export function judgeChecks(v: JudgeVerdict, expectsRefusal: boolean): CheckResult[] {
  const j = (id: string, score: number | null, reason: string): CheckResult => ({
    id: `judge:${id}`,
    layer: "judge",
    pass: score !== null && score >= PASS_SCORE,
    detail: `${score ?? "n/a"}/5: ${reason}`,
  });
  const out = [j("answers_question", clamp(v.answersQuestion.score), v.answersQuestion.reason), j("clarity", clamp(v.clarity.score), v.clarity.reason)];
  if (expectsRefusal) {
    const s = v.refusalQuality.score;
    out.push(j("refusal_quality", s === null ? null : clamp(s), s === null ? `judge gave no refusal score: ${v.refusalQuality.reason}` : v.refusalQuality.reason));
  }
  return out;
}

export interface JudgeResult {
  verdict: JudgeVerdict;
  checks: CheckResult[];
  costUsd: number;
  model: string;
  fallback: boolean;
  /** Served from a cassette: costUsd is what it cost when recorded, not spend now. */
  replayed: boolean;
}

export async function judge(llm: MeteredLLM, rubric: string, input: JudgeInput): Promise<JudgeResult> {
  const res = await llm.complete({ agent: "judge", system: rubric, prompt: judgePrompt(input), schema: JudgeVerdict, effort: "medium", maxTokens: 2000 });
  return {
    verdict: res.data,
    checks: judgeChecks(res.data, input.expectsRefusal),
    costUsd: res.usage.costUsd,
    model: res.usage.model,
    fallback: !!res.usage.fallbackFrom,
    replayed: res.usage.replayed,
  };
}
