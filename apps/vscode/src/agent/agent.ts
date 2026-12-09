/**
 * The agent loop: ask the model, run the tools it calls, hand back the results, repeat until it answers.
 * Plain Node so it can be tested against the mock server.
 */
import {
  ProviderError,
  type ChatMessage,
  type ChatRequest,
  type ChatUsage,
  type Provider,
  type ToolCall,
  type ToolSpec,
} from "@nct/providers";
import { formatStandards, type Standards } from "./standards.js";
import type { GitInfo, ToolOutput } from "./workspace.js";

export interface ToolRunner {
  specs: ToolSpec[];
  run(name: string, args: Record<string, unknown>, signal?: AbortSignal, callId?: string): Promise<ToolOutput>;
}

export interface AgentEvents {
  onThinking?(delta: string): void;
  onText?(delta: string): void;
  /** A new model call starts (step 1 is the first). */
  onStep?(step: number): void;
  onToolCall?(call: ToolCall): void;
  onToolResult?(call: ToolCall, out: ToolOutput): void;
  /** The model can't call tools; the loop carries on as plain chat. */
  onToolsUnsupported?(message: string): void;
}

export interface AgentOptions {
  provider: Provider;
  /** Model, context size, thinking and keep-alive, as for a plain chat request. */
  request: Pick<ChatRequest, "model" | "contextTokens" | "think" | "keepAlive" | "temperature">;
  /** The conversation so far, starting with the system message. The loop appends to it in place. */
  messages: ChatMessage[];
  tools: ToolRunner | undefined;
  maxSteps: number;
  /**
   * When thinking is on: "always" thinks on every step; "auto" thinks on the first step, after a tool
   * failed, and when the step budget is nearly used up, and skips it on routine steps.
   */
  thinkPolicy?: ThinkPolicy;
  signal?: AbortSignal;
  events?: AgentEvents;
}

export type ThinkPolicy = "always" | "auto";

export interface AgentResult {
  /** The final answer's text. */
  text: string;
  steps: number;
  toolCalls: number;
  usage: AgentUsage;
}

export interface AgentUsage {
  /** Prompt size of the last model call: how full the context is. */
  promptTokens?: number;
  /** Tokens generated over all steps. */
  outputTokens: number;
  /** Average decode speed over all steps. */
  tokensPerSecond?: number;
  loadMs?: number;
  /** Characters of reasoning over all steps. */
  thinkingChars: number;
  /** Prompt tokens over all steps (each step's prompt counted once). */
  promptTokensTotal: number;
  /** Tool results replaced by a pointer because an identical result was already in the context. */
  dedupedResults: number;
}

/** Characters per token for budgeting; code and JSON pack fewer characters into a token than prose. */
const CHARS_PER_TOKEN = 3.2;

export async function runAgent(opts: AgentOptions): Promise<AgentResult> {
  const { provider, messages, events = {}, signal } = opts;
  let tools = opts.tools;
  const usage: AgentUsage = { outputTokens: 0, thinkingChars: 0, promptTokensTotal: 0, dedupedResults: 0 };
  const thinkPolicy = opts.thinkPolicy ?? "always";
  const warnAt = opts.maxSteps >= 8 ? Math.floor(opts.maxSteps * 0.75) : 0;
  let lastFailed = false;
  let decodeSeconds = 0;
  let toolCalls = 0;
  let step = 0;
  let finalText = "";

  for (;;) {
    step++;
    const lastStep = step > opts.maxSteps;
    if (lastStep) {
      messages.push({
        role: "user",
        content: `You have used ${opts.maxSteps} tool steps, the limit for one message. Answer now with what you found, and say what you could not check.`,
      });
    }
    compact(messages, opts.request.contextTokens);
    events.onStep?.(step);

    let text = "";
    let thinking = "";
    let calls: ToolCall[] = [];
    let stepUsage: ChatUsage | undefined;
    const think =
      opts.request.think && thinkPolicy === "auto" ? step === 1 || lastFailed || lastStep || (warnAt > 0 && step >= warnAt) : opts.request.think;
    const req: ChatRequest = {
      ...opts.request,
      ...(opts.request.think !== undefined ? { think } : {}),
      messages,
      signal,
      tools: tools && !lastStep ? tools.specs : undefined,
      onThinking: (d) => {
        thinking += d;
        events.onThinking?.(d);
      },
      onToolCalls: (c) => (calls = c),
      onUsage: (u) => (stepUsage = u),
    };
    try {
      for await (const d of provider.chat(req)) {
        text += d;
        events.onText?.(d);
      }
    } catch (err) {
      if (err instanceof ProviderError && err.code === "tools_unsupported" && tools) {
        // Carry on without tools rather than failing the message.
        events.onToolsUnsupported?.(err.message);
        tools = undefined;
        step--;
        continue;
      }
      throw err;
    }

    if (stepUsage) {
      usage.promptTokens = stepUsage.promptTokens ?? usage.promptTokens;
      usage.promptTokensTotal += stepUsage.promptTokens ?? 0;
      usage.outputTokens += stepUsage.outputTokens ?? 0;
      if (stepUsage.outputTokens && stepUsage.tokensPerSecond) decodeSeconds += stepUsage.outputTokens / stepUsage.tokensPerSecond;
      if (stepUsage.loadMs) usage.loadMs = (usage.loadMs ?? 0) + stepUsage.loadMs;
    }

    usage.thinkingChars += thinking.length;
    messages.push({
      role: "assistant",
      content: text,
      ...(thinking ? { thinking } : {}),
      ...(calls.length ? { toolCalls: calls } : {}),
    });

    if (calls.length === 0 || !tools) {
      finalText = text;
      break;
    }

    lastFailed = false;
    const firstResult = messages.length;
    for (const call of calls) {
      if (signal?.aborted) throw new ProviderError("aborted", "Request cancelled.");
      toolCalls++;
      events.onToolCall?.(call);
      const out: ToolOutput = call.arguments
        ? await tools.run(call.name, call.arguments, signal, call.id)
        : {
            ok: false,
            text: `Error: the arguments are not a JSON object: ${call.rawArguments.slice(0, 300)}`,
            summary: "invalid arguments",
          };
      events.onToolResult?.(call, out);
      if (!out.ok) lastFailed = true;
      let content = out.text;
      if (content.length > 400 && sameResultInContext(messages, call.name, content)) {
        content = `[Same output as your earlier ${call.name} call above; nothing changed since. Use that result.]`;
        usage.dedupedResults++;
      }
      messages.push({ role: "tool", content, toolCallId: call.id, toolName: call.name });
    }
    if (warnAt && step === warnAt && messages.length > firstResult) {
      // Told only at the limit, the model used to stop mid-fix with failing checks.
      const last = messages.at(-1)!;
      last.content += `\n\n[Step ${step} of ${opts.maxSteps}: ${opts.maxSteps - step} steps left. Finish the change now, run the project's checks once, fix what fails, and answer.]`;
    }
  }

  if (decodeSeconds > 0) usage.tokensPerSecond = usage.outputTokens / decodeSeconds;
  return { text: finalText, steps: step, toolCalls, usage };
}

/** True when an earlier, not yet elided result of the same tool has exactly this text. */
function sameResultInContext(messages: ChatMessage[], toolName: string, text: string): boolean {
  for (let i = messages.length - 1; i > 0; i--) {
    const m = messages[i]!;
    if (m.role === "tool" && m.toolName === toolName && m.content === text) return true;
  }
  return false;
}

/**
 * Keeps the conversation inside the context window. Ollama would otherwise drop the start of the
 * prompt silently, system message included. Old tool results go first (the model can call the tool
 * again), then old reasoning; the system message and the latest step are never touched.
 */
export function compact(messages: ChatMessage[], contextTokens: number | undefined, keepRecent = 6): number {
  if (!contextTokens) return 0;
  const limit = contextTokens * CHARS_PER_TOKEN * 0.7;
  const target = contextTokens * CHARS_PER_TOKEN * 0.5;
  let size = messages.reduce((n, m) => n + m.content.length + (m.thinking?.length ?? 0) + 50, 0);
  if (size <= limit) return 0;
  let freed = 0;
  const cutoff = messages.length - keepRecent;
  for (let i = 1; i < cutoff && size > target; i++) {
    const m = messages[i]!;
    if (m.thinking) {
      size -= m.thinking.length;
      freed += m.thinking.length;
      delete m.thinking;
    }
    if (m.role === "tool" && !m.content.startsWith("[Elided")) {
      const note = `[Elided to save context. Call ${m.toolName ?? "the tool"} again if you still need this.]`;
      size -= m.content.length - note.length;
      freed += m.content.length - note.length;
      m.content = note;
    }
  }
  return freed;
}

export interface PromptContext {
  workspaceName: string;
  root: string;
  otherFolders: string[];
  git: GitInfo | undefined;
  topLevel: string[];
  fileCount: number;
  standards: Standards;
  toolsEnabled: boolean;
  /** The model has edit_file, write_file and run_command. */
  canWrite?: boolean;
  date: string;
}

export function systemPrompt(c: PromptContext): string {
  const intro = !c.toolsEnabled
    ? `You are a coding assistant inside VS Code. The model in use can't call tools, so you can't read the workspace "${c.workspaceName}" yourself; work from what the user pastes and say when you need to see more. Use fenced code blocks with a language tag for code.`
    : c.canWrite
      ? `You are a coding agent inside VS Code, working in the user's open workspace "${c.workspaceName}". You read, change and check the project yourself with tools. Never ask the user to paste code, files or diffs, and never guess file names, paths or contents: look them up.

How to work:
- Explore before you act. Use list_files and search to find the relevant code and read_file to read it.
- When the user asks for a change, make it: read the file, then edit_file with exact text from it. Keep edits focused, match the surrounding style, and follow the project instructions below. Use write_file only for new files.
- Verify your changes with the project's own scripts (lint, type-check, tests; see the package scripts below) through run_command, fix what fails, and run them again. Run them once the change is complete, not after every small edit.
- Each step is slow on a local model, so do more per step: call several tools at once when they don't depend on each other (for example, read all the files you need in one step), and read only the line ranges you need in long files.
- The user approves edits and commands in the panel. If they decline one, don't retry it; adjust or ask.
- Don't commit, push, deploy, install global packages or delete files unless the user asked. Don't run long-running servers or watchers; run one-shot commands.
- When the user only asks a question or a review, answer it without changing files. For a review of the branch or of changes: call git_status and git_diff first, then read surrounding code where the diff is not enough, and check the changes against the project instructions. Report concrete problems with file:line, most important first.
- Refer to code as path:line so the user can jump to it. When you finish a change, say in a few lines what you changed and how you checked it.
- Be concise.`
      : `You are a coding agent inside VS Code, working in the user's open workspace "${c.workspaceName}". You read the project yourself with tools. Never ask the user to paste code, files or diffs, and never guess file names, paths or contents: look them up.

How to work:
- Explore before you answer. Use list_files and search to find the relevant code and read_file to read it. Read enough to be right, then stop calling tools and answer.
- Call several tools at once when they don't depend on each other (for example, read all the files you need in one step).
- For a review of the branch or of changes: call git_status and git_diff first, then read the surrounding code of changed files where the diff alone is not enough. Check the changes against the project instructions below. Report concrete problems (bugs, broken conventions, missing tests, risky changes) with file:line, most important first; skip praise and restating the diff.
- Refer to code as path:line so the user can jump to it.
- This conversation is read-only: you can't edit files or run commands. When a change is needed, show it as a code block or diff for the user to apply.
- Be concise.`;

  const env: string[] = [`- Workspace root: ${c.root} (${c.fileCount} files)`];
  if (c.otherFolders.length) env.push(`- Other folders in this VS Code window (not reachable with the tools): ${c.otherFolders.join(", ")}`);
  if (c.git) {
    const g = c.git;
    env.push(
      `- Git branch: ${g.branch ?? "(detached HEAD)"}${g.upstream ? `, tracking ${g.upstream}` : ""}` +
        (g.base ? `. Base branch: ${g.base}, ${g.ahead ?? "?"} commit(s) ahead of it` : ". No base branch found") +
        `. ${g.changes.length} uncommitted or untracked file(s).`,
    );
  } else env.push("- Not a git repository.");
  if (c.topLevel.length) env.push(`- Top level: ${c.topLevel.slice(0, 60).join(", ")}`);
  env.push(`- Today: ${c.date}`);

  const standards = formatStandards(c.standards);
  return `${intro}\n\n## Environment\n${env.join("\n")}${standards ? `\n\n${standards}` : "\n\nThe workspace has no instruction files (CLAUDE.md, AGENTS.md, CONTRIBUTING.md and similar). Infer conventions from the code."}`;
}

/** Top-level entries of a file list: folders with a trailing slash, then files. */
export function topLevel(files: string[]): string[] {
  const dirs = new Set<string>();
  const top: string[] = [];
  for (const f of files) {
    const i = f.indexOf("/");
    if (i === -1) top.push(f);
    else dirs.add(`${f.slice(0, i)}/`);
  }
  return [...[...dirs].sort(), ...top.sort()];
}
