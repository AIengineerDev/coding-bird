import { hasModel, ProviderError, type ChatMessage, type ChatUsage } from "@nct/providers";
import * as vscode from "vscode";
import { runAgent, systemPrompt, topLevel } from "./agent/agent.js";
import { loadStandards } from "./agent/standards.js";
import { WorkspaceTools } from "./agent/workspace.js";
import { SECTION } from "./config.js";
import { log } from "./logger.js";
import { describe, type Session } from "./session.js";

export const CHAT_VIEW_ID = "newcodingtool.chat";

const PLAIN_SYSTEM_PROMPT =
  "You are a coding assistant inside VS Code. Answer clearly and concisely. Use fenced code blocks with a language tag for code.";

interface Conversation {
  system: string;
  /** Undefined when the agent is off, no folder is open, or the model can't call tools. */
  tools: WorkspaceTools | undefined;
  /** Shown in the panel, e.g. "onpace · feature/x · CLAUDE.md". */
  label: string;
}

/** Messages the webview sends to the extension. */
type FromWebview =
  | { type: "ready" }
  | { type: "send"; text: string; includeSelection: boolean }
  | { type: "stop" }
  | { type: "clear" }
  | { type: "setModel"; model: string }
  | { type: "setThink"; think: boolean }
  | { type: "refreshModels" }
  | { type: "insert"; code: string }
  | { type: "openSettings" };

export interface TurnStats {
  firstTokenMs?: number;
  totalMs: number;
  usage?: ChatUsage;
  steps?: number;
  toolCalls?: number;
}

/**
 * Chat panel in the activity bar: a multi-turn conversation with the configured chat model.
 * The conversation lives in the extension host; the webview only renders it.
 */
export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private history: ChatMessage[] = [];
  private conversation: Conversation | undefined;
  private abort: AbortController | undefined;
  private models: string[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly session: Session,
  ) {
    this.disposables.push(session.onDidChange(() => void this.postState()));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, "media");
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((m: FromWebview) => void this.onMessage(m), undefined, this.disposables);
    view.onDidDispose(() => {
      this.abort?.abort();
      this.view = undefined;
    });
  }

  /** Starts a new conversation. */
  clear(): void {
    this.abort?.abort();
    this.history = [];
    this.conversation = undefined;
    void this.view?.webview.postMessage({ type: "cleared" });
  }

  /** Opens the panel and puts text in the input box, e.g. a question about the selection. */
  async prefill(text: string): Promise<void> {
    await vscode.commands.executeCommand(`${CHAT_VIEW_ID}.focus`);
    void this.view?.webview.postMessage({ type: "prefill", text });
  }

  private async onMessage(m: FromWebview): Promise<void> {
    switch (m.type) {
      case "ready":
        await this.postState();
        await this.refreshModels();
        return;
      case "send":
        return this.send(m.text, m.includeSelection);
      case "stop":
        this.abort?.abort();
        return;
      case "clear":
        return this.clear();
      case "setModel":
        await vscode.workspace.getConfiguration(SECTION).update("chat.model", m.model, vscode.ConfigurationTarget.Global);
        return;
      case "setThink":
        await vscode.workspace.getConfiguration(SECTION).update("chat.think", m.think, vscode.ConfigurationTarget.Global);
        return;
      case "refreshModels":
        return this.refreshModels();
      case "insert":
        return this.insert(m.code);
      case "openSettings":
        void vscode.commands.executeCommand("workbench.action.openSettings", SECTION);
        return;
    }
  }

  private async send(text: string, includeSelection: boolean): Promise<void> {
    if (this.abort || !text.trim()) return;
    const s = this.session.settings;
    const ac = new AbortController();
    this.abort = ac;
    const post = (msg: unknown) => void this.view?.webview.postMessage(msg);
    const started = performance.now();
    let firstTokenMs: number | undefined;
    const mark = () => (firstTokenMs ??= performance.now() - started);
    const historyLength = this.history.length;
    let reply = "";

    try {
      // The system prompt is built once per conversation and then kept, so Ollama can reuse its prompt cache.
      if (!this.conversation) this.conversation = await this.startConversation(s.chatAgent);
      const { tools } = this.conversation;
      const selection = includeSelection ? currentSelection() : undefined;
      const editor = tools ? activeFile(tools) : undefined;
      let content = text;
      if (selection) content += `\n\nSelected code from ${selection.file}, ${selection.lines}:\n\`\`\`${selection.language}\n${selection.code}\n\`\`\``;
      if (editor) content += `\n\n(Open in the editor: ${editor})`;
      post({
        type: "user",
        text,
        context: selection ? `${selection.file}, ${selection.lines}` : undefined,
      });
      this.history.push({ role: "user", content });
      post({ type: "start", model: s.chatModel, workspace: this.conversation.label });

      const messages: ChatMessage[] = [{ role: "system", content: this.conversation.system }, ...this.history];
      const result = await runAgent({
        provider: await this.session.getProvider(),
        request: { model: s.chatModel, contextTokens: s.chatContextTokens, think: s.chatThink, keepAlive: s.chatKeepAlive },
        messages,
        tools,
        maxSteps: s.chatMaxSteps,
        signal: ac.signal,
        events: {
          onStep: (step) => post({ type: "step", step }),
          onThinking: (delta) => {
            mark();
            post({ type: "thinking", delta });
          },
          onText: (delta) => {
            mark();
            reply += delta;
            post({ type: "delta", delta });
          },
          onToolCall: (call) => {
            mark();
            post({ type: "tool", id: call.id, name: call.name, label: toolLabel(call.name, call.arguments) });
          },
          onToolResult: (call, out) =>
            post({ type: "toolResult", id: call.id, ok: out.ok, summary: out.summary, output: out.text.slice(0, 6000) }),
          onToolsUnsupported: (message) => {
            this.conversation = { ...this.conversation!, tools: undefined };
            post({ type: "notice", text: `${message} Answering without workspace access.` });
          },
        },
      });
      // Keep what the loop added (tool calls and results) so follow-up questions can build on it.
      this.history = messages.slice(1);
      log.info(
        `Agent ${s.chatModel}: ${result.steps} step(s), ${result.toolCalls} tool call(s), ${result.usage.outputTokens} tokens out, context ${result.usage.promptTokens ?? "?"} tokens, ${Math.round(performance.now() - started)} ms`,
      );
      const stats: TurnStats = {
        firstTokenMs,
        totalMs: performance.now() - started,
        usage: {
          promptTokens: result.usage.promptTokens,
          outputTokens: result.usage.outputTokens,
          tokensPerSecond: result.usage.tokensPerSecond,
          loadMs: result.usage.loadMs,
        },
        steps: result.steps,
        toolCalls: result.toolCalls,
      };
      post({ type: "done", stats });
    } catch (err) {
      const aborted = (err instanceof ProviderError && err.code === "aborted") || ac.signal.aborted;
      // Keep the question and a stub reply so the conversation still makes sense; drop both if nothing came back.
      if (reply || aborted) {
        this.history = this.history.slice(0, historyLength + 1);
        this.history.push({ role: "assistant", content: reply || "(stopped)" });
      } else this.history = this.history.slice(0, historyLength);
      if (!aborted) log.error(`Chat failed: ${describe(err)}`);
      post(
        aborted
          ? { type: "done", stats: { firstTokenMs, totalMs: performance.now() - started }, stopped: true }
          : { type: "error", message: describe(err) },
      );
    } finally {
      this.abort = undefined;
    }
  }

  /** Picks the workspace folder, reads its instructions and git state, and builds the system prompt. */
  private async startConversation(agent: boolean): Promise<Conversation> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const editorUri = vscode.window.activeTextEditor?.document.uri;
    const folder = (editorUri && vscode.workspace.getWorkspaceFolder(editorUri)) ?? folders[0];
    if (!folder || folder.uri.scheme !== "file") {
      return { system: PLAIN_SYSTEM_PROMPT, tools: undefined, label: agent ? "no folder open" : "" };
    }
    const tools = new WorkspaceTools({
      root: folder.uri.fsPath,
      gitPath: gitExecutable(),
      maxResultChars: Math.min(24_000, Math.round(this.session.settings.chatContextTokens * 0.6)),
    });
    if (!agent) return { system: PLAIN_SYSTEM_PROMPT, tools: undefined, label: "" };
    const files = await tools.files().catch(() => [] as string[]);
    const [git, standards] = await Promise.all([tools.gitInfo().catch(() => undefined), loadStandards(tools.root, files)]);
    const system = systemPrompt({
      workspaceName: folder.name,
      root: tools.root,
      otherFolders: folders.filter((f) => f !== folder).map((f) => f.name),
      git,
      topLevel: topLevel(files),
      fileCount: files.length,
      standards,
      toolsEnabled: true,
      date: new Date().toISOString().slice(0, 10),
    });
    log.info(
      `Agent workspace ${folder.name}: ${files.length} files, ${git?.branch ?? "no git"}, instructions: ${standards.instructions.map((f) => f.path).join(", ") || "none"}; system prompt ${system.length} chars`,
    );
    const label = `${folder.name}${git?.branch ? ` · ${git.branch}` : ""}${standards.instructions.length ? ` · ${standards.instructions.map((f) => f.path).join(", ")}` : ""}`;
    return { system, tools, label };
  }

  private async refreshModels(): Promise<void> {
    try {
      const provider = await this.session.getProvider();
      this.models = await provider.listModels({ timeoutMs: 5_000 });
    } catch (err) {
      this.models = [];
      log.warn(`Could not list models: ${describe(err)}`);
    }
    await this.postState();
  }

  private async postState(): Promise<void> {
    if (!this.view) return;
    const s = this.session.settings;
    const available = this.models.length === 0 || hasModel(this.models, s.chatModel);
    await this.view.webview.postMessage({
      type: "state",
      model: s.chatModel,
      fromProfile: s.chatModelFromProfile,
      models: this.models,
      available,
      think: s.chatThink,
      contextTokens: s.chatContextTokens,
      endpoint: `${s.provider} at ${s.endpoint}`,
      agent: s.chatAgent,
    });
  }

  private async insert(code: string): Promise<void> {
    const editor = vscode.window.activeTextEditor ?? vscode.window.visibleTextEditors[0];
    if (!editor) return void vscode.window.showInformationMessage("Open a file to insert the code into.");
    await editor.edit((e) => {
      if (editor.selection.isEmpty) e.insert(editor.selection.active, code);
      else e.replace(editor.selection, code);
    });
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, "chat.css"));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, "chat.js"));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Chat</title>
</head>
<body>
<header id="bar">
  <select id="model" title="Chat model"></select>
  <label class="toggle" title="Let thinking models reason before answering"><input type="checkbox" id="think"> Think</label>
  <button id="new" class="icon" title="New chat">New</button>
</header>
<div id="meta"></div>
<main id="log" aria-live="polite">
  <div id="empty">Ask about this workspace: review the branch, explain a file, find where something happens. The model reads the code itself. Shift+Enter for a new line.</div>
</main>
<footer>
  <textarea id="input" rows="3" placeholder="Ask about the code, or review this branch…"></textarea>
  <div class="row">
    <label class="toggle" title="Send the editor's selected code with your message"><input type="checkbox" id="sel" checked> Include selection</label>
    <span class="spacer"></span>
    <button id="send">Send</button>
  </div>
</footer>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.abort?.abort();
    for (const d of this.disposables) d.dispose();
  }
}

function currentSelection(): { code: string; file: string; language: string; lines: string } | undefined {
  const editor = vscode.window.activeTextEditor ?? vscode.window.visibleTextEditors[0];
  if (!editor || editor.selection.isEmpty) return undefined;
  const { start, end } = editor.selection;
  return {
    code: editor.document.getText(editor.selection),
    file: vscode.workspace.asRelativePath(editor.document.uri),
    language: editor.document.languageId,
    lines: start.line === end.line ? `line ${start.line + 1}` : `lines ${start.line + 1}-${end.line + 1}`,
  };
}

/** The active editor's file relative to the agent's workspace, with the cursor line. */
function activeFile(tools: WorkspaceTools): string | undefined {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== "file") return undefined;
  const rel = tools.rel(editor.document.uri.fsPath);
  if (rel.startsWith("..")) return undefined;
  return `${rel}, line ${editor.selection.active.line + 1}`;
}

/** The git executable VS Code's git extension uses, which honours the user's git.path setting. */
function gitExecutable(): string | undefined {
  try {
    const ext = vscode.extensions.getExtension<{ getAPI(v: 1): { git: { path: string } } }>("vscode.git");
    return ext?.isActive ? ext.exports.getAPI(1).git.path : undefined;
  } catch {
    return undefined;
  }
}

/** One line for the chat panel describing a tool call. */
export function toolLabel(name: string, args: Record<string, unknown> | undefined): string {
  const a = args ?? {};
  const s = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : typeof a[k] === "number" ? String(a[k]) : "");
  switch (name) {
    case "read_file": {
      const range = s("start_line") || s("end_line") ? ` (lines ${s("start_line") || "1"}-${s("end_line") || "end"})` : "";
      return `Read ${s("path")}${range}`;
    }
    case "list_files":
      return `List ${s("pattern") ? `${s("pattern")} in ` : ""}${s("path") || "workspace"}`;
    case "search":
      return `Search /${s("pattern")}/${s("path") ? ` in ${s("path")}` : ""}${s("glob") ? ` (${s("glob")})` : ""}`;
    case "git_status":
      return "Git status";
    case "git_diff":
      return `Git diff${a.uncommitted_only ? " (uncommitted)" : s("base") ? ` vs ${s("base")}` : " vs base"}${s("path") ? ` ${s("path")}` : ""}${a.stat_only ? " (summary)" : ""}`;
    case "git_log":
      return `Git log${s("range") ? ` ${s("range")}` : ""}${s("path") ? ` ${s("path")}` : ""}`;
    case "git_show":
      return `Git show ${s("commit")}${s("path") ? ` ${s("path")}` : ""}`;
    default:
      return name;
  }
}
