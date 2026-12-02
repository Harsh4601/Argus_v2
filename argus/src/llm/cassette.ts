import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Effect, Layer } from "effect";
import { z } from "zod";
import { MissingCassette, SchemaMismatch, type LLMError } from "./errors.ts";
import { LLMProvider, type LLMRequest, type LLMUsage, type TurnRequest, type TurnResponse } from "./types.ts";

export type CassetteMode = "off" | "record" | "replay" | "auto";

const hash = (material: unknown) => crypto.createHash("sha256").update(JSON.stringify(material)).digest("hex").slice(0, 24);

/** Cassette key for a single structured call. Prompts are normalised by callers (no paths, ports, durations). */
export function cassetteKey(req: LLMRequest<unknown>): string {
  return hash({ agent: req.agent, system: req.system, prompt: req.prompt, schema: z.toJSONSchema(req.schema) });
}

/** Cassette key for one tool-use turn: the whole conversation so far plus the tool list. */
function turnKey(req: TurnRequest): string {
  return hash({ agent: req.agent, system: req.system, messages: req.messages, tools: req.tools });
}

/**
 * Record/replay layer for LLM calls ("VCR for models"). Lets Argus's own pipeline, and the
 * evals, be regression-tested deterministically in CI without spending tokens: record once
 * against the live model, then replay the exact responses.
 *
 * Tool-use conversations are recorded turn by turn. Replay is deterministic as long as the
 * tools return the same data, which they do against PayFlow's seeded store.
 */
export function makeCassetteProvider(inner: LLMProvider["Service"] | null, dir: string, mode: CassetteMode): LLMProvider["Service"] {
  const read = (file: string) => Effect.sync(() => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null));
  const write = (file: string, rec: unknown) =>
    Effect.sync(() => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(rec, null, 2));
    });
  // A replay reports what the recorded call cost and how long it took live; `replayed` marks it, so
  // budgets and spend ignore it (nothing is spent, and latency is only judged on live runs).
  const replayedUsage = (u: LLMUsage): LLMUsage => ({ ...u, replayed: true });

  /** Shared replay/record logic: serve from disk if allowed, else call live and (maybe) record. */
  const through = <A, R>(
    agent: string,
    file: string,
    fromDisk: (rec: R) => Effect.Effect<A, LLMError>,
    live: (p: LLMProvider["Service"]) => Effect.Effect<A, LLMError>,
    toDisk: (a: A) => unknown,
  ): Effect.Effect<A, LLMError> =>
    Effect.gen(function* () {
      if (mode === "replay" || mode === "auto") {
        const rec = yield* read(file);
        if (rec) return yield* fromDisk(rec as R);
        if (mode === "replay" || !inner) {
          return yield* Effect.fail(new MissingCassette({ message: `No cassette for ${agent} call (${path.basename(file)}); record one first`, file }));
        }
      }
      if (!inner) return yield* Effect.fail(new MissingCassette({ message: "Cassette provider has no live model to record from", file }));
      const res = yield* live(inner);
      if (mode !== "off") yield* write(file, toDisk(res));
      return res;
    });

  return {
    name: inner ? `${inner.name}+cassette(${mode})` : "replay",

    complete: (req) =>
      through(
        req.agent,
        path.join(dir, `${req.agent}-${cassetteKey(req)}.json`),
        (rec: { data: unknown; usage: LLMUsage }) => {
          const parsed = req.schema.safeParse(rec.data);
          return parsed.success
            ? Effect.succeed({ data: parsed.data, usage: replayedUsage(rec.usage) })
            : Effect.fail(new SchemaMismatch({ message: "Recorded cassette no longer matches the schema", issues: parsed.error.message.slice(0, 1500) }));
        },
        (p) => p.complete(req),
        (res) => ({ agent: req.agent, data: res.data, usage: res.usage }),
      ),

    turn: (req) =>
      through(
        req.agent,
        path.join(dir, `${req.agent}-turn-${turnKey(req)}.json`),
        (rec: TurnResponse) => Effect.succeed({ ...rec, usage: replayedUsage(rec.usage) }),
        (p) => p.turn(req),
        (res) => ({ agent: req.agent, ...res }),
      ),
  };
}

/** Wraps whatever provider is underneath with record/replay. */
export const cassetteLayer = (dir: string, mode: CassetteMode) =>
  Layer.effect(
    LLMProvider,
    Effect.gen(function* () {
      return makeCassetteProvider(yield* LLMProvider, dir, mode);
    }),
  );

/** Replay only: no live model behind it, so a missing cassette is an error, never a paid call. */
export const replayLayer = (dir: string) => Layer.succeed(LLMProvider, makeCassetteProvider(null, dir, "replay"));
