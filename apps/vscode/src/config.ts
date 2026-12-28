import { DEFAULT_BASE_URLS, type ChatRequest, type ProviderKind } from "@nct/providers";
import type { ThinkingMode } from "./agent/agent.js";
import { PERMISSIONS, type Permissions } from "./agent/approval.js";

export const SECTION = "codingbird";

export interface Settings {
  provider: ProviderKind;
  endpoint: string;
  chatModel: string;
  /** True when chatModel came from the hardware profile rather than the user's setting. */
  chatModelFromProfile: boolean;
  profileLabel?: string;
  /** Context window for chat requests (Ollama num_ctx). */
  chatContextTokens: number;
  /** Ask thinking models to reason before answering (Ollama `think`). */
  chatThink: boolean;
  /** With chatThink: reason on every agent step instead of only where it pays off (first step, failures, wrap-up). */
  chatThinkEveryStep: boolean;
  /** How much the agent reasons per step, with chatThink on: "full", or Ollama's "medium" level on every step. */
  chatThinkLevel: ThinkLevel;
  /** How long Ollama keeps the chat model loaded between messages. */
  chatKeepAlive: string;
  /** Let the chat model read the open workspace with tools (files, search, git). */
  chatAgent: boolean;
  /** Most model calls with tools for one message before the model must answer. */
  chatMaxSteps: number;
  chatMaxMinutes: number;
  /** Whether the agent may edit files and run commands, and which of those wait for the user's OK. */
  chatPermissions: Permissions;
  /** Browser check_page drives; empty: one found on the machine. */
  chatBrowserPath: string;
  autocompleteModel: string;
  timeoutMs: number;
}

/** Minimal view of vscode.WorkspaceConfiguration so this file stays testable without VS Code. */
export interface ConfigReader {
  get<T>(key: string): T | undefined;
  inspect?(key: string): { globalValue?: unknown; workspaceValue?: unknown; workspaceFolderValue?: unknown } | undefined;
}

const KINDS: ProviderKind[] = ["ollama", "llamacpp", "openai"];

export const THINK_LEVELS = ["full", "medium"] as const;
export type ThinkLevel = (typeof THINK_LEVELS)[number];

/** The agent's `think` request value and thinking mode for these settings. */
export function agentThinking(s: Pick<Settings, "chatThink" | "chatThinkEveryStep" | "chatThinkLevel">): {
  think: ChatRequest["think"];
  mode: ThinkingMode;
} {
  if (!s.chatThink) return { think: false, mode: "always" };
  if (!s.chatThinkEveryStep) return { think: true, mode: "adaptive" };
  return { think: s.chatThinkLevel === "medium" ? "medium" : true, mode: "always" };
}

/** Empty means setup is required; never silently load a large model on unknown hardware. */
export const FALLBACK_CHAT_MODEL = "";
export const MODEL_SETUP_MESSAGE = "Choose an installed model in the chat selector or set Coding Bird › Chat: Model. No automatic model fits the detected hardware, endpoint, or context settings. See Getting started for supported configurations.";

export interface SettingDefaults {
  /** The hardware profile's chat model, as the backend names it, used when chat.model is empty. */
  chatModel?: string;
  profileLabel?: string;
}

export function superCoding(s: Pick<Settings, "provider" | "chatModel">) {
  return s.provider === "ollama" && s.chatModel.split(":")[0] === "nemotron-3.5-super";
}

export function readSettings(cfg: ConfigReader, defaults: SettingDefaults = {}): Settings {
  const rawKind = cfg.get<string>("provider") ?? "ollama";
  const provider = (KINDS as string[]).includes(rawKind) ? (rawKind as ProviderKind) : "ollama";
  const endpoint = (cfg.get<string>("endpoint") ?? "").trim() || DEFAULT_BASE_URLS[provider];
  const seconds = cfg.get<number>("requestTimeoutSeconds");
  // VS Code returns package.json defaults even when the user has never set a key.
  const userModel = (cfg.get<string>("chat.model") ?? "").trim();
  const profile = userModel && userModel !== defaults.chatModel ? undefined : defaults.chatModel;
  const small = profile === "granite3.3:2b" || profile === "granite3.3:8b";
  const lite = profile === "granite3.3:2b";
  function setting<T>(key: string, fallback: T): T | undefined {
    const source = cfg.inspect?.(key);
    const explicit = source ? [source.globalValue, source.workspaceValue, source.workspaceFolderValue].some(v => v !== undefined) : cfg.get(key) !== undefined;
    return small && !explicit ? fallback : cfg.get<T>(key);
  }
  const ctx = setting<number>("chat.contextTokens", lite ? 4096 : 8192);
  const think = setting<boolean>("chat.think", false);
  const thinkEvery = cfg.get<boolean>("chat.thinkEveryStep");
  const thinkLevel = cfg.get<string>("chat.thinkLevel");
  const agent = cfg.get<boolean>("chat.agent");
  const minutes = cfg.get<number>("chat.maxMinutes");
  const steps = cfg.get<number>("chat.maxSteps");
  const perms = cfg.get<string>("chat.permissions");
  return {
    provider,
    endpoint: endpoint.replace(/\/+$/, ""),
    chatModel: userModel || defaults.chatModel || FALLBACK_CHAT_MODEL,
    ...(profile && defaults.profileLabel ? { profileLabel: defaults.profileLabel } : {}),
    chatModelFromProfile: !userModel && !!defaults.chatModel,
    chatContextTokens: typeof ctx === "number" && Number.isFinite(ctx) && ctx >= 2048 ? Math.round(ctx) : 32768,
    chatThink: typeof think === "boolean" ? think : true,
    chatThinkEveryStep: typeof thinkEvery === "boolean" ? thinkEvery : true,
    chatThinkLevel: (THINK_LEVELS as readonly string[]).includes(thinkLevel ?? "") ? (thinkLevel as ThinkLevel) : "medium",
    chatKeepAlive: (setting<string>("chat.keepAlive", lite ? "1m" : "5m") ?? "").trim() || "30m",
    chatAgent: typeof agent === "boolean" ? agent : true,
    chatMaxMinutes: typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 1 ? Math.min(minutes, 180) : 20,
    chatMaxSteps: typeof steps === "number" && Number.isFinite(steps) && steps >= 1 ? Math.min(Math.round(steps), 200) : 80,
    chatPermissions: (PERMISSIONS as string[]).includes(perms ?? "") ? (perms as Permissions) : "ask",
    chatBrowserPath: (cfg.get<string>("chat.browserPath") ?? "").trim(),
    autocompleteModel: (cfg.get<string>("autocomplete.model") ?? "").trim(),
    timeoutMs: Math.max(5, typeof seconds === "number" && Number.isFinite(seconds) ? seconds : 120) * 1000,
  };
}

/** Secret storage key for an endpoint's API key, so each endpoint keeps its own key. */
export function apiKeySecretName(endpoint: string): string {
  return `${SECTION}.apiKey:${endpoint}`;
}

/** Local hardware defaults must not leak into remote or oversized-context configurations. */
export function defaultChatModel(cfg: ConfigReader, profileModel?: string): string | undefined {
  const provider = cfg.get<string>("provider") ?? "ollama";
  const endpoint = (cfg.get<string>("endpoint") ?? "").trim();
  const context = cfg.get<number>("chat.contextTokens") ?? 32768;
  const local = !endpoint || /^http:\/\/(localhost|127\.0\.0\.1):11434\/?$/.test(endpoint);
  return provider === "ollama" && local && context <= 32768 ? profileModel : undefined;
}
