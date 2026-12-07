/**
 * Read-only tools the chat model calls to look at the open workspace: files, search and git.
 * Plain Node (no `vscode` import) so the unit tests can run them against a temporary repository.
 */
import { execFile } from "node:child_process";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ToolSpec } from "@nct/providers";

export interface ToolOutput {
  /** What the model sees. */
  text: string;
  /** False when the call failed; the text then explains why, so the model can correct itself. */
  ok: boolean;
  /** One line for the chat panel, e.g. "120 lines" or "3 matches". */
  summary: string;
}

export interface WorkspaceToolsOptions {
  /** Absolute path of the workspace folder the tools work in. */
  root: string;
  /** git executable; VS Code's git extension knows the one the user configured. */
  gitPath?: string;
  /** Most characters one tool result may hand the model. */
  maxResultChars?: number;
}

/** Directories never worth listing or searching, for workspaces without git to say what is ignored. */
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  ".gradle",
  ".idea",
  "Pods",
  "DerivedData",
]);

/**
 * Files that commonly hold secrets. The tools never read or search them, because the endpoint may be
 * a hosted server and the model has no need for credentials to read code.
 */
export function isSensitive(path: string): boolean {
  const name = basename(path).toLowerCase();
  if (/^\.env(\..*)?$/.test(name)) return !/\.(example|sample|template|defaults?)$/.test(name);
  if (/\.(pem|key|p12|pfx|jks|keystore|mobileprovision)$/.test(name)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(name)) return true;
  if (name === ".npmrc" || name === ".pypirc" || name === ".netrc" || name === ".git-credentials") return true;
  if (/(credentials|service[-_]?account|secrets?)[^/]*\.(json|ya?ml|toml)$/.test(name)) return true;
  if (/firebase-adminsdk.*\.json$/.test(name)) return true;
  return false;
}

const MAX_FILE_BYTES = 2_000_000;
const MAX_READ_LINES = 600;
const MAX_LIST = 400;
const MAX_MATCHES = 150;

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: "list_files",
    description:
      "List the workspace's files (honours .gitignore). Use `pattern` to filter, e.g. '**/*.tsx', 'page.tsx' or 'src/**/route.ts'. Big listings show a per-folder count instead of every file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Folder relative to the workspace root. Default: the root." },
        pattern: { type: "string", description: "Glob. Without a '/', it matches file names in any folder." },
      },
    },
  },
  {
    name: "read_file",
    description: `Read a text file with line numbers. Reads at most ${MAX_READ_LINES} lines per call; use start_line and end_line for long files.`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the workspace root." },
        start_line: { type: "integer", description: "First line, from 1." },
        end_line: { type: "integer", description: "Last line, inclusive." },
      },
      required: ["path"],
    },
  },
  {
    name: "search",
    description:
      "Search file contents with a JavaScript regular expression (honours .gitignore). Returns path:line: text for each match.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression, e.g. 'useEffect\\\\(' or 'export (async )?function \\\\w+'." },
        path: { type: "string", description: "Folder or file to search in. Default: the whole workspace." },
        glob: { type: "string", description: "Only files matching this glob, e.g. '*.ts' or 'src/**/*.tsx'." },
        case_sensitive: { type: "boolean", description: "Default false." },
      },
      required: ["pattern"],
    },
  },
  {
    name: "git_status",
    description: "Current branch, its upstream and base branch, and uncommitted and untracked files.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "git_diff",
    description:
      "Diff of the current branch: everything that differs from where it left the base branch (commits and uncommitted changes together). Use `path` for one file or folder, `stat_only` for a summary, `uncommitted_only` for just the working tree.",
    parameters: {
      type: "object",
      properties: {
        base: { type: "string", description: "Branch or commit to compare against. Default: the detected base branch (e.g. main)." },
        path: { type: "string", description: "Limit the diff to this file or folder." },
        stat_only: { type: "boolean", description: "Only list changed files with line counts." },
        uncommitted_only: { type: "boolean", description: "Only changes not committed yet (staged and unstaged)." },
      },
    },
  },
  {
    name: "git_log",
    description: "Commit history. Default: the commits on this branch that are not on the base branch.",
    parameters: {
      type: "object",
      properties: {
        range: { type: "string", description: "Revision range, e.g. 'main..HEAD' or 'HEAD~10..HEAD'." },
        path: { type: "string", description: "Only commits touching this file or folder." },
        max_count: { type: "integer", description: "Default 30." },
      },
    },
  },
  {
    name: "git_show",
    description: "Show one commit: message and diff.",
    parameters: {
      type: "object",
      properties: {
        commit: { type: "string", description: "Commit hash or ref." },
        path: { type: "string", description: "Limit the diff to this file or folder." },
      },
      required: ["commit"],
    },
  },
];

export interface GitInfo {
  branch: string | undefined;
  /** e.g. "origin/main" or "main". */
  base: string | undefined;
  mergeBase: string | undefined;
  /** Commits on HEAD that the base does not have. */
  ahead: number | undefined;
  upstream: string | undefined;
  /** Lines of `git status --porcelain`. */
  changes: string[];
}

export class WorkspaceTools {
  readonly root: string;
  private readonly gitPath: string;
  private readonly maxChars: number;
  private isGit: boolean | undefined;
  private fileCache: { at: number; files: string[] } | undefined;

  constructor(opts: WorkspaceToolsOptions) {
    this.root = resolve(opts.root);
    this.gitPath = opts.gitPath || "git";
    this.maxChars = opts.maxResultChars ?? 24_000;
  }

  readonly specs = TOOL_SPECS;

  /** Runs one tool call. Never throws for a bad call: the error goes back to the model as text. */
  async run(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolOutput> {
    try {
      switch (name) {
        case "list_files":
          return await this.listFiles(str(args.path), str(args.pattern));
        case "read_file":
          return await this.readFile(req(args.path, "path"), int(args.start_line), int(args.end_line));
        case "search":
          return await this.search(req(args.pattern, "pattern"), str(args.path), str(args.glob), args.case_sensitive === true, signal);
        case "git_status":
          return await this.gitStatus();
        case "git_diff":
          return await this.gitDiff(str(args.base), str(args.path), args.stat_only === true, args.uncommitted_only === true);
        case "git_log":
          return await this.gitLog(str(args.range), str(args.path), int(args.max_count));
        case "git_show":
          return await this.gitShow(req(args.commit, "commit"), str(args.path));
        default:
          return fail(`There is no tool named "${name}". Available: ${TOOL_SPECS.map((t) => t.name).join(", ")}.`);
      }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }

  // ---------- files ----------

  /** Workspace files relative to the root, with "/" separators. Cached for a few seconds. */
  async files(): Promise<string[]> {
    if (this.fileCache && Date.now() - this.fileCache.at < 5_000) return this.fileCache.files;
    let files: string[];
    if (await this.inGit()) {
      const out = await this.git(["ls-files", "--cached", "--others", "--exclude-standard", "-z"], 30_000);
      // --cached still lists tracked files that were deleted from disk.
      const deleted = new Set((await this.git(["ls-files", "--deleted", "-z"], 30_000)).split("\0"));
      files = [...new Set(out.split("\0").filter((f) => f && !deleted.has(f)))].sort();
    } else {
      files = await walk(this.root);
    }
    this.fileCache = { at: Date.now(), files };
    return files;
  }

  private async listFiles(path?: string, pattern?: string): Promise<ToolOutput> {
    const dir = path ? this.rel(await this.resolve(path)) : "";
    const prefix = dir ? `${dir}/` : "";
    let files = (await this.files()).filter((f) => !prefix || f.startsWith(prefix) || f === dir);
    if (pattern) {
      const re = globToRegExp(pattern);
      files = files.filter((f) => re.test(pattern.includes("/") ? f.slice(prefix.length) : basename(f)) || re.test(f));
    }
    if (files.length === 0) return { ok: true, text: "No files match.", summary: "no files" };
    const summary = `${files.length} file${files.length === 1 ? "" : "s"}`;
    if (files.length <= MAX_LIST) return { ok: true, text: files.join("\n"), summary };

    // Too many to list: show how they spread over folders, then the first ones.
    const counts = new Map<string, number>();
    for (const f of files) {
      const rest = f.slice(prefix.length).split("/");
      const key = rest.length > 2 ? `${prefix}${rest[0]}/${rest[1]}/` : rest.length === 2 ? `${prefix}${rest[0]}/` : f;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const lines = [...counts.entries()].map(([k, n]) => (k.endsWith("/") ? `${k}  (${n} files)` : k));
    const text =
      `${files.length} files, too many to list. By folder:\n${lines.slice(0, 300).join("\n")}` +
      (lines.length > 300 ? `\n… ${lines.length - 300} more entries` : "") +
      `\n\nNarrow it down with path or pattern.`;
    return { ok: true, text: this.clip(text), summary };
  }

  private async readFile(path: string, start?: number, end?: number): Promise<ToolOutput> {
    const abs = await this.resolve(path);
    const rel = this.rel(abs);
    if (isSensitive(rel)) return fail(`${rel} may hold secrets, so it is not readable through this tool.`);
    const info = await stat(abs).catch(() => undefined);
    if (!info) return fail(`${rel} does not exist. Use list_files or search to find the right path.`);
    if (info.isDirectory()) return fail(`${rel} is a folder. Use list_files with path "${rel}".`);
    if (info.size > MAX_FILE_BYTES) return fail(`${rel} is ${Math.round(info.size / 1e6)} MB, too big to read. Use search instead.`);
    const buf = await readFile(abs);
    if (isBinary(buf)) return fail(`${rel} is a binary file.`);
    const all = buf.toString("utf8").split("\n");
    if (all.at(-1) === "") all.pop();
    const total = all.length;
    const from = Math.max(1, start ?? 1);
    let to = Math.min(total, end ?? total, from + MAX_READ_LINES - 1);
    if (total === 0) return { ok: true, text: `${rel} is empty.`, summary: "empty" };
    if (from > total) return fail(`${rel} has only ${total} lines.`);

    const width = String(to).length;
    let text = "";
    let i = from;
    for (; i <= to; i++) {
      const line = `${String(i).padStart(width)}  ${all[i - 1]}\n`;
      if (text.length + line.length > this.maxChars) break;
      text += line;
    }
    to = i - 1;
    const whole = from === 1 && to === total;
    const head = whole ? `${rel} (${total} lines)\n` : `${rel}, lines ${from}-${to} of ${total}\n`;
    const more = to < total ? `\n[${total - to} more lines. Call read_file with start_line ${to + 1} to continue.]` : "";
    return { ok: true, text: head + text + more, summary: whole ? `${total} lines` : `lines ${from}-${to} of ${total}` };
  }

  private async search(
    pattern: string,
    path: string | undefined,
    glob: string | undefined,
    caseSensitive: boolean,
    signal?: AbortSignal,
  ): Promise<ToolOutput> {
    let re: RegExp;
    try {
      re = new RegExp(pattern, caseSensitive ? "" : "i");
    } catch (err) {
      return fail(`Invalid regular expression: ${(err as Error).message}`);
    }
    const scope = path ? this.rel(await this.resolve(path)) : "";
    const globRe = glob ? globToRegExp(glob) : undefined;
    const files = (await this.files()).filter(
      (f) =>
        (!scope || f === scope || f.startsWith(`${scope}/`)) &&
        (!globRe || globRe.test(glob!.includes("/") ? f : basename(f))) &&
        !isSensitive(f),
    );
    const hits: string[] = [];
    let matchedFiles = 0;
    let total = 0;
    for (const f of files) {
      if (signal?.aborted) throw new Error("Cancelled.");
      const buf = await readSmallFile(join(this.root, f));
      if (!buf || isBinary(buf)) continue;
      const lines = buf.toString("utf8").split("\n");
      let inFile = 0;
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i]!)) continue;
        total++;
        inFile++;
        if (hits.length < MAX_MATCHES) hits.push(`${f}:${i + 1}: ${shorten(lines[i]!.trim(), 240)}`);
      }
      if (inFile) matchedFiles++;
    }
    if (total === 0) return { ok: true, text: `No matches in ${files.length} files.`, summary: "no matches" };
    const more = total > hits.length ? `\n[${total - hits.length} more matches. Narrow with path or glob.]` : "";
    return {
      ok: true,
      text: this.clip(hits.join("\n") + more),
      summary: `${total} match${total === 1 ? "" : "es"} in ${matchedFiles} file${matchedFiles === 1 ? "" : "s"}`,
    };
  }

  // ---------- git ----------

  async inGit(): Promise<boolean> {
    if (this.isGit === undefined) {
      this.isGit = await this.git(["rev-parse", "--is-inside-work-tree"], 5_000)
        .then((o) => o.trim() === "true")
        .catch(() => false);
    }
    return this.isGit;
  }

  /** Branch, base branch and change counts, for the system prompt and git_status. */
  async gitInfo(): Promise<GitInfo | undefined> {
    if (!(await this.inGit())) return undefined;
    const quiet = (args: string[]) => this.git(args, 10_000).then((o) => o.trim()).catch(() => "");
    const branch = (await quiet(["symbolic-ref", "--quiet", "--short", "HEAD"])) || undefined;
    const upstream = (await quiet(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"])) || undefined;
    const base = await this.detectBase(branch);
    const mergeBase = base ? (await quiet(["merge-base", "HEAD", base])) || undefined : undefined;
    const aheadText = mergeBase ? await quiet(["rev-list", "--count", `${mergeBase}..HEAD`]) : "";
    const status = await quiet(["status", "--porcelain=v1", "--untracked-files=all"]);
    return {
      branch,
      upstream,
      base,
      mergeBase,
      ahead: aheadText ? Number(aheadText) : undefined,
      changes: status ? status.split("\n") : [],
    };
  }

  /** The branch this one most likely started from: the remote's default branch, else main/master/develop. */
  private async detectBase(branch: string | undefined): Promise<string | undefined> {
    const exists = (ref: string) =>
      this.git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], 5_000).then(
        () => true,
        () => false,
      );
    const remoteHead = await this.git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], 5_000)
      .then((o) => o.trim())
      .catch(() => "");
    const candidates = [remoteHead, "origin/main", "origin/master", "main", "master", "origin/develop", "develop"].filter(Boolean);
    for (const c of candidates) {
      // On the default branch itself, compare against its remote copy (unpushed work) rather than itself.
      if (c === branch) continue;
      if (await exists(c)) return c;
    }
    return undefined;
  }

  private async gitStatus(): Promise<ToolOutput> {
    const info = await this.gitInfo();
    if (!info) return fail("This workspace is not a git repository.");
    const lines = [
      `Branch: ${info.branch ?? "(detached HEAD)"}${info.upstream ? `, tracking ${info.upstream}` : ""}`,
      info.base
        ? `Base: ${info.base}; this branch has ${info.ahead ?? "?"} commit(s) the base does not (merge base ${info.mergeBase?.slice(0, 10) ?? "unknown"})`
        : "Base: none found (no main, master or origin/HEAD)",
    ];
    if (info.changes.length === 0) lines.push("Working tree clean.");
    else lines.push(`Uncommitted changes (XY path; ?? = untracked):`, ...info.changes.slice(0, 300));
    if (info.changes.length > 300) lines.push(`… ${info.changes.length - 300} more`);
    return { ok: true, text: lines.join("\n"), summary: `${info.branch ?? "detached"}, ${info.changes.length} changed` };
  }

  private async gitDiff(base?: string, path?: string, statOnly = false, uncommittedOnly = false): Promise<ToolOutput> {
    if (!(await this.inGit())) return fail("This workspace is not a git repository.");
    const spec = path ? ["--", this.rel(await this.resolve(path))] : [];
    let from: string;
    let label: string;
    if (uncommittedOnly) {
      from = "HEAD";
      label = "uncommitted changes (working tree vs HEAD)";
    } else {
      const info = await this.gitInfo();
      const target = base ? checkRef(base) : info?.base;
      if (!target) return fail("No base branch found. Pass base, e.g. a branch name or commit.");
      const mb = await this.git(["merge-base", "HEAD", target], 10_000).then((o) => o.trim()).catch(() => "");
      if (!mb) return fail(`Can't find where this branch split from ${target}.`);
      from = mb;
      label = `changes on this branch since it left ${target} (merge base ${mb.slice(0, 10)}), including uncommitted changes`;
    }
    const stat = await this.git(["diff", "--stat=120", from, ...spec]);
    const untracked = (await this.git(["ls-files", "--others", "--exclude-standard", ...spec], 10_000).catch(() => ""))
      .split("\n")
      .filter(Boolean);
    const untrackedNote = untracked.length
      ? `\n\nUntracked new files (not in the diff; use read_file):\n${untracked.slice(0, 100).join("\n")}`
      : "";
    if (!stat.trim() && !untracked.length) return { ok: true, text: `No ${label}.`, summary: "no changes" };
    const fileCount = stat.trim() ? stat.trim().split("\n").length - 1 : 0;
    const summary = `${fileCount} file${fileCount === 1 ? "" : "s"} changed${untracked.length ? `, ${untracked.length} untracked` : ""}`;
    if (statOnly) return { ok: true, text: this.clip(`${label}\n${stat}${untrackedNote}`), summary };

    const diff = await this.git(["diff", "--no-color", "--no-ext-diff", "-U3", from, ...spec]);
    const filtered = redactSensitiveHunks(diff);
    if (filtered.length + stat.length > this.maxChars) {
      return {
        ok: true,
        text: this.clip(
          `${label}\nThe full diff is ${Math.round(filtered.length / 1000)}K characters, too long for one result. Summary:\n${stat}` +
            `${untrackedNote}\n\nCall git_diff with path set to each file (or folder) you want to see.`,
        ),
        summary: `${summary} (summary only)`,
      };
    }
    return { ok: true, text: `${label}\n${stat}\n${filtered}${untrackedNote}`, summary };
  }

  private async gitLog(range?: string, path?: string, maxCount?: number): Promise<ToolOutput> {
    if (!(await this.inGit())) return fail("This workspace is not a git repository.");
    let rev = range ? checkRef(range) : undefined;
    let label = range ?? "";
    if (!rev) {
      const info = await this.gitInfo();
      if (info?.mergeBase && info.ahead) {
        rev = `${info.mergeBase}..HEAD`;
        label = `commits on this branch since it left ${info.base}`;
      } else {
        rev = "HEAD";
        label = "recent commits";
      }
    }
    const n = Math.min(Math.max(maxCount ?? 30, 1), 200);
    const spec = path ? ["--", this.rel(await this.resolve(path))] : [];
    const out = await this.git(["log", `--max-count=${n}`, "--date=short", "--format=%h %ad %an%x09%s", rev, ...spec]);
    const lines = out.trim() ? out.trim().split("\n") : [];
    return {
      ok: true,
      text: lines.length ? this.clip(`${label}:\n${out.trim()}`) : `No commits in ${label}.`,
      summary: `${lines.length} commit${lines.length === 1 ? "" : "s"}`,
    };
  }

  private async gitShow(commit: string, path?: string): Promise<ToolOutput> {
    if (!(await this.inGit())) return fail("This workspace is not a git repository.");
    const spec = path ? ["--", this.rel(await this.resolve(path))] : [];
    const out = await this.git(["show", "--no-color", "--no-ext-diff", "--stat", "--patch", checkRef(commit), ...spec]);
    return { ok: true, text: this.clip(redactSensitiveHunks(out)), summary: commit.slice(0, 12) };
  }

  private git(args: string[], timeout = 30_000): Promise<string> {
    return new Promise((ok, bad) => {
      execFile(
        this.gitPath,
        ["-c", "core.quotepath=off", "-c", "color.ui=false", ...args],
        {
          cwd: this.root,
          timeout,
          maxBuffer: 64 * 1024 * 1024,
          // Don't take index.lock while VS Code's own git integration is working.
          env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        },
        (err, stdout, stderr) => {
          if (err) bad(new Error(`git ${args[0]} failed: ${(stderr || err.message).trim().slice(0, 500)}`));
          else ok(stdout);
        },
      );
    });
  }

  // ---------- paths ----------

  /** Resolves a path the model gave to an absolute path inside the workspace, or throws. */
  async resolve(p: string): Promise<string> {
    let input = p.trim().replace(/^["'`]|["'`]$/g, "");
    if (input === "" || input === "." || input === "./") return this.root;
    // Models often write "/src/app" meaning the workspace's src/app.
    if (isAbsolute(input) && !this.inside(resolve(input))) input = input.replace(/^\/+/, "");
    const abs = resolve(this.root, input);
    if (!this.inside(abs)) throw new Error(`${p} is outside the workspace. Paths are relative to the workspace root.`);
    // A symlink inside the workspace may point outside it.
    const real = await realpath(abs).catch(() => abs);
    const realRoot = await realpath(this.root).catch(() => this.root);
    if (real !== realRoot && !real.startsWith(realRoot + sep)) throw new Error(`${p} points outside the workspace.`);
    return abs;
  }

  private inside(abs: string): boolean {
    return abs === this.root || abs.startsWith(this.root + sep);
  }

  rel(abs: string): string {
    return relative(this.root, abs).split(sep).join("/");
  }

  private clip(text: string): string {
    return text.length > this.maxChars
      ? `${text.slice(0, this.maxChars)}\n[Cut at ${this.maxChars} characters. Narrow the request to see the rest.]`
      : text;
  }
}

function fail(text: string): ToolOutput {
  return { ok: false, text: `Error: ${text}`, summary: text.length > 80 ? `${text.slice(0, 77)}…` : text };
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

function req(v: unknown, name: string): string {
  const s = str(v);
  if (!s) throw new Error(`The ${name} argument is required.`);
  return s;
}

function int(v: unknown): number | undefined {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? Math.trunc(n) : undefined;
}

/** Refs and ranges go straight to git, so refuse anything that git could read as an option. */
export function checkRef(ref: string): string {
  const r = ref.trim();
  if (!r || r.startsWith("-") || !/^[\w./~^@{}:+-]+$/.test(r)) throw new Error(`"${ref}" is not a valid git ref or range.`);
  return r;
}

/** Converts a glob (*, **, ?, {a,b}) to an anchored regular expression. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") re += "(?:";
    else if (c === "}") re += ")";
    else if (c === ",") re += glob.slice(0, i).lastIndexOf("{") > glob.slice(0, i).lastIndexOf("}") ? "|" : ",";
    else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

async function readSmallFile(abs: string): Promise<Buffer | undefined> {
  try {
    const fh = await open(abs, "r");
    try {
      const { size } = await fh.stat();
      if (size > MAX_FILE_BYTES) return undefined;
      return await fh.readFile();
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}

function shorten(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Drops the diff of files that may hold secrets, keeping a note that they changed. */
function redactSensitiveHunks(diff: string): string {
  const parts = diff.split(/(?=^diff --git )/m);
  return parts
    .map((part) => {
      const m = /^diff --git a\/(\S+) b\/(\S+)/.exec(part);
      if (m && (isSensitive(m[1]!) || isSensitive(m[2]!))) return `diff --git a/${m[1]} b/${m[2]}\n[Contents hidden: this file may hold secrets.]\n`;
      return part;
    })
    .join("");
}

/** Lists files under root for workspaces without git, skipping dependency and build folders. */
async function walk(root: string, limit = 20_000): Promise<string[]> {
  const out: string[] = [];
  const queue = [""];
  while (queue.length && out.length < limit) {
    const dir = queue.shift()!;
    const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) queue.push(rel);
      } else if (e.isFile()) out.push(rel);
    }
  }
  return out.sort();
}
