import { DEFAULT_BASE_URLS, type ProviderKind } from "@nct/providers";

export const SECTION = "newcodingtool";

export interface Settings {
  provider: ProviderKind;
  endpoint: string;
  chatModel: string;
  /** Context window for chat requests (Ollama num_ctx). */
  chatContextTokens: number;
  autocompleteModel: string;
  timeoutMs: number;
}

/** Minimal view of vscode.WorkspaceConfiguration so this file stays testable without VS Code. */
export interface ConfigReader {
  get<T>(key: string): T | undefined;
}

const KINDS: ProviderKind[] = ["ollama", "llamacpp", "openai"];

export function readSettings(cfg: ConfigReader): Settings {
  const rawKind = cfg.get<string>("provider") ?? "ollama";
  const provider = (KINDS as string[]).includes(rawKind) ? (rawKind as ProviderKind) : "ollama";
  const endpoint = (cfg.get<string>("endpoint") ?? "").trim() || DEFAULT_BASE_URLS[provider];
  const seconds = cfg.get<number>("requestTimeoutSeconds");
  const ctx = cfg.get<number>("chat.contextTokens");
  return {
    provider,
    endpoint: endpoint.replace(/\/+$/, ""),
    chatModel: (cfg.get<string>("chat.model") ?? "").trim() || "gpt-oss:20b",
    chatContextTokens: typeof ctx === "number" && Number.isFinite(ctx) && ctx >= 2048 ? Math.round(ctx) : 32768,
    autocompleteModel: (cfg.get<string>("autocomplete.model") ?? "").trim(),
    timeoutMs: Math.max(5, typeof seconds === "number" && Number.isFinite(seconds) ? seconds : 120) * 1000,
  };
}

/** Secret storage key for an endpoint's API key, so each endpoint keeps its own key. */
export function apiKeySecretName(endpoint: string): string {
  return `${SECTION}.apiKey:${endpoint}`;
}
