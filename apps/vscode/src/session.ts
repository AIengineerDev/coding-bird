import { createProvider, ProviderError, type ChatMessage, type ChatUsage, type Provider } from "@nct/providers";
import * as vscode from "vscode";
import { apiKeySecretName, MODEL_SETUP_MESSAGE, readSettings, SECTION, type SettingDefaults, type Settings } from "./config.js";
import { log } from "./logger.js";

/** Holds the current provider and rebuilds it when settings or the API key change. */
export class Session implements vscode.Disposable {
  private provider: Provider | undefined;
  private settingsCache: Settings | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly defaults: () => SettingDefaults = () => ({}),
  ) {
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(SECTION)) this.reset("settings changed");
      }),
      secrets.onDidChange((e) => {
        if (e.key.startsWith(`${SECTION}.apiKey:`)) this.reset("API key changed");
      }),
      this.changed,
    );
  }

  get settings(): Settings {
    this.settingsCache ??= readSettings(vscode.workspace.getConfiguration(SECTION), this.defaults());
    return this.settingsCache;
  }

  async getProvider(): Promise<Provider> {
    if (!this.provider) {
      const s = this.settings;
      const apiKey = await this.secrets.get(apiKeySecretName(s.endpoint));
      this.provider = createProvider({ kind: s.provider, baseUrl: s.endpoint, apiKey, timeoutMs: s.timeoutMs });
      log.info(`Provider: ${s.provider} at ${s.endpoint}${apiKey ? " (with API key)" : ""}`);
    }
    return this.provider;
  }

  /** Streams a chat reply. `onDelta` receives each chunk; the full reply is returned. */
  async chat(
    messages: ChatMessage[],
    onDelta?: (d: string) => void,
    signal?: AbortSignal,
    extra: ChatExtras = {},
  ): Promise<string> {
    const s = this.settings;
    if (!s.chatModel) throw new Error(MODEL_SETUP_MESSAGE);
    const provider = await this.getProvider();
    const model = s.chatModel;
    const started = performance.now();
    let firstTokenMs: number | undefined;
    let reply = "";
    const stream = provider.chat({
      model,
      messages,
      signal,
      contextTokens: s.chatContextTokens,
      think: s.chatThink,
      keepAlive: s.chatKeepAlive,
      onThinking: (d) => {
        firstTokenMs ??= performance.now() - started;
        extra.onThinking?.(d);
      },
      onUsage: extra.onUsage,
    });
    try {
      for await (const delta of stream) {
        firstTokenMs ??= performance.now() - started;
        reply += delta;
        onDelta?.(delta);
      }
    } catch (err) {
      log.error(`Chat with ${model} failed: ${describe(err)}`);
      throw err;
    }
    log.info(
      `Chat ${model}: first token ${fmt(firstTokenMs)} ms, total ${fmt(performance.now() - started)} ms, ${reply.length} chars`,
    );
    return reply;
  }

  private reset(reason: string) {
    this.provider = undefined;
    this.settingsCache = undefined;
    log.debug(`Provider reset: ${reason}`);
    this.changed.fire();
  }

  dispose() {
    for (const d of this.disposables) d.dispose();
  }
}

export interface ChatExtras {
  onThinking?: (delta: string) => void;
  onUsage?: (usage: ChatUsage) => void;
}

export function describe(err: unknown): string {
  if (err instanceof ProviderError) return err.message;
  return err instanceof Error ? err.message : String(err);
}

function fmt(ms: number | undefined): string {
  return ms === undefined ? "-" : String(Math.round(ms));
}
