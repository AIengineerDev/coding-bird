/**
 * A small HTTP server that speaks the Ollama, llama.cpp and OpenAI-compatible APIs closely
 * enough for tests. It replies with canned text so tests are fast and need no model.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface MockServerOptions {
  /** Models the server claims to have. */
  models?: string[];
  /** Reply text for chat; streamed in word-sized chunks. */
  chatReply?: string;
  /** Reasoning text streamed before the reply, as a thinking model would. */
  thinkingReply?: string;
  /** Text returned for FIM requests. */
  fimReply?: string;
  /** Delay before each streamed chunk, in ms. */
  chunkDelayMs?: number;
  /** Required bearer token, if any. */
  apiKey?: string;
  /**
   * Tool calls to answer with when the request offers tools and its last message is not a tool result.
   * After a tool result the server replies with chatReply, so a two-step agent loop can run against it.
   */
  toolCalls?: { name: string; arguments: Record<string, unknown> }[];
}

export interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
  headers: IncomingMessage["headers"];
}

export interface MockServer {
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

export async function startMockServer(opts: MockServerOptions = {}): Promise<MockServer> {
  const models = opts.models ?? ["test-model"];
  const chatReply = opts.chatReply ?? "Hello from the mock model.";
  const fimReply = opts.fimReply ?? "return a + b;";
  const requests: RecordedRequest[] = [];

  const server: Server = createServer(async (req, res) => {
    const body = await readBody(req);
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    requests.push({ method: req.method ?? "GET", path, body, headers: req.headers });

    if (opts.apiKey && req.headers.authorization !== `Bearer ${opts.apiKey}`) {
      return json(res, 401, { error: { message: "invalid api key" } });
    }
    const model = (body as { model?: string } | undefined)?.model;
    const unknownModel = model !== undefined && !models.includes(model);
    const words = chatReply.split(/(?<= )/);
    const b = body as { tools?: unknown[]; messages?: { role?: string }[] } | undefined;
    const callTools = !!opts.toolCalls?.length && !!b?.tools?.length && b.messages?.at(-1)?.role !== "tool";

    switch (`${req.method} ${path}`) {
      // ---- Ollama ----
      case "GET /api/version":
        return json(res, 200, { version: "0.0.0-mock" });
      case "GET /api/tags":
        return json(res, 200, { models: models.map((name) => ({ name })) });
      case "POST /api/chat": {
        if (unknownModel) return json(res, 404, { error: `model "${model}" not found, try pulling it first` });
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        const thinks = (body as { think?: boolean } | undefined)?.think !== false;
        for (const t of opts.thinkingReply && thinks ? opts.thinkingReply.split(/(?<= )/) : []) {
          await sleep(opts.chunkDelayMs);
          if (res.destroyed) return;
          res.write(`${JSON.stringify({ message: { role: "assistant", content: "", thinking: t }, done: false })}\n`);
        }
        if (callTools) {
          const tool_calls = opts.toolCalls!.map((c) => ({ function: { name: c.name, arguments: c.arguments } }));
          res.write(`${JSON.stringify({ message: { role: "assistant", content: "", tool_calls }, done: false })}\n`);
          res.end(`${JSON.stringify({ message: { role: "assistant", content: "" }, done: true, prompt_eval_count: 7, eval_count: 3 })}\n`);
          return;
        }
        for (const w of words) {
          await sleep(opts.chunkDelayMs);
          if (res.destroyed) return;
          res.write(`${JSON.stringify({ message: { role: "assistant", content: w }, done: false })}\n`);
        }
        res.end(
          `${JSON.stringify({ message: { role: "assistant", content: "" }, done: true, prompt_eval_count: 7, eval_count: words.length, eval_duration: 1e9, prompt_eval_duration: 2e8 })}\n`,
        );
        return;
      }
      case "POST /api/generate":
        if (unknownModel) return json(res, 404, { error: `model "${model}" not found, try pulling it first` });
        return json(res, 200, { response: fimReply, done: true });

      // ---- llama.cpp native ----
      case "GET /health":
        return json(res, 200, { status: "ok" });
      case "POST /infill":
        return json(res, 200, { content: fimReply });

      // ---- OpenAI-compatible (also llama.cpp /v1) ----
      case "GET /v1/models":
        return json(res, 200, { object: "list", data: models.map((id) => ({ id, object: "model" })) });
      case "POST /v1/completions":
        if (unknownModel) return json(res, 404, { error: { message: `The model ${model} does not exist` } });
        return json(res, 200, { choices: [{ text: fimReply, index: 0 }] });
      case "POST /v1/chat/completions": {
        if (unknownModel) return json(res, 404, { error: { message: `The model ${model} does not exist` } });
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (callTools) {
          // Real servers split the arguments JSON across chunks; do the same.
          opts.toolCalls!.forEach((c, index) => {
            const args = JSON.stringify(c.arguments);
            const half = Math.floor(args.length / 2);
            const send = (d: unknown) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [d] } }] })}\n\n`);
            send({ index, id: `call_${index}_x`, type: "function", function: { name: c.name, arguments: "" } });
            send({ index, function: { arguments: args.slice(0, half) } });
            send({ index, function: { arguments: args.slice(half) } });
          });
          res.end("data: [DONE]\n\n");
          return;
        }
        for (const w of words) {
          await sleep(opts.chunkDelayMs);
          if (res.destroyed) return;
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: w } }] })}\n\n`);
        }
        res.end("data: [DONE]\n\n");
        return;
      }
      default:
        return json(res, 404, { error: `no route ${req.method} ${path}` });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c: Buffer) => (data += c.toString()));
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : undefined);
      } catch {
        resolve(data);
      }
    });
  });
}

function sleep(ms?: number) {
  return ms ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}
