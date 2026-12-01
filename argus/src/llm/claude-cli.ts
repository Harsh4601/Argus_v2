import { Effect, Layer } from "effect";
import { z } from "zod";
import { exec } from "../util/exec.ts";
import { ProviderError, SchemaMismatch } from "./errors.ts";
import { LLMProvider } from "./types.ts";

/**
 * Runs requests through the local `claude` CLI in print mode, so Argus can be tried
 * with a Claude subscription and no API key. Tools are disabled: the CLI acts as a
 * plain structured-output model, exactly like the API provider.
 */
export function makeClaudeCliProvider(model: string): LLMProvider["Service"] {
  return {
    name: "claude-cli",

    complete: (req) =>
      Effect.gen(function* () {
        const started = Date.now();
        const schema = JSON.stringify(z.toJSONSchema(req.schema));
        const r = yield* Effect.tryPromise({
          try: () =>
            exec(
              "claude",
              [
                "-p",
                "--output-format", "json",
                "--json-schema", schema,
                "--model", model,
                "--system-prompt", req.system,
                "--tools", "",
                "--no-session-persistence",
                "--strict-mcp-config",
              ],
              { cwd: process.cwd(), input: req.prompt, timeoutMs: 10 * 60_000 },
            ),
          catch: (e) => new ProviderError({ message: `claude CLI could not start: ${(e as Error).message}`, retryable: false }),
        });
        if (r.code !== 0) {
          return yield* Effect.fail(new ProviderError({ message: `claude CLI failed (${r.code}): ${(r.stderr || r.stdout).slice(0, 500)}`, retryable: false }));
        }

        const out = JSON.parse(r.stdout);
        if (out.is_error) return yield* Effect.fail(new ProviderError({ message: `claude CLI error: ${out.result}`, retryable: false }));
        let candidate: unknown = out.structured_output;
        if (candidate === undefined) {
          const text = String(out.result ?? "");
          const json = text.match(/\{[\s\S]*\}/)?.[0];
          candidate = json ? JSON.parse(json) : undefined;
        }
        const parsed = req.schema.safeParse(candidate);
        if (!parsed.success) {
          return yield* Effect.fail(new SchemaMismatch({ message: "claude CLI output failed schema", issues: parsed.error.message.slice(0, 1500) }));
        }

        return {
          data: parsed.data,
          usage: {
            model,
            inputTokens: out.usage?.input_tokens ?? 0,
            outputTokens: out.usage?.output_tokens ?? 0,
            costUsd: out.total_cost_usd ?? 0,
            latencyMs: Date.now() - started,
            replayed: false,
          },
        };
      }),

    turn: () => Effect.fail(new ProviderError({ message: "claude-cli provider does not support tool use; use provider=anthropic", retryable: false })),
  };
}

export const claudeCliLayer = (model: string) => Layer.succeed(LLMProvider, makeClaudeCliProvider(model));
