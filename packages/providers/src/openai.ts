import { httpContext, request, requestJson, sse, type HttpContext } from "./http.js";
import { CHAT_TIMEOUT_MS } from "./ollama.js";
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

interface ChatCompletionChunk {
  choices?: { delta?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null } }[];
  error?: { message?: string };
}

interface CompletionResponse {
  choices?: { text?: string }[];
}

/**
 * Any OpenAI-compatible server: vLLM, SGLang, LM Studio, llama.cpp's /v1, or a hosted provider.
 * `baseUrl` includes the version prefix, e.g. https://api.example.com/v1.
 */
export class OpenAICompatibleProvider implements Provider {
  readonly kind: "openai" | "llamacpp" = "openai";
  protected readonly ctx: HttpContext;

  constructor(config: Omit<ProviderConfig, "kind">, label = "the OpenAI-compatible endpoint") {
    this.ctx = httpContext({ ...config, kind: "openai" }, label);
  }

  get baseUrl(): string {
    return this.ctx.baseUrl;
  }

  async *chat(req: ChatRequest): AsyncIterable<string> {
    const res = await request(
      this.ctx,
      "POST",
      "/chat/completions",
      {
        model: req.model,
        messages: req.messages,
        stream: true,
        ...sampling(req),
      },
      { signal: req.signal, timeoutMs: req.timeoutMs ?? CHAT_TIMEOUT_MS },
      (status, text) => this.mapStatus(status, text, req.model),
    );
    for await (const chunk of sse<ChatCompletionChunk>(res, this.ctx, req)) {
      if (chunk.error) throw new ProviderError("http_error", `${this.ctx.label}: ${chunk.error.message ?? "error"}`);
      const d = chunk.choices?.[0]?.delta;
      // vLLM, SGLang and LM Studio stream reasoning in a separate field.
      const thinking = d?.reasoning_content ?? d?.reasoning;
      if (thinking) req.onThinking?.(thinking);
      const delta = d?.content;
      if (delta) yield delta;
    }
  }

  /** Uses the legacy /completions endpoint with `suffix`, which vLLM and several hosts support for FIM models. */
  async fim(req: FimRequest): Promise<FimResult> {
    const started = performance.now();
    const body = await requestJson<CompletionResponse>(
      this.ctx,
      "POST",
      "/completions",
      { model: req.model, prompt: req.prefix, suffix: req.suffix, stream: false, ...sampling(req) },
      req,
      (status, text) => this.mapStatus(status, text, req.model),
    );
    return { text: body.choices?.[0]?.text ?? "", latencyMs: performance.now() - started };
  }

  async listModels(opts?: RequestOptions): Promise<string[]> {
    const body = await requestJson<{ data?: { id: string }[] }>(this.ctx, "GET", "/models", undefined, opts);
    return (body.data ?? []).map((m) => m.id);
  }

  async health(opts?: RequestOptions): Promise<HealthResult> {
    try {
      const models = await this.listModels({ timeoutMs: 5_000, ...opts });
      return { ok: true, detail: `${models.length} model(s) available` };
    } catch (err) {
      return { ok: false, detail: (err as Error).message };
    }
  }

  protected mapStatus(status: number, text: string, model: string): ProviderError | undefined {
    if (status === 404 && /model/i.test(text)) {
      return new ProviderError("model_not_found", `${this.ctx.label} has no model named "${model}".`, status);
    }
    return undefined;
  }
}

function sampling(req: { temperature?: number; maxTokens?: number; stop?: string[] }) {
  const o: Record<string, unknown> = {};
  if (req.temperature !== undefined) o.temperature = req.temperature;
  if (req.maxTokens !== undefined) o.max_tokens = req.maxTokens;
  if (req.stop?.length) o.stop = req.stop;
  return o;
}
