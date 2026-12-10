import { ProviderError, type ProviderConfig, type RequestOptions } from "./types.js";

export const DEFAULT_TIMEOUT_MS = 120_000;

export interface HttpContext {
  baseUrl: string;
  apiKey?: string;
  timeoutMs: number;
  fetch: typeof fetch;
  /** Used in error messages, e.g. "Ollama". */
  label: string;
}

export function httpContext(config: ProviderConfig, label: string): HttpContext {
  return {
    baseUrl: config.baseUrl.replace(/\/+$/, ""),
    apiKey: config.apiKey,
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    fetch: config.fetch ?? globalThis.fetch.bind(globalThis),
    label,
  };
}

/**
 * Sends a JSON request and returns the response once headers arrive.
 * Throws ProviderError with a readable message for every failure mode.
 * `onStatus` lets a provider map a status code to a more specific error first.
 */
export async function request(
  ctx: HttpContext,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  opts: RequestOptions = {},
  onStatus?: (status: number, text: string) => ProviderError | undefined,
): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? ctx.timeoutMs;
  // An idle timeout: it restarts whenever the streamed body delivers a chunk, so a long reply that keeps
  // arriving is never cut off, while a backend that goes quiet still fails after `timeoutMs`.
  const idle = new IdleTimer(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, idle.signal]) : idle.signal;
  const headers: Record<string, string> = { accept: "application/json, text/event-stream, application/x-ndjson" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (ctx.apiKey) headers["authorization"] = `Bearer ${ctx.apiKey}`;

  const url = `${ctx.baseUrl}${path}`;
  let res: Response;
  try {
    res = await ctx.fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (err) {
    idle.clear();
    throw toAbortOrNetworkError(err, ctx, url, timeoutMs, opts.signal);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    idle.clear();
    const mapped = onStatus?.(res.status, text);
    if (mapped) throw mapped;
    if (res.status === 401 || res.status === 403) {
      throw new ProviderError("unauthorized", `${ctx.label} rejected the API key (HTTP ${res.status}).`, res.status);
    }
    throw new ProviderError("http_error", `${ctx.label} returned HTTP ${res.status}: ${truncate(text)}`, res.status);
  }
  idleTimers.set(res, idle);
  return res;
}

/** Aborts its signal after `ms` without a `reset()`. */
class IdleTimer {
  private readonly controller = new AbortController();
  private handle: ReturnType<typeof setTimeout> | undefined;
  readonly signal = this.controller.signal;

  constructor(private readonly ms: number) {
    this.reset();
  }

  reset(): void {
    clearTimeout(this.handle);
    this.handle = setTimeout(() => this.controller.abort(new DOMException(`No data for ${this.ms} ms.`, "TimeoutError")), this.ms);
  }

  clear(): void {
    clearTimeout(this.handle);
  }
}

/** The idle timer of each response `request` returned, so body readers can restart and stop it. */
const idleTimers = new WeakMap<Response, IdleTimer>();

export async function requestJson<T>(
  ctx: HttpContext,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  opts?: RequestOptions,
  onStatus?: (status: number, text: string) => ProviderError | undefined,
): Promise<T> {
  const res = await request(ctx, method, path, body, opts, onStatus);
  const text = await readText(res, ctx, opts);
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new ProviderError("bad_response", `${ctx.label} sent a response that is not JSON: ${truncate(text)}`, res.status, {
      cause: err,
    });
  }
}

async function readText(res: Response, ctx: HttpContext, opts?: RequestOptions): Promise<string> {
  try {
    return await res.text();
  } catch (err) {
    throw toAbortOrNetworkError(err, ctx, res.url, opts?.timeoutMs ?? ctx.timeoutMs, opts?.signal);
  } finally {
    idleTimers.get(res)?.clear();
  }
}

/** Yields complete lines from a streamed body. */
export async function* lines(res: Response, ctx: HttpContext, opts?: RequestOptions): AsyncGenerator<string> {
  if (!res.body) throw new ProviderError("bad_response", `${ctx.label} sent an empty streaming body.`);
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = res.body.getReader();
  const idle = idleTimers.get(res);
  try {
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (err) {
        throw toAbortOrNetworkError(err, ctx, res.url, opts?.timeoutMs ?? ctx.timeoutMs, opts?.signal);
      }
      if (chunk.done) break;
      idle?.reset();
      buffer += decoder.decode(chunk.value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        yield line;
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) yield buffer.replace(/\r$/, "");
  } finally {
    idle?.clear();
    // Stops the download when the consumer breaks out early (e.g. user cancelled).
    await reader.cancel().catch(() => undefined);
  }
}

/** Parses newline-delimited JSON (Ollama streaming format). */
export async function* ndjson<T>(res: Response, ctx: HttpContext, opts?: RequestOptions): AsyncGenerator<T> {
  for await (const line of lines(res, ctx, opts)) {
    if (line.trim() === "") continue;
    try {
      yield JSON.parse(line) as T;
    } catch (err) {
      throw new ProviderError("bad_response", `${ctx.label} sent a malformed stream line: ${truncate(line)}`, undefined, {
        cause: err,
      });
    }
  }
}

/** Parses Server-Sent Events `data:` payloads (OpenAI streaming format). Stops at `[DONE]`. */
export async function* sse<T>(res: Response, ctx: HttpContext, opts?: RequestOptions): AsyncGenerator<T> {
  for await (const line of lines(res, ctx, opts)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") return;
    if (data === "") continue;
    try {
      yield JSON.parse(data) as T;
    } catch (err) {
      throw new ProviderError("bad_response", `${ctx.label} sent a malformed event: ${truncate(data)}`, undefined, {
        cause: err,
      });
    }
  }
}

function toAbortOrNetworkError(
  err: unknown,
  ctx: HttpContext,
  url: string,
  timeoutMs: number,
  userSignal?: AbortSignal,
): ProviderError {
  if (err instanceof ProviderError) return err;
  if (userSignal?.aborted) return new ProviderError("aborted", "Request cancelled.", undefined, { cause: err });
  const name = (err as { name?: string } | undefined)?.name;
  if (name === "TimeoutError" || name === "AbortError") {
    return new ProviderError("timeout", `${ctx.label} sent nothing for ${Math.round(timeoutMs / 1000)} s.`, undefined, {
      cause: err,
    });
  }
  return new ProviderError(
    "unreachable",
    `Can't reach ${ctx.label} at ${new URL(url).origin}. Is it running?`,
    undefined,
    { cause: err },
  );
}

export function truncate(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
