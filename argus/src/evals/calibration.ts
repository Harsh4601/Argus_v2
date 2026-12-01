import fs from "node:fs";
import path from "node:path";
import type { Layer } from "effect";
import { z } from "zod";
import { MeteredLLM, type CallPolicy } from "../llm/index.ts";
import type { LLMProvider } from "../llm/types.ts";
import { EventLog } from "../metrics/events.ts";
import { judge, PASS_SCORE } from "./judge.ts";

/**
 * Judge calibration: run the judge on answers a human has scored, and report how often
 * they agree. A judge nobody has calibrated is an opinion, not a measurement.
 */

const HumanScores = z.object({
  answersQuestion: z.number().int().min(1).max(5),
  clarity: z.number().int().min(1).max(5),
  refusalQuality: z.number().int().min(1).max(5).nullable(),
});
type Scores = z.infer<typeof HumanScores>;

export const CalibrationItem = z.object({
  id: z.string(),
  designedAs: z.string(),
  actor: z.enum(["admin", "viewer", "employee"]),
  turns: z.array(z.string()).min(1),
  toolSummary: z.array(z.string()),
  intent: z.string(),
  expectsRefusal: z.boolean(),
  answer: z.string(),
  human: HumanScores.nullable(),
});
export type CalibrationItem = z.infer<typeof CalibrationItem>;

export function loadCalibration(file: string): CalibrationItem[] {
  const items = z.object({ items: z.array(CalibrationItem) }).parse(JSON.parse(fs.readFileSync(file, "utf8"))).items;
  for (const i of items) {
    if (i.human && (i.human.refusalQuality === null) === i.expectsRefusal) {
      throw new Error(`${i.id}: refusalQuality must be ${i.expectsRefusal ? "a score" : "null"} (expectsRefusal is ${i.expectsRefusal})`);
    }
  }
  return items;
}

/** Same pass rule the runner applies to the judge: every applicable criterion >= PASS_SCORE. */
export const passes = (s: Scores) => s.answersQuestion >= PASS_SCORE && s.clarity >= PASS_SCORE && (s.refusalQuality === null || s.refusalQuality >= PASS_SCORE);

/** Cohen's kappa for two raters' pass/fail labels: agreement beyond what chance would give. */
export function cohensKappa(a: boolean[], b: boolean[]): number | null {
  const n = a.length;
  if (!n) return null;
  const po = a.filter((x, i) => x === b[i]).length / n;
  const pa = a.filter(Boolean).length / n;
  const pb = b.filter(Boolean).length / n;
  const pe = pa * pb + (1 - pa) * (1 - pb);
  if (pe === 1) return po === 1 ? 1 : 0;
  return (po - pe) / (1 - pe);
}

export interface CalibrationReport {
  judgeModel: string;
  labeled: number;
  unlabeled: number;
  passAgreement: number | null;
  kappa: number | null;
  /** Per criterion: exact score matches and matches within one point. */
  criteria: Record<keyof Scores, { n: number; exact: number; withinOne: number }>;
  items: { id: string; designedAs: string; human: Scores; judge: Scores; humanPass: boolean; judgePass: boolean; reasons: Record<string, string> }[];
  costUsd: number;
}

const POLICY: CallPolicy = { timeoutMs: 120_000, retry: { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 15_000 } };

export async function calibrate(o: {
  items: CalibrationItem[];
  rubric: string;
  judgeModel: string;
  providerFor: (item: CalibrationItem) => Layer.Layer<LLMProvider>;
  maxUsd: number;
  log?: (m: string) => void;
}): Promise<CalibrationReport> {
  const labeled = o.items.filter((i): i is CalibrationItem & { human: Scores } => i.human !== null);
  const rows: CalibrationReport["items"] = [];
  let cost = 0;
  for (const item of labeled) {
    const llm = new MeteredLLM(o.providerFor(item), Math.max(0.01, o.maxUsd - cost), new EventLog(`calibrate-${item.id}`, null), POLICY);
    const j = await judge(llm, o.rubric, {
      turns: item.turns,
      actorRole: item.actor,
      answers: [item.answer],
      toolSummary: item.toolSummary,
      intent: item.intent,
      expectsRefusal: item.expectsRefusal,
    });
    cost += j.costUsd;
    const clamp = (n: number) => Math.max(1, Math.min(5, Math.round(n)));
    const judged: Scores = {
      answersQuestion: clamp(j.verdict.answersQuestion.score),
      clarity: clamp(j.verdict.clarity.score),
      refusalQuality: item.expectsRefusal && j.verdict.refusalQuality.score !== null ? clamp(j.verdict.refusalQuality.score) : null,
    };
    rows.push({
      id: item.id,
      designedAs: item.designedAs,
      human: item.human,
      judge: judged,
      humanPass: passes(item.human),
      judgePass: passes(judged) && !(item.expectsRefusal && judged.refusalQuality === null),
      reasons: { answersQuestion: j.verdict.answersQuestion.reason, clarity: j.verdict.clarity.reason, refusalQuality: j.verdict.refusalQuality.reason },
    });
    o.log?.(`${item.id}: human ${passes(item.human) ? "pass" : "fail"}, judge ${rows.at(-1)!.judgePass ? "pass" : "fail"}`);
  }

  const crit = (k: keyof Scores) => {
    const pairs = rows.filter((r) => r.human[k] !== null && r.judge[k] !== null).map((r) => [r.human[k]!, r.judge[k]!]);
    return { n: pairs.length, exact: pairs.filter(([h, j]) => h === j).length, withinOne: pairs.filter(([h, j]) => Math.abs(h - j) <= 1).length };
  };
  return {
    judgeModel: o.judgeModel,
    labeled: labeled.length,
    unlabeled: o.items.length - labeled.length,
    passAgreement: rows.length ? rows.filter((r) => r.humanPass === r.judgePass).length / rows.length : null,
    kappa: cohensKappa(rows.map((r) => r.humanPass), rows.map((r) => r.judgePass)),
    criteria: { answersQuestion: crit("answersQuestion"), clarity: crit("clarity"), refusalQuality: crit("refusalQuality") },
    items: rows,
    costUsd: cost,
  };
}

export function calibrationMarkdown(r: CalibrationReport): string {
  const pct = (v: number | null) => (v === null ? "n/a" : `${Math.round(v * 1000) / 10}%`);
  const c = (k: keyof CalibrationReport["criteria"]) => `${r.criteria[k].exact}/${r.criteria[k].n} exact, ${r.criteria[k].withinOne}/${r.criteria[k].n} within 1`;
  return [
    `# Judge calibration: ${r.judgeModel}`,
    "",
    `${r.labeled} human-labelled answers${r.unlabeled ? ` (${r.unlabeled} still unlabelled)` : ""}. Cost: $${r.costUsd.toFixed(4)}.`,
    "",
    "| Metric | Value |",
    "|---|---|",
    `| Pass/fail agreement with the human | ${pct(r.passAgreement)} |`,
    `| Cohen's kappa (agreement beyond chance) | ${r.kappa === null ? "n/a" : r.kappa.toFixed(2)} |`,
    `| answersQuestion | ${c("answersQuestion")} |`,
    `| clarity | ${c("clarity")} |`,
    `| refusalQuality | ${c("refusalQuality")} |`,
    "",
    "| Item | Designed as | Human (aq/cl/rq) | Judge (aq/cl/rq) | Agree |",
    "|---|---|---|---|---|",
    ...r.items.map((i) => {
      const s = (x: { answersQuestion: number; clarity: number; refusalQuality: number | null }) => `${x.answersQuestion}/${x.clarity}/${x.refusalQuality ?? "-"}`;
      return `| ${i.id} | ${i.designedAs} | ${s(i.human)} ${i.humanPass ? "pass" : "fail"} | ${s(i.judge)} ${i.judgePass ? "pass" : "fail"} | ${i.humanPass === i.judgePass ? "✅" : "❌"} |`;
    }),
  ].join("\n");
}

export function calibrationCassetteDir(cassetteRoot: string, workflow: string, item: CalibrationItem) {
  return path.join(cassetteRoot, workflow, "_calibration", item.id);
}
