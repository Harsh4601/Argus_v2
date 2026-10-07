import { z } from "zod";
import { exec } from "../util/exec.ts";
import { LLMOutputError, type LLMProvider, type LLMRequest, type LLMResponse } from "./types.ts";

/**
 * Runs requests through the local `claude` CLI in print mode, so Argus can be tried
 * with a Claude subscription and no API key. Tools are disabled: the CLI acts as a
 * plain structured-output model, exactly like the API provider.
 */
export class ClaudeCliProvider implements LLMProvider {
  readonly name = "claude-cli";

  constructor(private model: string) {}

  async complete<T>(req: LLMRequest<T>): Promise<LLMResponse<T>> {
    const started = Date.now();
    const schema = JSON.stringify(z.toJSONSchema(req.schema));
    const r = await exec(
      "claude",
      [
        "-p",
        "--output-format", "json",
        "--json-schema", schema,
        "--model", this.model,
        "--system-prompt", req.system,
        "--tools", "",
        "--no-session-persistence",
        "--strict-mcp-config",
      ],
      { cwd: process.cwd(), input: req.prompt, timeoutMs: 10 * 60_000 },
    );
    if (r.code !== 0) throw new LLMOutputError(`claude CLI failed (${r.code}): ${(r.stderr || r.stdout).slice(0, 500)}`);

    const out = JSON.parse(r.stdout);
    if (out.is_error) throw new LLMOutputError(`claude CLI error: ${out.result}`);
    let candidate: unknown = out.structured_output;
    if (candidate === undefined) {
      const text = String(out.result ?? "");
      const json = text.match(/\{[\s\S]*\}/)?.[0];
      candidate = json ? JSON.parse(json) : undefined;
    }
    const parsed = req.schema.safeParse(candidate);
    if (!parsed.success) throw new LLMOutputError(`claude CLI output failed schema: ${parsed.error.message.slice(0, 500)}`);

    return {
      data: parsed.data,
      usage: {
        model: this.model,
        inputTokens: out.usage?.input_tokens ?? 0,
        outputTokens: out.usage?.output_tokens ?? 0,
        costUsd: out.total_cost_usd ?? 0,
        latencyMs: Date.now() - started,
        replayed: false,
      },
    };
  }
}
