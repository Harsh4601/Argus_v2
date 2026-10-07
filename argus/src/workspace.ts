import fs from "node:fs";
import path from "node:path";
import { applyEdits, type Edit } from "./edits.ts";
import { git } from "./util/exec.ts";

export interface FileChange {
  file: string;
  before: string;
  after: string;
}

/**
 * An isolated git worktree where an agent can apply and verify a change without
 * touching the developer's checkout. node_modules is symlinked from the main repo.
 */
export class Workspace {
  private constructor(
    readonly root: string,
    private repo: string,
    readonly branch: string | null,
  ) {}

  static async create(opts: { repo: string; dir: string; ref: string; branch?: string }): Promise<Workspace> {
    fs.mkdirSync(path.dirname(opts.dir), { recursive: true });
    if (fs.existsSync(opts.dir)) await git(opts.repo, "worktree", "remove", "--force", opts.dir).catch(() => {});
    const args = opts.branch
      ? ["worktree", "add", "-B", opts.branch, opts.dir, opts.ref]
      : ["worktree", "add", "--detach", opts.dir, opts.ref];
    await git(opts.repo, ...args);
    const nm = path.join(opts.dir, "node_modules");
    if (!fs.existsSync(nm)) fs.symlinkSync(await mainNodeModules(opts.repo), nm, "dir");
    return new Workspace(opts.dir, opts.repo, opts.branch ?? null);
  }

  read(file: string): string | null {
    const abs = path.join(this.root, file);
    return fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
  }

  write(file: string, content: string) {
    const abs = path.join(this.root, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }

  apply(edits: Edit[]) {
    return applyEdits(this.root, edits);
  }

  /** Changes relative to HEAD, including new untracked files. */
  async changes(): Promise<FileChange[]> {
    const tracked = (await git(this.root, "diff", "--name-only", "HEAD")).split("\n").filter(Boolean);
    const untracked = (await git(this.root, "ls-files", "--others", "--exclude-standard")).split("\n").filter(Boolean);
    const out: FileChange[] = [];
    for (const file of [...new Set([...tracked, ...untracked])]) {
      if (file === "node_modules") continue;
      const before = await git(this.root, "show", `HEAD:${file}`).catch(() => "");
      out.push({ file, before, after: this.read(file) ?? "" });
    }
    return out;
  }

  async diff(): Promise<string> {
    await git(this.root, "add", "-A", "--", ".", ":!node_modules");
    return git(this.root, "diff", "--cached", "HEAD");
  }

  async commit(message: string): Promise<string> {
    await git(this.root, "add", "-A", "--", ".", ":!node_modules");
    await git(this.root, "-c", "user.name=Argus Bot", "-c", "user.email=argus-bot@users.noreply.github.com", "commit", "-q", "-m", message);
    return (await git(this.root, "rev-parse", "HEAD")).trim();
  }

  async reset() {
    await git(this.root, "reset", "-q", "--hard", "HEAD");
    await git(this.root, "clean", "-fdq", "-e", "node_modules");
  }

  async dispose() {
    await git(this.repo, "worktree", "remove", "--force", this.root).catch(() => {});
  }
}

async function mainNodeModules(repo: string): Promise<string> {
  // `--git-common-dir` points at the main repository's .git even from inside a worktree.
  const common = path.resolve(repo, (await git(repo, "rev-parse", "--git-common-dir")).trim());
  return path.join(path.dirname(common), "node_modules");
}
