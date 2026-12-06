import { httpContext, ndjson, request, requestJson, type HttpContext } from "./http.js";
import {
  ProviderError,
  type ChatRequest,
  type FimRequest,
  type FimResult,
  type HealthResult,
  type Provider,
  type ProviderConfig,
  type RequestOptions,
} from "./types.js";

/** Chat replies can be long and the first token waits for the model to load, so they get a longer budget. */
export const CHAT_TIMEOUT_MS = 600_000;

interface OllamaChatChunk {
  message?: { content?: string; thinking?: string };
  done?: boolean;
  error?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  /** Nanoseconds. */
  eval_duration?: number;
  /** Nanoseconds. */
  load_duration?: number;
}

interface OllamaGenerateResponse {
  response?: string;
  error?: string;
}

/** Native Ollama API: /api/chat, /api/generate (with `suffix` for FIM), /api/tags, /api/version. */
export class OllamaProvider implements Provider {
  readonly kind = "ollama" as const;
  private readonly ctx: HttpContext;

  constructor(config: Omit<ProviderConfig, "kind">) {
    this.ctx = httpContext({ ...config, kind: "ollama" }, "Ollama");
  }

  get baseUrl(): string {
    return this.ctx.baseUrl;
  }

  async *chat(req: ChatRequest): AsyncIterable<string> {
    const res = await request(
      this.ctx,
      "POST",
      "/api/chat",
      {
        model: req.model,
        messages: req.messages,
        stream: true,
        ...(req.think !== undefined ? { think: req.think } : {}),
        ...(req.keepAlive ? { keep_alive: req.keepAlive } : {}),
        options: options(req),
      },
      { signal: req.signal, timeoutMs: req.timeoutMs ?? CHAT_TIMEOUT_MS },
      (status, text) => this.mapStatus(status, text, req.model),
    );
    for await (const chunk of ndjson<OllamaChatChunk>(res, this.ctx, req)) {
      if (chunk.error) throw new ProviderError("http_error", `Ollama: ${chunk.error}`);
      const thinking = chunk.message?.thinking;
      if (thinking) req.onThinking?.(thinking);
      const delta = chunk.message?.content;
      if (delta) yield delta;
      if (chunk.done) {
        req.onUsage?.({
          promptTokens: chunk.prompt_eval_count,
          outputTokens: chunk.eval_count,
          tokensPerSecond:
            chunk.eval_count && chunk.eval_duration ? chunk.eval_count / (chunk.eval_duration / 1e9) : undefined,
          loadMs: chunk.load_duration !== undefined ? chunk.load_duration / 1e6 : undefined,
        });
        return;
      }
    }
  }

  async fim(req: FimRequest): Promise<FimResult> {
    const started = performance.now();
    const body = await requestJson<OllamaGenerateResponse>(
      this.ctx,
      "POST",
      "/api/generate",
      {
        model: req.model,
        prompt: req.prefix,
        suffix: req.suffix,
        stream: false,
        options: options(req),
      },
      req,
      (status, text) => this.mapStatus(status, text, req.model),
    );
    if (body.error) throw new ProviderError("http_error", `Ollama: ${body.error}`);
    return { text: body.response ?? "", latencyMs: performance.now() - started };
  }

  async listModels(opts?: RequestOptions): Promise<string[]> {
    const body = await requestJson<{ models?: { name: string }[] }>(this.ctx, "GET", "/api/tags", undefined, opts);
    return (body.models ?? []).map((m) => m.name);
  }

  async health(opts?: RequestOptions): Promise<HealthResult> {
    try {
      const body = await requestJson<{ version?: string }>(this.ctx, "GET", "/api/version", undefined, {
        timeoutMs: 5_000,
        ...opts,
      });
      return { ok: true, version: body.version };
    } catch (err) {
      return { ok: false, detail: (err as Error).message };
    }
  }

  private mapStatus(status: number, text: string, model: string): ProviderError | undefined {
    if (status === 404 && /not found/i.test(text)) {
      return new ProviderError(
        "model_not_found",
        `Ollama doesn't have the model "${model}". Run: ollama pull ${model}`,
        status,
      );
    }
    if (status === 400 && /does not support insert/i.test(text)) {
      return new ProviderError(
        "http_error",
        `The model "${model}" has no fill-in-the-middle template in Ollama. Use a FIM base model for autocomplete.`,
        status,
      );
    }
    return undefined;
  }
}

function options(req: { temperature?: number; maxTokens?: number; stop?: string[]; contextTokens?: number }) {
  const o: Record<string, unknown> = {};
  if (req.contextTokens !== undefined) o.num_ctx = req.contextTokens;
  if (req.temperature !== undefined) o.temperature = req.temperature;
  if (req.maxTokens !== undefined) o.num_predict = req.maxTokens;
  if (req.stop?.length) o.stop = req.stop;
  return o;
}
