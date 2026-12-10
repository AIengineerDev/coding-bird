/**
 * Provider layer: one interface over every inference backend the extension can talk to.
 * Surfaces (autocomplete, chat, inline edit, agent) only ever see `Provider`.
 */

export type ProviderKind = "ollama" | "llamacpp" | "openai";

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ChatMessage {
  role: ChatRole;
  content: string;
  /** Assistant only: tools the model asked to call in this turn. */
  toolCalls?: ToolCall[];
  /** Assistant only: the model's reasoning for this turn. Ollama uses it to keep multi-step tool use coherent. */
  thinking?: string;
  /** Tool only: the call this message answers. */
  toolCallId?: string;
  /** Tool only: the name of the tool that produced this result. */
  toolName?: string;
}

/** A function the model may call, described with a JSON Schema for its arguments. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface ToolCall {
  /** Backend's id for the call; generated when the backend has none (Ollama). */
  id: string;
  name: string;
  /** Parsed arguments. Undefined when the model sent arguments that are not valid JSON. */
  arguments: Record<string, unknown> | undefined;
  /** The arguments exactly as the model sent them, for error messages. */
  rawArguments: string;
}

export interface RequestOptions {
  /** Cancels the request, e.g. on a new keystroke or when the user closes the panel. */
  signal?: AbortSignal;
  /**
   * Overrides the provider's default timeout for this request, in milliseconds. It is an idle timeout:
   * it counts from the request, or from the last streamed chunk, so a long streamed reply is not cut off.
   */
  timeoutMs?: number;
}

export interface ChatRequest extends RequestOptions {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  stop?: string[];
  /** Context window to allocate. Ollama otherwise picks a large default that can cost tens of GB. */
  contextTokens?: number;
  /**
   * Reasoning ("thinking") for models that support it. Leave undefined to use the model's default.
   * A level ("low", "medium", "high") caps how long the model reasons, for models that offer levels
   * (Nemotron 3.5 Super: true or "medium"). Ollama only; OpenAI-compatible servers decide this themselves.
   */
  think?: ThinkSetting;
  /** How long Ollama keeps the model loaded after the request, e.g. "30m". Ollama only. */
  keepAlive?: string;
  /** Receives reasoning text, which arrives separately from the reply for thinking models. */
  onThinking?: (delta: string) => void;
  /** Receives token counts and speed once the reply is complete, when the backend reports them. */
  onUsage?: (usage: ChatUsage) => void;
  /** Tools the model may call. The model's calls arrive through onToolCalls. */
  tools?: ToolSpec[];
  /** Receives the tool calls of this reply, once, after the stream ends. Not called when there are none. */
  onToolCalls?: (calls: ToolCall[]) => void;
}

/** Ollama's `think`: on, off, or a reasoning level for models that offer levels. */
export type ThinkSetting = boolean | "low" | "medium" | "high";

export interface ChatUsage {
  promptTokens?: number;
  outputTokens?: number;
  /** Decode speed measured by the backend, in tokens per second. */
  tokensPerSecond?: number;
  /** Time the backend spent loading the model, in milliseconds. */
  loadMs?: number;
  /** Time the backend spent reading the prompt (prefill), in milliseconds. */
  prefillMs?: number;
  /** Time the backend spent generating (decode), in milliseconds. */
  decodeMs?: number;
}

export interface FimRequest extends RequestOptions {
  model: string;
  /** Code before the cursor. */
  prefix: string;
  /** Code after the cursor. */
  suffix: string;
  temperature?: number;
  maxTokens?: number;
  stop?: string[];
}

export interface FimResult {
  text: string;
  /** Wall-clock latency of the request, measured by the client. */
  latencyMs: number;
}

export interface HealthResult {
  ok: boolean;
  /** Server version when the backend reports one. */
  version?: string;
  detail?: string;
}

export interface Provider {
  readonly kind: ProviderKind;
  readonly baseUrl: string;
  /** Streams the assistant reply as text deltas. */
  chat(req: ChatRequest): AsyncIterable<string>;
  /** Fill-in-the-middle completion for autocomplete. */
  fim(req: FimRequest): Promise<FimResult>;
  /** Names of the models the backend can serve right now. */
  listModels(opts?: RequestOptions): Promise<string[]>;
  health(opts?: RequestOptions): Promise<HealthResult>;
}

export interface ProviderConfig {
  kind: ProviderKind;
  /** e.g. http://127.0.0.1:11434 for Ollama, http://127.0.0.1:8080 for llama.cpp, https://host/v1 for OpenAI-compatible. */
  baseUrl: string;
  apiKey?: string;
  /** Default idle timeout per request in milliseconds (see RequestOptions.timeoutMs). */
  timeoutMs?: number;
  /** Injected for tests; defaults to globalThis.fetch. */
  fetch?: typeof fetch;
}

export type ProviderErrorCode =
  | "unreachable"
  | "timeout"
  | "aborted"
  | "model_not_found"
  | "unauthorized"
  | "tools_unsupported"
  | "http_error"
  | "bad_response";

export class ProviderError extends Error {
  constructor(
    readonly code: ProviderErrorCode,
    message: string,
    readonly status?: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ProviderError";
  }
}
