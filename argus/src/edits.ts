import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

/**
 * Agents express code changes as exact search/replace edits rather than unified diffs:
 * models produce them far more reliably, and an edit whose `find` text is missing or
 * ambiguous fails loudly instead of being fuzzily misapplied.
 */
export const EditSchema = z.object({
  file: z.string().describe("Repo-relative POSIX path, e.g. app/server/payroll.ts"),
  find: z.string().describe("Exact text that occurs exactly once in the file. Empty string = create a new file."),
  replace: z.string().describe("Replacement text"),
});
export type Edit = z.infer<typeof EditSchema>;

export interface ApplyResult {
  ok: boolean;
  errors: string[];
  files: string[];
}

export function applyEdits(root: string, edits: Edit[]): ApplyResult {
  const errors: string[] = [];
  const pending = new Map<string, string>();

  for (const [i, e] of edits.entries()) {
    const abs = path.resolve(root, e.file);
    if (!abs.startsWith(path.resolve(root) + path.sep)) {
      errors.push(`edit ${i}: path escapes the repository: ${e.file}`);
      continue;
    }
    const exists = pending.has(abs) || fs.existsSync(abs);
    const current = pending.get(abs) ?? (exists ? fs.readFileSync(abs, "utf8") : null);

    if (e.find === "") {
      if (current !== null) errors.push(`edit ${i}: ${e.file} already exists; empty find is only for new files`);
      else pending.set(abs, e.replace);
      continue;
    }
    if (current === null) {
      errors.push(`edit ${i}: file not found: ${e.file}`);
      continue;
    }
    const count = current.split(e.find).length - 1;
    if (count === 0) errors.push(`edit ${i}: find text not found in ${e.file}`);
    else if (count > 1) errors.push(`edit ${i}: find text occurs ${count} times in ${e.file}; add more context`);
    else pending.set(abs, current.replace(e.find, () => e.replace));
  }

  if (errors.length) return { ok: false, errors, files: [] };
  for (const [abs, content] of pending) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return { ok: true, errors: [], files: [...pending.keys()].map((a) => path.relative(root, a).split(path.sep).join("/")) };
}
