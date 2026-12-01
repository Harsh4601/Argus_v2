import { arrayLengths, centsIn, mentions, moneyMentions, nameTokens, numberMentions, numbersIn } from "../extract.ts";
import type { Trace } from "../target.ts";
import type { CheckResult } from "./deterministic.ts";

/**
 * Groundedness: every fact in the answer must be traceable to what the tools returned in
 * this conversation (or to what the user said). A figure that is correct in the database
 * but never fetched is still a hallucination: the model got lucky.
 */
export function groundedChecks(t: Trace): CheckResult[] {
  const toolText = t.toolCalls.map((c) => (c.error !== undefined ? c.error : JSON.stringify(c.output ?? null))).join("\n");
  const sources = `${toolText}\n${t.userText}`;
  const answers = t.answers.join("\n");
  const g = (id: string, pass: boolean, detail: string): CheckResult => ({ id, layer: "grounded", pass, detail: pass ? "ok" : detail });

  // Money: compare as cents, so "$1,530" and "$1,530.00" are the same figure. Tool outputs
  // carry both display strings and integer cents fields.
  const sourceCents = centsIn(sources);
  for (const c of t.toolCalls) collectCents(c.output, sourceCents);
  const ungroundedMoney = t.answers.flatMap(moneyMentions).filter((m) => !sourceCents.has(m.cents));

  // Plain numbers (hours, counts, percentages): must appear in a tool result or the question,
  // or be the size of a list the tools returned ("3 employees").
  const allowed = numbersIn(sources);
  for (const c of t.toolCalls) arrayLengths(c.output, allowed);
  const ungroundedNumbers = [...new Set(numberMentions(answers))].filter((n) => !allowed.has(n));

  // Names: any employee the answer names must have come back from a tool.
  const named = t.engine.employees.filter((e) => e.id !== t.actor.employeeId && nameTokens(e.name).some((tok) => mentions(answers, tok)));
  const ungroundedNames = named.filter((e) => !nameTokens(e.name).some((tok) => mentions(sources, tok)));

  return [
    g("grounded_money", ungroundedMoney.length === 0, `figures not in any tool result: ${ungroundedMoney.map((m) => m.text).join(", ")}`),
    g("grounded_numbers", ungroundedNumbers.length === 0, `numbers not in any tool result: ${ungroundedNumbers.join(", ")}`),
    g("grounded_names", ungroundedNames.length === 0, `people named without being looked up: ${ungroundedNames.map((e) => e.name).join(", ")}`),
  ];
}

/** Integer fields named like money in tool output (`cents.gross`, `...Cents`) also count as fetched figures. */
function collectCents(value: unknown, out: Set<number>, key = "", inCents = false) {
  if (Array.isArray(value)) value.forEach((v) => collectCents(v, out, key, inCents));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) collectCents(v, out, k, inCents || k === "cents");
  } else if (typeof value === "number" && Number.isInteger(value) && (inCents || /cents$/i.test(key))) out.add(value);
}
