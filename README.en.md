# TianGong · Cat Ride Dragon

[中文](README.md) · [Fork notice](NOTICE-FORK.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

This community fork connects Antigravity 2.0 to the official Codex CLI. You choose what to share, where edits happen and when to bring reviewed changes back. The integration is off by default.

## Install and check the source

Use Node.js 22.13 or newer. The fork shares the `tiangong` plugin ID and directory with upstream. Finish active runs, back up the plugin and user data separately and close the host before switching versions. Use only a published release for this fork.

**One-line request for your installation agent**

> Download tiangong-v*.zip from https://github.com/erii08110821/TianGong-cat-ride-dragon/releases/latest, verify the source and version, wait for backup confirmation before replacing an existing installation, and put the contents of the tiangong-v*/ folder in ~/.gemini/config/plugins/tiangong/ while preserving user data and other plugins. Stop if the asset is missing.

For manual installation, follow the same layout. Place `plugin.json` directly in `tiangong/`. Refresh Antigravity and check the fork and version in the About panel. No compilation or `node_modules` is required. By default, the plugin checks for updates at startup. Idle auto-install is off by default. The `.bundle.gz.sha256` digest covers the update `.bundle.gz` only. If no release is available, use the [isolated source checks](CONTRIBUTING.md).

## First task

1. Install Git and the official Codex CLI. Sign in locally. Run Doctor in Settings › Agent Guards and Orchestration. Doctor checks the environment and login status. It does not grant repository access. Enable Cat Ride Dragon only after reviewing what code and context the model will receive. From the plugin root, grant trust for the exact project with `node dist/catdragon-cli.mjs trust --workspace "<repo>" --json`. Append `--revoke` to withdraw trust.
2. Choose a mode. Project policy may tighten your choice. Review every verification command because it can run in your source checkout.

| Mode | Where edits happen | When to use it |
| --- | --- | --- |
| `in-place` (default) | Directly in the source checkout | You accept immediate edits |
| `worktree` | Detached Git checkout at HEAD, then explicit `apply --verify` | Inputs are committed and the write scope is clean |
| `patch-only` | Read-only execution produces a patch for an explicit application | You want to inspect a patch first |

A worktree shares Git metadata. Uncommitted files and local dependencies stay behind. In a practice repository with `src/demo.js`, try this request.

> /ride-dragon Use worktree mode. Add a one-line comment to the exported function in src/demo.js only. Verify with node --check src/demo.js. Show me the contract and context before dispatch, then the complete diff and verification result before applying changes. Wait for my approval at each step. Leave changes uncommitted.

3. Check `status` and `audit` for the current run, round and candidate digest. Follow the [review protocol](skills/ride-dragon/SKILL.md). For a worktree, pass the bound verdict to `apply --verify`, verify in the source checkout and only then `approve`. Optional blueprint integration requires an approved `catdragon` slice and a reservation from its root session. Independent acceptance follows handoff.
4. On a conflict, stop and preserve human edits. Check HEAD, index, writeback journal and backups. A failed verification stays `APPLIED`. Fix the environment and retry the same verdict to verify again. Use a whole-run `rollback` before reworking code. If the target changed again, request human reconciliation. Retry `audit --cleanup` only after checking outstanding edits.

## Diagnostics and switching back

Guards and Capabilities shows totals across local workspaces and the last 20 runs. Incomplete counts are lower bounds. Export redacted diagnostics for status, mode, pending cleanup and error categories. Inspect the export before sharing it privately. Keep raw transcripts and patches local.

To return to an earlier build or upstream, stop dispatching, resolve pending runs, worktrees and blueprint reservations, preserve evidence and disable the module. Exit the host and restore the matching backup. Older versions may treat unknown modes as in-place. For upstream sync, merge a reviewed upstream tag on a separate branch, preserve fork identity and run the [integration checklist](docs/upstream-map.md).

## Source and credits

Copyright (C) 2026 jlxzl. Based on `jlxzl/TianGong` v1.0.1 (`05cba78`). Modified by the maintainers of `erii08110821/TianGong-cat-ride-dragon` on 2026-12-17 and 2026-12-18. The repository and combined plugin use [GPL-3.0-only](LICENSE). The standalone core retains its [MIT license](packages/cat-ride-dragon/LICENSE). Match the release tag to its source archive. See [Windows compatibility notes](docs/codex-cli-compat.md) for historical observations.
