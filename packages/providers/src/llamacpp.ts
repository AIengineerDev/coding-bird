import { httpContext, requestJson, type HttpContext } from "./http.js";
import { OpenAICompatibleProvider } from "./openai.js";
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

interface InfillResponse {
  content?: string;
}

/**
 * llama.cpp `llama-server`. `baseUrl` is the server root, e.g. http://127.0.0.1:8080.
 * Chat goes through its OpenAI-compatible /v1 routes; FIM uses the native /infill endpoint,
 * which applies the loaded model's own FIM tokens.
 */
export class LlamaCppProvider implements Provider {
  readonly kind = "llamacpp" as const;
  private readonly ctx: HttpContext;
  private readonly openai: OpenAICompatibleProvider;

  constructor(config: Omit<ProviderConfig, "kind">) {
    this.ctx = httpContext({ ...config, kind: "llamacpp" }, "llama.cpp server");
    this.openai = new OpenAICompatibleProvider({ ...config, baseUrl: `${this.ctx.baseUrl}/v1` }, "llama.cpp server");
  }

  get baseUrl(): string {
    return this.ctx.baseUrl;
  }

  chat(req: ChatRequest): AsyncIterable<string> {
    return this.openai.chat(req);
  }

  async fim(req: FimRequest): Promise<FimResult> {
    const started = performance.now();
    const body: Record<string, unknown> = {
      input_prefix: req.prefix,
      input_suffix: req.suffix,
      stream: false,
      cache_prompt: true,
    };
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.maxTokens !== undefined) body.n_predict = req.maxTokens;
    if (req.stop?.length) body.stop = req.stop;
    const res = await requestJson<InfillResponse>(this.ctx, "POST", "/infill", body, req, (status, text) =>
      status === 501 || /infill/i.test(text)
        ? new ProviderError("http_error", `llama.cpp can't infill with the loaded model: ${text.slice(0, 200)}`, status)
        : undefined,
    );
    return { text: res.content ?? "", latencyMs: performance.now() - started };
  }

  listModels(opts?: RequestOptions): Promise<string[]> {
    return this.openai.listModels(opts);
  }

  async health(opts?: RequestOptions): Promise<HealthResult> {
    try {
      const body = await requestJson<{ status?: string }>(this.ctx, "GET", "/health", undefined, {
        timeoutMs: 5_000,
        ...opts,
      });
      return { ok: body.status === undefined || body.status === "ok", detail: body.status };
    } catch (err) {
      return { ok: false, detail: (err as Error).message };
    }
  }
}
