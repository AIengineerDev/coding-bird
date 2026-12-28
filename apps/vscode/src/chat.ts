import { hasModel, ProviderError, type ChatMessage, type ChatUsage } from "@nct/providers";
import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import { basename, resolve } from "node:path";
import { ANSWER_BY, runAgent, summarizeStopped, systemPrompt, topLevel, type ToolRunner } from "./agent/agent.js";
import { approvalKind, editPreview, isRiskyInChat, needsApproval, type ApprovalKind, type Permissions } from "./agent/approval.js";
import { loadStandards } from "./agent/standards.js";
import { classifyIntent, intentAllowsTool, intentNote, type Intent } from "./agent/intent.js";
import { editList, pickAgentRoot, WorkspaceTools, type FileAccess, type ToolOutput } from "./agent/workspace.js";
import { superCoding, agentThinking, MODEL_SETUP_MESSAGE, SECTION } from "./config.js";
import { log } from "./logger.js";
import { describe, type Session } from "./session.js";

export const CHAT_VIEW_ID = "codingbird.chat";

interface SavedChat {
  id: string;
  updated: number;
  turns: { question: string; answer: string; model: string }[];
}

const PLAIN_SYSTEM_PROMPT =
  "You are a coding assistant inside VS Code. Answer clearly and concisely. Use fenced code blocks with a language tag for code.";

interface Conversation {
  system: string;
  /** Undefined when the agent is off, no folder is open, or the model can't call tools. */
  tools: WorkspaceTools | undefined;
  /** Shown in the panel, e.g. "onpace · feature/x · CLAUDE.md". */
  label: string;
  /** The tools include edit_file, write_file and run_command. */
  writable: boolean;
}

type Decision = "allow" | "always" | "deny";

/** Messages the webview sends to the extension. */
type FromWebview =
  | { type: "ready" }
  | { type: "send"; text: string; includeSelection: boolean }
  | { type: "stop" }
  | { type: "clear" }
  | { type: "history"; id?: string }
  | { type: "setModel"; model: string }
  | { type: "setThink"; think: boolean }
  | { type: "setPermissions"; permissions: Permissions }
  | { type: "approve"; id: string; decision: Decision }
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
  private saved: SavedChat[] = [];
  private active?: SavedChat;
  private history: ChatMessage[] = [];
  private conversation: Conversation | undefined;
  /** Kinds of change the user allowed for the rest of this conversation. */
  private allowed = new Set<ApprovalKind>();
  /** Tool calls waiting for the user's OK, by call id. */
  private readonly pending = new Map<string, (d: Decision) => void>();
  private abort: AbortController | undefined;
  /** Set while a stopped run writes its short summary; a second Stop ends that too. */
  private summaryAbort: AbortController | undefined;
  private modelsLoaded = false;
  private models: string[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly session: Session,
    private readonly storage?: vscode.Memento,
  ) {
    this.saved = storage?.get<SavedChat[]>("savedChats.v1", []) ?? [];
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

  private save(chat: SavedChat): void {
    chat.updated = Date.now();
    this.active = chat;
    this.saved = [chat, ...this.saved.filter(item => item.id !== chat.id)].slice(0, 50);
    void this.storage?.update("savedChats.v1", this.saved).then(undefined, () => {
      void vscode.window.showWarningMessage("Coding Bird could not save chat history.");
    });
  }

  private showRecent(): void {
    if (this.active) return;
    const chats = this.saved.slice(0, 5).map(chat => ({
      id: chat.id, title: chat.turns[0]!.question.slice(0, 100), updated: chat.updated,
    }));
    void this.view?.webview.postMessage({ type: "recent", chats });
  }

  async chooseChat(id?: string): Promise<void> {
    if (this.abort) return void vscode.window.showInformationMessage("Stop the current response before switching chats.");
    if (!this.saved.length) return void vscode.window.showInformationMessage("No saved chats in this workspace yet.");
    const pick = id ? this.saved.map(chat => ({ chat })).find(item => item.chat.id === id) : await vscode.window.showQuickPick(this.saved.map(chat => ({
      label: chat.turns[0]!.question.replace(/\s+/g, " ").slice(0, 100),
      description: new Date(chat.updated).toLocaleString(),
      detail: chat.turns.length + " messages from you · " + chat.turns[0]!.model,
      chat,
    })), { title: "Coding Bird · Chat history", placeHolder: "Search by first message" });
    if (!pick || this.abort || !this.saved.includes(pick.chat)) return;
    this.allowed.clear();
    this.conversation = undefined;
    this.history = [];
    this.active = pick.chat;
    for (const turn of pick.chat.turns) {
      this.history.push({ role: "user", content: turn.question }, { role: "assistant", content: turn.answer });
    }
    this.restore();
  }

  private restore(): void {
    if (this.active) void this.view?.webview.postMessage({ type: "restore", turns: this.active.turns });
  }

  /** Starts a new conversation. */
  clear(): void {
    if (this.abort) return void vscode.window.showInformationMessage("Stop the current response before starting a new chat.");
    this.active = undefined;
    this.history = [];
    this.conversation = undefined;
    this.allowed = new Set();
    void this.view?.webview.postMessage({ type: "cleared" });
    this.showRecent();
  }

  /** Opens the panel and puts text in the input box, e.g. a question about the selection. */
  async prefill(text: string): Promise<void> {
    await vscode.commands.executeCommand(`${CHAT_VIEW_ID}.focus`);
    void this.view?.webview.postMessage({ type: "prefill", text });
  }

  private async onMessage(m: FromWebview): Promise<void> {
    switch (m.type) {
      case "history":
        return this.chooseChat(m.id);
      case "ready":
        this.showRecent();
        this.restore();
        await this.postState();
        await this.refreshModels();
        return;
      case "send":
        return this.send(m.text, m.includeSelection);
      case "stop":
        if (this.summaryAbort) this.summaryAbort.abort();
        else this.abort?.abort();
        return;
      case "clear":
        return this.clear();
      case "setModel":
        await vscode.workspace.getConfiguration(SECTION).update("chat.model", m.model, vscode.ConfigurationTarget.Global);
        return;
      case "setThink":
        await vscode.workspace.getConfiguration(SECTION).update("chat.think", m.think, vscode.ConfigurationTarget.Global);
        return;
      case "setPermissions":
        await vscode.workspace
          .getConfiguration(SECTION)
          .update("chat.permissions", m.permissions, vscode.ConfigurationTarget.Global);
        return;
      case "approve": {
        const resolve = this.pending.get(m.id);
        this.pending.delete(m.id);
        resolve?.(m.decision);
        return;
      }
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
    if (!s.chatModel) {
      void this.view?.webview.postMessage({ type: "error", message: MODEL_SETUP_MESSAGE });
      return;
    }
    const ac = new AbortController();
    this.abort = ac;
    let expired = false;
    const deadline = setTimeout(() => {
      expired = true;
      ac.abort();
    }, s.chatMaxMinutes * 60_000);
    // VS Code's own thin progress bar along the top of the view, alongside the spinner in the panel.
    let endProgress!: () => void;
    const finished = new Promise<void>((done) => (endProgress = done));
    void vscode.window.withProgress({ location: { viewId: CHAT_VIEW_ID } }, () => finished);
    const post = (msg: unknown) => void this.view?.webview.postMessage(msg);
    const started = performance.now();
    let firstTokenMs: number | undefined;
    const mark = () => (firstTokenMs ??= performance.now() - started);
    const historyLength = this.history.length;
    let reply = "";
    let savedTurn: SavedChat["turns"][number] | undefined;
    let messages: ChatMessage[] | undefined;
    let tools: WorkspaceTools | undefined;
    let request: Parameters<typeof runAgent>[0]["request"] | undefined;

    try {
      // The system prompt is built once per conversation and then kept, so Ollama can reuse its prompt cache.
      const writable = s.chatPermissions !== "readOnly";
      // A switch to or from read-only changes the tools and the instructions, so rebuild them; the history stays.
      if (!this.conversation || (this.conversation.tools && this.conversation.writable !== writable)) {
        this.conversation = await this.startConversation(s.chatAgent, writable);
      }
      const conv = this.conversation;
      tools = conv.tools;
      const intent: Intent = tools ? classifyIntent(text) : "change";
      const previews = new Map<string, string>();
      const runner: ToolRunner | undefined = tools && {
        specs: tools.specs.filter((spec) => intentAllowsTool(intent, spec.name)),
        run: (name, args, signal, id) => this.runTool(conv.tools!, name, args, signal, id ?? name, previews, intent),
      };
      const selection = includeSelection ? currentSelection() : undefined;
      const editor = tools ? activeFile(tools) : undefined;
      let content = text;
      if (selection) content += `\n\nSelected code from ${selection.file}, ${selection.lines}:\n\`\`\`${selection.language}\n${selection.code}\n\`\`\``;
      if (editor) content += `\n\n(Open in the editor: ${editor})`;
      const note = tools ? intentNote(intent, ANSWER_BY) : undefined;
      if (note) content += `\n\n${note}`;
      post({
        type: "user",
        text,
        context: selection ? `${selection.file}, ${selection.lines}` : undefined,
      });
      this.history.push({ role: "user", content });
      savedTurn = { question: text, answer: "(interrupted)", model: s.chatModel };
      const chat = this.active ?? { id: randomUUID(), updated: 0, turns: [] };
      this.save({ ...chat, turns: [...chat.turns, savedTurn] });
      post({ type: "start", model: s.chatModel, workspace: this.conversation.label });

      const tuned = superCoding(s) && intent === "change";
      const guidance = tuned
        ? "\nDerive behavior from the specification. Check units, rounding, zero and boundary inputs. Avoid invented constants. Copy the smallest unique source fragment verbatim for edits, preserving whitespace."
        : "";
      messages = [{ role: "system", content: this.conversation.system + guidance }, ...this.history];
      const thinking = agentThinking(s);
      request = { ...(tuned ? { temperature: 0 } : {}), model: s.chatModel, contextTokens: s.chatContextTokens, think: thinking.think, keepAlive: s.chatKeepAlive };
      log.info(`Agent message read as ${intent}.`);
      const result = await runAgent({
        provider: await this.session.getProvider(),
        request,
        messages,
        tools: runner,
        maxSteps: s.chatMaxSteps,
        answerBy: intent === "change" ? undefined : ANSWER_BY,
        thinking: thinking.mode,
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
          onToolResult: (call, out) => {
            const preview = previews.get(call.id);
            const output = preview && out.ok ? `${preview}\n\n${out.text}` : out.text;
            post({ type: "toolResult", id: call.id, ok: out.ok, summary: out.summary, output: output.slice(0, 8000) });
          },
          onToolsUnsupported: (message) => {
            this.conversation = { ...this.conversation!, tools: undefined };
            post({ type: "notice", text: `${message} Answering without workspace access.` });
          },
        },
      });
      // Keep what the loop added (tool calls and results) so follow-up questions can build on it.
      this.history = messages.slice(1);
      log.info(
        `Agent ${s.chatModel}: ${result.steps} step(s), ${result.toolCalls} tool call(s), ${result.usage.outputTokens} tokens out, thinking on ${result.usage.thinkingSteps} step(s) (${result.usage.thinkingChars} chars), prefill ${Math.round(result.usage.prefillMs)} ms, decode ${Math.round(result.usage.decodeMs)} ms, context ${result.usage.promptTokens ?? "?"} tokens, ${result.usage.promptTokensTotal} prompt tokens over all steps, ${result.usage.dedupedResults} repeated result(s) skipped, ${Math.round(performance.now() - started)} ms`,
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
      if (result.hitStepLimit) {
        post({
          type: "stepLimit",
          text: `Stopped after ${s.chatMaxSteps} tool steps, the limit for one message. The work may be unfinished.`,
        });
      }
    } catch (err) {
      if (expired) err = new Error("Stopped at the " + s.chatMaxMinutes + " minute limit. Work may be incomplete. Adjust codingbird.chat.maxMinutes or resume with a smaller task.");
      const aborted = !expired && ((err instanceof ProviderError && err.code === "aborted") || ac.signal.aborted);
      const summary = aborted && messages && request && tools ? await this.summarizeAfterStop(messages, request, tools, post) : undefined;
      if (summary) reply += "\n\n" + summary;

      if (summary !== undefined && messages) {
        // Keep what the run found (tool results and the summary), so a follow-up builds on it instead of starting over.
        this.history = messages.slice(1);
      } else if (reply || aborted) {
        // Keep the question and a stub reply so the conversation still makes sense; drop both if nothing came back.
        this.history = this.history.slice(0, historyLength + 1);
        this.history.push({ role: "assistant", content: reply || "(stopped)" });
      } else this.history = this.history.slice(0, historyLength);
      if (!reply) reply = aborted ? "(stopped)" : "(response failed)";
      if (!aborted) log.error(`Chat failed: ${describe(err)}`);
      post(
        aborted
          ? { type: "done", stats: { firstTokenMs, totalMs: performance.now() - started }, stopped: true }
          : { type: "error", message: describe(err) },
      );
    } finally {
      clearTimeout(deadline);
      if (expired) reply += "\n(stopped at time limit)";
      if (savedTurn && this.active) {
        savedTurn.answer = reply || "(empty reply)";
        this.save(this.active);
      }
      endProgress();
      this.abort = undefined;
      for (const resolve of this.pending.values()) resolve("deny");
      this.pending.clear();
    }
  }

  /**
   * After Stop: if the run got far enough to have found something, ask the model for a short summary of it without
   * tools, shown in the same reply. Returns the summary, or undefined when there was nothing to summarize or it
   * failed or was stopped too.
   */
  private async summarizeAfterStop(
    messages: ChatMessage[],
    request: Parameters<typeof runAgent>[0]["request"],
    tools: WorkspaceTools,
    post: (msg: unknown) => void,
  ): Promise<string | undefined> {
    const found = messages.filter((m) => m.role === "tool").length - this.history.filter((m) => m.role === "tool").length;
    const changedFiles = [...tools.edited.keys(), ...[...tools.created].filter((f) => !tools.edited.has(f))];
    if (found < 2 && changedFiles.length === 0) return undefined;
    const ac = new AbortController();
    this.summaryAbort = ac;
    post({ type: "step" });
    post({ type: "phase", phase: "write", text: "Stopped. Summarizing what was found" });
    try {
      let started = false;
      const text = await summarizeStopped({
        provider: await this.session.getProvider(),
        request,
        messages,
        changedFiles,
        signal: ac.signal,
        onText: (delta) => {
          if (!started) post({ type: "delta", delta: "**Stopped. What I found so far:**\n\n" });
          started = true;
          post({ type: "delta", delta });
        },
      });
      return text.trim() ? text : undefined;
    } catch (err) {
      if (!ac.signal.aborted) log.warn(`Summary after stop failed: ${describe(err)}`);
      return undefined;
    } finally {
      this.summaryAbort = undefined;
      if (changedFiles.length) post({ type: "notice", text: `Files changed before you stopped: ${changedFiles.join(", ")}. Check them with git diff.` });
    }
  }

  /** Runs one tool call, first asking the user when the permission mode says so. */
  private async runTool(
    tools: WorkspaceTools,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    id: string,
    previews: Map<string, string>,
    intent: Intent,
  ): Promise<ToolOutput> {
    const kind = approvalKind(name);
    if (!intentAllowsTool(intent, name)) {
      // A question or an analysis: the model proposes, the user decides. Not shown to the user as an approval.
      return {
        ok: false,
        text: intent === "plan" ? "Not applied: planning-only turns allow read tools, not edits or shell commands. Return a plan." : "Not applied: the user asked a question, not for a change. Answer it and show the change you propose as a diff; the user will ask you to apply it.",
        summary: "not applied: answer first",
      };
    }
    if (kind && tools.canWrite) {
      let preview: { title: string; body: string };
      try {
        preview = await this.preview(tools, name, args);
      } catch {
        // The edit can't apply (text not found, bad path): tell the model without bothering the user.
        return tools.run(name, args, signal);
      }
      if (kind === "edit") previews.set(id, preview.body);
      if (needsApproval(name, args, this.session.settings.chatPermissions, this.allowed, tools.created)) {
        const risky = kind === "command" && isRiskyInChat(String(args.command ?? ""), tools.created);
        const decision = await this.askApproval(id, kind, preview, risky, signal);
        if (decision === "deny") {
          return {
            ok: false,
            text: "The user declined this. Don't retry it: adjust your approach, or ask the user what they want.",
            summary: "declined",
          };
        }
        if (decision === "always" && !risky) this.allowed.add(kind);
      }
    }
    return tools.run(name, args, signal);
  }

  private async preview(tools: WorkspaceTools, name: string, args: Record<string, unknown>): Promise<{ title: string; body: string }> {
    const text = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : "");
    if (name === "edit_file") {
      const edits = editList(args);
      const plan = await tools.planEdits(text("path"), edits);
      const body = edits.map((e) => editPreview(e.oldText, e.newText)).join("\n…\n");
      return { title: `Edit ${plan.rel}${edits.length > 1 ? ` (${edits.length} places)` : ""}`, body };
    }
    if (name === "write_file") {
      const plan = await tools.planWrite(text("path"));
      const content = text("content");
      if (plan.before === undefined) {
        const lines = content.split("\n");
        const shown = lines.slice(0, 80).map((l) => `+ ${l}`).join("\n");
        return { title: `Create ${plan.rel}`, body: lines.length > 80 ? `${shown}\n… ${lines.length - 80} more lines` : shown };
      }
      return { title: `Replace ${plan.rel}`, body: editPreview(plan.before, content) };
    }
    if (name === "check_page") {
      const actions = Array.isArray(args.actions) && args.actions.length ? `\nthen ${JSON.stringify(args.actions)}` : "";
      return { title: "Load page in a headless browser", body: `${text("path")}${actions}` };
    }
    return { title: "Run command", body: `$ ${text("command")}` };
  }

  private askApproval(
    id: string,
    kind: ApprovalKind,
    preview: { title: string; body: string },
    risky: boolean,
    signal: AbortSignal | undefined,
  ): Promise<Decision> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve("deny");
      const done = (d: Decision) => {
        signal?.removeEventListener("abort", onAbort);
        void this.view?.webview.postMessage({ type: "approvalDone", id, decision: d });
        resolve(d);
      };
      const onAbort = () => {
        this.pending.delete(id);
        done("deny");
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, done);
      void this.view?.webview.postMessage({ type: "approval", id, kind, title: preview.title, body: preview.body, risky });
    });
  }

  /** Picks the workspace folder, reads its instructions and git state, and builds the system prompt. */
  private async startConversation(agent: boolean, writable: boolean): Promise<Conversation> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const editorUri = vscode.window.activeTextEditor?.document.uri;
    const folder = (editorUri && vscode.workspace.getWorkspaceFolder(editorUri)) ?? folders[0];
    if (!folder || folder.uri.scheme !== "file") {
      return { system: PLAIN_SYSTEM_PROMPT, tools: undefined, label: agent ? "no folder open" : "", writable: false };
    }
    const gitPath = gitExecutable();
    // A window opened on a parent folder: work in the repository inside it, as VS Code's Git view does.
    const picked = agent
      ? await pickAgentRoot(folder.uri.fsPath, { gitPath, prefer: [editorUri?.scheme === "file" ? editorUri.fsPath : undefined, selectedRepo()] })
      : { root: folder.uri.fsPath, otherRepos: [] };
    const tools = new WorkspaceTools({
      root: picked.root,
      gitPath,
      maxResultChars: Math.min(24_000, Math.round(this.session.settings.chatContextTokens * 0.6)),
      write: writable,
      files: editorFiles,
      browserPath: this.session.settings.chatBrowserPath,
    });
    if (!agent) return { system: PLAIN_SYSTEM_PROMPT, tools: undefined, label: "", writable: false };
    const files = await tools.files().catch(() => [] as string[]);
    const [git, standards] = await Promise.all([tools.gitInfo().catch(() => undefined), loadStandards(tools.root, files)]);
    const name = tools.root === resolve(folder.uri.fsPath) ? folder.name : `${folder.name}/${basename(tools.root)}`;
    const system = systemPrompt({
      workspaceName: name,
      root: tools.root,
      otherFolders: [...folders.filter((f) => f !== folder).map((f) => f.name), ...picked.otherRepos.map((r) => `${folder.name}/${r}`)],
      git,
      topLevel: topLevel(files),
      fileCount: files.length,
      standards,
      toolsEnabled: true,
      canWrite: writable,
      maxSteps: this.session.settings.chatMaxSteps,
      date: new Date().toISOString().slice(0, 10),
      platform: process.platform,
      shell: process.env.SHELL || "/bin/sh",
    });
    log.info(
      `Agent workspace ${name}${name !== folder.name ? ` (repository inside the open folder; others: ${picked.otherRepos.join(", ") || "none"})` : ""}: ${files.length} files, ${git?.branch ?? "no git"}, instructions: ${standards.instructions.map((f) => f.path).join(", ") || "none"}; system prompt ${system.length} chars`,
    );
    const label = `${name}${git?.branch ? ` · ${git.branch}` : ""}${standards.instructions.length ? ` · ${standards.instructions.map((f) => f.path).join(", ")}` : ""}`;
    return { system, tools, label, writable };
  }

  private async refreshModels(): Promise<void> {
    try {
      const provider = await this.session.getProvider();
      this.models = await provider.listModels({ timeoutMs: 5_000 });
      this.modelsLoaded = true;
    } catch (err) {
      this.modelsLoaded = false;
      this.models = [];
      log.warn(`Could not list models: ${describe(err)}`);
    }
    await this.postState();
  }

  private async postState(): Promise<void> {
    if (!this.view) return;
    const s = this.session.settings;
    const available = !!s.chatModel && (!this.modelsLoaded || hasModel(this.models, s.chatModel));
    await this.view.webview.postMessage({
      type: "state",
      model: s.chatModel,
      fromProfile: s.chatModelFromProfile,
      profileLabel: s.profileLabel,
      models: this.models,
      available,
      think: s.chatThink,
      contextTokens: s.chatContextTokens,
      endpoint: `${s.provider} at ${s.endpoint}`,
      agent: s.chatAgent,
      permissions: s.chatPermissions,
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
  <select id="perm" title="What the model may change, and what waits for your OK">
    <option value="readOnly">Read only</option>
    <option value="ask">Ask first</option>
    <option value="autoEdit">Auto-edit</option>
    <option value="auto" title="All edits and commands run without approval, including deletion and publishing">Auto</option>
  </select>
  <button id="history" class="icon" title="Open saved chats in this workspace">History</button>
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

/** The repository selected in VS Code's Git view, if its git extension is running. */
function selectedRepo(): string | undefined {
  try {
    const ext = vscode.extensions.getExtension<{
      getAPI(v: 1): { repositories: { rootUri: vscode.Uri; ui: { selected: boolean } }[] };
    }>("vscode.git");
    if (!ext?.isActive) return undefined;
    return ext.exports.getAPI(1).repositories.find((r) => r.ui.selected)?.rootUri.fsPath;
  } catch {
    return undefined;
  }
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

/**
 * File access through VS Code: reads see unsaved editor text, and writes go through WorkspaceEdit
 * (then save), so each model edit lands in the editor's undo stack.
 */
const editorFiles: FileAccess = {
  openText(abs) {
    return vscode.workspace.textDocuments.find((d) => d.uri.scheme === "file" && d.uri.fsPath === abs)?.getText();
  },
  async write(abs, text) {
    const uri = vscode.Uri.file(abs);
    const edit = new vscode.WorkspaceEdit();
    const exists = await vscode.workspace.fs.stat(uri).then(
      () => true,
      () => false,
    );
    if (exists) {
      const doc = await vscode.workspace.openTextDocument(uri);
      edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text);
    } else {
      edit.createFile(uri, { ignoreIfExists: true, contents: new TextEncoder().encode(text) });
    }
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error(`VS Code refused the edit to ${vscode.workspace.asRelativePath(uri)}.`);
    if (exists) {
      const doc = await vscode.workspace.openTextDocument(uri);
      if (doc.isDirty && !(await doc.save())) throw new Error(`Could not save ${vscode.workspace.asRelativePath(uri)}.`);
    }
  },
};
