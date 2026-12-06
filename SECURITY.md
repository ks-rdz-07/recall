# Security Policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| 1.2.x   | Yes       |
| 1.1.x   | No        |
| 1.0.x   | No        |

## Reporting a vulnerability

Do not open a public issue or pull request for a security problem.

Report it privately with **Report a vulnerability** on the Security tab of this repository
(GitHub private vulnerability reporting).

Please include:

- The Recall version (`recall --version`), your OS and your Node.js version.
- Steps to reproduce, and the impact you expect.
- The file, command or hook involved, if you know it.
- A proof of concept, kept to the minimum needed. Do not include real memory, transcripts or keys.

We aim to acknowledge every report within 7 days.

## Security model

- **Local storage.** Everything Recall keeps is in one SQLite file, `~/.recall/recall.db` (or `RECALL_HOME`).
  There is no server, no account and no telemetry.
- **What leaves the machine.** Compression runs the `claude` CLI with your own Claude login, so the tool
  events of a session go to Anthropic, as they already do when Claude Code runs. Once a day Recall asks the
  public npm registry for the latest version number; it sends nothing about you or your memory. Turn that off
  with `recall config updateCheck false`.
- **Redaction.** Text inside `<private>…</private>` is replaced before it is stored, and injected
  `<system-reminder>` blocks are stripped. Capture can be turned off globally or per project.
- **Prebuilt viewer.** Unless `viewerAuto` is off, the first session downloads `recall-viewer.tgz` for the installed version from this repository's GitHub release over HTTPS and runs it with Node. Release files are built in GitHub Actions, scanned with ClamAV before upload, and listed with SHA-256 sums in `SHA256SUMS.txt`.
- **Viewer.** The web viewer has no login, so it listens on `127.0.0.1` only and opens the database
  read-only (`PRAGMA query_only`). Project names do not appear in its URLs.
- **claude-mem import.** The import opens `~/.claude-mem/claude-mem.db` read-only.
- **Hooks.** Hook failures are logged to `~/.recall/recall.log` and never stop a Claude Code session.
  Slow work (compression, starting the viewer, the version check) runs in detached background processes.
