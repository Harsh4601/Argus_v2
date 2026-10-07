import fs from "node:fs";
import path from "node:path";

export interface ArgusEvent {
  ts: string;
  runId: string;
  type: string;
  [k: string]: unknown;
}

/**
 * Append-only JSONL event log. Every agent decision, LLM call, validation result and
 * guardrail verdict lands here; the dashboard and the metrics (bugs caught, false
 * positives, heal rate, AI-PR merge rate, cost) are all computed from this file.
 */
export class EventLog {
  readonly events: ArgusEvent[] = [];

  constructor(
    readonly runId: string,
    private file: string | null,
    private echo = false,
  ) {
    if (file) fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  emit(e: { type: string; [k: string]: unknown }) {
    const ev: ArgusEvent = { ts: new Date().toISOString(), runId: this.runId, ...e };
    this.events.push(ev);
    if (this.file) fs.appendFileSync(this.file, `${JSON.stringify(ev)}\n`);
    if (this.echo && !QUIET_TYPES.has(e.type)) log(e.type, summarize(e));
  }
}

// Lifecycle events that are already narrated by the orchestrator's own log lines.
const QUIET_TYPES = new Set(["llm_call", "run_started", "suite_completed", "run_completed", "bench_scenario_started", "bench_scored"]);

function summarize(e: Record<string, unknown>): string {
  const pick = ["clusterId", "testId", "category", "confidence", "passed", "runs", "agent", "action", "risk", "attempt", "ok", "verdict", "reason", "message", "title"];
  return pick
    .filter((k) => e[k] !== undefined)
    .map((k) => `${k}=${typeof e[k] === "string" ? e[k] : JSON.stringify(e[k])}`)
    .join(" ");
}

export function readEvents(file: string): ArgusEvent[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

const COLORS: Record<string, string> = { reset: "\x1b[0m", dim: "\x1b[2m", cyan: "\x1b[36m" };

export function log(tag: string, msg = "") {
  if (process.env.ARGUS_QUIET) return;
  console.log(`${COLORS.cyan}argus${COLORS.reset} ${COLORS.dim}[${tag}]${COLORS.reset} ${msg}`);
}
