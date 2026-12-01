import path from "node:path";
import type { ArgusConfig } from "../config.ts";
import type { EventLog } from "../metrics/events.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { CassetteProvider, type CassetteMode } from "./cassette.ts";
import { ClaudeCliProvider } from "./claude-cli.ts";
import { BudgetExceededError, type LLMProvider, type LLMRequest, type LLMResponse } from "./types.ts";

/**
 * Every agent talks to the model through this wrapper. It enforces the per-run dollar
 * budget (a hard guardrail: agents stop, they don't overspend) and meters every call
 * into the event log for the cost/latency dashboard.
 */
export class MeteredLLM {
  spentUsd = 0;
  calls = 0;

  constructor(
    private provider: LLMProvider,
    private maxUsd: number,
    private events: EventLog,
  ) {}

  get providerName() {
    return this.provider.name;
  }

  async complete<T>(req: LLMRequest<T>): Promise<LLMResponse<T>> {
    if (this.spentUsd >= this.maxUsd) {
      throw new BudgetExceededError(`LLM budget of $${this.maxUsd.toFixed(2)} exhausted ($${this.spentUsd.toFixed(2)} spent)`);
    }
    const res = await this.provider.complete(req);
    this.spentUsd += res.usage.costUsd;
    this.calls += 1;
    this.events.emit({ type: "llm_call", agent: req.agent, ...res.usage });
    return res;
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

export function createProvider(cfg: ArgusConfig, repoRoot: string): LLMProvider {
  const cassetteDir = path.join(repoRoot, "argus", "cassettes");
  const mode = (process.env.ARGUS_CASSETTE ?? "off") as CassetteMode;
  if (cfg.llm.provider === "replay") return new CassetteProvider(null, cassetteDir, "replay");
  const live = cfg.llm.provider === "claude-cli" ? new ClaudeCliProvider(cfg.llm.model) : new AnthropicProvider(cfg.llm.model);
  return mode === "off" ? live : new CassetteProvider(live, cassetteDir, mode);
}
