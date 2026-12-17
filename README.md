<p align="center"><img src="https://cdn.jsdelivr.net/npm/@radaz-tech/recall/assets/logo.svg" width="96" alt="Recall logo"></p>

<h1 align="center">Recall</h1>
<p align="center">Persistent memory for Claude Code. Each session picks up where the last one stopped.</p>
<p align="center">
  <a href="https://www.npmjs.com/package/@radaz-tech/recall"><img src="https://img.shields.io/npm/v/@radaz-tech/recall?label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@radaz-tech/recall"><img src="https://img.shields.io/npm/dm/@radaz-tech/recall?label=npm%20downloads" alt="npm downloads per month"></a>
  <a href="https://github.com/ks-rdz-07/recall/releases"><img src="https://img.shields.io/github/downloads/ks-rdz-07/recall/total?label=release%20downloads" alt="GitHub release downloads"></a>
  <a href="https://hits.sh/github.com/ks-rdz-07/recall/"><img src="https://hits.sh/github.com/ks-rdz-07/recall.svg?label=views" alt="Repository views"></a>
  <a href="https://github.com/ks-rdz-07/recall/actions/workflows/ci.yml"><img src="https://github.com/ks-rdz-07/recall/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/ks-rdz-07/recall/stargazers"><img src="https://img.shields.io/github/stars/ks-rdz-07/recall" alt="GitHub stars"></a>
  <img src="https://img.shields.io/node/v/@radaz-tech/recall" alt="Node version">
  <a href="https://github.com/ks-rdz-07/recall/blob/main/LICENSE"><img src="https://img.shields.io/github/license/ks-rdz-07/recall" alt="License: MIT"></a>
</p>
<div align="center">

[![M8ven Score](https://m8ven.ai/badge/mcp/ks-rdz-07-recall-pqugce?v=64de4b5a683f295df3bce44a4e8cb836)](https://m8ven.ai/mcp/ks-rdz-07-recall-pqugce?s=readme)

</div>

---

Recall watches what Claude does in a session (the prompts and tool calls). At the end of each turn it compresses that activity into short, searchable **observations** and a **session summary**. The next session in the same folder starts with that memory injected, and Claude can search older memory through MCP tools.

Everything lives in one local SQLite file. There are no background services to keep alive and no vector server, and the core has zero npm dependencies.

> **Supported agents:** this first version works with **Claude Code** only. Support for other AI coding agents is in progress.

## What's in the box

| Part | What it does |
|---|---|
| `plugin/` | Claude Code plugin with hooks, an MCP server and the `recall` CLI (Node ≥ 22.13, zero dependencies) |
| `viewer/` | Next.js web viewer on `localhost:7777`: overview, live feed, search, project pages |
| `desktop/` | Tauri tray app. It spots new Claude sessions, asks whether to record them, and lets you browse memory by project and date |

## How it works

```
UserPromptSubmit ─► prompt saved
PostToolUse      ─► tool event saved (raw, pending)
Stop             ─► background process: pending events → claude -p (Haiku) → observations + summary
SessionStart     ─► recent summaries + observations for this folder injected as context
MCP              ─► recall_search · recall_get · recall_recent
```

- **Storage:** `~/.recall/recall.db` (set `RECALL_HOME` to move it), SQLite in WAL mode, with FTS5 full-text search ranked by BM25.
- **Compression:** uses your own Claude login via the headless `claude` CLI, so no API key is needed. Failed batches stay pending and are retried at the next turn or session start. A crash never loses events.
- **Privacy:** anything inside `<private>…</private>` is replaced before it is stored. Injected `<system-reminder>` blocks are stripped. Capture can be turned off globally or per project. The only network call besides compression is a once-a-day version check against the public npm registry (it sends nothing about you or your memory); turn it off with `recall config updateCheck false`.
- **Projects:** memory is keyed by the working folder's name.

## Install

```bash
# in Claude Code
/plugin marketplace add <path-or-git-url-of-this-repo>
/plugin install recall@recall
```

Restart Claude Code. That's it: memory builds as you work.

Optional: put the CLI on your PATH with `npm i -g @radaz-tech/recall` (or `npm link` in the repo root) (or run `node plugin/scripts/recall.mjs`).

## CLI

```
recall status                     what Recall is doing right now
recall search <words>             full-text search  [--project p] [--type t]
recall recent [--today|--week]    latest observations
recall show <id...>               full detail
recall context                    preview what the next session here will see
recall projects                   per-project counts and activity bars
recall on | off [--project p|--here]
recall record <transcript.jsonl>  save memory from a past session, offline
recall sessions                   Claude transcripts that can be recorded
recall compress                   process pending events now
recall config [key] [value]       show or change settings
recall import [--from db]         copy memory from claude-mem; re-run to sync new rows
recall export [--out file]        JSON export
recall forget --project p --yes   delete a project's memory
recall doctor                     check Node, FTS5, the claude CLI and the plugin
recall upgrade                    update the CLI and the Claude Code plugin to the latest version
recall viewer [--dir path]        start the web viewer, print this project's page
```

## Moving over from claude-mem

```bash
recall import
```

The import opens `~/.claude-mem/claude-mem.db` **read-only** and copies observations and session summaries, keeping their original timestamps. It records which rows it has copied, so running it again only adds new rows. You can keep both tools side by side while you switch, then uninstall the old one.

## Settings

`~/.recall/settings.json`. Change values with `recall config <key> <value>`.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | global capture switch |
| `projects` | `{}` | per-project override, `{"my-repo": "off"}` |
| `model` | `haiku` | model used for compression |
| `claudePath` | `claude` | path to the Claude CLI |
| `contextObservations` | `25` | observations injected at session start |
| `contextSummaries` | `3` | summaries injected at session start |
| `contextMaxChars` | `10000` | cap on injected context |
| `maxEventChars` | `4000` | per tool input/output before compression |
| `skipTools` | TodoWrite, … | tools never recorded |
| `viewerAuto` | `true` | download this version's prebuilt viewer once and start it at session start |
| `viewerDir` | `""` | development: run the viewer from this checkout instead of the prebuilt one |
| `viewerPort` | `7777` | viewer port |
| `updateCheck` | `true` | daily check for a newer version, shown at session start and in `recall status` |

## Viewer

Nothing to set up: the first session after installing downloads the prebuilt viewer for your Recall version (from the GitHub release, about 3 MB) into `~/.recall/viewer/`, then starts it at every session start if it is not running. It listens on `http://localhost:7777` only.

```bash
recall viewer                      # start it now and print this project's page
recall config viewerAuto false     # never download or start it
recall viewer --dir <checkout>/viewer   # development: run your own build instead
```

Each project gets its own page; the session start message links it. URLs carry a hashed project id, not the folder name.

## Desktop app

Windows: download `Recall-Desktop-<version>-setup.exe` from the [latest release](https://github.com/ks-rdz-07/recall/releases/latest). The installer is not code-signed yet, so Windows SmartScreen may ask you to confirm. macOS and Linux builds are not available yet.

```bash
cd desktop && npx @tauri-apps/cli@2 build     # build the installer yourself
```

## Development

```bash
npm test            # node:test suite, uses a temp RECALL_HOME
```

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately as described in [SECURITY.md](SECURITY.md). Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Contributors

Thanks to everyone who has contributed to Recall.

<a href="https://github.com/ks-rdz-07/recall/graphs/contributors"><img src="https://contrib.rocks/image?repo=ks-rdz-07/recall" alt="Contributors"></a>

## License

MIT
