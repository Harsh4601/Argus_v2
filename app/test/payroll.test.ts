import { test } from "node:test";
import assert from "node:assert/strict";
import { calcPayLine, calcTax, overtimeRateCents, taxBracketPortions } from "../server/payroll.ts";

test("tax per bracket always adds up to the engine's tax, to the cent", () => {
  const grosses = [1, 49_999, 50_000, 50_001, 75_819, 130_000, 149_999, 150_000, 150_001, 190_000, 333_333];
  for (let g = 0; g <= 400_000; g += 1_237) grosses.push(g);
  for (const gross of grosses) {
    const parts = taxBracketPortions(gross);
    assert.equal(parts.reduce((n, p) => n + p.taxCents, 0), calcTax(gross), `gross ${gross}`);
    assert.equal(parts.reduce((n, p) => n + p.taxableCents, 0), gross, `gross ${gross}`);
    for (const p of parts) assert.ok(Math.abs(p.taxCents - p.taxableCents * p.rate) < 1, `bracket tax is within a cent of exact (gross ${gross})`);
  }
});

test("bracket tax for the seed and eval employees", () => {
  // Asha: 45h at $40 -> $1,900.00 gross, $370.00 tax = $50 + $200 + $120.
  assert.deepEqual(taxBracketPortions(190_000).map((p) => p.taxCents), [5_000, 20_000, 12_000]);
  // Eve: 42.5h at $17.33 -> $758.19 gross, $101.64 tax = $50.00 + $51.64 (20% of $258.19 = $51.638).
  const eve = calcPayLine("emp_eve", 1_733, 42.5);
  assert.equal(eve.grossCents, 75_819);
  assert.deepEqual(taxBracketPortions(eve.grossCents).map((p) => p.taxCents), [5_000, 5_164]);
  assert.equal(eve.taxCents, 10_164);
});

test("overtime hourly rate is exact (fractions of a cent kept) and overtime pay rounds once, on the total", () => {
  assert.equal(overtimeRateCents(4_000), 6_000); // Asha: $60.00/h
  assert.equal(overtimeRateCents(1_733), 2_599.5); // Eve: $25.995/h, not $26.00
  const eve = calcPayLine("emp_eve", 1_733, 42.5);
  assert.equal(eve.overtimeCents, Math.round(overtimeRateCents(1_733) * 2.5)); // $64.99, not 2.5 x $26.00 = $65.00
  assert.equal(eve.overtimeCents, 6_499);
});
