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
   * otherwise. Default "always". Switching thinking on and off between steps makes Ollama re-read the whole prompt
   * (its cache depends on the thinking setting), so "adaptive" saves tokens but often costs time on long tasks;
   * to think less, ask for a lower level (`request.think: "medium"`) on every step instead.
   */
  thinking?: ThinkingMode;
  /**
   * For a question or an analysis rather than a change: after this many steps the model is told to stop exploring
   * and answer, and a few steps later it must answer without tools. Undefined: only maxSteps applies.
   */
  answerBy?: number;
  signal?: AbortSignal;
  events?: AgentEvents;
}

export type ThinkingMode = "always" | "adaptive";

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
  const commandResults = new Map<string, number>();
  let blocked = "";
  const wrapUp = wrapUpStep(opts.maxSteps);
  const answerBy = opts.answerBy !== undefined && opts.answerBy < opts.maxSteps ? opts.answerBy : undefined;

  for (;;) {
    if (blocked) {
      finalText = "\n\n" + blocked;
      events.onText?.(finalText);
      messages.push({ role: "assistant", content: finalText });
      break;
    }
    if (signal?.aborted) throw new ProviderError("aborted", "Request cancelled.");
    step++;
    const forced = answerBy !== undefined && step > Math.min(opts.maxSteps, answerBy + ANSWER_GRACE);
    const lastStep = step > opts.maxSteps || forced;
    if (tools && answerBy !== undefined && step === answerBy + 1 && !lastStep) {
      messages.push({
        role: "user",
        content: `You have used ${answerBy} tool steps on this question. Stop exploring and write your answer now from what you found; say what you could not check. Use at most ${ANSWER_GRACE - 1} more tool calls, only if the answer depends on them.`,
      });
    }
    if (tools && step === wrapUp && !forced) {
      const used = step - 1;
      messages.push({
        role: "user",
        content: `You have used ${used} of ${opts.maxSteps} tool steps for this message; ${opts.maxSteps - used} are left. Wrap up: if you changed files, run the project's checks (lint, type-check, tests) now, fix what fails, and answer before the steps run out.`,
      });
    }
    if (lastStep) {
      hitStepLimit = !forced;
      messages.push({
        role: "user",
        content: forced
          ? "Answer now, without tools, with what you found, and say what you could not check."
          : `You have used ${opts.maxSteps} tool steps, the limit for one message. Answer now with what you found, and say what you could not check.`,
      });
    }
    // History is append-only between compactions: Ollama reuses the cached prefix of the previous request,
    // and changing an earlier message (even dropping its reasoning) makes it process everything after it again.
    compact(messages, opts.request.contextTokens);
    events.onStep?.(step);

    // Thinking is most of the generated tokens. Adaptive mode keeps it for the key steps (planning the first move,
    // recovering from a failure, wrapping up) and skips it on routine steps.
    const think = stepThink(opts.request.think, mode, step === 1 || lastFailed || step === wrapUp || lastStep);
    if (think !== undefined && think !== false) usage.thinkingSteps++;

    let text = "";
    let thinking = "";
    let calls: ToolCall[] = [];
    let stepUsage: ChatUsage | undefined;
    const deadline = AbortSignal.timeout(300_000);
    const req: ChatRequest = {
      ...opts.request,
      think,
      messages,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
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
      if (deadline.aborted && !signal?.aborted) {
        throw new ProviderError("timeout", "The model spent five minutes on one step. Try turning off Think or splitting the task.");
      }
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
      const out: ToolOutput = blocked ? { ok: false, summary: "skipped", text: blocked } : call.arguments
        ? await tools.run(call.name, call.arguments, signal, call.id)
        : {
            ok: false,
            text: `Error: the arguments are not a JSON object: ${call.rawArguments.slice(0, 300)}`,
            summary: "invalid arguments",
          };
      events.onToolResult?.(call, out);
      if (!blocked && call.name === "run_command") {
        const prompt = out.summary.startsWith("blocked by interactive prompt");
        const key = prompt ? "interactive" : String(call.arguments?.command).trim() + "\n" +
          out.text.replace(/\(\d+(?:\.\d+)? s\)/g, "").slice(-2048);
        const count = (commandResults.get(key) ?? 0) + 1;
        commandResults.set(key, count);
        if (prompt && count >= 2) blocked = "Stopped after two interactive prompts. Run the command in a terminal to answer the prompt, then resume here. The task is incomplete.";
        else if (count >= 3) blocked = "Stopped after three matching command results. Check the last command output before continuing. The task is incomplete.";
      } else if (out.ok && (call.name === "write_file" || call.name === "edit_file")) {
        const prompts = commandResults.get("interactive");
        commandResults.clear();
        if (prompts) commandResults.set("interactive", prompts);
      }
      if (!out.ok) lastFailed = true;
      let content = out.text;
      if (content.length > 400 && sameResultInContext(messages, call.name, content)) {
        // Appended, not rewritten, so the cached prompt prefix holds.
        content = `[Same output as your earlier ${call.name} call above; nothing changed since. Use that result.]`;
        usage.dedupedResults++;
      } else if (out.ok && call.name === "read_file") {
        // A reread of lines already in the context (another range, or the whole file after a part), unchanged.
        const seen = readAlreadyInContext(messages, content);
        if (seen) {
          content = seen;
          usage.dedupedResults++;
        }
      }
      messages.push({ role: "tool", content, toolCallId: call.id, toolName: call.name });
    }
  }

  if (decodeSeconds > 0) usage.tokensPerSecond = usage.outputTokens / decodeSeconds;
  return { text: finalText, steps: step, hitStepLimit, toolCalls, usage };
}

const MAX_RESENDS = 3;

/** Tool steps allowed after the "answer now" note on a question before the model must answer without tools. */
export const ANSWER_GRACE = 4;

/** Tool steps a question or an analysis gets before the model is told to answer. */
export const ANSWER_BY = 16;

interface ReadResult {
  path: string;
  total: number;
  lines: Map<number, string>;
}

/** Parses a read_file result ("path (N lines)" or "path, lines a-b of N", then numbered lines). */
export function parseRead(text: string): ReadResult | undefined {
  const nl = text.indexOf("\n");
  if (nl < 0) return undefined;
  const head = /^(.+?)(?: \((\d+) lines\)|, lines \d+-\d+ of (\d+))$/.exec(text.slice(0, nl));
  if (!head) return undefined;
  const lines = new Map<number, string>();
  for (const l of text.slice(nl + 1).split("\n")) {
    const m = /^ *(\d+) {2}(.*)$/.exec(l);
    if (m) lines.set(Number(m[1]), m[2]!);
  }
  return { path: head[1]!, total: Number(head[2] ?? head[3]), lines };
}

/**
 * A pointer to use instead of a read_file result whose every line is already in the context, word for word, from
 * earlier reads of the same file that were not elided. Undefined when anything is new or changed.
 */
export function readAlreadyInContext(messages: ChatMessage[], text: string): string | undefined {
  const now = parseRead(text);
  if (!now || now.lines.size < 5) return undefined;
  const known = new Map<number, string>();
  // The last message is not this result yet; earlier reads only.
  for (const m of messages) {
    if (m.role !== "tool" || m.toolName !== "read_file") continue;
    const r = parseRead(m.content);
    if (!r || r.path !== now.path || r.total !== now.total) continue;
    for (const [n, l] of r.lines) known.set(n, l);
  }
  for (const [n, l] of now.lines) if (known.get(n) !== l) return undefined;
  const nums = [...now.lines.keys()];
  return `[Lines ${Math.min(...nums)}-${Math.max(...nums)} of ${now.path} are unchanged since your earlier read_file calls above. Use those results instead of reading again.]`;
}

/**
 * After the user stops a run: one short model call, without tools, that says what was found so far, so a stopped
 * analysis still leaves an answer. Appends the note and the reply to `messages`. Returns the summary text.
 */
export async function summarizeStopped(opts: {
  provider: Provider;
  request: AgentOptions["request"];
  messages: ChatMessage[];
  changedFiles: string[];
  signal?: AbortSignal;
  onText?(delta: string): void;
}): Promise<string> {
  const { messages } = opts;
  closeOpenToolCalls(messages);
  const changed = opts.changedFiles.length
    ? ` You changed these files in this conversation: ${opts.changedFiles.join(", ")}. Say which changes are done and which are incomplete, so the user can check them.`
    : "";
  messages.push({
    role: "user",
    content: `I stopped you. Don't call tools. In a few short lines, say what you found so far that answers my message, and what is still open.${changed}`,
  });
  let text = "";
  for await (const d of opts.provider.chat({
    ...opts.request,
    messages,
    signal: opts.signal,
    // Enough for a short summary with some reasoning first; a stopped run should not start a long one.
    maxTokens: 2_000,
  })) {
    text += d;
    opts.onText?.(d);
  }
  messages.push({ role: "assistant", content: text });
  return text;
}

/** Tool calls the run never answered (stopped mid-step) get a result, so the conversation stays well-formed. */
export function closeOpenToolCalls(messages: ChatMessage[]): void {
  const answered = new Set(messages.filter((m) => m.role === "tool").map((m) => m.toolCallId));
  const last = [...messages].reverse().find((m) => m.role === "assistant");
  for (const call of last?.toolCalls ?? []) {
    if (!answered.has(call.id)) messages.push({ role: "tool", content: "Not run: the user stopped the task.", toolCallId: call.id, toolName: call.name });
  }
}

/** The `think` value for one step: the requested setting, except on routine steps in adaptive mode. */
export function stepThink(requested: ChatRequest["think"], mode: ThinkingMode, keyStep: boolean): ChatRequest["think"] {
  if (requested === false || requested === undefined || keyStep || mode === "always") return requested;
  return false;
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
  /** Node's process.platform where commands run, e.g. "darwin". */
  platform?: string;
  /** Shell run_command uses, e.g. "/bin/zsh". */
  shell?: string;
}

/** One line on the system commands run on, with the pitfalls of that system. */
export function systemLine(platform: string | undefined, shell: string | undefined): string | undefined {
  if (!platform) return undefined;
  const name = platform === "darwin" ? "macOS" : platform === "win32" ? "Windows" : platform === "linux" ? "Linux" : platform;
  let line = `- System: ${name}${shell ? `, commands run in ${shell}` : ""}.`;
  if (platform === "darwin") {
    line +=
      " macOS ships the BSD command-line tools, so GNU-only flags fail: no `cat -A`, `sed -i` needs `-i ''`, no `grep -P`, `readlink -f` or `date -d`. Prefer portable commands.";
  }
  return line;
}

export function systemPrompt(c: PromptContext): string {
  const intro = !c.toolsEnabled
    ? `You are a coding assistant inside VS Code. The model in use can't call tools, so you can't read the workspace "${c.workspaceName}" yourself; work from what the user pastes and say when you need to see more. Use fenced code blocks with a language tag for code.`
    : c.canWrite
      ? `You are a coding agent inside VS Code, working in the user's open workspace "${c.workspaceName}". You read, change and check the project yourself with tools. Never ask the user to paste code, files or diffs, and never guess file names, paths or contents: look them up.

How to work:
- Explore before you act. Use list_files and search to find the relevant code and read_file to read it.
- When the user asks for a change, make it: read the file, then edit_file with text copied from it. Keep edits focused, match the surrounding style, and follow the project instructions below. For several places in one file, use one edit_file call with \`edits\`. Use write_file only for new files.
- When the user asks a question (how, why, what, "any suggestion", "how would you fix"), answer it: explain, and show the change you propose as a diff or code block. Don't edit files or run anything that changes them until the user asks you to make the change.
- When the user asks to analyze, explain or review something, investigate with the read tools and answer in writing within about 15 tool steps. Don't run the build or tests for that unless the user asked, or the answer depends on it. End every reply with a written answer, never with only tool calls.
- Read files with read_file and search, and inspect git with the git tools, not with cat, sed, grep or git in run_command: those need the user's approval and cost a step each. If you already read a file, use what you read; read it again only after it changed.
- Verify your changes with the project's own scripts (lint, type-check, tests; see the package scripts below) through run_command, fix what fails, and run them again. Run them once the change is complete, not after every small edit.
- For a web page or browser app, passing module tests is not enough: the page itself must work. Keep scripts in .js files and run \`node --check\` on each one you wrote or changed. Then, before you say it's done, list every feature the user asked for (in this message and earlier ones) and exercise each one with check_page actions the way a user would: keys for a game, clicks, typing and submitting forms, dragging, and a reload when data should persist. Fix every error, failed request, dead canvas, drop that did nothing or feature that doesn't work, and check again. If check_page says no browser is available, check that the code the page needs runs on load (an init() is called, listeners are attached, the script tag points at the right file and type) and say in your answer that the page was not loaded in a browser.
- Tests that need a browser environment (localStorage, document, window) must set it in the test config or the test file (e.g. \`environment: "jsdom"\` in vitest.config, or a \`// @vitest-environment jsdom\` comment), so the project's own test script passes; a flag on your command line alone is not enough.
- Write tests that pass every time: don't assert that a timestamp or random value changed between two immediate calls, and don't depend on timing or test order.${c.maxSteps ? `\n- You have ${c.maxSteps} tool steps per message. Every step costs a full model turn, so batch: call several tools in one step whenever they don't depend on each other (read all the files you need, run several searches, make edits to different places), and keep steps in hand to run the checks and fix failures before you answer.` : ""}
- Think briefly between tool calls: decide the next step and take it. Save longer reasoning for when something fails or the design is unclear.
- Shell commands have no interactive terminal. Use documented unattended options and bounded readiness checks. Avoid prompt automation and foreground servers. Report a blocked launch honestly. Use workspace-relative paths for file tools.
- For mobile apps, check required assets and dependencies, navigation, saved state, day boundaries, units and permission failures. Test the requested behavior and distinguish simulator results from device-only features. Never claim an app launched based solely on a shell exit code.
- Approval depends on the selected permission mode. If they decline one, don't retry it; adjust or ask.
- Don't commit, push, deploy, install global packages or delete files unless the user asked. Don't run long-running servers or watchers; run one-shot commands.
- When the user only asks a question or a review, answer it without changing files. For a review of the branch or of changes: call git_status and git_diff first, then read surrounding code where the diff is not enough, and check the changes against the project instructions. Report concrete problems with file:line, most important first.
- Refer to code as path:line so the user can jump to it. When you finish a change, say in a few lines what you changed and how you checked it.
- Be terse in every message: short plain sentences, no filler, no restating what the tools already showed.`
      : `You are a coding agent inside VS Code, working in the user's open workspace "${c.workspaceName}". You read the project yourself with tools. Never ask the user to paste code, files or diffs, and never guess file names, paths or contents: look them up.

How to work:
- Explore before you answer. Use list_files and search to find the relevant code and read_file to read it. Read enough to be right, then stop calling tools and answer, within about 15 tool steps. If you already read a file, use what you read.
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
        `. ${g.changes.length} uncommitted or untracked file(s).` +
        (g.base ? ` Use this base for branch questions; git_log and git_diff use it by default.` : "") +
        (g.baseNote ? ` ${g.baseNote}` : ""),
    );
  } else env.push("- Not a git repository.");
  const sys = c.canWrite ? systemLine(c.platform, c.shell) : undefined;
  if (sys) env.push(sys);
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
