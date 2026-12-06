import { DEFAULT_BASE_URLS, type ProviderKind } from "@nct/providers";

export const SECTION = "newcodingtool";

export interface Settings {
  provider: ProviderKind;
  endpoint: string;
  chatModel: string;
  /** True when chatModel came from the hardware profile rather than the user's setting. */
  chatModelFromProfile: boolean;
  /** Context window for chat requests (Ollama num_ctx). */
  chatContextTokens: number;
  /** Ask thinking models to reason before answering (Ollama `think`). */
  chatThink: boolean;
  /** How long Ollama keeps the chat model loaded between messages. */
  chatKeepAlive: string;
  autocompleteModel: string;
  timeoutMs: number;
}

/** Minimal view of vscode.WorkspaceConfiguration so this file stays testable without VS Code. */
export interface ConfigReader {
  get<T>(key: string): T | undefined;
}

const KINDS: ProviderKind[] = ["ollama", "llamacpp", "openai"];

/** Used when neither the user nor the hardware profile names a chat model. */
export const FALLBACK_CHAT_MODEL = "gpt-oss:20b";

export interface SettingDefaults {
  /** The hardware profile's chat model, as the backend names it, used when chat.model is empty. */
  chatModel?: string;
}

export function readSettings(cfg: ConfigReader, defaults: SettingDefaults = {}): Settings {
  const rawKind = cfg.get<string>("provider") ?? "ollama";
  const provider = (KINDS as string[]).includes(rawKind) ? (rawKind as ProviderKind) : "ollama";
  const endpoint = (cfg.get<string>("endpoint") ?? "").trim() || DEFAULT_BASE_URLS[provider];
  const seconds = cfg.get<number>("requestTimeoutSeconds");
  const ctx = cfg.get<number>("chat.contextTokens");
  const userModel = (cfg.get<string>("chat.model") ?? "").trim();
  const think = cfg.get<boolean>("chat.think");
  return {
    provider,
    endpoint: endpoint.replace(/\/+$/, ""),
    chatModel: userModel || defaults.chatModel || FALLBACK_CHAT_MODEL,
    chatModelFromProfile: !userModel && !!defaults.chatModel,
    chatContextTokens: typeof ctx === "number" && Number.isFinite(ctx) && ctx >= 2048 ? Math.round(ctx) : 32768,
    chatThink: typeof think === "boolean" ? think : true,
    chatKeepAlive: (cfg.get<string>("chat.keepAlive") ?? "").trim() || "30m",
    autocompleteModel: (cfg.get<string>("autocomplete.model") ?? "").trim(),
    timeoutMs: Math.max(5, typeof seconds === "number" && Number.isFinite(seconds) ? seconds : 120) * 1000,
  };
}

/** Secret storage key for an endpoint's API key, so each endpoint keeps its own key. */
export function apiKeySecretName(endpoint: string): string {
  return `${SECTION}.apiKey:${endpoint}`;
}
