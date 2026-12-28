import { getModel, pickProfile } from "@nct/manifest";
import { hasModel } from "@nct/providers";
import * as vscode from "vscode";
import { CHAT_VIEW_ID, ChatViewProvider } from "./chat.js";
import { apiKeySecretName, defaultChatModel, SECTION } from "./config.js";
import { detectHardware } from "./hardware.js";
import { initLogger, log } from "./logger.js";
import { LEGACY_SECTION, migrateLegacySettings, type Scope, type ScopedConfig } from "./migrate.js";
import { describe, Session } from "./session.js";

/** Returned from activate() so integration tests (and later, other extensions) can drive the extension. */
export interface CodingBirdApi {
  /** Sends one user message to the chat model and resolves with the full reply. */
  ask(prompt: string): Promise<string>;
  /** Runs a health check and lists models. */
  checkConnection(): Promise<{ ok: boolean; models: string[]; detail?: string }>;
}

const SYSTEM_PROMPT =
  "You are a concise coding assistant inside VS Code. Answer clearly. Use fenced code blocks for code.";

export function activate(context: vscode.ExtensionContext): CodingBirdApi {
  context.subscriptions.push(initLogger());

  void migrateSettings();

  const hw = detectHardware();
  const profile = pickProfile(hw);
  const profileChat = profile ? getModel(profile.surfaces.chat.model) : undefined;
  log.info(
    `Activated. Memory ${hw.memoryGb} GB${hw.appleSilicon ? ", Apple Silicon" : ""}; suggested profile: ${profile?.label ?? "hosted endpoint"}`,
  );
  if (profile) log.info(`Profile default chat model: ${profileChat?.displayName ?? profile.surfaces.chat.model}`);

  // The profile's model is the default only for Ollama, whose model names the manifest knows.
  const session = new Session(context.secrets, () => {
    const cfg = vscode.workspace.getConfiguration(SECTION);
    const suggested = defaultChatModel(cfg, profileChat?.sources.ollama);
    return { chatModel: suggested, profileLabel: profile?.label };
  });
  context.subscriptions.push(session);

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.command = "codingbird.checkConnection";
  const renderStatus = (state: "idle" | "busy" | "error" = "idle", detail?: string) => {
    const s = session.settings;
    const icon = state === "busy" ? "$(loading~spin)" : state === "error" ? "$(warning)" : "$(sparkle)";
    status.text = `${icon} ${s.chatModel || "Choose a model"}`;
    status.tooltip = `Coding Bird: ${s.provider} at ${s.endpoint}${detail ? `\n${detail}` : ""}\nClick to check the connection.`;
    status.show();
  };
  renderStatus();
  context.subscriptions.push(status, session.onDidChange(() => renderStatus()));

  const chatView = new ChatViewProvider(context.extensionUri, session, context.workspaceState);
  context.subscriptions.push(
    chatView,
    vscode.window.registerWebviewViewProvider(CHAT_VIEW_ID, chatView, { webviewOptions: { retainContextWhenHidden: true } }),
  );

  const api: CodingBirdApi = {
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
    vscode.commands.registerCommand("codingbird.ask", () => vscode.commands.executeCommand(`${CHAT_VIEW_ID}.focus`)),
    vscode.commands.registerCommand("codingbird.history", async () => {
      await vscode.commands.executeCommand(`${CHAT_VIEW_ID}.focus`);
      await chatView.chooseChat();
    }),
    vscode.commands.registerCommand("codingbird.newChat", async () => {
      await vscode.commands.executeCommand(`${CHAT_VIEW_ID}.focus`);
      chatView.clear();
    }),

    vscode.commands.registerCommand("codingbird.testAutocomplete", async () => {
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

    vscode.commands.registerCommand("codingbird.checkConnection", async () => {
      const s = session.settings;
      const result = await api.checkConnection();
      if (!result.ok) {
        renderStatus("error", result.detail);
        return void showError(new Error(result.detail ?? `Can't reach ${s.endpoint}`));
      }
      renderStatus();
      const missing = [s.chatModel, s.autocompleteModel].filter((m) => m && !hasModel(result.models, m));
      const base = `Connected to ${s.provider} at ${s.endpoint} (${result.detail ?? "ok"}). ${result.models.length} model(s).`;
      if (!s.chatModel) {
        void vscode.window.showWarningMessage(`${base} Select an installed model in the Coding Bird chat panel before sending a message.`);
      } else if (missing.length && s.provider === "ollama") {
        void vscode.window.showWarningMessage(`${base} Not pulled yet: ${missing.join(", ")}. Run ollama pull <model>.`);
      } else {
        void vscode.window.showInformationMessage(base);
      }
      log.info(`${base} Models: ${result.models.join(", ") || "none"}`);
    }),

    vscode.commands.registerCommand("codingbird.setApiKey", async () => {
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

    vscode.commands.registerCommand("codingbird.showLogs", () => log.show()),
  );

  return api;
}

/** Carries settings over from the extension's earlier name (newcodingtool.*). */
async function migrateSettings() {
  const scoped = (section: string): ScopedConfig => {
    const cfg = vscode.workspace.getConfiguration(section);
    return {
      inspect: (key) => cfg.inspect(key),
      update: (key, value, scope: Scope) =>
        cfg.update(key, value, scope === "global" ? vscode.ConfigurationTarget.Global : vscode.ConfigurationTarget.Workspace),
    };
  };
  try {
    const copied = await migrateLegacySettings(scoped(LEGACY_SECTION), scoped(SECTION));
    if (copied.length) log.info(`Copied settings from ${LEGACY_SECTION}.* to ${SECTION}.*: ${copied.join(", ")}`);
  } catch (err) {
    log.warn(`Could not copy old ${LEGACY_SECTION}.* settings: ${describe(err)}`);
  }
}

async function showError(err: unknown) {
  const pick = await vscode.window.showErrorMessage(`Coding Bird: ${describe(err)}`, "Open Settings", "Show Logs");
  if (pick === "Open Settings") void vscode.commands.executeCommand("workbench.action.openSettings", "codingbird");
  if (pick === "Show Logs") log.show();
}

export function deactivate() {}
