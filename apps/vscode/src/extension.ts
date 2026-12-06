import { getModel, pickProfile } from "@nct/manifest";
import { hasModel, ProviderError } from "@nct/providers";
import * as vscode from "vscode";
import { apiKeySecretName } from "./config.js";
import { detectHardware } from "./hardware.js";
import { initLogger, log } from "./logger.js";
import { describe, Session } from "./session.js";

/** Returned from activate() so integration tests (and later, other extensions) can drive the extension. */
export interface NewCodingToolApi {
  /** Sends one user message to the chat model and resolves with the full reply. */
  ask(prompt: string): Promise<string>;
  /** Runs a health check and lists models. */
  checkConnection(): Promise<{ ok: boolean; models: string[]; detail?: string }>;
}

const SYSTEM_PROMPT =
  "You are a concise coding assistant inside VS Code. Answer clearly. Use fenced code blocks for code.";

export function activate(context: vscode.ExtensionContext): NewCodingToolApi {
  context.subscriptions.push(initLogger());
  const session = new Session(context.secrets);
  context.subscriptions.push(session);

  const hw = detectHardware();
  const profile = pickProfile(hw);
  log.info(
    `Activated. Memory ${hw.memoryGb} GB${hw.appleSilicon ? ", Apple Silicon" : ""}; suggested profile: ${profile?.label ?? "hosted endpoint"}`,
  );
  if (profile) {
    const chat = getModel(profile.surfaces.chat.model);
    log.info(`Profile default chat model: ${chat?.displayName ?? profile.surfaces.chat.model}`);
  }

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.command = "newcodingtool.checkConnection";
  const renderStatus = (state: "idle" | "busy" | "error" = "idle", detail?: string) => {
    const s = session.settings;
    const icon = state === "busy" ? "$(loading~spin)" : state === "error" ? "$(warning)" : "$(sparkle)";
    status.text = `${icon} ${s.chatModel}`;
    status.tooltip = `NewCodingTool: ${s.provider} at ${s.endpoint}${detail ? `\n${detail}` : ""}\nClick to check the connection.`;
    status.show();
  };
  renderStatus();
  context.subscriptions.push(status, session.onDidChange(() => renderStatus()));

  const chatOutput = vscode.window.createOutputChannel("NewCodingTool Chat", "markdown");
  context.subscriptions.push(chatOutput);

  const api: NewCodingToolApi = {
    ask: (prompt) =>
      session.chat([
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ]),
    async checkConnection() {
      const provider = await session.getProvider();
      const health = await provider.health();
      if (!health.ok) return { ok: false, models: [], detail: health.detail };
      const models = await provider.listModels().catch(() => []);
      return { ok: true, models, detail: health.version ? `version ${health.version}` : health.detail };
    },
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("newcodingtool.ask", async () => {
      const editor = vscode.window.activeTextEditor;
      const selection = editor && !editor.selection.isEmpty ? editor.document.getText(editor.selection) : undefined;
      const question = await vscode.window.showInputBox({
        title: "Ask the model",
        prompt: selection ? "Your question is sent with the selected code." : undefined,
        placeHolder: "How do I…",
        ignoreFocusOut: true,
      });
      if (!question) return;
      const content = selection
        ? `${question}\n\nSelected code from ${vscode.workspace.asRelativePath(editor!.document.uri)}:\n\`\`\`${editor!.document.languageId}\n${selection}\n\`\`\``
        : question;

      chatOutput.show(true);
      chatOutput.appendLine(`\n## You\n\n${question}\n\n## ${session.settings.chatModel}\n`);
      renderStatus("busy");
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Waiting for the model…", cancellable: true },
        async (_progress, token) => {
          const ac = new AbortController();
          token.onCancellationRequested(() => ac.abort());
          try {
            await session.chat(
              [
                { role: "system", content: SYSTEM_PROMPT },
                { role: "user", content },
              ],
              (d) => chatOutput.append(d),
              ac.signal,
            );
            chatOutput.appendLine("");
            renderStatus();
          } catch (err) {
            if (err instanceof ProviderError && err.code === "aborted") {
              chatOutput.appendLine("\n_(cancelled)_");
              renderStatus();
              return;
            }
            renderStatus("error", describe(err));
            void showError(err);
          }
        },
      );
    }),

    vscode.commands.registerCommand("newcodingtool.testAutocomplete", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return void vscode.window.showInformationMessage("Open a file and place the cursor first.");
      const doc = editor.document;
      const offset = doc.offsetAt(editor.selection.active);
      const text = doc.getText();
      // Phase 0 smoke test only: raw prefix and suffix, capped. Phase 1 adds real context and FIM templates.
      const prefix = text.slice(Math.max(0, offset - 4000), offset);
      const suffix = text.slice(offset, offset + 1000);
      const model = session.settings.autocompleteModel;
      try {
        const provider = await session.getProvider();
        const r = await provider.fim({ model, prefix, suffix, maxTokens: 64, temperature: 0.1, stop: ["\n\n"] });
        log.info(`FIM ${model}: ${Math.round(r.latencyMs)} ms, ${r.text.length} chars`);
        const pick = await vscode.window.showInformationMessage(
          `${model} answered in ${Math.round(r.latencyMs)} ms: ${r.text.trim().slice(0, 120) || "(empty)"}`,
          "Insert",
        );
        if (pick === "Insert") await editor.edit((e) => e.insert(editor.selection.active, r.text));
      } catch (err) {
        void showError(err);
      }
    }),

    vscode.commands.registerCommand("newcodingtool.checkConnection", async () => {
      const s = session.settings;
      const result = await api.checkConnection();
      if (!result.ok) {
        renderStatus("error", result.detail);
        return void showError(new Error(result.detail ?? `Can't reach ${s.endpoint}`));
      }
      renderStatus();
      const missing = [s.chatModel, s.autocompleteModel].filter((m) => m && !hasModel(result.models, m));
      const base = `Connected to ${s.provider} at ${s.endpoint} (${result.detail ?? "ok"}). ${result.models.length} model(s).`;
      if (missing.length && s.provider === "ollama") {
        void vscode.window.showWarningMessage(`${base} Not pulled yet: ${missing.join(", ")}. Run ollama pull <model>.`);
      } else {
        void vscode.window.showInformationMessage(base);
      }
      log.info(`${base} Models: ${result.models.join(", ") || "none"}`);
    }),

    vscode.commands.registerCommand("newcodingtool.setApiKey", async () => {
      const endpoint = session.settings.endpoint;
      const key = await vscode.window.showInputBox({
        title: `API key for ${endpoint}`,
        prompt: "Stored in VS Code's secret storage. Leave empty to remove it.",
        password: true,
        ignoreFocusOut: true,
      });
      if (key === undefined) return;
      if (key === "") await context.secrets.delete(apiKeySecretName(endpoint));
      else await context.secrets.store(apiKeySecretName(endpoint), key);
      void vscode.window.showInformationMessage(key ? "API key saved." : "API key removed.");
    }),

    vscode.commands.registerCommand("newcodingtool.showLogs", () => log.show()),
  );

  return api;
}

async function showError(err: unknown) {
  const pick = await vscode.window.showErrorMessage(`NewCodingTool: ${describe(err)}`, "Open Settings", "Show Logs");
  if (pick === "Open Settings") void vscode.commands.executeCommand("workbench.action.openSettings", "newcodingtool");
  if (pick === "Show Logs") log.show();
}

export function deactivate() {}
