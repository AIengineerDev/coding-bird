/**
 * Read-only tools the chat model calls to look at the open workspace: files, search and git.
 * Plain Node (no `vscode` import) so the unit tests can run them against a temporary repository.
 */
import { execFile, spawn } from "node:child_process";
import { mkdir, open, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ToolSpec } from "@nct/providers";
import { checkPage, parseActions } from "./page-check.js";

export interface ToolOutput {
  /** What the model sees. */
  text: string;
  /** False when the call failed; the text then explains why, so the model can correct itself. */
  ok: boolean;
  /** One line for the chat panel, e.g. "120 lines" or "3 matches". */
  summary: string;
}

/**
 * How the tools read and write files. VS Code supplies one that sees unsaved editor text and writes
 * through WorkspaceEdit, so the user can undo the model's edits; the default uses the disk directly.
 */
export interface FileAccess {
  /** The file's current text if an editor has it open, else undefined (the tools then read the disk). */
  openText?(abs: string): string | undefined;
  write(abs: string, text: string): Promise<void>;
}

export const diskAccess: FileAccess = {
  async write(abs, text) {
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, text);
  },
};

export interface WorkspaceToolsOptions {
  /** Absolute path of the workspace folder the tools work in. */
  root: string;
  /** git executable; VS Code's git extension knows the one the user configured. */
  gitPath?: string;
  /** Most characters one tool result may hand the model. */
  maxResultChars?: number;
  /** Offer edit_file, write_file and run_command. Default false: read-only. */
  write?: boolean;
  files?: FileAccess;
  /** Shell for run_command. Default: $SHELL, else /bin/sh. */
  shell?: string;
  /** Browser for check_page (the codingbird.chat.browserPath setting). Default: found on the machine. */
  browserPath?: string;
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

export const WRITE_TOOL_SPECS: ToolSpec[] = [
  {
    name: "edit_file",
    description:
      "Replace old_text with new_text in a file. Copy old_text from read_file output (without the line numbers); it must occur exactly once. Whole lines that differ only in indentation or spacing still match, and new_text is then re-indented to the file's. Keep both short: old_text is the smallest unique snippet, usually 1 to 5 lines, and new_text only what replaces it. For several places in one file, pass `edits` instead: they apply in order and all or nothing, so the file is never left half changed. The result shows the edited lines, so you don't need to read the file again. Read the file first.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the workspace root." },
        old_text: { type: "string", description: "Text to replace: the fewest lines that make it unique." },
        new_text: { type: "string", description: "Replacement text." },
        edits: {
          type: "array",
          description: "Several replacements in this file, instead of old_text and new_text. All apply or none does.",
          items: {
            type: "object",
            properties: { old_text: { type: "string" }, new_text: { type: "string" } },
            required: ["old_text", "new_text"],
          },
        },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Create a file, or replace a whole file. Prefer edit_file for changes to existing files.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the workspace root." },
        content: { type: "string", description: "The complete file content." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "run_command",
    description:
      "Run a shell command in the workspace root and get its exit code and output, e.g. the project's lint, type-check or test scripts. Not interactive: commands that wait for input fail. Don't commit, push or deploy unless the user asked.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command line, e.g. 'npm run lint' or 'npx vitest run src/foo.test.ts'." },
        timeout_seconds: { type: "integer", description: "Default 120, at most 600." },
      },
      required: ["command"],
    },
  },
  {
    name: "check_page",
    description:
      "Load a web page in a headless browser, like a user opening it, and report uncaught errors, console errors, failed requests (404 scripts), the visible text, the buttons and inputs, and whether each <canvas> changes. Use it on every web page or browser app you create or change, before you say it's done. Pass actions to use the page the way a user would: press keys for a game, click the main buttons, type into inputs, drag items, reload to check that data persists.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "The page's HTML file relative to the workspace root (e.g. 'index.html'), or an http://localhost URL of a server that is already running." },
        actions: {
          type: "array",
          description:
            'Steps after the page loads, in order: {"click": "css selector"}, {"type": "css selector", "text": "..."}, {"key": "ArrowRight"} (also Enter, Space, Escape, letters), {"drag": "css selector", "to": "css selector"} (a real mouse drag; HTML5 drag-and-drop and pointer drags both work), {"reload": true} (reloads, keeping localStorage, to test persistence), {"wait": ms}. Each check_page call starts with a fresh page and empty storage.',
          items: { type: "object" },
        },
        wait_ms: {
          type: "integer",
          description: "How long the page runs after loading before it is checked and the actions start. Default 1500, at most 10000. Use a small value (e.g. 100) for a game that starts by itself, so your keys arrive before it ends.",
        },
      },
      required: ["path"],
    },
  },
];

/** Tools that change the workspace or run code. They go through the user's approval. */
export const MUTATING_TOOLS = new Set(WRITE_TOOL_SPECS.map((t) => t.name));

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
  /** Set when the local and remote copies of the base branch disagree, saying which one is used. */
  baseNote?: string;
}

export class WorkspaceTools {
  readonly root: string;
  private readonly gitPath: string;
  private readonly maxChars: number;
  private isGit: boolean | undefined;
  private fileCache: { at: number; files: string[] } | undefined;
  private readonly access: FileAccess;
  private readonly shell: string;
  private readonly browserPath: string | undefined;
  readonly specs: ToolSpec[];
  readonly canWrite: boolean;
  /** Files write_file created (they did not exist before), workspace-relative with "/" separators. */
  readonly created = new Set<string>();

  constructor(opts: WorkspaceToolsOptions) {
    this.root = resolve(opts.root);
    this.gitPath = opts.gitPath || "git";
    this.maxChars = opts.maxResultChars ?? 24_000;
    this.access = opts.files ?? diskAccess;
    this.shell = opts.shell || process.env.SHELL || "/bin/sh";
    this.browserPath = opts.browserPath;
    this.canWrite = opts.write === true;
    this.specs = this.canWrite ? [...TOOL_SPECS, ...WRITE_TOOL_SPECS] : TOOL_SPECS;
  }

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
        case "edit_file":
        case "write_file":
        case "run_command":
        case "check_page":
          if (!this.canWrite) return fail(`${name} is not available: this conversation is read-only.`);
          if (name === "check_page") return await this.checkPage(req(args.path, "path"), parseActions(args.actions), int(args.wait_ms), signal);
          if (name === "edit_file") return await this.editFile(req(args.path, "path"), editList(args));
          if (name === "write_file") return await this.writeFile(req(args.path, "path"), raw(args.content, "content"));
          return await this.runCommand(req(args.command, "command"), int(args.timeout_seconds), signal);
        default:
          return fail(`There is no tool named "${name}". Available: ${this.specs.map((t) => t.name).join(", ")}.`);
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
    if (files.length === 0) {
      const missing = dir && !(await stat(join(this.root, dir)).catch(() => undefined));
      if (missing) return fail(`The folder ${dir} does not exist.${await this.similarPaths(dir)}`);
      return { ok: true, text: "No files match.", summary: "no files" };
    }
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
    const abs = await this.resolve(path.startsWith("/src/") && !this.inside(resolve(path)) ? path.slice(1) : path);
    const rel = this.rel(abs);
    if (isSensitive(rel)) return fail(`${rel} may hold secrets, so it is not readable through this tool.`);
    const info = await stat(abs).catch(() => undefined);
    if (!info) return fail(`${rel} does not exist.${await this.similarPaths(rel)}`);
    if (info.isDirectory()) return fail(`${rel} is a folder. Use list_files with path "${rel}".`);
    if (info.size > MAX_FILE_BYTES) return fail(`${rel} is ${Math.round(info.size / 1e6)} MB, too big to read. Use search instead.`);
    const open = this.access.openText?.(abs);
    const buf = open === undefined ? await readFile(abs) : Buffer.from(open, "utf8");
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

  // ---------- changes ----------

  /** Current text of a file inside the workspace, preferring unsaved editor text. */
  async currentText(abs: string): Promise<string | undefined> {
    const open = this.access.openText?.(abs);
    if (open !== undefined) return open;
    return readFile(abs, "utf8").catch(() => undefined);
  }

  /** Checks an edit without making it: the new text, or an error. Used for the approval preview too. */
  async planEdit(path: string, oldText: string, newText: string): Promise<EditPlan> {
    return this.planEdits(path, [{ oldText, newText }]);
  }

  /**
   * Checks a list of edits to one file without making them. They apply in order to the text the previous one left,
   * and either all apply or none does, so a failed edit never leaves the file half changed.
   */
  async planEdits(path: string, edits: TextEdit[]): Promise<EditPlan> {
    const abs = await this.resolve(path);
    const rel = this.rel(abs);
    if (isSensitive(rel)) throw new Error(`${rel} may hold secrets, so it can't be edited through this tool.`);
    const before = await this.currentText(abs);
    if (before === undefined) throw new Error(`${rel} does not exist. Use write_file to create it.${await this.similarPaths(rel)}`);
    if (edits.length === 0) throw new Error("No edit given: pass old_text and new_text, or edits.");
    let text = before;
    const notes: string[] = [];
    const lines: number[] = [];
    for (let i = 0; i < edits.length; i++) {
      try {
        const r = applyEdit(text, edits[i]!.oldText, edits[i]!.newText);
        text = r.text;
        lines.push(r.line);
        if (r.note) notes.push(edits.length > 1 ? `Edit ${i + 1}: ${r.note}` : r.note);
      } catch (err) {
        const which = edits.length > 1 ? `Edit ${i + 1} of ${edits.length} failed: ` : "";
        const none = edits.length > 1 ? " None of the edits were applied; the file is unchanged." : "";
        const earlier = this.edited.get(rel);
        const changed = earlier
          ? ` Note: ${earlier} earlier edit(s) to ${rel} in this chat were applied, so the file is not what you first read.`
          : "";
        throw new Error(`${which}${(err as Error).message.replace("{file}", rel)}${none}${changed}`);
      }
    }
    return { abs, rel, before, after: text, notes, lines };
  }

  private async editFile(path: string, edits: TextEdit[]): Promise<ToolOutput> {
    const plan = await this.planEdits(path, edits);
    await this.access.write(plan.abs, plan.after);
    this.fileCache = undefined;
    this.edited.set(plan.rel, (this.edited.get(plan.rel) ?? 0) + edits.length);
    const removed = edits.reduce((n, e) => n + e.oldText.split("\n").length, 0);
    const added = edits.reduce((n, e) => n + (e.newText === "" ? 0 : e.newText.split("\n").length), 0);
    // Show the edited lines as they are now, so the model can check the result without reading the file again.
    const after = plan.after.split("\n");
    const shown = plan.lines
      .map((line, i) => {
        const span = edits[i]!.newText.split("\n").length;
        const from = Math.max(1, line - 2);
        const to = Math.min(after.length, line + span + 1);
        const w = String(to).length;
        return after
          .slice(from - 1, to)
          .map((l, k) => `${String(from + k).padStart(w)}  ${l}`)
          .join("\n");
      })
      .join("\n…\n");
    const what = edits.length > 1 ? `${edits.length} edits` : `replaced ${removed} line(s) with ${added}`;
    const notes = plan.notes.length ? `\n${plan.notes.join("\n")}` : "";
    return {
      ok: true,
      text: `Edited ${plan.rel}: ${what}.${notes}\nThe file now reads:\n${this.clip(shown)}`,
      summary: `-${removed} +${added} lines${plan.notes.length ? " (whitespace adjusted)" : ""}`,
    };
  }

  /** Files edited in this conversation, with how many edits each got. */
  readonly edited = new Map<string, number>();

  /** " Did you mean: a, b?" for a path that does not exist, from files with the same or a similar name. */
  async similarPaths(rel: string): Promise<string> {
    const files = await this.files().catch(() => [] as string[]);
    const name = basename(rel).toLowerCase();
    const stem = name.replace(/\.[^.]+$/, "");
    let hits = files.filter((f) => basename(f).toLowerCase() === name);
    if (hits.length === 0 && stem.length >= 4) hits = files.filter((f) => basename(f).toLowerCase().includes(stem));
    if (hits.length === 0) {
      const dir = dirname(rel);
      const inDir = dir === "." ? [] : files.filter((f) => f.startsWith(`${dir}/`) && !f.slice(dir.length + 1).includes("/"));
      if (inDir.length) return ` Files in ${dir}: ${inDir.slice(0, 12).join(", ")}${inDir.length > 12 ? ", …" : ""}.`;
      return " Use list_files or search to find the right path; don't guess paths.";
    }
    return ` Did you mean: ${hits.slice(0, 5).join(", ")}${hits.length > 5 ? ` (${hits.length - 5} more)` : ""}?`;
  }

  /** Checks a whole-file write without making it. */
  async planWrite(path: string): Promise<{ abs: string; rel: string; before: string | undefined }> {
    const abs = await this.resolve(path);
    const rel = this.rel(abs);
    if (isSensitive(rel)) throw new Error(`${rel} may hold secrets, so it can't be written through this tool.`);
    const info = await stat(abs).catch(() => undefined);
    if (info?.isDirectory()) throw new Error(`${rel} is a folder.`);
    return { abs, rel, before: await this.currentText(abs) };
  }

  private async writeFile(path: string, content: string): Promise<ToolOutput> {
    const plan = await this.planWrite(path);
    await this.access.write(plan.abs, content);
    if (plan.before === undefined) this.created.add(plan.rel);
    this.fileCache = undefined;
    const lines = content.split("\n").length;
    return {
      ok: true,
      text: `${plan.before === undefined ? "Created" : "Replaced"} ${plan.rel} (${lines} lines).`,
      summary: `${plan.before === undefined ? "created" : "replaced"}, ${lines} lines`,
    };
  }

  private runCommand(command: string, timeoutSeconds: number | undefined, signal?: AbortSignal): Promise<ToolOutput> {
    const timeout = Math.min(Math.max(timeoutSeconds ?? 120, 1), 600) * 1000;
    const started = Date.now();
    return new Promise((done) => {
      const child = spawn(this.shell, ["-c", command], {
        cwd: this.root,
        // Own process group, so a timeout or Stop kills the command's children too (e.g. a test runner's workers).
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          CI: "1",
          NO_COLOR: "1",
          FORCE_COLOR: "0",
          PAGER: "cat",
          GIT_PAGER: "cat",
          GIT_TERMINAL_PROMPT: "0",
        },
      });
      let out = "";
      const add = (b: Buffer) => {
        out += b.toString("utf8");
        // Keep memory bounded on chatty commands; the head and the tail are what matter.
        if (out.length > 4_000_000) out = out.slice(0, 1_000_000) + "\n[…]\n" + out.slice(-2_000_000);
      };
      child.stdout.on("data", add);
      child.stderr.on("data", add);
      let killedBy: string | undefined;
      let finished = false;
      const kill = (why: string) => {
        if (finished || killedBy) return;
        killedBy = why;
        try {
          if (child.pid) process.kill(-child.pid, "SIGTERM");
        } catch {
          child.kill("SIGTERM");
        }
        setTimeout(() => {
          try {
            if (child.pid) process.kill(-child.pid, "SIGKILL");
          } catch {
            // Already gone.
          }
          // A detached descendant can retain pipes after its parent exits.
          if (!finished) {
            child.stdout.destroy();
            child.stderr.destroy();
            finish(null, null);
          }
        }, 3_000).unref();
      };
      const timer = setTimeout(() => kill(`timed out after ${timeout / 1000} s`), timeout);
      const onAbort = () => kill("stopped by the user");
      signal?.addEventListener("abort", onAbort, { once: true });
      const finish = (code: number | null, sig: string | null, error?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.fileCache = undefined;
        const secs = ((Date.now() - started) / 1000).toFixed(1);
        const interactive = /^(?:CommandError:\s*)?Input is required, but .{1,120} is in non-interactive mode/im.test(stripAnsi(out));
        const status = interactive ? "blocked by interactive prompt" : error ? `failed to start: ${error.message}` : killedBy ? killedBy : sig ? `killed by ${sig}` : `exit code ${code}`;
        let body = headTail(dropNoise(stripAnsi(out)).trimEnd(), Math.min(this.maxChars, MAX_COMMAND_CHARS));
        if (code !== 0 && process.platform === "darwin" && /illegal option|invalid option|unrecognized option|unknown option/i.test(out)) {
          body += "\n[This is macOS: sed, grep, cat, find, date and xargs are the BSD versions, so GNU-only flags fail. Use portable flags, or the read_file and search tools.]";
        }
        done({
          ok: !interactive && !error && !killedBy && code === 0,
          text: `$ ${command}\n${status} (${secs} s)\n${body || "(no output)"}`,
          summary: `${status}, ${secs} s`,
        });
      };
      child.on("error", (e) => finish(null, null, e));
      child.on("close", (code, sig) => finish(code, sig));
    });
  }

  /** Loads a page of the workspace in a headless browser; see page-check.ts. */
  private async checkPage(path: string, actions: ReturnType<typeof parseActions>, waitMs: number | undefined, signal?: AbortSignal): Promise<ToolOutput> {
    let target = path;
    if (!/^https?:\/\//i.test(path)) target = this.rel(await this.resolve(path)) || ".";
    const r = await checkPage({ root: this.root, target, actions, waitMs, browserPath: this.browserPath, signal, isSensitive });
    return { ok: r.loaded, text: headTail(r.text, Math.min(this.maxChars, MAX_COMMAND_CHARS)), summary: r.summary };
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
    const { base, mergeBase, ahead, note } = await this.detectBase(branch);
    const status = await quiet(["status", "--porcelain=v1", "--untracked-files=all"]);
    return { branch, upstream, base, mergeBase, ahead, baseNote: note, changes: status ? status.split("\n") : [] };
  }

  /**
   * The branch this one most likely started from: the default branch (origin/HEAD, else main, master, develop).
   * Its local and remote copies can be far apart (a stale origin/main, or a local main that was never pulled), so
   * when both exist the one nearer to HEAD wins, and the note says how far the other one is. Every git tool uses
   * this one base, so commit counts and diffs agree.
   */
  private async detectBase(
    branch: string | undefined,
  ): Promise<{ base?: string; mergeBase?: string; ahead?: number; note?: string }> {
    const quiet = (args: string[]) => this.git(args, 10_000).then((o) => o.trim()).catch(() => "");
    const exists = (ref: string) =>
      this.git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], 5_000).then(
        () => true,
        () => false,
      );
    const remoteHead = await quiet(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    const names = [...new Set([remoteHead.replace(/^origin\//, ""), "main", "master", "develop"].filter(Boolean))];
    for (const name of names) {
      const copies: { ref: string; mergeBase: string; ahead: number }[] = [];
      for (const ref of [`origin/${name}`, name]) {
        // On the default branch itself, compare against its remote copy (unpushed work) rather than itself.
        if (ref === branch || !(await exists(ref))) continue;
        const mergeBase = await quiet(["merge-base", "HEAD", ref]);
        const ahead = mergeBase ? Number((await quiet(["rev-list", "--count", `${mergeBase}..HEAD`])) || NaN) : NaN;
        copies.push({ ref, mergeBase, ahead });
      }
      if (copies.length === 0) continue;
      // Nearest first; the remote copy wins a tie.
      const ranked = [...copies].sort((a, b) => (Number.isNaN(a.ahead) ? 1 : Number.isNaN(b.ahead) ? -1 : a.ahead - b.ahead));
      const pick = ranked[0]!;
      const other = ranked[1];
      let note: string | undefined;
      if (other && other.ahead !== pick.ahead && !Number.isNaN(other.ahead)) {
        note = `${pick.ref} and ${other.ref} differ: this branch is ${pick.ahead} commit(s) ahead of ${pick.ref} but ${other.ahead} ahead of ${other.ref}, so ${other.ref} is out of date or has diverged. The git tools compare against ${pick.ref}.`;
      }
      return { base: pick.ref, mergeBase: pick.mergeBase || undefined, ahead: Number.isNaN(pick.ahead) ? undefined : pick.ahead, note };
    }
    return {};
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
    if (info.baseNote) lines.push(info.baseNote);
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
      if (!base && info?.ahead !== undefined) label += `; ${info.ahead} commit(s)`;
      if (base) label += await this.baseHint(base);
      else if (info?.baseNote) label += `\n${info.baseNote}`;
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
    if (rev?.includes("..")) label += await this.baseHint(rev.split(/\.\.\.?/)[0]!);
    if (!rev) {
      const info = await this.gitInfo();
      if (info?.mergeBase && info.ahead) {
        rev = `${info.mergeBase}..HEAD`;
        label = `the ${info.ahead} commit(s) on this branch since it left ${info.base}${cutNote(info.ahead, maxCount)}`;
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

  /** A note when the model compares against something other than the detected base, so numbers don't get mixed up. */
  private async baseHint(given: string): Promise<string> {
    const info = await this.gitInfo();
    if (!info?.base || !given || given === info.base || given === "HEAD" || /^HEAD[~^]/.test(given)) return "";
    return ` (note: this branch's base is ${info.base}, which it is ${info.ahead ?? "?"} commit(s) ahead of; git_log and git_diff without range or base use that)`;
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
    const input = p.trim().replace(/^["'`]|["'`]$/g, "");
    if (input === "" || input === "." || input === "./") return this.root;
    const abs = resolve(this.root, input);
    if (!this.inside(abs)) throw new Error(`${p} is outside the workspace. Paths are relative to the workspace root.`);
    // A symlink inside the workspace may point outside it.
    const real = await realpathOfExisting(abs);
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

/** ", showing the first M" when a log is cut short. */
function cutNote(total: number, maxCount: number | undefined): string {
  const shown = Math.min(Math.max(maxCount ?? 30, 1), 200);
  return total > shown ? `, showing the newest ${shown}` : "";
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

/** The edits of an edit_file call: `edits`, else old_text and new_text. */
export function editList(args: Record<string, unknown>): TextEdit[] {
  if (Array.isArray(args.edits) && args.edits.length) {
    return args.edits.map((e, i) => {
      const o = (e ?? {}) as Record<string, unknown>;
      return {
        oldText: raw(alias(o, "old_text"), `edits[${i}].old_text`),
        newText: raw(alias(o, "new_text"), `edits[${i}].new_text`),
      };
    });
  }
  return [{ oldText: raw(alias(args, "old_text"), "old_text"), newText: raw(alias(args, "new_text"), "new_text") }];
}

/**
 * Models trained on other agents' tools often send old_string/new_string (or old_str/new_str) instead of
 * old_text/new_text. Accept those spellings rather than fail the call and spend a step on the retry.
 */
function alias(o: Record<string, unknown>, name: "old_text" | "new_text"): unknown {
  if (o[name] !== undefined) return o[name];
  const stem = name.slice(0, 3);
  return o[`${stem}_string`] ?? o[`${stem}_str`];
}

/** A string argument that may be empty (e.g. new_text when deleting). */
function raw(v: unknown, name: string): string {
  if (typeof v !== "string") throw new Error(`The ${name} argument is required and must be a string.`);
  return v;
}

/** realpath of the path, or of its nearest existing parent for a file that does not exist yet. */
async function realpathOfExisting(abs: string): Promise<string> {
  let rest = "";
  let p = abs;
  for (;;) {
    try {
      return join(await realpath(p), rest);
    } catch {
      const parent = dirname(p);
      if (parent === p) return abs;
      rest = join(basename(p), rest);
      p = parent;
    }
  }
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

/** Keeps the start and the end of long output: commands put the summary and the errors there. */
/**
 * Most characters of command output handed to the model. Build, lint and test logs put what matters at
 * the end (the failures and the summary) and repeat themselves in between, so the head and tail suffice.
 */
const MAX_COMMAND_CHARS = 8_000;

/** Lines that are noise in every run (package-manager config warnings) and runs of blank lines. */
export function dropNoise(s: string): string {
  return s
    .split("\n")
    .filter((l) => !/^npm (warn|WARN) (Unknown (env|project|user) config|config )/.test(l))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
}

function headTail(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.3);
  const tail = max - head;
  return `${s.slice(0, head)}\n[… ${s.length - max} characters cut …]\n${s.slice(-tail)}`;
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

/** Converts a glob (*, **, ?, {a,b}, [...]) to an anchored regular expression. */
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
    else if (c === "[") {
      const close = glob.indexOf("]", i + 1);
      if (close === -1) re += "\\[";
      else {
        let body = glob.slice(i + 1, close);
        if (body.startsWith("!")) body = "^" + body.slice(1); // glob negation becomes regex negation
        re += "[" + body.replace(/\\/g, "\\\\") + "]";
        i = close;
      }
    } else if (c === "{") re += "(?:";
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

// ---------- picking the repository ----------

export interface NestedRepo {
  /** Absolute path of the repository's working tree. */
  path: string;
  /** True when .git is a file: a linked worktree or submodule, not the main checkout. */
  linked: boolean;
}

/**
 * Git repositories in the folder's direct subfolders. VS Code's Git view finds these too
 * (git.repositoryScanMaxDepth defaults to 1), so a window opened on a parent folder still shows
 * a branch in the status bar even though the folder itself is not a repository.
 */
export async function findNestedRepos(root: string): Promise<NestedRepo[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const repos: NestedRepo[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue;
    const dotGit = await stat(join(root, e.name, ".git")).catch(() => undefined);
    if (dotGit) repos.push({ path: join(root, e.name), linked: !dotGit.isDirectory() });
  }
  return repos.sort((a, b) => a.path.localeCompare(b.path));
}

export interface AgentRoot {
  /** Folder the agent works in: the open folder, or the repository inside it. */
  root: string;
  /** Other repositories next to the chosen one, as paths relative to the open folder. */
  otherRepos: string[];
}

/**
 * Where the agent should work. The open folder when it is (inside) a git repository or holds none;
 * otherwise the nested repository that holds one of the `prefer` paths (the active editor's file,
 * then the repository selected in VS Code's Git view), else the only main checkout, else the first.
 */
export async function pickAgentRoot(folder: string, opts: { gitPath?: string; prefer?: (string | undefined)[] } = {}): Promise<AgentRoot> {
  const probe = new WorkspaceTools({ root: folder, gitPath: opts.gitPath });
  if (await probe.inGit()) return { root: probe.root, otherRepos: [] };
  const repos = await findNestedRepos(probe.root);
  if (repos.length === 0) return { root: probe.root, otherRepos: [] };
  const holds = (repo: string, p: string) => {
    const r = relative(repo, resolve(p));
    return r === "" || (!r.startsWith("..") && !isAbsolute(r));
  };
  const preferred = (opts.prefer ?? [])
    .filter((p): p is string => !!p)
    .map((p) => repos.find((r) => holds(r.path, p)))
    .find(Boolean);
  const main = repos.filter((r) => !r.linked);
  const chosen = preferred ?? (main.length ? main[0]! : repos[0]!);
  return {
    root: chosen.path,
    otherRepos: repos.filter((r) => r !== chosen).map((r) => relative(probe.root, r.path).split(sep).join("/")),
  };
}

// ---------- applying edits ----------

export interface TextEdit {
  oldText: string;
  newText: string;
}

export interface EditPlan {
  abs: string;
  rel: string;
  before: string;
  after: string;
  /** How an edit was matched when it was not word for word, e.g. "matched ignoring whitespace". */
  notes: string[];
  /** First line of each edit in the new text, from 1. */
  lines: number[];
}

/**
 * Applies one replacement to a text. Exact match first. If that fails, matches whole lines while ignoring
 * differences in indentation and spacing (models often get tabs, indent width or trailing spaces wrong), and
 * re-indents new_text to the file's indentation. Throws with a hint when old_text is missing or not unique;
 * the message has "{file}" where the caller puts the file name.
 */
export function applyEdit(text: string, oldText: string, newText: string): { text: string; line: number; note?: string } {
  if (oldText === "") throw new Error("old_text is empty. Use write_file to replace a whole file.");
  const crlf = text.includes("\r\n");
  let from = oldText;
  let to = newText;
  if (crlf && !oldText.includes("\r\n")) {
    // The model writes \n; the file uses \r\n.
    from = oldText.replace(/\n/g, "\r\n");
    to = newText.replace(/\n/g, "\r\n");
  }
  const count = text.split(from).length - 1;
  if (count > 1) throw new Error(`old_text occurs ${count} times in {file}. Include more surrounding lines so it occurs once.`);
  const exact = () => {
    const at = text.indexOf(from);
    return { text: text.slice(0, at) + to + text.slice(at + from.length), line: text.slice(0, at).split("\n").length };
  };
  if (count === 1) {
    // "  x();" also occurs inside "    x();". When old_text was meant as whole lines with less indentation than the
    // file has, a plain replace would leave new_text's later lines under-indented, so match the lines instead.
    const at = text.indexOf(from);
    const lineStart = text.lastIndexOf("\n", at - 1) + 1;
    const lineEnd = text.indexOf("\n", at + from.length);
    const before = text.slice(lineStart, at);
    const after = text.slice(at + from.length, lineEnd < 0 ? text.length : lineEnd);
    const wholeLines = before !== "" && !before.trim() && !after.trim() && (/^[ \t]/.test(oldText) || oldText.includes("\n") || newText.includes("\n"));
    if (!wholeLines) return exact();
  }

  // Whitespace-tolerant match on whole lines.
  const eol = crlf ? "\r\n" : "\n";
  const fileLines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  let oldLines = oldText.replace(/\r\n/g, "\n").split("\n");
  let newLines = newText.replace(/\r\n/g, "\n").split("\n");
  // Blank lines at the ends of old_text carry no meaning for the match.
  while (oldLines.length > 1 && oldLines[0]!.trim() === "") oldLines = oldLines.slice(1);
  let trailing = 0;
  while (oldLines.length > 1 && oldLines.at(-1)!.trim() === "") {
    oldLines = oldLines.slice(0, -1);
    trailing++;
  }
  if (trailing && newLines.length > 1 && newLines.at(-1)!.trim() === "") newLines = newLines.slice(0, -1);
  const norm = (l: string) => l.replace(/\s+/g, " ").trim();
  const want = oldLines.map(norm);
  const hits: number[] = [];
  for (let i = 0; i + want.length <= fileLines.length; i++) {
    let ok = true;
    for (let k = 0; k < want.length && ok; k++) ok = norm(fileLines[i + k]!) === want[k];
    if (ok) hits.push(i);
  }
  if (hits.length !== 1 && count === 1) return exact();
  if (hits.length > 1) {
    throw new Error(
      `old_text occurs ${hits.length} times in {file} (ignoring whitespace), at lines ${hits.map((h) => h + 1).join(", ")}. Include more surrounding lines so it occurs once.`,
    );
  }
  if (hits.length === 0) throw new Error(`old_text was not found in {file}.${missHint(fileLines, oldLines)}`);

  const at = hits[0]!;
  const matched = fileLines.slice(at, at + oldLines.length);
  // Map the model's indentation to the file's, line by line, then re-indent new_text with it.
  const indent = (l: string) => /^[ \t]*/.exec(l)![0];
  const map = new Map<string, string>();
  oldLines.forEach((l, k) => {
    if (l.trim() && !map.has(indent(l))) map.set(indent(l), indent(matched[k]!));
  });
  const keys = [...map.keys()].sort((a, b) => b.length - a.length);
  const reindent = (l: string) => {
    if (!l.trim()) return "";
    const ind = indent(l);
    const exact = map.get(ind);
    if (exact !== undefined) return exact + l.slice(ind.length);
    const key = keys.find((k) => k && ind.startsWith(k));
    if (key !== undefined) return map.get(key)! + ind.slice(key.length) + l.slice(ind.length);
    return l;
  };
  const replacement = newText === "" ? [] : newLines.map(reindent);
  const out = [...fileLines.slice(0, at), ...replacement, ...fileLines.slice(at + oldLines.length)];
  return {
    text: out.join(eol),
    line: at + 1,
    note: `old_text matched lines ${at + 1}-${at + oldLines.length} ignoring whitespace; new_text was re-indented to match the file.`,
  };
}

/** Where the closest match for old_text is, with the file's exact lines there so the next try can copy them. */
function missHint(fileLines: string[], oldLines: string[]): string {
  const norm = (l: string) => l.replace(/\s+/g, " ").trim();
  const first = norm(oldLines.find((l) => l.trim()) ?? "");
  const hit = first ? fileLines.findIndex((l) => norm(l) === first) : -1;
  if (hit < 0) return " Read the file again: it may have changed, or the text is not there.";
  // Find the first line that differs, to say where the snippet stops matching.
  const start = oldLines.findIndex((l) => l.trim());
  let k = 0;
  while (start + k < oldLines.length && hit + k < fileLines.length && norm(oldLines[start + k]!) === norm(fileLines[hit + k]!)) k++;
  const from = hit;
  const to = Math.min(fileLines.length, hit + k + 1);
  const w = String(to).length;
  const shown = fileLines
    .slice(from, to)
    .map((l, i) => `${String(from + i + 1).padStart(w)}  ${l}`)
    .join("\n");
  return ` Its first line matches line ${hit + 1}, but line ${hit + k + 1} differs from your line ${start + k + 1} ("${shorten(oldLines[start + k]?.trim() ?? "", 120)}"). The file there reads:\n${shown}\nCopy old_text from these lines.`;
}
