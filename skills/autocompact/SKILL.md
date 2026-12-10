---
name: autocompact
description: >-
  Configure or inspect the auto-compact context token threshold (e.g. `/autocompact 500` sets 500k tokens) for Claude Code and Codex. Use whenever the user invokes `/autocompact` or asks to change the auto-compact token limit.
---

# /autocompact — Configure Auto-Compact Context Threshold

When the user invokes `/autocompact <value>` (e.g. `/autocompact 500`, `/autocompact 500k`, `/autocompact default`, `/autocompact`), run `@malsa-dev/autocompact` to inspect or safely update the auto-compact token limit across Claude Code and Codex.

## Commands

- Inspect current settings (including env and `modelSettings` overrides):
  ```bash
  npx @malsa-dev/autocompact status
  ```
- Set token threshold (plain numbers `<= 2000` automatically interpret as `k`, so `500` = `500,000` tokens; Claude Code minimum is `100k`, Codex minimum is `32k`):
  ```bash
  npx @malsa-dev/autocompact 500
  npx @malsa-dev/autocompact default
  npx @malsa-dev/autocompact 400 --claude
  npx @malsa-dev/autocompact 64k --codex
  ```
- Disable / re-enable Claude Code auto-compaction (`autoCompactEnabled`):
  ```bash
  npx @malsa-dev/autocompact off --claude
  npx @malsa-dev/autocompact on --claude
  ```
- Set or clear Claude Code percentage override without removing `autoCompactWindow`:
  ```bash
  npx @malsa-dev/autocompact --pct 80
  npx @malsa-dev/autocompact --pct default
  ```
- Restore previous backup:
  ```bash
  npx @malsa-dev/autocompact restore
  ```

## Target Files & Notes

- **Claude Code**: `${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json` (`autoCompactWindow`, `autoCompactEnabled`, `env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`)
- **Codex**: `${CODEX_HOME:-~/.codex}/config.toml` (root-level `model_auto_compact_token_limit`)
- Backups are written automatically as `*.bak-autocompact` only when a change actually succeeds.
- Changes take effect in **new sessions** (or after restarting the provider).
