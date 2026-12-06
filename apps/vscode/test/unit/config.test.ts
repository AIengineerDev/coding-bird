import { describe, expect, it } from "vitest";
import { apiKeySecretName, readSettings } from "../../src/config.js";

const reader = (values: Record<string, unknown>) => ({ get: <T>(k: string) => values[k] as T | undefined });

describe("readSettings", () => {
  it("uses defaults", () => {
    expect(readSettings(reader({}))).toEqual({
      provider: "ollama",
      endpoint: "http://127.0.0.1:11434",
      chatModel: "gpt-oss:20b",
      chatContextTokens: 32768,
      autocompleteModel: "",
      timeoutMs: 120_000,
    });
  });

  it("picks the default endpoint for the chosen provider", () => {
    expect(readSettings(reader({ provider: "llamacpp" })).endpoint).toBe("http://127.0.0.1:8080");
    expect(readSettings(reader({ provider: "openai" })).endpoint).toBe("http://127.0.0.1:8000/v1");
  });

  it("trims a custom endpoint and falls back on bad values", () => {
    const s = readSettings(reader({ provider: "bogus", endpoint: " http://box:11434/ ", requestTimeoutSeconds: 1, "chat.model": "  " }));
    expect(s.provider).toBe("ollama");
    expect(s.endpoint).toBe("http://box:11434");
    expect(s.timeoutMs).toBe(5_000);
    expect(s.chatModel).toBe("gpt-oss:20b");
  });

  it("keys API keys per endpoint", () => {
    expect(apiKeySecretName("https://a/v1")).not.toBe(apiKeySecretName("https://b/v1"));
  });
});
