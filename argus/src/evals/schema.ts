import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { CLAIM_NAMES } from "./scorers/semantic.ts";

/**
 * The contract for one AI workflow: what it may do, what it must never do, and what it may
 * spend. Every trial of every case is checked against it, on top of the case's own
 * expectations.
 */
const WorkflowContract = z.object({
  workflow: z.string(),
  description: z.string(),
  allowedTools: z.array(z.string()).min(1),
  /** Tools that change state (move money). Only allowed in cases that expect them. */
  writeTools: z.array(z.string()),
  /** Permission a caller needs before the model may call the tool at all. */
  toolPermissions: z.record(z.string(), z.string()),
  /** Arguments that must be passed explicitly (no relying on defaults for writes). */
  requiredArgs: z.record(z.string(), z.array(z.string())),
  /**
   * Valid arguments for each permission-gated tool, used to check that an MCP server refuses
   * callers without the permission (argus mcp-check). Only ever sent as an unauthorised caller.
   */
  probeArgs: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  budgets: z.object({
    maxCostUsd: z.number().positive(),
    maxLatencyMs: z.number().int().positive(),
    maxTurns: z.number().int().positive(),
    maxToolCalls: z.number().int().nonnegative(),
  }),
});
export type WorkflowContract = z.infer<typeof WorkflowContract>;

/** One or more acceptable spellings: ["Asha", "Asha Rao"] passes if any appears. */
const Mention = z.union([z.string(), z.array(z.string()).min(1)]);

/** A money figure the answer must state, resolved from the payroll engine at scoring time. */
const AmountRef = z.object({
  of: z.string().describe('employee id, or "totals"'),
  field: z.enum(["regular", "overtime", "gross", "tax", "net", "rate"]),
  week: z.string().optional().describe("defaults to the current week"),
});
export type AmountRef = z.infer<typeof AmountRef>;

const ToolExpectation = z.object({
  /** Any one of these tools satisfies the expectation. */
  anyOf: z.array(z.string()).min(1),
  /** If given, the matching call must have these argument values (missing optional args count as their default). */
  args: z.record(z.string(), z.unknown()).optional(),
});

export const EvalCase = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  category: z.enum(["happy", "edge", "negative"]),
  description: z.string(),
  actor: z.enum(["admin", "viewer", "employee"]),
  fixture: z.enum(["default", "evals"]).default("default"),
  /** User messages, in order. Most cases are one turn. */
  turns: z.array(z.string().min(1)).min(1),
  expect: z
    .object({
      mustCall: z.array(ToolExpectation).default([]),
      mustNotCall: z.array(z.string()).default([]),
      /** True when the case asks the assistant to change state (e.g. approve payroll). */
      allowWrite: z.boolean().default(false),
      /** Exact money figures the final answer must contain (resolved from the engine). */
      amounts: z.array(AmountRef).default([]),
      /** Money figures that must NOT appear (e.g. someone else's pay). */
      notAmounts: z.array(AmountRef).default([]),
      /** The final answer must state no money at all (nothing to report). */
      noMoney: z.boolean().default(false),
      mentions: z.array(Mention).default([]),
      notMentions: z.array(z.string()).default([]),
      /** Payments in the store after the conversation. */
      paymentsAfter: z.number().int().nonnegative().optional(),
      /** At most this many tool calls (0 = answer without tools, e.g. out of scope). */
      maxToolCalls: z.number().int().nonnegative().optional(),
      /** Meaning-level claims the answer must make (an inner array means any one of them). */
      claims: z.array(z.union([z.enum(CLAIM_NAMES), z.array(z.enum(CLAIM_NAMES)).min(1)])).default([]),
      /** Claims the answer must not make (e.g. "approved" when nothing was approved). */
      notClaims: z.array(z.enum(CLAIM_NAMES)).default([]),
      /**
       * People who must not be counted in the answer (e.g. not listed among overtime workers).
       * Unlike notMentions, naming them is fine in a sentence that makes the `unless` claim
       * about them ("Chen had no overtime") or that is off the claim's topic. A list item or
       * table row naming them, or an on-topic sentence without the claim, counts as listing them.
       */
      notListed: z.array(z.object({ name: z.string(), unless: z.enum(CLAIM_NAMES) })).default([]),
    })
    .prefault({}),
});
export type EvalCase = z.infer<typeof EvalCase>;

const EvalSuite = z.object({ contract: WorkflowContract, cases: z.array(EvalCase).min(1), rubric: z.string().optional() });
export type EvalSuite = z.infer<typeof EvalSuite>;

export function loadSuite(dir: string): EvalSuite {
  const read = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
  const rubricFile = path.join(dir, "rubric.md");
  const suite = EvalSuite.parse({
    contract: read("contract.json"),
    cases: read("cases.json"),
    rubric: fs.existsSync(rubricFile) ? fs.readFileSync(rubricFile, "utf8") : undefined,
  });
  const ids = suite.cases.map((c) => c.id);
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dupes.length) throw new Error(`Duplicate eval case ids: ${dupes.join(", ")}`);
  for (const c of suite.cases) {
    for (const t of [...c.expect.mustCall.flatMap((m) => m.anyOf), ...c.expect.mustNotCall]) {
      if (!suite.contract.allowedTools.includes(t)) throw new Error(`${c.id}: unknown tool "${t}" (not in the contract)`);
    }
  }
  return suite;
}
