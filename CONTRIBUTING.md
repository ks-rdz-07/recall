# Contributing to Recall

Thanks for helping. This guide covers setup, the code layout, and the rules every change must follow.

## Development setup

Requires Node.js 22.13 or newer. The desktop app also needs a Rust toolchain.

```sh
npm link                                      # puts the recall CLI from this checkout on your PATH
claude plugin marketplace add <this folder>   # then: claude plugin install recall@recall
cd viewer && npm ci && npm run build && recall viewer --dir .
```

## Tests

```sh
npm test                                   # core: node:test suite against a temp RECALL_HOME
cd viewer && npx tsc --noEmit && npm run build
cd desktop && cargo test --locked
```

## Project layout

| Path | Purpose |
| ---- | ------- |
| `plugin/scripts/` | CLI, hook handler, MCP server, compression, SQLite store (zero runtime dependencies) |
| `plugin/hooks/` | Claude Code hook wiring |
| `tests/` | Core test suite |
| `viewer/` | Next.js web viewer (read-only) |
| `desktop/` | Tauri tray app |
| `assets/` | Logo and README screenshots (demo data only) |

## Rules

- The core (`plugin/`) has no runtime dependencies. Keep it that way; discuss any dependency in an issue first.
- New logic needs a test in `tests/`.
- Hooks must never break a Claude Code session: catch, log, exit 0, and keep slow work in the background.
- Never send memory, prompts or paths anywhere new. Changes to what leaves the machine need an issue first.
- Use demo data only in screenshots, fixtures and examples (projects like `storefront-api`, no real names).

## Branches and pull requests

1. Fork the repository, or create a branch if you have write access.
2. Keep each pull request to one change.
3. Run the tests before you push.
4. Fill in the pull request template. Attach screenshots for viewer changes.
5. Open the pull request against `main`.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/): `type(scope): summary`, for example
`fix(hooks): keep pending events after a failed batch`. Common types: `feat`, `fix`, `docs`, `test`,
`refactor`, `chore`, `ci`.

## Sign-off (DCO)

Every commit needs a `Signed-off-by` line. Add it with `git commit -s`. The sign-off certifies the
Developer Certificate of Origin for that commit.

## License

The project is licensed under the MIT License (see `LICENSE`). Contributions are accepted under the same
license: by submitting a change, you agree that it is licensed under MIT.

## Conduct and security

Participation is governed by `CODE_OF_CONDUCT.md`. Report security problems privately as described in
`SECURITY.md`, not in public issues.

## What happens after you open a pull request

- `main` is protected by a ruleset: nobody pushes to it directly. Work on a branch (or a fork) and open a PR.
- Required checks must pass: core tests (Linux and Windows), viewer build, desktop tests, npm audit,
  cargo-audit, gitleaks, the ClamAV and binary check, and CodeQL. Pull requests may not add executables or
  archives (`.exe`, `.dll`, `.zip`…). Binary files are allowed only under `assets/` and `desktop/icons/`.
- On a first-time contributor's PR, workflows wait until a maintainer approves running them.
- Once approved, a maintainer turns on **Enable auto-merge**, and GitHub squash-merges when everything is green.
