# NewCodingTool

A local-first AI coding assistant for VS Code that runs only open-weight models from US and EU labs, under licenses that are free for commercial use.

Status: **phase 0 (foundations)**. The extension connects to Ollama, a llama.cpp server or any OpenAI-compatible endpoint, and has a chat panel in the activity bar (multi-turn, streaming, collapsible thinking for reasoning models, tokens/s per reply). Autocomplete, inline edit and agent mode follow in phases 1 to 3.

## Layout

```
apps/vscode/          VS Code extension (commands, settings, status bar, logs)
packages/providers/   Ollama, llama.cpp and OpenAI-compatible clients behind one Provider interface
packages/manifest/    Model catalog, hardware profiles, JSON schema and policy checks
evals/                Eval task format and runner (runners arrive in phases 1 and 3)
```

## Develop

Needs Node 20+ and pnpm 10.

```sh
pnpm install
pnpm test          # unit tests (Vitest), no model needed
pnpm typecheck
pnpm lint
pnpm package       # builds apps/vscode/newcodingtool.vsix
pnpm test:vscode   # integration tests inside VS Code, against a mock backend
```

## Try it with a local model

```sh
ollama pull gpt-oss:20b
code --install-extension apps/vscode/newcodingtool.vsix
```

In VS Code run **NewCodingTool: Check Model Connection**, then open the NewCodingTool icon in the activity bar (or **NewCodingTool: Open Chat**). With `chat.model` left empty, the model comes from the hardware profile: Nemotron 3.5 Super (`ollama pull nemotron-3.5-super:120b`, 79 GB) on a 64 GB+ Mac. Settings live under `newcodingtool.*` (provider, endpoint, chat model, context size, thinking, keep-alive, autocomplete model). API keys for hosted endpoints are stored with **NewCodingTool: Set API Key for Endpoint** in VS Code's secret storage.

Phase 0 gate, against the real model:

```sh
NCT_LIVE=1 NCT_CHAT_MODEL=gpt-oss:20b pnpm test:vscode
```

## Model policy

`packages/manifest` enforces it in tests: every model must come from a US or EU lab and use Apache-2.0, MIT or OpenMDW. Autocomplete models must support fill-in-the-middle; agent models must support tool calling. Catalog entries marked `"verified": false` still need their Ollama tag or Hugging Face repo checked.
