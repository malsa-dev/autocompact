#!/usr/bin/env node
import { existsSync, readFileSync, rmdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLAUDE_MIN_TOKENS,
  CODEX_MIN_TOKENS,
  assertSafeFilePath,
  atomicWriteBuffer,
  canonicalPathKey,
  claudeConfigDir,
  codexHomeDir,
  commitPlans,
  commitRestorePlans,
  defaultClaudeSettingsPath,
  defaultCodexConfigPath,
  formatTokens,
  mkdirTrackCreated,
  parsePctSpec,
  parseTokenSpec,
  planClaudeUpdate,
  planCodexUpdate,
  planRestoreBackup,
  readClaudeStatus,
  readCodexStatus,
  readCurrentSha256,
  resolveCanonicalRealPath,
  sha256Buf,
  toWinFsPath,
  unlinkWithRetry,
} from '../src/autocompact.mjs';

const BIN_PATH = fileURLToPath(import.meta.url);
const PKG_DIR = dirname(dirname(BIN_PATH));
const PKG = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8'));

const HELP = `autocompact v${PKG.version} — Configure auto-compact token thresholds for Claude Code and Codex

Usage:
  autocompact [status] [--claude-path <file>] [--codex-path <file>] [--json]
      Inspect current auto-compact settings across Claude Code and Codex.

  autocompact <value> [--claude] [--codex] [--dry-run] [--create] [--json]
      Set auto-compact token threshold (numbers <= 2000 default to k, e.g. 500 -> 500,000).
      Range: Claude Code 100k..2M, Codex 32k..2M.
      Examples: 500 | 500k | 500000 | 1m | default

  autocompact off|on --claude [--dry-run] [--create] [--json]
      Disable or re-enable Claude Code automatic compaction (autoCompactEnabled).

  autocompact --pct <1-100|default> [--dry-run] [--create] [--json]
      Set or clear Claude Code percentage override (env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE)
      without deleting autoCompactWindow.

  autocompact restore [--claude] [--codex] [--dry-run] [--json]
      Restore settings.json / config.toml from .bak-autocompact backups.

  autocompact skill
      Print the built-in /autocompact SKILL.md for coding agents.

  autocompact install-skill [--target all|claude|codex|gemini] [--dry-run] [--json]
      Install SKILL.md into your agent skills directory.

Options:
  --claude                Target Claude Code only
  --codex                 Target Codex only
  --claude-path <file>    Custom path to Claude Code settings.json
  --codex-path <file>     Custom path to Codex config.toml
  --dry-run               Preview changes without writing
  --create                Create settings/config file if missing
  --json                  Output machine-readable JSON
  -h, --help              Show this help message
  -v, --version           Show version number`;

const VALUE_FLAGS = new Set(['--pct', '--claude-path', '--codex-path', '--target']);
const BOOL_FLAGS = new Set(['--claude', '--codex', '--dry-run', '--create', '--json', '--help', '-h', '--version', '-v']);

function parseArgs(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const key = eq !== -1 && a.startsWith('--') ? a.slice(0, eq) : a;
    if (BOOL_FLAGS.has(key)) {
      if (eq !== -1) throw new Error(`Flag ${key} does not take a value`);
      flags[key] = true;
      continue;
    }
    if (VALUE_FLAGS.has(key)) {
      const v = eq !== -1 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined || v === '') {
        throw new Error(`Missing value for ${key}`);
      }
      // Reject any option-like token passed as space-separated value (e.g. `--codex-path --dry-run=true`, `--codex-path --typo`)
      if (eq === -1 && v.startsWith('-')) {
        throw new Error(
          `Missing value for ${key} (got option-like token "${v}"). Use "${key}=${v}" or a "./" prefix for filenames starting with "-".`,
        );
      }
      flags[key] = v;
      continue;
    }
    if (a.startsWith('-')) throw new Error(`Unknown option "${a}". Run "autocompact --help".`);
    flags._.push(a);
  }
  return flags;
}

function assertNoExtraPositionals(flags, max = 1) {
  if (flags._.length > max) {
    throw new Error(`Unexpected extra argument "${flags._[max]}". Run "autocompact --help".`);
  }
}

function installSkillsTransactional(dirs, skillBuf, { dryRun }) {
  // Phase 1: deduplicate via canonicalPathKey and validate every destination (including ancestor symlinks)
  const seen = new Set();
  const plans = [];
  for (const d of dirs) {
    const rawDst = resolve(join(d, 'SKILL.md'));
    const info = assertSafeFilePath(rawDst, { allowMissing: true, label: 'skill file' });
    const dst = resolveCanonicalRealPath(rawDst);
    const key = canonicalPathKey(dst);
    if (seen.has(key)) continue;
    seen.add(key);
    const origBuf = info.exists ? readFileSync(toWinFsPath(dst)) : null;
    plans.push({
      dir: dirname(dst),
      dst,
      existed: info.exists,
      origBuf,
      origSha256: sha256Buf(origBuf),
    });
  }

  if (!dryRun) {
    const skillSha256 = sha256Buf(skillBuf);
    const committed = [];
    const createdDirsAll = [];
    try {
      for (const p of plans) {
        if (p.existed && p.origBuf && p.origBuf.equals(skillBuf)) continue;
        // Create directories one level at a time so we only ever record directories THIS
        // process actually created (never claiming a folder created concurrently by another process).
        try {
          const created = mkdirTrackCreated(p.dir);
          createdDirsAll.push(...created);
        } catch (mkErr) {
          if (Array.isArray(mkErr.createdDirs)) createdDirsAll.push(...mkErr.createdDirs);
          throw mkErr;
        }
        atomicWriteBuffer(p.dst, skillBuf, {
          expectedSha256: p.origSha256,
          defaultMode: 0o644,
          sourceAclPath: p.existed ? p.dst : null,
          restrictNewFile: false,
        });
        committed.push({ ...p, writtenSha256: skillSha256 });
      }
    } catch (err) {
      const rollbackErrors = [];
      for (let i = committed.length - 1; i >= 0; i--) {
        const p = committed[i];
        try {
          if (p.existed && p.origBuf !== null) {
            // Refuse to overwrite concurrent external edits saved after our write!
            atomicWriteBuffer(p.dst, p.origBuf, {
              expectedSha256: p.writtenSha256,
              defaultMode: 0o644,
              sourceAclPath: p.dst,
              restrictNewFile: false,
            });
          } else if (!p.existed && existsSync(toWinFsPath(p.dst))) {
            if (readCurrentSha256(p.dst) !== p.writtenSha256) {
              throw new Error('Concurrent external modification detected on installed SKILL.md during rollback');
            }
            unlinkWithRetry(toWinFsPath(p.dst));
          }
        } catch (rbErr) {
          rollbackErrors.push(`${p.dst}: ${rbErr.message}`);
        }
      }
      // Clean up newly created empty directories (deepest first), including partial recursive mkdir parents
      const dedupDirs = [...new Set(createdDirsAll)].sort((a, b) => b.length - a.length);
      for (const dirPath of dedupDirs) {
        try { rmdirSync(toWinFsPath(dirPath)); } catch { /* ignore if non-empty or already removed */ }
      }
      if (rollbackErrors.length > 0) {
        throw new Error(`${err.message} — CRITICAL: skill rollback failed (${rollbackErrors.join('; ')})`);
      }
      throw err;
    }
  }

  return plans.map((p) => p.dst);
}

function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags['--help'] || flags['-h']) { console.log(HELP); return; }
  if (flags['--version'] || flags['-v']) { console.log(PKG.version); return; }

  assertNoExtraPositionals(flags, 1);

  const claudePath = flags['--claude-path'] !== undefined ? resolve(flags['--claude-path']) : defaultClaudeSettingsPath();
  const codexPath = flags['--codex-path'] !== undefined ? resolve(flags['--codex-path']) : defaultCodexConfigPath();
  const dryRun = Boolean(flags['--dry-run']);
  const create = Boolean(flags['--create']);
  const pos = flags._[0];

  if (pos === 'skill') {
    console.log(readFileSync(join(PKG_DIR, 'skills', 'autocompact', 'SKILL.md'), 'utf8'));
    return;
  }

  if (pos === 'install-skill') {
    const rawTarget = flags['--target'] !== undefined ? flags['--target'] : 'all';
    const target = rawTarget.trim().toLowerCase();
    const skillBuf = readFileSync(join(PKG_DIR, 'skills', 'autocompact', 'SKILL.md'));
    const dirs = [];
    if (target === 'all' || target === 'claude') dirs.push(join(claudeConfigDir(), 'skills', 'autocompact'));
    if (target === 'all' || target === 'codex') dirs.push(join(codexHomeDir(), 'skills', 'autocompact'));
    if (target === 'all' || target === 'gemini') dirs.push(join(homedir(), '.gemini', 'skills', 'autocompact'));
    if (dirs.length === 0) throw new Error(`Unknown --target "${rawTarget}" (use all|claude|codex|gemini)`);

    const installed = installSkillsTransactional(dirs, skillBuf, { dryRun });
    if (flags['--json']) console.log(JSON.stringify({ installed, dryRun }, null, 2));
    else for (const p of installed) console.log(`${dryRun ? '[dry-run] Would install skill' : 'Installed skill'}: ${p}`);
    return;
  }

  const doClaude = Boolean(flags['--claude']) || (!flags['--claude'] && !flags['--codex']);
  const doCodex = Boolean(flags['--codex']) || (!flags['--claude'] && !flags['--codex']);

  if (pos === 'restore') {
    if (flags['--pct'] !== undefined) throw new Error('Cannot combine "restore" with --pct');
    const planned = [];
    if (doClaude) planned.push({ key: 'claude', plan: planRestoreBackup(claudePath, { dryRun }) });
    if (doCodex) planned.push({ key: 'codex', plan: planRestoreBackup(codexPath, { dryRun }) });

    const missingRequired = planned.filter(
      ({ plan }) => plan.skipped && (planned.length === 1 || plan.targetExists),
    );
    if (missingRequired.length > 0) {
      const names = missingRequired.map(({ key, plan }) => `${key} (${plan.backupPath})`).join(', ');
      throw new Error(
        `Missing backup for ${names}. Aborting without modifying any file (pass --claude or --codex to restore a single provider).`,
      );
    }
    if (planned.every(({ plan }) => plan.skipped)) {
      throw new Error('No .bak-autocompact backups found for any selected provider.');
    }

    commitRestorePlans(planned.map((p) => p.plan));
    const results = {};
    for (const { key, plan } of planned) results[key] = plan.result;

    if (flags['--json']) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      for (const [k, r] of Object.entries(results)) {
        const suffix = dryRun ? ' [dry-run]' : '';
        const statusLabel = !r.restored
          ? `skipped (${r.reason})`
          : r.unchanged
            ? `unchanged (${r.path} already matches ${r.from})${suffix}`
            : `restored ${r.path} from ${r.from}${suffix}`;
        console.log(`${k}: ${statusLabel}`);
      }
    }
    return;
  }

  if (flags['--pct'] !== undefined) {
    if (pos !== undefined) throw new Error(`Cannot combine --pct with positional argument "${pos}"`);
    if (flags['--codex'] && !flags['--claude']) {
      throw new Error('--pct applies to Claude Code only (Codex uses token-based limits via "autocompact <tokens> --codex")');
    }
    const pct = parsePctSpec(flags['--pct']);
    const plan = planClaudeUpdate(claudePath, { pct, dryRun, create });
    commitPlans([plan]);
    const res = plan.result;
    if (flags['--json']) {
      console.log(JSON.stringify({ claude: res }, null, 2));
    } else if (res.skipped) {
      console.log(`Claude Code: skipped (${res.reason})`);
    } else {
      const tag = dryRun ? ' [dry-run]' : res.unchanged ? ' (unchanged)' : '';
      console.log(`Claude Code (CLAUDE_AUTOCOMPACT_PCT_OVERRIDE): ${res.oldPct ?? 'unset'} -> ${res.newPct ?? 'unset'} (${res.path})${tag}`);
      console.log('Note: Codex only supports token-based limits; use a token value (e.g. `autocompact 500 --codex`) for Codex.');
    }
    return;
  }

  if (!pos || ['status', 'show', 'get'].includes(pos.toLowerCase())) {
    const out = {};
    if (doClaude) out.claude = readClaudeStatus(claudePath);
    if (doCodex) out.codex = readCodexStatus(codexPath);
    if (flags['--json']) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      if (out.claude) {
        const claude = out.claude;
        const extras = [];
        if (claude.autoCompactEnabled === false) extras.push('disabled');
        if (claude.pctOverride) extras.push(`pct override: ${claude.pctOverride}%`);
        if (claude.envWindowOverride) extras.push(`env window override: ${claude.envWindowOverride}`);
        const overrideKeys = Object.keys(claude.modelOverrides || {});
        if (overrideKeys.length > 0) extras.push(`modelSettings overrides: ${overrideKeys.join(', ')}`);
        const extraStr = extras.length > 0 ? ` [${extras.join('; ')}]` : '';
        console.log(`Claude Code (autoCompactWindow): ${formatTokens(claude.autoCompactWindow)}${extraStr}${claude.exists ? '' : ' (file not found)'}`);
      }
      if (out.codex) {
        const codex = out.codex;
        console.log(`Codex (model_auto_compact_token_limit): ${formatTokens(codex.model_auto_compact_token_limit)}${codex.exists ? '' : ' (file not found)'}`);
      }
    }
    return;
  }

  const lowerPos = pos.toLowerCase();
  if (lowerPos === 'off' || lowerPos === 'disable' || lowerPos === 'on' || lowerPos === 'enable') {
    if (doCodex) {
      throw new Error(
        `Codex does not support an "${lowerPos}" toggle. Use "autocompact ${lowerPos} --claude" for Claude Code's autoCompactEnabled, or "autocompact default --codex" to reset Codex.`,
      );
    }
    const enabled = lowerPos === 'on' || lowerPos === 'enable';
    const plan = planClaudeUpdate(claudePath, { enabled, dryRun, create });
    commitPlans([plan]);
    const res = plan.result;
    if (flags['--json']) {
      console.log(JSON.stringify({ claude: res }, null, 2));
    } else if (res.skipped) {
      console.log(`Claude Code: skipped (${res.reason})`);
    } else {
      const stateStr = enabled ? 'enabled (default)' : 'disabled (autoCompactEnabled: false)';
      const tag = dryRun ? ' [dry-run]' : res.unchanged ? ' (unchanged)' : '';
      console.log(`Claude Code auto-compact: ${stateStr} (${res.path})${tag}`);
    }
    return;
  }

  const minTokens = doClaude ? CLAUDE_MIN_TOKENS : CODEX_MIN_TOKENS;
  const tokens = parseTokenSpec(pos, { minTokens });

  const planned = [];
  if (doClaude) planned.push({ key: 'claude', plan: planClaudeUpdate(claudePath, { tokens, dryRun, create }) });
  if (doCodex) planned.push({ key: 'codex', plan: planCodexUpdate(codexPath, { tokens, dryRun, create }) });

  commitPlans(planned.map((p) => p.plan));

  const results = {};
  for (const { key, plan } of planned) results[key] = plan.result;

  if (flags['--json']) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    if (results.claude) {
      const r = results.claude;
      const tag = dryRun ? ' [dry-run]' : r.unchanged ? ' (unchanged)' : '';
      console.log(
        r.skipped
          ? `Claude Code: skipped (${r.reason})`
          : `Claude Code: ${formatTokens(r.old)} -> ${formatTokens(r.new)} (${r.path})${tag}`,
      );
      if (r.warnings) {
        for (const w of r.warnings) console.warn(`Warning (Claude Code): ${w}`);
      }
    }
    if (results.codex) {
      const r = results.codex;
      const tag = dryRun ? ' [dry-run]' : r.unchanged ? ' (unchanged)' : '';
      console.log(
        r.skipped
          ? `Codex: skipped (${r.reason})`
          : `Codex: ${formatTokens(r.old)} -> ${formatTokens(r.new)} (${r.path})${tag}`,
      );
    }
    console.log('Note: Changes take effect in new sessions (or after restarting the provider).');
  }
}

try {
  main();
} catch (err) {
  console.error(`autocompact error: ${err.message}`);
  process.exitCode = 2;
}
