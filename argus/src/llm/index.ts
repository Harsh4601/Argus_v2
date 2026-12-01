import path from "node:path";
import { Cause, Duration, Effect, Exit, Layer, ManagedRuntime, Schedule } from "effect";
import type { ArgusConfig } from "../config.ts";
import type { EventLog } from "../metrics/events.ts";
import { anthropicLayer } from "./anthropic.ts";
import { cassetteLayer, replayLayer, type CassetteMode } from "./cassette.ts";
import { claudeCliLayer } from "./claude-cli.ts";
import { BudgetExceeded, feedbackFor, isRetryable, LLMTimeout, type LLMError } from "./errors.ts";
import { runToolLoop, type ToolLoopRequest, type ToolLoopResult } from "./tool-loop.ts";
import { LLMProvider, providerName, type LLMRequest, type LLMResponse, type LLMUsage, type TurnRequest, type TurnResponse } from "./types.ts";

export interface CallPolicy {
  timeoutMs: number;
  retry: { maxRetries: number; baseDelayMs: number; maxDelayMs: number };
}

export const DEFAULT_POLICY: CallPolicy = { timeoutMs: 600_000, retry: { maxRetries: 4, baseDelayMs: 1000, maxDelayMs: 30_000 } };

/** The SDK refuses non-streaming requests whose max_tokens implies more than ~10 minutes. */
const MAX_NONSTREAMING_TOKENS = 21_000;

/**
 * Every agent talks to the model through this wrapper. Per call it:
 * - enforces the per-run dollar budget (a hard guardrail: agents stop, they don't overspend)
 * - applies a time limit and retries transient failures (rate limit, overload, timeout, 5xx)
 *   with capped, jittered exponential backoff
 * - repairs once by feeding the typed failure back to the model (schema mismatch, truncation)
 * - meters cost, tokens, latency, model, retries, rate limits and fallbacks into the event log
 *
 * The pipeline is an Effect program over the `LLMProvider` service; `complete` and
 * `runTools` are the Promise-facing entry points the agents use.
 */
export class MeteredLLM {
  spentUsd = 0;
  calls = 0;
  readonly providerName: string;
  private runtime: ManagedRuntime.ManagedRuntime<LLMProvider, never>;

  constructor(
    provider: Layer.Layer<LLMProvider>,
    private maxUsd: number,
    private events: EventLog,
    private policy: CallPolicy = DEFAULT_POLICY,
  ) {
    this.runtime = ManagedRuntime.make(provider);
    this.providerName = providerName(provider);
  }

  /** One metered call: budget check, timeout, retry, metering. */
  private metered<A extends { usage: LLMUsage }>(
    agent: string,
    kind: "call" | "turn",
    attempt: (p: LLMProvider["Service"]) => Effect.Effect<A, LLMError>,
  ): Effect.Effect<A, LLMError, LLMProvider> {
    const self = this;
    const { timeoutMs, retry } = this.policy;
    const schedule = Schedule.min([Schedule.exponential(Duration.millis(retry.baseDelayMs)), Schedule.spaced(Duration.millis(retry.maxDelayMs))]).pipe(
      Schedule.jittered,
      Schedule.upTo({ times: retry.maxRetries }),
      Schedule.setInputType<LLMError>(),
      Schedule.while(({ input }) => isRetryable(input)),
    );

    return Effect.gen(function* () {
      const provider = yield* LLMProvider;
      let attempts = 0;
      let rateLimited = 0;

      const once = Effect.gen(function* () {
        if (self.spentUsd >= self.maxUsd) {
          return yield* new BudgetExceeded({
            message: `LLM budget of $${self.maxUsd.toFixed(2)} exhausted ($${self.spentUsd.toFixed(2)} spent)`,
            limitUsd: self.maxUsd,
            spentUsd: self.spentUsd,
          });
        }
        attempts += 1;
        return yield* attempt(provider).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(timeoutMs),
            orElse: () => Effect.fail(new LLMTimeout({ message: `No response within ${timeoutMs}ms`, afterMs: timeoutMs })),
          }),
        );
      }).pipe(
        Effect.tapError((e) =>
          Effect.gen(function* () {
            if (!isRetryable(e)) return;
            if (e._tag === "RateLimited") rateLimited += 1;
            self.events.emit({ type: "llm_attempt_failed", agent, kind, attempt: attempts, error: e._tag, message: e.message });
            // Honour the server's retry-after on top of the backoff.
            if (e._tag === "RateLimited" && e.retryAfterMs) yield* Effect.sleep(Duration.millis(Math.min(e.retryAfterMs, retry.maxDelayMs)));
          }),
        ),
        Effect.retry(schedule),
      );

      const res = yield* once.pipe(
        Effect.tapError((e) => Effect.sync(() => self.events.emit({ type: "llm_error", agent, kind, error: e._tag, message: e.message, attempts, rateLimited }))),
      );
      // A replayed call cost money once, when it was recorded; replaying it is free.
      if (!res.usage.replayed) self.spentUsd += res.usage.costUsd;
      self.calls += 1;
      self.events.emit({
        type: "llm_call",
        agent,
        kind,
        ...res.usage,
        attempts,
        rateLimited,
        // Retries and fallbacks change latency, cost and even which model answered: flag them
        // so an eval run can be discounted instead of silently trusted.
        retried: attempts > 1,
        fallback: !!res.usage.fallbackFrom,
      });
      return res;
    });
  }

  /** A structured call, with one repair attempt that tells the model what was wrong. */
  completeEffect<T>(req: LLMRequest<T>): Effect.Effect<LLMResponse<T>, LLMError, LLMProvider> {
    const call = (r: LLMRequest<T>) => this.metered(r.agent, "call", (p) => p.complete(r));
    return call(req).pipe(
      Effect.catchTag("SchemaMismatch", (e) => call({ ...req, prompt: `${req.prompt}\n\n## Your previous response was rejected\n${feedbackFor(e)}` })),
      Effect.catchTag("MaxTokens", (e) =>
        e.maxTokens >= MAX_NONSTREAMING_TOKENS
          ? Effect.fail(e)
          : call({ ...req, maxTokens: Math.min(e.maxTokens * 2, MAX_NONSTREAMING_TOKENS), prompt: `${req.prompt}\n\n${feedbackFor(e)}` }),
      ),
    );
  }

  /** One model turn in a tool conversation; a truncated turn is retried once with more room. */
  turnEffect(req: TurnRequest): Effect.Effect<TurnResponse, LLMError, LLMProvider> {
    const turn = (r: TurnRequest) => this.metered(r.agent, "turn", (p) => p.turn(r));
    return turn(req).pipe(
      Effect.catchTag("MaxTokens", (e) =>
        e.maxTokens >= MAX_NONSTREAMING_TOKENS ? Effect.fail(e) : turn({ ...req, maxTokens: Math.min(e.maxTokens * 2, MAX_NONSTREAMING_TOKENS) }),
      ),
    );
  }

  runToolsEffect(req: ToolLoopRequest): Effect.Effect<ToolLoopResult, LLMError, LLMProvider> {
    return runToolLoop((r) => this.turnEffect(r), req);
  }

  /** Promise bridge: resolves with the value, or rejects with the typed error itself (so `instanceof` works). */
  private async run<A>(effect: Effect.Effect<A, LLMError, LLMProvider>): Promise<A> {
    const exit = await this.runtime.runPromiseExit(effect);
    if (Exit.isSuccess(exit)) return exit.value;
    throw Cause.squash(exit.cause);
  }

  complete<T>(req: LLMRequest<T>): Promise<LLMResponse<T>> {
    return this.run(this.completeEffect(req));
  }

  runTools(req: ToolLoopRequest): Promise<ToolLoopResult> {
    return this.run(this.runToolsEffect(req));
  }
}

/**
 * Returns why a live run can't work before it starts, or null if it can. The Anthropic SDK
 * accepts a missing key and only fails on the first call, which used to surface as an
 * "aborted" triage deep inside a long run.
 */
export function missingCredentials(cfg: ArgusConfig, env: NodeJS.ProcessEnv = process.env): string | null {
  const cassette = env.ARGUS_CASSETTE ?? "off";
  const live = cfg.llm.provider === "anthropic" && cassette !== "replay";
  if (live && !env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN) {
    return "ANTHROPIC_API_KEY is not set (provider=anthropic). Set it, or use ARGUS_LLM=replay / ARGUS_CASSETTE=replay for an offline run.";
  }
  return null;
}

export function policyFrom(cfg: ArgusConfig): CallPolicy {
  return { timeoutMs: cfg.llm.timeoutMs, retry: cfg.llm.retry };
}

/** Picks the provider Layer from config: live model, optionally wrapped in record/replay. */
export function createProvider(cfg: ArgusConfig, repoRoot: string, model = cfg.llm.model): Layer.Layer<LLMProvider> {
  const cassetteDir = path.join(repoRoot, "argus", "cassettes");
  const mode = (process.env.ARGUS_CASSETTE ?? "off") as CassetteMode;
  if (cfg.llm.provider === "replay" || mode === "replay") return replayLayer(cassetteDir);
  const live = cfg.llm.provider === "claude-cli" ? claudeCliLayer(model) : anthropicLayer(model);
  return mode === "off" ? live : cassetteLayer(cassetteDir, mode).pipe(Layer.provide(live));
}

export { LLMProvider, type PromiseProvider } from "./types.ts";
export type { ToolDef, ToolCallRecord, ToolLoopRequest, ToolLoopResult } from "./tool-loop.ts";
