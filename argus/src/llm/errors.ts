import { Schema } from "effect";

/**
 * Typed failures for everything that talks to a model, and for the agent checks that
 * reject a model's output. Each one is a distinct tag, so callers (and the retry policy)
 * can tell a rate limit from a refusal from a schema problem without string matching,
 * and an agent can be told exactly why its previous attempt was rejected.
 *
 * All of these are real `Error` subclasses with a `_tag`, so Promise-based code can still
 * use `instanceof` and `err.message`.
 */

/** The run's dollar cap is spent. Never retried: agents stop, they don't overspend. */
export class BudgetExceeded extends Schema.TaggedError<BudgetExceeded>()("BudgetExceeded", {
  message: Schema.String,
  limitUsd: Schema.Number,
  spentUsd: Schema.Number,
}) {}

/** 429 (rate limit) or 529 (overloaded). Retried with backoff; flagged in metrics because it skews latency and can hide behind retries. */
export class RateLimited extends Schema.TaggedError<RateLimited>()("RateLimited", {
  message: Schema.String,
  reason: Schema.Literals(["rate_limit", "overloaded"]),
  retryAfterMs: Schema.optional(Schema.Number),
}) {}

/** The model (and any fallback model) declined the request: `stop_reason: "refusal"`. */
export class Refusal extends Schema.TaggedError<Refusal>()("Refusal", {
  message: Schema.String,
  category: Schema.NullOr(Schema.String),
}) {}

/** Output was cut off at `max_tokens`. */
export class MaxTokens extends Schema.TaggedError<MaxTokens>()("MaxTokens", {
  message: Schema.String,
  maxTokens: Schema.Number,
}) {}

/** The model answered, but not in the required shape. */
export class SchemaMismatch extends Schema.TaggedError<SchemaMismatch>()("SchemaMismatch", {
  message: Schema.String,
  issues: Schema.String,
}) {}

/** No response within the per-call time limit. Retried. */
export class LLMTimeout extends Schema.TaggedError<LLMTimeout>()("LLMTimeout", {
  message: Schema.String,
  afterMs: Schema.Number,
}) {}

/** Anything else from the provider: auth, bad request, connection drop, 5xx. `retryable` says which. */
export class ProviderError extends Schema.TaggedError<ProviderError>()("ProviderError", {
  message: Schema.String,
  status: Schema.optional(Schema.Number),
  retryable: Schema.Boolean,
}) {}

/** Replay mode was asked for a call that was never recorded. */
export class MissingCassette extends Schema.TaggedError<MissingCassette>()("MissingCassette", {
  message: Schema.String,
  file: Schema.String,
}) {}

export type LLMError = BudgetExceeded | RateLimited | Refusal | MaxTokens | SchemaMismatch | LLMTimeout | ProviderError | MissingCassette;

/** Agent-level: the model's search/replace edits did not apply to the files. */
export class EditApplyFailed extends Schema.TaggedError<EditApplyFailed>()("EditApplyFailed", {
  message: Schema.String,
  errors: Schema.Array(Schema.String),
}) {}

/** Agent-level: a patch broke a guardrail (e.g. the healer changed an expected value). */
export class PolicyViolation extends Schema.TaggedError<PolicyViolation>()("PolicyViolation", {
  message: Schema.String,
  violations: Schema.Array(Schema.Struct({ rule: Schema.String, file: Schema.optional(Schema.String), detail: Schema.String })),
}) {}

const LLM_TAGS = new Set(["BudgetExceeded", "RateLimited", "Refusal", "MaxTokens", "SchemaMismatch", "LLMTimeout", "ProviderError", "MissingCassette"]);

export function isLLMError(u: unknown): u is LLMError {
  return u instanceof Error && LLM_TAGS.has((u as { _tag?: string })._tag ?? "");
}

/** Transient failures worth retrying. Refusals, schema problems and budget are not: retrying them blindly wastes money. */
export function isRetryable(e: LLMError): boolean {
  return e._tag === "RateLimited" || e._tag === "LLMTimeout" || (e._tag === "ProviderError" && e.retryable);
}

export function editApplyFailed(errors: string[]) {
  return new EditApplyFailed({ message: `${errors.length} edit(s) could not be applied`, errors });
}

export function policyViolation(violations: { rule: string; file?: string; detail: string }[]) {
  return new PolicyViolation({ message: `${violations.length} policy violation(s)`, violations });
}

/**
 * The text sent back to the model when its previous attempt was rejected. The tag leads
 * the message so the model knows the *kind* of failure, not just that something failed.
 */
export function feedbackFor(e: EditApplyFailed | PolicyViolation | SchemaMismatch | MaxTokens): string {
  switch (e._tag) {
    case "EditApplyFailed":
      return `[EditApplyFailed] Your edits could not be applied (each \`find\` must match the file exactly once):\n- ${e.errors.join("\n- ")}`;
    case "PolicyViolation":
      return `[PolicyViolation] Your patch broke these rules:\n- ${e.violations.map((v) => `[${v.rule}] ${v.file ?? ""}: ${v.detail}`).join("\n- ")}`;
    case "SchemaMismatch":
      return `[SchemaMismatch] Your previous response did not match the required schema:\n${e.issues}\nRespond again with output that matches the schema exactly.`;
    case "MaxTokens":
      return `[MaxTokens] Your previous response was cut off at ${e.maxTokens} tokens. Be more concise.`;
  }
}
