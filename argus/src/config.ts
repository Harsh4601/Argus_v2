import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

const RiskLevel = z.enum(["low", "medium", "high", "critical"]);
export type RiskLevel = z.infer<typeof RiskLevel>;
export const RISK_ORDER: RiskLevel[] = ["low", "medium", "high", "critical"];

const ConfigSchema = z.object({
  llm: z.object({
    provider: z.enum(["anthropic", "claude-cli", "replay"]).default("anthropic"),
    model: z.string().default("claude-opus-5-5"),
    maxUsdPerRun: z.number().default(3),
    /** Per-call time limit. A timed-out call is retried like a rate limit. */
    timeoutMs: z.number().int().positive().default(600_000),
    /** Retry policy for transient failures (rate limits, overload, timeouts, 5xx): capped, jittered exponential backoff. */
    retry: z
      .object({
        maxRetries: z.number().int().min(0).default(4),
        baseDelayMs: z.number().int().min(0).default(1000),
        maxDelayMs: z.number().int().min(0).default(30_000),
      })
      .prefault({}),
  }),
  runner: z.object({
    flakeProbeRuns: z.number().int().min(2).default(5),
    /** Probe budget when the change under test introduces nondeterminism (random, timers, races). */
    flakeProbeRunsEscalated: z.number().int().min(2).default(10),
    basePort: z.number().int().default(4400),
  }),
  agents: z.object({
    maxAttempts: z.number().int().min(1).default(3),
    minTriageConfidence: z.number().default(0.7),
  }),
  riskZones: z.array(z.object({ pattern: z.string(), risk: RiskLevel, reason: z.string() })),
  guardrails: z.object({
    healerWritableGlobs: z.array(z.string()),
    fixerWritableGlobs: z.array(z.string()),
    fixerForbiddenGlobs: z.array(z.string()),
    maxChangedLinesPerPatch: z.number().int(),
    autoMergeMaxRisk: RiskLevel,
    autoMergeMinConfidence: z.number(),
    humanApprovalAtOrAbove: RiskLevel,
    requiredApprovalsCritical: z.number().int(),
  }),
  pr: z.object({ open: z.boolean(), labels: z.array(z.string()) }),
  explorer: z.object({
    maxSteps: z.number().int(),
    credentials: z.object({ email: z.string(), password: z.string() }),
  }),
  fallow: z
    .object({
      /** PR gate: share of changed files that add no clutter (unused files/exports/types/deps, duplicated blocks). */
      minCleanFilesPct: z.number().min(0).max(100).default(90),
      /** New high-complexity functions a PR may add (reported, gated above this). */
      maxIntroducedComplexity: z.number().int().min(0).default(3),
      /** Reject a healer/fixer patch that adds any clutter, like a guardrail violation. */
      rejectPatchesWithClutter: z.boolean().default(true),
    })
    .prefault({}),
  evals: z
    .object({
      /** Directory holding contract.json + cases.json for the workflow under test. */
      suite: z.string().default("argus/evals/ask-payflow"),
      /** Model under test; defaults to what the assistant ships with (ASSISTANT_MODEL or claude-haiku-5-5). */
      model: z.string().optional(),
      /** Judge model (Phase 4): must differ from the model under test. */
      judgeModel: z.string().default("claude-opus-5-5"),
      k: z.number().int().min(1).default(5),
      maxUsdPerRun: z.number().positive().default(5),
    })
    .prefault({}),
  /** `argus mcp-check`: the MCP server to check against the eval suite's contract. Flags override these. */
  mcp: z
    .object({
      url: z.string().default("http://localhost:4310/mcp"),
      /** A caller allowed to use every tool. */
      token: z.string().optional(),
      /** A caller without the contract's gated permissions (probes that the server refuses it). */
      denyToken: z.string().optional(),
    })
    .prefault({}),
});

export type ArgusConfig = z.infer<typeof ConfigSchema>;

export function loadConfig(repoRoot: string): ArgusConfig {
  const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, "argus.config.json"), "utf8"));
  const cfg = ConfigSchema.parse(raw);
  // Environment overrides make CI wiring easy without editing the policy file.
  if (process.env.ARGUS_LLM) cfg.llm.provider = ConfigSchema.shape.llm.shape.provider.parse(process.env.ARGUS_LLM);
  if (process.env.ARGUS_MODEL) cfg.llm.model = process.env.ARGUS_MODEL;
  if (process.env.ARGUS_MAX_USD) cfg.llm.maxUsdPerRun = Number(process.env.ARGUS_MAX_USD);
  if (process.env.ARGUS_OPEN_PRS) cfg.pr.open = process.env.ARGUS_OPEN_PRS === "1";
  return cfg;
}
