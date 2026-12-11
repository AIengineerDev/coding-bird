# Coding Bird

**A free AI coding agent for VS Code that runs on your own machine.**

Coding Bird is a chat panel and coding agent powered by open-weight models that you run locally with [Ollama](https://ollama.com). Your code never leaves your computer, there is no account to create, and there is nothing to pay. It works offline once a model is downloaded.

Every model Coding Bird recommends comes from a US or EU lab and uses a license that allows commercial use (Apache 2.0, MIT or OpenMDW).

## Features

- **Agent that knows your project.** The model lists, reads and searches files in your workspace, and looks at git status, the diff of your branch against its base, the log and individual commits.
- **Follows your coding standards.** Each conversation starts with the workspace's own instructions: `AGENTS.md`, `CLAUDE.md`, Copilot and Cursor rules, `CONTRIBUTING.md` and similar files, plus a list of your lint and format configs.
- **Edits files and runs commands**, such as your linter and tests, so it can check its own work.
- **You stay in control.** A selector in the panel sets what the agent may do:
  - **Read only**: it can read and search, nothing else.
  - **Ask first** (default): every edit and command waits for Apply or Run.
  - **Auto-edit**: edits apply straight away, commands wait for your OK.
  - **Auto**: edits and commands run straight away. Risky commands (push, deploy, `rm -rf`, `sudo`, network access) always ask.
- **Undo with Cmd+Z / Ctrl+Z.** Edits go through VS Code, so you can undo them in any open file.
- **Keeps secrets out.** The tools never read files that usually hold secrets (`.env*` except examples, keys, certificates, `.npmrc`, service-account JSON) and cannot reach outside the workspace folder.
- **Shows its thinking.** Reasoning models show their thoughts in a collapsible section, with tokens per second for each reply.
- **Bring your own backend.** Ollama by default, or a llama.cpp server, or any OpenAI-compatible endpoint (vLLM, SGLang, LM Studio, a team GPU box).

## Getting started

### 1. Install Ollama

Download Ollama from [ollama.com/download](https://ollama.com/download) for macOS, Windows or Linux, and start it.

### 2. Download a model that fits your machine

| Your machine | Model | Download | Command |
| --- | --- | --- | --- |
| Mac with 96 GB or more, or a GPU box with 80 GB+ | **Nemotron 3.5 Super** (NVIDIA, 120B, 12B active) | about 79 GB | `ollama pull nemotron-3.5-super:120b` |
| Mac with 32 GB or more, or a 24 GB GPU | **Muse Glimmer 30B** (Meta, Apache 2.0) | about 18 GB | `ollama pull muse-glimmer:30b` |

Nemotron 3.5 Super is the strongest choice: it finished all tasks in our agent tests and runs at about 50 tokens per second on an M4 Max. With a 64K context it needs about 80 GB of memory. Muse Glimmer 30B is the pick for smaller machines.

### 3. Point Coding Bird at the model

On a Mac with 64 GB or more, Coding Bird uses Nemotron 3.5 Super unless you choose another model (on a 64 GB Mac it is a tight fit, so Muse Glimmer 30B is the safer pick). To choose a model, open **Settings** and set **Coding Bird › Chat: Model** to the model you pulled, for example:

```json
{
  "codingbird.chat.model": "muse-glimmer:30b",
  "codingbird.chat.contextTokens": 65536
}
```

A bigger context lets the agent keep more of your project in view, but uses more memory. 32K is the default; 64K works well for agent tasks if you have the memory.

### 4. Start coding

Run **Coding Bird: Check Model Connection** from the Command Palette, then click the bird in the activity bar (or run **Coding Bird: Open Chat**) and ask away. The first message takes longer while the model loads into memory.

## Settings

All settings live under `codingbird.*`:

| Setting | Default | What it does |
| --- | --- | --- |
| `provider` | `ollama` | `ollama`, `llamacpp` or `openai` (any OpenAI-compatible endpoint) |
| `endpoint` | backend default | Base URL, e.g. `http://127.0.0.1:11434` for Ollama |
| `chat.model` | from your hardware | Model name as the backend knows it (`ollama list`) |
| `chat.contextTokens` | `32768` | Context window in tokens |
| `chat.permissions` | `ask` | `readOnly`, `ask`, `autoEdit` or `auto` |
| `chat.agent` | `true` | Let the model use workspace tools |
| `chat.maxSteps` | `80` | Most tool steps per message before the panel offers Continue |
| `chat.think` | `true` | Let reasoning models think before answering (Ollama) |
| `chat.thinkLevel` | `medium` | `full` or `medium` reasoning per step |
| `chat.keepAlive` | `30m` | How long Ollama keeps the model loaded |

For a hosted or team endpoint, store its API key with **Coding Bird: Set API Key for Endpoint**. Keys are kept in VS Code's secret storage.

## Privacy

With a local backend, everything stays on your machine. Coding Bird collects no telemetry and talks only to the endpoint you configure.

## Coming next

Inline autocomplete with fill-in-the-middle models, and inline edits.

## Feedback

Found a bug or have an idea? Open an issue on [GitHub](https://github.com/AIengineerDev/coding-bird/issues).

## License

[MIT](https://github.com/AIengineerDev/coding-bird/blob/main/LICENSE)
