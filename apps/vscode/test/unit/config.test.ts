import { describe, expect, it } from "vitest";
import { agentThinking, apiKeySecretName, defaultChatModel, readSettings } from "../../src/config.js";

const reader = (values: Record<string, unknown>) => ({ get: <T>(k: string) => values[k] as T | undefined });

describe("readSettings", () => {
  it("uses defaults", () => {
    expect(readSettings(reader({}))).toEqual({
      provider: "ollama",
      endpoint: "http://127.0.0.1:11434",
      chatModel: "",
      chatModelFromProfile: false,
      chatContextTokens: 32768,
      chatThink: true,
      chatThinkEveryStep: true,
      chatThinkLevel: "medium",
      chatKeepAlive: "30m",
      chatAgent: true,
      chatMaxSteps: 80,
      chatPermissions: "ask",
      chatBrowserPath: "",
      autocompleteModel: "",
      timeoutMs: 120_000,
    });
  });

  it("maps the thinking settings to the agent's think value and mode", () => {
    const t = (chatThink: boolean, chatThinkEveryStep: boolean, chatThinkLevel: "full" | "medium") =>
      agentThinking({ chatThink, chatThinkEveryStep, chatThinkLevel });
    expect(t(true, true, "full")).toEqual({ think: true, mode: "always" });
    expect(t(true, true, "medium")).toEqual({ think: "medium", mode: "always" });
    expect(t(true, false, "medium")).toEqual({ think: true, mode: "adaptive" });
    expect(t(false, true, "medium")).toEqual({ think: false, mode: "always" });
    expect(readSettings(reader({ "chat.thinkLevel": "full" })).chatThinkLevel).toBe("full");
    expect(readSettings(reader({ "chat.thinkLevel": "bogus" })).chatThinkLevel).toBe("medium");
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
    expect(s.chatModel).toBe("");
  });

  it("uses the hardware profile's chat model unless the user set one", () => {
    const profile = { chatModel: "nemotron-3.5-super:120b" };
    expect(readSettings(reader({}), profile)).toMatchObject({ chatModel: "nemotron-3.5-super:120b", chatModelFromProfile: true });
    expect(readSettings(reader({ "chat.model": "devstral-small-2" }), profile)).toMatchObject({
      chatModel: "devstral-small-2",
      chatModelFromProfile: false,
    });
  });

  it("reads thinking and keep-alive options", () => {
    expect(readSettings(reader({ "chat.think": false, "chat.keepAlive": " 5m " }))).toMatchObject({
      chatThink: false,
      chatKeepAlive: "5m",
    });
  });

  it("keys API keys per endpoint", () => {
    expect(apiKeySecretName("https://a/v1")).not.toBe(apiKeySecretName("https://b/v1"));
  });
});

describe("automatic model scope", () => {
  it("uses defaults only for local, bounded-context Ollama", () => {
    expect(defaultChatModel(reader({}), "gpt-oss:20b")).toBe("gpt-oss:20b");
    for (const values of [{ endpoint: "https://team.example:11434" }, { provider: "openai" }, { "chat.contextTokens": 65536 }]) {
      expect(defaultChatModel(reader(values), "nemotron-3.5-super:120b")).toBeUndefined();
    }
  });
});
