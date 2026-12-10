# @malsa-dev/autocompact

**Zero-dependency CLI & coding-agent skill to inspect, configure, and restore auto-compact context thresholds across Claude Code and Codex.**

## Why

Claude Code stores its token-based auto-compact threshold in `~/.claude/settings.json` (`autoCompactWindow`) while Codex stores it at the root level of `~/.codex/config.toml` (`model_auto_compact_token_limit`). Editing both by hand without corrupting JSON/TOML, breaking multiline strings/arrays, or leaving conflicting `CLAUDE_CODE_AUTO_COMPACT_WINDOW` / `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` env overrides is error-prone.

`@malsa-dev/autocompact` updates both safely in one transactional command with TOML 1.0 span-preserving edits, automatic `.bak-autocompact` backups, symlink/no-op protection, and a ready-to-install `/autocompact` skill.

## Install

```bash
npm install -g @malsa-dev/autocompact
# or run directly
npx @malsa-dev/autocompact status
```

Requires Node.js `>= 20`. Zero runtime dependencies.

## Usage

```bash
# Inspect current settings (including env/modelSettings overrides)
autocompact status

# Set 500,000 tokens for both Claude Code and Codex (numbers <= 2000 default to k)
autocompact 500
autocompact 500k
autocompact 1m

# Target a single provider
autocompact 400 --claude
autocompact 64k --codex

# Disable or re-enable Claude Code auto-compaction (autoCompactEnabled)
autocompact off --claude
autocompact on --claude

# Set or clear Claude Code percentage override (preserves autoCompactWindow)
autocompact --pct 80
autocompact --pct default

# Reset thresholds back to provider defaults
autocompact default

# Preview any write, restore, or skill install without touching disk
autocompact 500 --dry-run
autocompact restore --dry-run
autocompact install-skill --target all --dry-run

# Restore previous config from .bak-autocompact backups
autocompact restore

# Install the /autocompact SKILL.md into Claude Code / Codex / Gemini skill folders
autocompact install-skill --target all
```

## Provider Bounds & Precedence

- **Claude Code (`settings.json`)**:
  - `autoCompactWindow` accepts **`100,000 .. 2,000,000`** tokens (Claude Code ignores values below `100,000`).
  - Setting or resetting a token window automatically cleans up conflicting `env.CLAUDE_CODE_AUTO_COMPACT_WINDOW` and `env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` entries.
  - Per-model `modelSettings.<model>.autoCompactWindow` entries take precedence over top-level `autoCompactWindow`; `status` and set commands surface explicit warnings when present.
  - `--pct <1..100|default>` modifies only `env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (a percentage of the active auto-compact window) without deleting `autoCompactWindow`.
  - `off` / `on` (`--claude`) toggles `autoCompactEnabled` (`false` vs unset default) without deleting your configured window.
- **Codex (`config.toml`)**:
  - Root-level `model_auto_compact_token_limit` accepts **`32,000 .. 2,000,000`** tokens (integer).
  - Requires `--codex` for values below `100,000`.

## Safety Guarantees

- **TOML 1.0 root scanner**: Accurately parses multiline basic/literal strings (`"""`, `'''`), nested arrays, inline tables, quoted keys, and dec/hex/oct/bin integers; edits by exact byte spans so UTF-8 BOM, mixed line endings, comments, and sub-tables stay untouched.
- **Lossless JSON formatting**: Preserves UTF-8 BOM, CRLF/LF, indentation, trailing newline, and integers exceeding `Number.MAX_SAFE_INTEGER`. Rejects malformed non-object roots or `env` values.
- **Transactional multi-file commit & backup integrity**: Validates all targets before writing; uses cooperative `.autocompact-<hash>.lock` (34-char) files to serialize concurrent `autocompact` runs (with token-verified stale-lock reclamation, optimistic SHA-256 freshness checks immediately before `rename` and rollback, and bounded Windows `EPERM`/`EACCES`/`EBUSY` rename retries); skips no-op writes, saves pre-change `.bak-autocompact` snapshots before updating targets, and rolls back both targets and backups on write failure (if rollback itself fails under an external lock, `CRITICAL` is surfaced while the pre-run snapshot remains in `.bak-autocompact` for targeted recovery).
- **Permissions & ACL preservation**: Preserves existing file POSIX mode bits and custom Windows DACLs across atomic `rename` (creating temp files locked down fail-closed before writing bytes, using absolute `System32` binaries on Windows so untrusted working directories and `PATH` shims cannot hijack or downgrade ACL operations), and restricts newly created config and `.bak-autocompact` backup files to owner-only permissions (`0600` on POSIX, current-user-only DACL on Windows).
- **Symlink defense**: Refuses to follow or overwrite symbolic links for target configs, backup files, and skill install paths.
- **Respects env overrides**: Honors `CLAUDE_CONFIG_DIR` and `CODEX_HOME` for both config editing and `install-skill`, and installs Gemini CLI skills to `~/.gemini/skills/autocompact/SKILL.md`.

## License

MIT — see [LICENSE](./LICENSE).
