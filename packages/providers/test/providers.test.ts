import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collect, createProvider, ProviderError, type ChatUsage, type Provider, type ProviderKind } from "../src/index.js";
import { startMockServer, type MockServer } from "../src/testing/mock-server.js";

let server: MockServer;

beforeAll(async () => {
  server = await startMockServer({
    models: ["chat-model", "fim-model"],
    chatReply: "The answer is 42.",
    fimReply: "a + b",
  });
});
afterAll(() => server.close());

function provider(kind: ProviderKind, extra: { apiKey?: string } = {}): Provider {
  const baseUrl = kind === "openai" ? `${server.url}/v1` : server.url;
  return createProvider({ kind, baseUrl, ...extra });
}

const kinds: ProviderKind[] = ["ollama", "llamacpp", "openai"];

describe.each(kinds)("%s provider", (kind) => {
  it("streams a chat reply in several chunks", async () => {
    const chunks: string[] = [];
    for await (const d of provider(kind).chat({ model: "chat-model", messages: [{ role: "user", content: "hi" }] })) {
      chunks.push(d);
    }
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe("The answer is 42.");
  });

  it("returns a FIM completion with latency", async () => {
    const r = await provider(kind).fim({ model: "fim-model", prefix: "function add(a, b) { return ", suffix: " }" });
    expect(r.text).toBe("a + b");
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("lists models", async () => {
    expect(await provider(kind).listModels()).toEqual(["chat-model", "fim-model"]);
  });

  it("reports healthy", async () => {
    expect((await provider(kind).health()).ok).toBe(true);
  });

  it("reports unreachable with a readable message", async () => {
    const p = createProvider({ kind, baseUrl: "http://127.0.0.1:9", timeoutMs: 2_000 });
    const err = await collect(p.chat({ model: "x", messages: [] })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe("unreachable");
    expect((err as ProviderError).message).toMatch(/Can't reach/);
    expect((await p.health()).ok).toBe(false);
  });
});

describe("request bodies", () => {
  it("ollama sends options and suffix", async () => {
    server.requests.length = 0;
    await provider("ollama").fim({ model: "fim-model", prefix: "P", suffix: "S", maxTokens: 64, temperature: 0.1, stop: ["\n\n"] });
    expect(server.requests[0]).toMatchObject({
      path: "/api/generate",
      body: { model: "fim-model", prompt: "P", suffix: "S", stream: false, options: { num_predict: 64, temperature: 0.1, stop: ["\n\n"] } },
    });
  });

  it("llama.cpp uses /infill with input_prefix and input_suffix", async () => {
    server.requests.length = 0;
    await provider("llamacpp").fim({ model: "fim-model", prefix: "P", suffix: "S", maxTokens: 32 });
    expect(server.requests[0]).toMatchObject({ path: "/infill", body: { input_prefix: "P", input_suffix: "S", n_predict: 32 } });
  });

  it("openai sends max_tokens and stream", async () => {
    server.requests.length = 0;
    await collect(provider("openai").chat({ model: "chat-model", messages: [{ role: "user", content: "x" }], maxTokens: 10 }));
    expect(server.requests[0]).toMatchObject({ path: "/v1/chat/completions", body: { stream: true, max_tokens: 10 } });
  });
});

describe("errors", () => {
  it("ollama tells the user how to pull a missing model", async () => {
    const err = await collect(provider("ollama").chat({ model: "missing:7b", messages: [] })).catch((e: unknown) => e);
    expect((err as ProviderError).code).toBe("model_not_found");
    expect((err as ProviderError).message).toContain("ollama pull missing:7b");
  });

  it("openai reports a missing model", async () => {
    const err = await collect(provider("openai").chat({ model: "missing", messages: [] })).catch((e: unknown) => e);
    expect((err as ProviderError).code).toBe("model_not_found");
  });

  it("sends the API key and maps 401", async () => {
    const keyed = await startMockServer({ apiKey: "secret" });
    try {
      const ok = createProvider({ kind: "openai", baseUrl: `${keyed.url}/v1`, apiKey: "secret" });
      expect(await ok.listModels()).toEqual(["test-model"]);
      const bad = createProvider({ kind: "openai", baseUrl: `${keyed.url}/v1`, apiKey: "wrong" });
      const err = await bad.listModels().catch((e: unknown) => e);
      expect((err as ProviderError).code).toBe("unauthorized");
    } finally {
      await keyed.close();
    }
  });

  it("cancels a stream when the caller aborts", async () => {
    const slow = await startMockServer({ chatReply: "one two three four five six", chunkDelayMs: 50 });
    try {
      const ac = new AbortController();
      const p = createProvider({ kind: "ollama", baseUrl: slow.url });
      const got: string[] = [];
      const err = await (async () => {
        for await (const d of p.chat({ model: "test-model", messages: [], signal: ac.signal })) {
          got.push(d);
          ac.abort();
        }
      })().catch((e: unknown) => e);
      expect(got.length).toBe(1);
      expect((err as ProviderError).code).toBe("aborted");
    } finally {
      await slow.close();
    }
  });

  it("times out a slow request", async () => {
    const slow = await startMockServer({ chatReply: "a b c d e", chunkDelayMs: 400 });
    try {
      const p = createProvider({ kind: "openai", baseUrl: `${slow.url}/v1` });
      const err = await collect(p.chat({ model: "test-model", messages: [], timeoutMs: 300 })).catch((e: unknown) => e);
      expect((err as ProviderError).code).toBe("timeout");
    } finally {
      await slow.close();
    }
  });

  it.each<ProviderKind>(["ollama", "openai"])("%s: the timeout counts from the last chunk, not from the start", async (kind) => {
    // Six chunks 150 ms apart take about 900 ms in all, three times the 300 ms timeout.
    const steady = await startMockServer({ chatReply: "one two three four five six", chunkDelayMs: 150 });
    try {
      const p = createProvider({ kind, baseUrl: kind === "openai" ? `${steady.url}/v1` : steady.url });
      expect(await collect(p.chat({ model: "test-model", messages: [], timeoutMs: 300 }))).toBe("one two three four five six");
    } finally {
      await steady.close();
    }
  });
});

describe("hasModel", () => {
  it("matches exact names and implicit :latest", async () => {
    const { hasModel } = await import("../src/index.js");
    expect(hasModel(["devstral-small-2:latest"], "devstral-small-2")).toBe(true);
    expect(hasModel(["gpt-oss:20b"], "gpt-oss:20b")).toBe(true);
    expect(hasModel(["gpt-oss:20b"], "gpt-oss")).toBe(false);
    expect(hasModel(["granite4:micro"], "granite4:tiny")).toBe(false);
  });

  it("ollama sends num_ctx when contextTokens is set", async () => {
    server.requests.length = 0;
    await collect(provider("ollama").chat({ model: "chat-model", messages: [], contextTokens: 32768 }));
    expect(server.requests[0]).toMatchObject({ path: "/api/chat", body: { options: { num_ctx: 32768 } } });
  });

  it("ollama passes think and keep_alive, and reports thinking and usage separately from the reply", async () => {
    const thinker = await startMockServer({ models: ["thinker"], chatReply: "Hi there.", thinkingReply: "Plan the greeting." });
    try {
      const p = createProvider({ kind: "ollama", baseUrl: thinker.url });
      let thinking = "";
      let usage: ChatUsage | undefined;
      const reply = await collect(
        p.chat({
          model: "thinker",
          messages: [{ role: "user", content: "hi" }],
          think: true,
          keepAlive: "30m",
          onThinking: (d) => (thinking += d),
          onUsage: (u) => (usage = u),
        }),
      );
      expect(reply).toBe("Hi there.");
      expect(thinking).toBe("Plan the greeting.");
      expect(usage).toMatchObject({ promptTokens: 7, outputTokens: 2, tokensPerSecond: 2, prefillMs: 200, decodeMs: 1000 });
      expect(thinker.requests[0]).toMatchObject({ body: { think: true, keep_alive: "30m" } });

      thinking = "";
      await collect(p.chat({ model: "thinker", messages: [], think: false, onThinking: (d) => (thinking += d) }));
      expect(thinking).toBe("");

      await collect(p.chat({ model: "thinker", messages: [], think: "medium" }));
      expect(thinker.requests.at(-1)).toMatchObject({ body: { think: "medium" } });
      expect(thinker.requests[1]).toMatchObject({ body: { think: false } });
      expect(thinker.requests[1]?.body).not.toHaveProperty("keep_alive");
    } finally {
      await thinker.close();
    }
  });
});

describe("tool calling", () => {
  const tools = [
    {
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object" as const, properties: { path: { type: "string" } }, required: ["path"] },
    },
  ];

  describe.each(kinds)("%s", (kind) => {
    it("delivers tool calls with parsed arguments and sends tool results back", async () => {
      const srv = await startMockServer({
        chatReply: "Done.",
        toolCalls: [{ name: "read_file", arguments: { path: "src/a.ts" } }],
      });
      try {
        const baseUrl = kind === "openai" ? `${srv.url}/v1` : srv.url;
        const p = createProvider({ kind, baseUrl });
        let calls: import("../src/index.js").ToolCall[] = [];
        const text = await collect(
          p.chat({ model: "test-model", messages: [{ role: "user", content: "read it" }], tools, onToolCalls: (c) => (calls = c) }),
        );
        expect(text).toBe("");
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ name: "read_file", arguments: { path: "src/a.ts" } });
        expect(calls[0]!.id).toBeTruthy();

        const reply = await collect(
          p.chat({
            model: "test-model",
            tools,
            messages: [
              { role: "user", content: "read it" },
              { role: "assistant", content: "", toolCalls: calls },
              { role: "tool", content: "file body", toolCallId: calls[0]!.id, toolName: "read_file" },
            ],
          }),
        );
        expect(reply).toBe("Done.");
        const sent = srv.requests.at(-1)!.body as { tools: unknown[]; messages: Record<string, unknown>[] };
        expect(sent.tools[0]).toMatchObject({ type: "function", function: { name: "read_file" } });
        if (kind === "ollama") {
          expect(sent.messages[1]).toMatchObject({ tool_calls: [{ function: { name: "read_file", arguments: { path: "src/a.ts" } } }] });
          expect(sent.messages[2]).toMatchObject({ role: "tool", tool_name: "read_file", content: "file body" });
        } else {
          expect(sent.messages[1]).toMatchObject({
            tool_calls: [{ id: calls[0]!.id, type: "function", function: { name: "read_file", arguments: '{"path":"src/a.ts"}' } }],
          });
          expect(sent.messages[2]).toMatchObject({ role: "tool", tool_call_id: calls[0]!.id, content: "file body" });
        }
      } finally {
        await srv.close();
      }
    });
  });

  it("does not send tools when none are given", async () => {
    server.requests.length = 0;
    await collect(provider("ollama").chat({ model: "chat-model", messages: [{ role: "user", content: "x" }] }));
    expect(server.requests[0]!.body).not.toHaveProperty("tools");
  });
});


describe("catalog model thinking compatibility", () => {
  it.each([
    ["devstral-small-2:24b", "medium", undefined],
    ["devstral-small-2", true, undefined],
    ["mistral-small3.2:24b", false, undefined],
    ["nemotron-3-nano:30b", "medium", true],
    ["nemotron-3-nano:30b", false, false],
    ["gpt-oss:20b", "medium", "medium"],
    ["custom/model:latest", "medium", "medium"],
  ] as const)("normalizes %s with think=%s", async (model, think, expected) => {
    const mock = await startMockServer({ models: [model], chatReply: "ok" });
    try {
      const p = createProvider({ kind: "ollama", baseUrl: mock.url });
      expect(await collect(p.chat({ model, messages: [], think }))).toBe("ok");
      const body = mock.requests[0]!.body;
      if (expected === undefined) expect(body).not.toHaveProperty("think");
      else expect(body).toHaveProperty("think", expected);
    } finally {
      await mock.close();
    }
  });
});
