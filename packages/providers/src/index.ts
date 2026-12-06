import { LlamaCppProvider } from "./llamacpp.js";
import { OllamaProvider } from "./ollama.js";
import { OpenAICompatibleProvider } from "./openai.js";
import type { Provider, ProviderConfig, ProviderKind } from "./types.js";

export * from "./types.js";
export { LlamaCppProvider } from "./llamacpp.js";
export { OllamaProvider } from "./ollama.js";
export { OpenAICompatibleProvider } from "./openai.js";

export const DEFAULT_BASE_URLS: Record<ProviderKind, string> = {
  ollama: "http://127.0.0.1:11434",
  llamacpp: "http://127.0.0.1:8080",
  openai: "http://127.0.0.1:8000/v1",
};

export function createProvider(config: ProviderConfig): Provider {
  switch (config.kind) {
    case "ollama":
      return new OllamaProvider(config);
    case "llamacpp":
      return new LlamaCppProvider(config);
    case "openai":
      return new OpenAICompatibleProvider(config);
    default: {
      const never: never = config.kind;
      throw new Error(`Unknown provider kind: ${String(never)}`);
    }
  }
}

/**
 * True when `name` is in the backend's model list. Ollama lists "devstral-small-2:latest"
 * for a model pulled as "devstral-small-2", so an untagged name also matches ":latest".
 */
export function hasModel(models: string[], name: string): boolean {
  return models.includes(name) || (!name.includes(":") && models.includes(`${name}:latest`));
}

/** Collects a streamed chat reply into one string. */
export async function collect(stream: AsyncIterable<string>): Promise<string> {
  let out = "";
  for await (const delta of stream) out += delta;
  return out;
}
