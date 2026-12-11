# Coding Bird

A local-first AI coding assistant for VS Code that runs only open-weight models from US and EU labs, under licenses that are free for commercial use.

Status: **0.1.0, first public release** (marketplace page text: [apps/vscode/README.md](apps/vscode/README.md)). The extension connects to Ollama, a llama.cpp server or any OpenAI-compatible endpoint, and has a chat panel in the activity bar (multi-turn, streaming, collapsible thinking for reasoning models, tokens/s per reply). The chat model works on the open workspace by itself, like a coding agent: it lists, reads and searches files, looks at git status, the branch diff against its base, log and commits, edits and creates files, and runs commands such as the project's lint and tests. A selector in the panel sets what it may do: Read only, Ask first (the default: every edit and command waits for Apply or Run in the panel), Auto-edit, or Auto. Risky commands (push, deploy, rm -rf, sudo, network) always ask. Edits go through VS Code, so in a file open in the editor Cmd+Z undoes them. It starts each conversation with the workspace's own instructions (CLAUDE.md, AGENTS.md, Copilot and Cursor rules, CONTRIBUTING, coding standards) and a list of its lint and format configs. Autocomplete and inline edit follow in phases 1 and 2.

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
pnpm package       # builds apps/vscode/coding-bird.vsix
pnpm test:vscode   # integration tests inside VS Code, against a mock backend
```

## Try it with a local model

```sh
ollama pull gpt-oss:20b
code --install-extension apps/vscode/coding-bird.vsix
```

In VS Code run **Coding Bird: Check Model Connection**, then open the Coding Bird icon in the activity bar (or **Coding Bird: Open Chat**). With `chat.model` left empty, the model comes from the hardware profile: Nemotron 3.5 Super (`ollama pull nemotron-3.5-super:120b`, 79 GB) on a 64 GB+ Mac. Settings live under `codingbird.*` (provider, endpoint, chat model, context size, thinking, keep-alive, workspace tools on or off, permissions, step limit, autocomplete model). The tools never read files that usually hold secrets (`.env*` except examples, keys, certificates, `.npmrc`, service-account JSON) and can't reach outside the workspace folder. API keys for hosted endpoints are stored with **Coding Bird: Set API Key for Endpoint** in VS Code's secret storage.

Phase 0 gate, against the real model:

```sh
NCT_LIVE=1 NCT_CHAT_MODEL=gpt-oss:20b pnpm test:vscode
```

## Model policy

`packages/manifest` enforces it in tests: every model must come from a US or EU lab and use Apache-2.0, MIT or OpenMDW. Autocomplete models must support fill-in-the-middle; agent models must support tool calling. Catalog entries marked `"verified": false` still need their Ollama tag or Hugging Face repo checked.

## Publish

`pnpm package` builds `apps/vscode/coding-bird.vsix`. Upload it by hand at <https://marketplace.visualstudio.com/manage>, or run the **Publish** workflow in GitHub Actions, which publishes to the VS Code Marketplace (Trusted Publishing, no token) and to Open VSX (secret `OVSX_PAT`). Bump `version` in `apps/vscode/package.json` and add a `CHANGELOG.md` entry first.
