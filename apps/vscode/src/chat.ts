import { hasModel, ProviderError, type ChatMessage, type ChatUsage } from "@nct/providers";
import * as vscode from "vscode";
import { SECTION } from "./config.js";
import { log } from "./logger.js";
import { describe, type Session } from "./session.js";

export const CHAT_VIEW_ID = "newcodingtool.chat";

const SYSTEM_PROMPT =
  "You are a coding assistant inside VS Code. Answer clearly and concisely. Use fenced code blocks with a language tag for code.";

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
}

/**
 * Chat panel in the activity bar: a multi-turn conversation with the configured chat model.
 * The conversation lives in the extension host; the webview only renders it.
 */
export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private history: ChatMessage[] = [];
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
    const selection = includeSelection ? currentSelection() : undefined;
    const content = selection
      ? `${text}\n\nSelected code from ${selection.file}:\n\`\`\`${selection.language}\n${selection.code}\n\`\`\``
      : text;
    const post = (msg: unknown) => void this.view?.webview.postMessage(msg);
    post({ type: "user", text, context: selection ? `${selection.file}, ${selection.lines}` : undefined });

    this.history.push({ role: "user", content });
    const messages: ChatMessage[] = [{ role: "system", content: SYSTEM_PROMPT }, ...this.history];
    const model = this.session.settings.chatModel;
    post({ type: "start", model });

    const ac = new AbortController();
    this.abort = ac;
    const started = performance.now();
    let firstTokenMs: number | undefined;
    let usage: ChatUsage | undefined;
    let reply = "";
    try {
      reply = await this.session.chat(
        messages,
        (delta) => {
          firstTokenMs ??= performance.now() - started;
          post({ type: "delta", delta });
        },
        ac.signal,
        {
          onThinking: (delta) => {
            firstTokenMs ??= performance.now() - started;
            post({ type: "thinking", delta });
          },
          onUsage: (u) => (usage = u),
        },
      );
      this.history.push({ role: "assistant", content: reply });
      const stats: TurnStats = { firstTokenMs, totalMs: performance.now() - started, usage };
      post({ type: "done", stats });
    } catch (err) {
      const aborted = err instanceof ProviderError && err.code === "aborted";
      // Keep a partial reply so the conversation still makes sense; drop the question if nothing came back.
      if (reply || aborted) this.history.push({ role: "assistant", content: reply || "(stopped)" });
      else this.history.pop();
      post(aborted ? { type: "done", stats: { firstTokenMs, totalMs: performance.now() - started }, stopped: true } : { type: "error", message: describe(err) });
    } finally {
      this.abort = undefined;
    }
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
  <div id="empty">Ask anything. Shift+Enter for a new line.</div>
</main>
<footer>
  <textarea id="input" rows="3" placeholder="Ask the model…"></textarea>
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
