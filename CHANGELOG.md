# Changelog

## Unreleased

- Desktop app: the tray menu opens the viewer on the `viewerPort` from settings instead of always 7777.

## 1.2.1 (2026-12-07)

- The session start message links the overview until a project has stored memory, instead of a project page that does not exist yet.
- The prebuilt viewer no longer bundles the image library (sharp): about 3 MB to download instead of 11 MB.

## 1.2.0 (2026-12-07)

- The viewer works out of the box: the first session downloads the prebuilt viewer for the installed version from the GitHub release and starts it. No clone or build needed. Turn off with `recall config viewerAuto false`.
- Each release ships a Windows installer for the desktop app.
- Release files are scanned with ClamAV before they are published, with SHA-256 sums attached.
- `recall status` and the viewer no longer show the database location.

## 1.1.2 (2026-12-07)

- `recall upgrade` installs the exact new version (npm can serve a cached "latest" right after a release)
  and no longer prints a Node DEP0190 warning.

## 1.1.1 (2026-12-07)

- Releases publish to npm automatically when a version bump merges into main (npm trusted publishing).
- `npm version patch|minor|major` keeps package.json and both plugin manifests in step.
- CI: CodeQL steps pinned to one version; label-triggered auto-merge removed.
- README: this version supports Claude Code only; other AI coding agents are in progress.

## 1.1.0 (2026-12-07)

- The viewer starts on its own at session start once `recall viewer --dir <path>` has been run, and the
  session start message links the current project's page.
- Viewer URLs carry a hashed project id instead of the folder name.
- Sessions record their working folder; the project page header shows it.
- Overview page: welcome card, token figures (memory size, per-session context, compression use) and
  install details.
- Compression records its token use and how much raw tool output it compressed.
- Daily check for a newer version, shown at session start and in `recall status`; `recall upgrade`
  updates the CLI and the Claude Code plugin.
- The viewer moved to port 7777 and listens on `127.0.0.1` only.
- The CLI works when started through a symlink (`npm link`).
- Published to npm as `@radaz-tech/recall`.

## 1.0.1 (2026-12-07)

- README logo loads from jsDelivr so it shows on npm.

## 1.0.0 (2026-12-05)

- First release: hooks, compression into observations and summaries, SQLite full-text search, MCP tools,
  CLI, claude-mem import, web viewer and Tauri tray app.
