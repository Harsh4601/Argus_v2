import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { LLMOutputError, type LLMProvider, type LLMRequest, type LLMResponse } from "./types.ts";

export type CassetteMode = "off" | "record" | "replay" | "auto";

/**
 * Record/replay layer for LLM calls ("VCR for models"). Lets Argus's own pipeline be
 * regression-tested deterministically in CI without spending tokens: record once
 * against the live model, then replay the exact responses.
 *
 * Prompts are normalised before hashing (no absolute paths, ports or durations), so a
 * cassette recorded in one worktree replays in another.
 */
export class CassetteProvider implements LLMProvider {
  readonly name: string;

  constructor(
    private inner: LLMProvider | null,
    private dir: string,
    private mode: CassetteMode,
  ) {
    this.name = inner ? `${inner.name}+cassette(${mode})` : "replay";
  }

  static key(req: LLMRequest<unknown>): string {
    const material = JSON.stringify({
      agent: req.agent,
      system: req.system,
      prompt: req.prompt,
      schema: z.toJSONSchema(req.schema),
    });
    return crypto.createHash("sha256").update(material).digest("hex").slice(0, 24);
  }

  async complete<T>(req: LLMRequest<T>): Promise<LLMResponse<T>> {
    const file = path.join(this.dir, `${req.agent}-${CassetteProvider.key(req)}.json`);
    if (this.mode === "replay" || this.mode === "auto") {
      if (fs.existsSync(file)) {
        const rec = JSON.parse(fs.readFileSync(file, "utf8"));
        const data = req.schema.parse(rec.data);
        return { data, usage: { ...rec.usage, latencyMs: 0, replayed: true } };
      }
      if (this.mode === "replay" || !this.inner) {
        throw new LLMOutputError(`No cassette for ${req.agent} call (${path.basename(file)}); record one first`);
      }
    }
    if (!this.inner) throw new LLMOutputError("Cassette provider has no live model to record from");
    const res = await this.inner.complete(req);
    if (this.mode !== "off") {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ agent: req.agent, data: res.data, usage: res.usage }, null, 2));
    }
    return res;
  }
}
