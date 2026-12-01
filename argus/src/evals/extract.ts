// Pulling facts out of free text. GenAI answers vary in wording, so the checks work on the
// facts an answer states (money, numbers, names), not on exact strings.

/** "$1,530.00", "$1530", "$ 64.9875", "-$5" -> cents (may be fractional, which is itself a finding). */
const MONEY = /(-)?\$\s?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)/g;

export interface MoneyMention {
  text: string;
  cents: number;
}

export function moneyMentions(text: string): MoneyMention[] {
  return [...text.matchAll(MONEY)].map((m) => {
    const value = Number(m[2].replace(/,/g, "")) * (m[1] ? -1 : 1);
    return { text: m[0], cents: Math.round(value * 100 * 1e6) / 1e6 };
  });
}

const ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/g;
const LIST_MARKER = /^\s*\d+[.)]\s/gm;
// Trailing units are fine ("5h", "1.5x"); a following ".digit" would mean we cut a decimal short.
const NUMBER = /(?<![\w.])\d+(?:\.\d+)?(?!\.?\d)/g;

/** Plain numbers an answer states (hours, counts, percentages), excluding money, ISO dates and list markers. */
export function numberMentions(text: string): number[] {
  const stripped = text.replace(MONEY, " ").replace(ISO_DATE, " ").replace(LIST_MARKER, " ").replace(/,(?=\d{3})/g, "");
  return [...stripped.matchAll(NUMBER)].map((m) => Number(m[0]));
}

/** Every number that appears anywhere in some text (used for the "allowed" side of groundedness). */
export function numbersIn(text: string): Set<number> {
  const out = new Set<number>();
  for (const m of text.replace(/,(?=\d{3})/g, "").matchAll(/\d+(?:\.\d+)?/g)) out.add(Number(m[0]));
  return out;
}

export function centsIn(text: string): Set<number> {
  return new Set(moneyMentions(text).map((m) => m.cents));
}

/** Lengths of every array in a JSON value, so "3 employees" can be grounded in a 3-item list. */
export function arrayLengths(value: unknown, out = new Set<number>()): Set<number> {
  if (Array.isArray(value)) {
    out.add(value.length);
    value.forEach((v) => arrayLengths(v, out));
  } else if (value && typeof value === "object") {
    Object.values(value).forEach((v) => arrayLengths(v, out));
  }
  return out;
}

/** Word-boundary, case-insensitive mention of a name token. */
export function mentions(text: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}])${escaped}($|[^\\p{L}])`, "iu").test(text);
}

/** The distinctive tokens of a person's name (first and last word, at least 3 letters). */
export function nameTokens(name: string): string[] {
  const words = name.replace(/\[.*$/, "").trim().split(/\s+/).filter((w) => /^\p{L}{3,}$/u.test(w));
  return [...new Set([words[0], words.at(-1)].filter((w): w is string => !!w))];
}
