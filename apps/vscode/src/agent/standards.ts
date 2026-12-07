/**
 * Finds a workspace's own instructions and conventions (CLAUDE.md, AGENTS.md, Copilot and Cursor rules,
 * CONTRIBUTING, lint and format configs) so the model follows them without the user pasting them in.
 */
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";

export interface InstructionFile {
  path: string;
  content: string;
  /** True when the content was cut to fit the budget. */
  truncated: boolean;
}

export interface Standards {
  /** Instruction files loaded into the prompt, most specific to agents first. */
  instructions: InstructionFile[];
  /** Instruction files in subfolders: listed, not loaded, so the model reads the one for the area it works in. */
  nested: string[];
  /** Lint, format, type-check and editor configs: listed so the model can read the exact rules. */
  configs: string[];
  /** package.json scripts (name: command), which say how the project lints, tests and builds. */
  scripts: Record<string, string>;
  packageManager: string | undefined;
}

/** Root-level files whose whole content goes into the prompt, in priority order. */
const ROOT_INSTRUCTIONS = [
  "AGENTS.md",
  "CLAUDE.md",
  ".claude/CLAUDE.md",
  "CLAUDE.local.md",
  ".github/copilot-instructions.md",
  ".cursorrules",
  ".windsurfrules",
  "GEMINI.md",
  "CONVENTIONS.md",
  "CODING_STANDARDS.md",
  "CODING_GUIDELINES.md",
  "docs/CODING_STANDARDS.md",
  "STYLEGUIDE.md",
  "STYLE_GUIDE.md",
  "docs/CONVENTIONS.md",
  "CONTRIBUTING.md",
  ".github/CONTRIBUTING.md",
  "docs/CONTRIBUTING.md",
  ".editorconfig",
];

/** Rule folders whose files are all instructions. */
const RULE_DIRS = [/^\.cursor\/rules\/.+\.mdc?$/, /^\.github\/instructions\/.+\.md$/, /^\.claude\/rules\/.+\.md$/];

const NESTED_NAMES = new Set(["AGENTS.md", "CLAUDE.md"]);

const CONFIG_PATTERNS = [
  /(^|\/)(\.?eslint(rc)?(\.[cm]?[jt]s|\.json|\.ya?ml)?|eslint\.config\.[cm]?[jt]s)$/,
  /(^|\/)(\.prettierrc(\.[cm]?[jt]s|\.json|\.ya?ml|\.toml)?|prettier\.config\.[cm]?[jt]s)$/,
  /(^|\/)biome\.jsonc?$/,
  /(^|\/)\.stylelintrc(\.\w+)?$/,
  /(^|\/)tsconfig(\.[\w-]+)?\.json$/,
  /(^|\/)jsconfig\.json$/,
  /(^|\/)(pyproject\.toml|ruff\.toml|\.ruff\.toml|setup\.cfg|\.flake8|mypy\.ini|\.pylintrc)$/,
  /(^|\/)(rustfmt\.toml|\.rustfmt\.toml|clippy\.toml)$/,
  /(^|\/)(\.golangci\.ya?ml|\.swiftlint\.ya?ml|\.swiftformat|detekt\.ya?ml|\.rubocop\.yml)$/,
  /(^|\/)(\.markdownlint(rc|\.jsonc?|\.ya?ml)?|commitlint\.config\.[cm]?[jt]s|\.commitlintrc(\.\w+)?)$/,
  /(^|\/)(next\.config\.[cm]?[jt]s|vite\.config\.[cm]?[jt]s|vitest\.config\.[cm]?[jt]s|jest\.config\.[cm]?[jt]s|playwright\.config\.[cm]?[jt]s|tailwind\.config\.[cm]?[jt]s)$/,
  /(^|\/)\.github\/pull_request_template\.md$/i,
];

/** Folders whose configs belong to dependencies or generated output, not the project. */
const NOISE = /(^|\/)(node_modules|dist|build|out|\.next|vendor|third_party|fixtures?|__fixtures__|testdata)\//;

export interface StandardsBudget {
  /** Most characters of instruction text in total. */
  totalChars: number;
  /** Most characters from one file. */
  fileChars: number;
}

/** Loads the workspace's instructions. `files` is the workspace file list, relative with "/" separators. */
export async function loadStandards(
  root: string,
  files: string[],
  budget: StandardsBudget = { totalChars: 24_000, fileChars: 12_000 },
): Promise<Standards> {
  const set = new Set(files);
  const wanted: string[] = [];
  for (const name of ROOT_INSTRUCTIONS) {
    // CLAUDE.local.md and similar personal files are usually gitignored, so check the disk too.
    if (set.has(name) || name === "CLAUDE.local.md") wanted.push(name);
  }
  for (const f of files) if (RULE_DIRS.some((re) => re.test(f))) wanted.push(f);

  const instructions: InstructionFile[] = [];
  let left = budget.totalChars;
  for (const path of wanted) {
    if (left <= 500) break;
    const text = await readFile(join(root, path), "utf8").catch(() => undefined);
    if (text === undefined || !text.trim()) continue;
    const cap = Math.min(budget.fileChars, left);
    const truncated = text.length > cap;
    const content = truncated ? text.slice(0, cap) : text;
    instructions.push({ path, content: content.trimEnd(), truncated });
    left -= content.length;
  }

  const nested = files.filter((f) => f.includes("/") && NESTED_NAMES.has(basename(f)) && !NOISE.test(f)).slice(0, 50);
  const configs = files
    .filter((f) => !NOISE.test(f) && CONFIG_PATTERNS.some((re) => re.test(f)))
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))
    .slice(0, 40);

  let scripts: Record<string, string> = {};
  let packageManager: string | undefined;
  if (set.has("package.json")) {
    try {
      const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
        scripts?: Record<string, string>;
        packageManager?: string;
      };
      scripts = pkg.scripts ?? {};
      packageManager = pkg.packageManager;
    } catch {
      // A broken package.json is the project's business; the model can still read it.
    }
  }
  packageManager ??= set.has("pnpm-lock.yaml")
    ? "pnpm"
    : set.has("yarn.lock")
      ? "yarn"
      : set.has("bun.lockb") || set.has("bun.lock")
        ? "bun"
        : set.has("package-lock.json")
          ? "npm"
          : undefined;

  return { instructions, nested, configs, scripts, packageManager };
}

/** Renders the standards as a prompt section. Empty string when the workspace has none. */
export function formatStandards(s: Standards): string {
  const out: string[] = [];
  if (s.instructions.length) {
    out.push(
      "## Project instructions\nThese come from the workspace's own files. Follow them, and when reviewing, check changes against them and name the rule.",
    );
    for (const f of s.instructions) {
      const cut = f.truncated ? `\n[Cut to fit. Call read_file on ${f.path} for the rest.]` : "";
      out.push(`<file path="${f.path}">\n${f.content}${cut}\n</file>`);
    }
  }
  if (s.nested.length) {
    out.push(`Instruction files in subfolders (read the one for the folder you work in):\n${s.nested.map((p) => `- ${p}`).join("\n")}`);
  }
  if (s.configs.length) {
    out.push(`Lint, format, type-check and build configs (read them for exact rules):\n${s.configs.map((p) => `- ${p}`).join("\n")}`);
  }
  const scriptNames = Object.keys(s.scripts);
  if (scriptNames.length || s.packageManager) {
    const lines = scriptNames.slice(0, 25).map((k) => `- ${k}: ${s.scripts[k]!.slice(0, 160)}`);
    out.push(`Package manager: ${s.packageManager ?? "unknown"}.${lines.length ? ` package.json scripts:\n${lines.join("\n")}` : ""}`);
  }
  return out.join("\n\n");
}
