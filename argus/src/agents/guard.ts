import type { ArgusConfig } from "../config.ts";
import { clutterCheck } from "../fallow.ts";
import type { Violation } from "../guardrails/policy.ts";
import { feedbackFor, policyViolation } from "../llm/errors.ts";
import type { EventLog } from "../metrics/events.ts";

/**
 * The static gate every healer/fixer patch passes before any test runs: the agent's
 * guardrail rules, then fallow's clutter check (unused files, exports, dependencies,
 * duplication the patch adds). Both are fast; the test verification after them is not.
 * Returns null when the patch may proceed, or the violations and the feedback for the model.
 */
export async function guardPatch(o: {
  agent: "fixer" | "healer";
  root: string;
  cfg: ArgusConfig;
  policy: Violation[];
  clusterId: string;
  attempt: number;
  events: EventLog;
}): Promise<{ violations: Violation[]; feedback: string } | null> {
  const violations = [...o.policy, ...(await clutterCheck(o.root, o.cfg))];
  if (!violations.length) return null;
  o.events.emit({ type: "guardrail_block", agent: o.agent, clusterId: o.clusterId, attempt: o.attempt, violations });
  return { violations, feedback: feedbackFor(policyViolation(violations)) };
}
