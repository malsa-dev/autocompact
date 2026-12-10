# Changelog

## 0.1.0

- Initial public release of `@malsa-dev/autocompact`.
- Unified token threshold inspection and atomic updates for Claude Code (`settings.json` `autoCompactWindow` & `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`) and Codex (`config.toml` root-level `model_auto_compact_token_limit`).
- Automatic `.bak-autocompact` backup creation and `restore` command.
- Built-in `/autocompact` `SKILL.md` (`autocompact skill` and `autocompact install-skill`).
