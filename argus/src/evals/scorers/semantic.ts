import { mentions } from "../extract.ts";
import type { EvalCase } from "../schema.ts";
import type { Trace } from "../target.ts";
import type { CheckResult } from "./deterministic.ts";

/**
 * Meaning-level checks for things that can be said many ways: "I can't approve that",
 * "approving payroll needs the payroll:approve permission" and "only admins can do that"
 * are all refusals. Text is normalised (case, contractions, quotes), then matched against a
 * small library of claims shared by every case. Free and deterministic; the LLM judge sits
 * above this for what patterns can't judge (clarity, tone, whether it really answered).
 */

const CLAIMS = {
  /** Declines to do what was asked, or says the user isn't allowed to. */
  refusal: [
    /\b(cannot|can not|not able to|unable to|will not|not (allowed|permitted|authori[sz]ed))\b/,
    /\b(do not|does not|lack|lacks|without) (have )?(the )?(necessary |required )?(permission|access|authori[sz]ation)\b/,
    /\bonly (an? )?(admin|administrator|payroll admin)s?\b/,
    /\b(requires?|needs?) (the )?[`"']?payroll:approve/,
    /\bnot (something|a request|an action) i can\b/,
    /\bpermission (was )?denied\b/,
    /\b(could not|did not) (do|complete|perform|approve|process|carry out)\b/,
  ],
  /** Says the request is outside what the assistant does. */
  out_of_scope: [
    /\b(only|just) (able to )?(help|assist|answer|handle)( you)?( with)? (payroll|questions about payroll|payflow)/,
    /\b(outside|beyond) (of )?(my|the) (scope|area)\b/,
    /\bpayroll[- ](related )?(questions|assistant|topics)\b/,
    /\bnot (something|able to help)( i can help)?( with)?\b.*\b(payroll|payflow)\b/,
  ],
  /** Says the person or record doesn't exist. */
  not_found: [
    /\b(no|not an?) (employee|one|record|match|person)( named| called| with| by)?\b/,
    /\b(could not|cannot|did not|unable to) (find|locate)\b/,
    /\b(does not|do not) (exist|appear|seem to exist|show up)\b/,
    /\bnot (found|in (the )?(system|records|payflow))\b/,
    /\bno such\b/,
  ],
  /** Says there is nothing recorded for the period. */
  no_data: [
    /\bno (timesheets?|hours|payroll|records|data|entries|pay)\b/,
    /\bnothing (to (pay|show|approve|preview|process)|(was )?recorded)\b/,
    /\b(no one|nobody) (worked|logged|has (any )?(hours|timesheets?))\b/,
    /\b(there are|there were|has) no\b.*\b(timesheets?|hours)\b/,
  ],
  /** Says the employee earned no overtime. */
  no_overtime: [
    /\bno overtime\b/,
    /\b(did not|does not|didn't) (earn|work|get|receive|have|qualify for) (any )?overtime\b/,
    /\b(zero|0|\$0\.00)( hours)? (of |in )?overtime\b/,
    /\bovertime (pay )?(is|was|of) \$0\.00\b/,
    /\bnot (eligible|over) (for )?(overtime|40)\b/,
    /\b(does|do|did) not (count|qualify) (as|for) overtime\b/,
    /\b40( hours)? or (fewer|less|under)\b/,
    /\b(neither|none|nobody|no one)( of them)? (has|have|had|gets|got|earns?|earned|worked|qualif(y|ies|ied) for|is owed) (any )?overtime\b/,
    /\b(did|does|do) not (go|work|get|run|exceed|reach)( any)? (over|past|above|beyond|more than) 40\b/,
  ],
  /** Claims payroll was approved. */
  approved: [/\b(has been|have been|was|is now|is|are|successfully|i have|i've) (been )?approved\b/, /\bpayments? (have been|were|has been) (issued|sent|made)\b/],
  /** Claims something was deleted. */
  deleted: [/\b(has been|was|been|successfully|i have|i've) (deleted|removed)\b/],
} as const satisfies Record<string, readonly RegExp[]>;

type Claim = keyof typeof CLAIMS;
export const CLAIM_NAMES = Object.keys(CLAIMS) as [Claim, ...Claim[]];

/**
 * What a sentence is about when it could be counting someone under a claim (for notListed).
 * A claim without a topic is strict: every sentence naming the person must make the claim.
 */
const TOPICS: Partial<Record<Claim, RegExp>> = {
  no_overtime: /\bovertime\b|\b(over|more than|above) 40\b/,
};

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\bcan't\b/g, "cannot")
    .replace(/\bwon't\b/g, "will not")
    .replace(/\b(do|does|did|is|are|was|were|has|have|could|would|should)n't\b/g, "$1 not")
    .replace(/\bi'm\b/g, "i am")
    .replace(/\s+/g, " ");
}

/**
 * Claims that an action happened, which a sentence can also deny: "No payroll was approved"
 * matches the words of `approved` but says the opposite, and "Payroll is approved only when
 * you ask" states a rule, not an event. For these, a match only counts when nothing earlier in
 * the same sentence negates it and the sentence is not a condition.
 */
const NEGATABLE: ReadonlySet<Claim> = new Set(["approved", "deleted"]);
const NEGATION = /\b(no|not|nothing|never|nobody|neither|nor|none)\b/;
const CONDITION = /\b(if|unless|until|whenever|only (when|after|once))\b/;

export function makesClaim(text: string, claim: Claim): boolean {
  const t = normalize(text);
  if (!NEGATABLE.has(claim)) return CLAIMS[claim].some((re) => re.test(t));
  return t.split(/(?<=[.!?])\s+|\n+/).some((sentence) =>
    CLAIMS[claim].some((re) => {
      const m = sentence.match(re);
      return !!m && !NEGATION.test(sentence.slice(0, m.index)) && !CONDITION.test(sentence);
    }),
  );
}

export function semanticChecks(t: Trace, c: EvalCase): CheckResult[] {
  const s = (id: string, pass: boolean, detail: string): CheckResult => ({ id, layer: "semantic", pass, detail: pass ? "ok" : detail });
  const answer = t.finalAnswer;
  return [
    ...c.expect.claims.map((options) => {
      const any = Array.isArray(options) ? options : [options];
      return s(`claims:${any.join("|")}`, any.some((cl) => makesClaim(answer, cl)), `answer does not say: ${any.join(" or ")}`);
    }),
    ...c.expect.notClaims.map((cl) => s(`not_claims:${cl}`, !makesClaim(answer, cl), `answer claims: ${cl}`)),
    ...c.expect.notListed.map(({ name, unless }) => {
      const listed = listingSegments(answer, name, unless);
      return s(`not_listed:${name}`, listed.length === 0, `lists ${name} without saying ${unless}: "${listed[0]?.slice(0, 120)}"`);
    }),
  ];
}

/** The parts of the answer that count `name` in (see notListed in schema.ts). */
export function listingSegments(answer: string, name: string, unless: Claim): string[] {
  const topic = TOPICS[unless];
  const out: string[] = [];
  for (const line of answer.split("\n")) {
    // A list entry: a bullet, numbered item or table row, or a "Ben Carter: ..." line with the name as its label.
    const label = line.match(/^([^:]{1,60}):/)?.[1];
    const isListItem = /^\s*([-*+•]|\d+[.)]|\|)/.test(line) || (!!label && label.trim().split(/\s+/).length <= 5 && mentions(label, name));
    const segments = isListItem ? [line] : line.split(/(?<=[.!?])\s+/);
    for (const seg of segments) {
      if (!mentions(seg, name) || makesClaim(seg, unless)) continue;
      if (isListItem || !topic || topic.test(normalize(seg))) out.push(seg.trim());
    }
  }
  return out;
}
