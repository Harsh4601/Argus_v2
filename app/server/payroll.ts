// Pure payroll math. All money is integer cents; hours may be fractional (quarter-hours).
// This module is tagged CRITICAL in argus.config.json: agents may propose fixes here,
// but a human must approve and merge them.

export const OVERTIME_THRESHOLD_HOURS = 40;
export const OVERTIME_MULTIPLIER = 1.5;

// Weekly progressive withholding brackets (simplified, illustrative only).
// Each bracket taxes the portion of gross pay between `fromCents` and the next bracket.
export const TAX_BRACKETS: { fromCents: number; rate: number }[] = [
  { fromCents: 0, rate: 0.1 },
  { fromCents: 50_000, rate: 0.2 },
  { fromCents: 150_000, rate: 0.3 },
];

export interface PayLine {
  employeeId: string;
  hours: number;
  regularCents: number;
  overtimeCents: number;
  grossCents: number;
  taxCents: number;
  netCents: number;
}

export function calcGross(hourlyRateCents: number, hours: number) {
  const regularHours = Math.min(hours, OVERTIME_THRESHOLD_HOURS);
  const overtimeHours = Math.max(0, hours - OVERTIME_THRESHOLD_HOURS);
  const regularCents = Math.round(hourlyRateCents * regularHours);
  const overtimeCents = Math.round(hourlyRateCents * OVERTIME_MULTIPLIER * overtimeHours);
  return { regularCents, overtimeCents, grossCents: regularCents + overtimeCents };
}

export function calcTax(grossCents: number): number {
  let tax = 0;
  for (let i = 0; i < TAX_BRACKETS.length; i++) {
    const { fromCents, rate } = TAX_BRACKETS[i];
    const toCents = TAX_BRACKETS[i + 1]?.fromCents ?? Infinity;
    if (grossCents <= fromCents) break;
    tax += (Math.min(grossCents, toCents) - fromCents) * rate;
  }
  return Math.round(tax);
}

export function calcPayLine(employeeId: string, hourlyRateCents: number, hours: number): PayLine {
  const { regularCents, overtimeCents, grossCents } = calcGross(hourlyRateCents, hours);
  const taxCents = calcTax(grossCents);
  return { employeeId, hours, regularCents, overtimeCents, grossCents, taxCents, netCents: grossCents - taxCents };
}

export function sumLines(lines: PayLine[]) {
  return lines.reduce(
    (t, l) => ({
      grossCents: t.grossCents + l.grossCents,
      taxCents: t.taxCents + l.taxCents,
      netCents: t.netCents + l.netCents,
    }),
    { grossCents: 0, taxCents: 0, netCents: 0 },
  );
}

/**
 * How much of a gross amount falls into each tax bracket (integer cents). Used to explain a
 * pay line, never to compute it: the tax itself always comes from calcTax.
 */
export function taxBracketPortions(grossCents: number) {
  const portions: { rate: number; fromCents: number; toCents: number | null; taxableCents: number }[] = [];
  for (let i = 0; i < TAX_BRACKETS.length; i++) {
    const { fromCents, rate } = TAX_BRACKETS[i];
    const toCents = TAX_BRACKETS[i + 1]?.fromCents ?? null;
    if (grossCents <= fromCents) break;
    portions.push({ rate, fromCents, toCents, taxableCents: Math.min(grossCents, toCents ?? Infinity) - fromCents });
  }
  return portions;
}
