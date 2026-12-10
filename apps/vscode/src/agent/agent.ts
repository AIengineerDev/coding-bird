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
  /** A model call finished: its token counts and timings, as the backend reports them. */
  onStepUsage?(step: number, usage: ChatUsage, think: ChatRequest["think"]): void;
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
   * When `request.think` allows thinking: "always" thinks at `request.think` on every step. "adaptive" thinks on the
   * key steps (the first step, after a failed tool call, at the wrap-up note and at the limit) and answers directly
   * otherwise. "tiered" thinks fully on the key steps and at a capped level (`ROUTINE_THINK`) on routine steps.
   * Default "always".
   */
  thinking?: ThinkingMode;
  signal?: AbortSignal;
  events?: AgentEvents;
}

export type ThinkingMode = "always" | "adaptive" | "tiered";

/** Reasoning level for routine steps in "tiered" mode. On Nemotron 3.5 Super it writes about a third of the reasoning tokens of full thinking. */
export const ROUTINE_THINK = "medium";

export interface AgentResult {
  /** The final answer's text. */
  text: string;
  steps: number;
  /** The loop used all `maxSteps` and made the model answer: the work may be unfinished. */
  hitStepLimit: boolean;
  toolCalls: number;
  usage: AgentUsage;
}

export interface AgentUsage {
  /** Prompt size of the last model call: how full the context is. */
  promptTokens?: number;
  /** Tokens generated over all steps, reasoning included. */
  outputTokens: number;
  /** Prompt tokens over all steps as the backend reports them; Ollama counts the cached prefix too. */
  promptTokensTotal: number;
  /** Steps the model was allowed to think on. */
  thinkingSteps: number;
  /** Characters of reasoning the model wrote over all steps. */
  thinkingChars: number;
  /** Time spent reading prompts (prefill) over all steps, in milliseconds, when the backend reports it. */
  prefillMs: number;
  /** Time spent generating (decode) over all steps, in milliseconds, when the backend reports it. */
  decodeMs: number;
  /** Tool results replaced by a pointer because an identical result was already in the context. */
  dedupedResults: number;
  /** Average decode speed over all steps. */
  tokensPerSecond?: number;
  loadMs?: number;
}

/** Share of the step budget after which the model is told to verify and wrap up. */
export const WRAP_UP_AT = 0.75;

/** The step at which the wrap-up note goes in, or undefined when the budget is too small for one. */
export function wrapUpStep(maxSteps: number): number | undefined {
  return maxSteps >= 8 ? Math.floor(maxSteps * WRAP_UP_AT) + 1 : undefined;
}

/** Characters per token for budgeting; code and JSON pack fewer characters into a token than prose. */
const CHARS_PER_TOKEN = 3.2;

export async function runAgent(opts: AgentOptions): Promise<AgentResult> {
  const { provider, messages, events = {}, signal } = opts;
  let tools = opts.tools;
  const usage: AgentUsage = { outputTokens: 0, promptTokensTotal: 0, thinkingSteps: 0, thinkingChars: 0, prefillMs: 0, decodeMs: 0, dedupedResults: 0 };
  const mode: ThinkingMode = opts.thinking ?? "always";
  let lastFailed = false;
  // Retries left for a tool call the backend could not parse; a few per message is enough to get past a slip.
  let resends = MAX_RESENDS;
  let decodeSeconds = 0;
  let toolCalls = 0;
  let step = 0;
  let finalText = "";
  let hitStepLimit = false;
  const wrapUp = wrapUpStep(opts.maxSteps);

  for (;;) {
    step++;
    const lastStep = step > opts.maxSteps;
    if (tools && step === wrapUp) {
      const used = step - 1;
      messages.push({
        role: "user",
        content: `You have used ${used} of ${opts.maxSteps} tool steps for this message; ${opts.maxSteps - used} are left. Wrap up: if you changed files, run the project's checks (lint, type-check, tests) now, fix what fails, and answer before the steps run out.`,
      });
    }
    if (lastStep) {
      hitStepLimit = true;
      messages.push({
        role: "user",
        content: `You have used ${opts.maxSteps} tool steps, the limit for one message. Answer now with what you found, and say what you could not check.`,
      });
    }
    // History is append-only between compactions: Ollama reuses the cached prefix of the previous request,
    // and changing an earlier message (even dropping its reasoning) makes it process everything after it again.
    compact(messages, opts.request.contextTokens);
    events.onStep?.(step);

    // Thinking is most of the generated tokens, and generating is most of the time. The key steps (planning the first
    // move, recovering from a failure, wrapping up) get the full budget. Adaptive mode skips thinking on routine steps;
    // tiered mode caps it there instead, which keeps the model on track at a fraction of the tokens.
    const think = stepThink(opts.request.think, mode, step === 1 || lastFailed || step === wrapUp || lastStep);
    if (think !== undefined && think !== false) usage.thinkingSteps++;

    let text = "";
    let thinking = "";
    let calls: ToolCall[] = [];
    let stepUsage: ChatUsage | undefined;
    const req: ChatRequest = {
      ...opts.request,
      think,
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
      if (err instanceof ProviderError && tools && resends > 0 && isMalformedToolCall(err)) {
        // The model's tool call was garbled (Nemotron and Qwen write XML that Ollama parses). Tell the model and let it
        // send the call again instead of ending the message. The note is appended, so the cached prefix still matches.
        resends--;
        lastFailed = true;
        messages.push({ role: "user", content: RESEND_NOTE });
        continue;
      }
      throw err;
    }

    if (stepUsage) {
      usage.promptTokens = stepUsage.promptTokens ?? usage.promptTokens;
      usage.outputTokens += stepUsage.outputTokens ?? 0;
      usage.promptTokensTotal += stepUsage.promptTokens ?? 0;
      if (stepUsage.outputTokens && stepUsage.tokensPerSecond) decodeSeconds += stepUsage.outputTokens / stepUsage.tokensPerSecond;
      if (stepUsage.loadMs) usage.loadMs = (usage.loadMs ?? 0) + stepUsage.loadMs;
      usage.prefillMs += stepUsage.prefillMs ?? 0;
      usage.decodeMs += stepUsage.decodeMs ?? 0;
      events.onStepUsage?.(step, stepUsage, think);
    }
    usage.thinkingChars += thinking.length;

    messages.push({
      role: "assistant",
      content: text,
      ...(thinking ? { thinking } : {}),
      ...(calls.length ? { toolCalls: calls } : {}),
    });

    if (calls.length === 0 && tools && !lastStep && resends > 0 && looksCutOff(text)) {
      // A reply that announces a step ("Let me review the diff:") and stops: the backend dropped a tool call it could
      // not parse. Ask once for the call instead of taking the announcement as the answer.
      resends--;
      lastFailed = true;
      messages.push({ role: "user", content: RESEND_NOTE });
      continue;
    }

    if (calls.length === 0 || !tools) {
      finalText = text;
      break;
    }

    lastFailed = false;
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
        // Appended, not rewritten, so the cached prompt prefix holds.
        content = `[Same output as your earlier ${call.name} call above; nothing changed since. Use that result.]`;
        usage.dedupedResults++;
      }
      messages.push({ role: "tool", content, toolCallId: call.id, toolName: call.name });
    }
  }

  if (decodeSeconds > 0) usage.tokensPerSecond = usage.outputTokens / decodeSeconds;
  return { text: finalText, steps: step, hitStepLimit, toolCalls, usage };
}

const MAX_RESENDS = 3;

/** The `think` value for one step: the requested setting on key steps, and on routine steps as the mode says. */
export function stepThink(requested: ChatRequest["think"], mode: ThinkingMode, keyStep: boolean): ChatRequest["think"] {
  if (requested === false || requested === undefined || keyStep || mode === "always") return requested;
  if (mode === "adaptive") return false;
  // Tiered: cap full thinking; a level the user already chose that is lower than full stays as it is.
  return requested === true || requested === "high" ? ROUTINE_THINK : requested;
}

/** True when an earlier, not yet elided result of the same tool has exactly this text. */
function sameResultInContext(messages: ChatMessage[], toolName: string, text: string): boolean {
  for (let i = messages.length - 1; i > 0; i--) {
    const m = messages[i]!;
    if (m.role === "tool" && m.toolName === toolName && m.content === text) return true;
  }
  return false;
}

const RESEND_NOTE =
  "Your last tool call did not come through: it was not well-formed. Send it again as one valid tool call. If you are done, answer instead.";

/** A backend error caused by a tool call the model wrote badly, not by the backend itself. */
export function isMalformedToolCall(err: ProviderError): boolean {
  return err.code === "http_error" && /XML syntax error|tool call|parse.*(tool|function|argument)|invalid character/i.test(err.message);
}

/** The reply ends by announcing a step it never took, e.g. "Let me review the final diff:". */
export function looksCutOff(text: string): boolean {
  return /:\s*$/.test(text) && text.trim().length > 0;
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
  /** Tool steps allowed per message. */
  maxSteps?: number;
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
- Verify your changes with the project's own scripts (lint, type-check, tests; see the package scripts below) through run_command, fix what fails, and run them again. Run them once the change is complete, not after every small edit.${c.maxSteps ? `\n- You have ${c.maxSteps} tool steps per message. Every step costs a full model turn, so batch: call several tools in one step whenever they don't depend on each other (read all the files you need, run several searches, make edits to different places), and keep steps in hand to run the checks and fix failures before you answer.` : ""}
- Think briefly between tool calls: decide the next step and take it. Save longer reasoning for when something fails or the design is unclear.
- The user approves edits and commands in the panel. If they decline one, don't retry it; adjust or ask.
- Don't commit, push, deploy, install global packages or delete files unless the user asked. Don't run long-running servers or watchers; run one-shot commands.
- When the user only asks a question or a review, answer it without changing files. For a review of the branch or of changes: call git_status and git_diff first, then read surrounding code where the diff is not enough, and check the changes against the project instructions. Report concrete problems with file:line, most important first.
- Refer to code as path:line so the user can jump to it. When you finish a change, say in a few lines what you changed and how you checked it.
- Be terse in every message: short plain sentences, no filler, no restating what the tools already showed.`
      : `You are a coding agent inside VS Code, working in the user's open workspace "${c.workspaceName}". You read the project yourself with tools. Never ask the user to paste code, files or diffs, and never guess file names, paths or contents: look them up.

How to work:
- Explore before you answer. Use list_files and search to find the relevant code and read_file to read it. Read enough to be right, then stop calling tools and answer.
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
