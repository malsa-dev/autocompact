import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(__dirname, '..', 'bin', 'autocompact.mjs');

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...env },
  });
}

test('CLI end-to-end: status, set, no-op backup preservation, --pct, off/on, restore --dry-run, skill', () => {
  const work = mkdtempSync(join(tmpdir(), 'ac-cli-'));
  try {
    const cPath = join(work, 'settings.json');
    const xPath = join(work, 'config.toml');
    writeFileSync(cPath, '{"autoCompactWindow": 400000}\n', 'utf8');
    writeFileSync(xPath, 'model = "gpt-5"\nmodel_auto_compact_token_limit = 400000\n[profiles]\n', 'utf8');

    const s0 = runCli(['status', '--claude-path', cPath, '--codex-path', xPath, '--json']);
    assert.equal(s0.status, 0, s0.stderr);
    assert.equal(JSON.parse(s0.stdout).claude.autoCompactWindow, 400_000);

    // First set 500k writes backup of 400k
    const set500 = runCli(['500', '--claude-path', cPath, '--codex-path', xPath, '--json']);
    assert.equal(set500.status, 0, set500.stderr);
    const j500 = JSON.parse(set500.stdout);
    assert.equal(j500.claude.updated, true);
    assert.equal(j500.codex.updated, true);

    // Second set 500k is no-op and preserves 400k backup
    const set500Again = runCli(['500', '--claude-path', cPath, '--codex-path', xPath, '--json']);
    assert.equal(set500Again.status, 0, set500Again.stderr);
    assert.equal(JSON.parse(set500Again.stdout).claude.updated, false);
    assert.equal(JSON.parse(set500Again.stdout).codex.updated, false);

    // restore --dry-run does NOT touch disk
    const dryRest = runCli(['restore', '--dry-run', '--claude-path', cPath, '--codex-path', xPath, '--json']);
    assert.equal(dryRest.status, 0, dryRest.stderr);
    assert.equal(JSON.parse(dryRest.stdout).claude.dryRun, true);
    assert.equal(JSON.parse(readFileSync(cPath, 'utf8')).autoCompactWindow, 500_000);

    // Real restore brings back 400k (not 500k!)
    const rest = runCli(['restore', '--claude-path', cPath, '--codex-path', xPath, '--json']);
    assert.equal(rest.status, 0, rest.stderr);
    assert.equal(JSON.parse(readFileSync(cPath, 'utf8')).autoCompactWindow, 400_000);
    assert.match(readFileSync(xPath, 'utf8'), /model_auto_compact_token_limit = 400000/);

    // --pct keeps autoCompactWindow intact
    const setPct = runCli(['--pct', '75', '--claude-path', cPath, '--json']);
    assert.equal(setPct.status, 0, setPct.stderr);
    assert.equal(JSON.parse(readFileSync(cPath, 'utf8')).autoCompactWindow, 400_000);
    assert.equal(JSON.parse(readFileSync(cPath, 'utf8')).env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '75');

    // off / on --claude
    const offRes = runCli(['off', '--claude', '--claude-path', cPath, '--json']);
    assert.equal(offRes.status, 0, offRes.stderr);
    assert.equal(JSON.parse(readFileSync(cPath, 'utf8')).autoCompactEnabled, false);
    assert.equal(JSON.parse(readFileSync(cPath, 'utf8')).autoCompactWindow, 400_000);

    // off without --claude (includes codex) must fail
    const offBoth = runCli(['off', '--claude-path', cPath, '--codex-path', xPath]);
    assert.equal(offBoth.status, 2);

    const skill = runCli(['skill']);
    assert.equal(skill.status, 0);
    assert.match(skill.stdout, /name: autocompact/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('CLI rejects ambiguous flags, empty flag values, extra args, invalid combinations, and partial writes', () => {
  const work = mkdtempSync(join(tmpdir(), 'ac-cli-err-'));
  try {
    const cPath = join(work, 'settings.json');
    const dirPath = join(work, 'a-dir');
    writeFileSync(cPath, '{}\n', 'utf8');
    mkdirSync(dirPath);

    // Missing value followed by flag or option-like token must fail without creating files
    const rFlagEat = runCli(['500', '--codex', '--create', '--codex-path', '--dry-run', '--json']);
    assert.equal(rFlagEat.status, 2);
    assert.equal(existsSync('--dry-run'), false);
    const rFlagEq = runCli(['500', '--codex', '--create', '--codex-path', '--dry-run=true', '--json']);
    assert.equal(rFlagEq.status, 2);
    assert.equal(existsSync('--dry-run=true'), false);
    const rFlagTypo = runCli(['500', '--codex', '--create', '--codex-path', '--typo', '--json']);
    assert.equal(rFlagTypo.status, 2);
    assert.equal(existsSync('--typo'), false);

    // Empty flag value must fail
    assert.equal(runCli(['500', '--claude', '--claude-path=']).status, 2);
    assert.equal(runCli(['install-skill', '--target=']).status, 2);

    // --pct with --codex only must fail without touching Claude
    assert.equal(runCli(['--pct', '80', '--codex', '--claude-path', cPath]).status, 2);
    assert.equal(readFileSync(cPath, 'utf8'), '{}\n');

    // Extra positional argument must fail
    assert.equal(runCli(['500', 'typo', '--claude', '--claude-path', cPath]).status, 2);
    assert.equal(readFileSync(cPath, 'utf8'), '{}\n');

    // Directory for Codex must abort BEFORE touching Claude
    assert.equal(runCli(['500', '--claude-path', cPath, '--codex-path', dirPath]).status, 2);
    assert.equal(readFileSync(cPath, 'utf8'), '{}\n');

    // 32k fails for Claude, succeeds for --codex only
    assert.equal(runCli(['32k', '--claude', '--claude-path', cPath]).status, 2);
    const xPath = join(work, 'codex.toml');
    writeFileSync(xPath, 'model = "gpt-5"\n', 'utf8');
    assert.equal(runCli(['32k', '--codex', '--codex-path', xPath]).status, 0);

    // Restore when one existing config lacks backup must abort without touching the other
    writeFileSync(`${cPath}.bak-autocompact`, '{"autoCompactWindow": 300000}\n', 'utf8');
    const noCodexBak = join(work, 'codex-nobak.toml');
    writeFileSync(noCodexBak, 'model = "gpt-5"\n', 'utf8');
    assert.equal(runCli(['restore', '--claude-path', cPath, '--codex-path', noCodexBak]).status, 2);
    assert.equal(readFileSync(cPath, 'utf8'), '{}\n');

    // --create with missing parent dir cleans up created empty parent dirs on second-target failure
    const missingParent = join(work, 'brand-new-dir', 'nested');
    const newClaude = join(missingParent, 'settings.json');
    assert.equal(runCli(['500', '--create', '--claude-path', newClaude, '--codex-path', dirPath]).status, 2);
    assert.equal(existsSync(newClaude), false);
    assert.equal(existsSync(join(work, 'brand-new-dir')), false);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('install-skill honors CLAUDE_CONFIG_DIR, CODEX_HOME, Gemini ~/.gemini/skills, and --dry-run', () => {
  const work = mkdtempSync(join(tmpdir(), 'ac-skill-'));
  try {
    const fakeHome = join(work, 'home');
    const customClaude = join(work, 'custom-claude');
    const customCodex = join(work, 'custom-codex');
    mkdirSync(fakeHome, { recursive: true });

    const env = {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      CLAUDE_CONFIG_DIR: customClaude,
      CODEX_HOME: customCodex,
    };

    // --dry-run must not write anything
    const dry = runCli(['install-skill', '--target', 'all', '--dry-run', '--json'], env);
    assert.equal(dry.status, 0, dry.stderr);
    const dryPaths = JSON.parse(dry.stdout).installed;
    assert.equal(dryPaths.length, 3);
    for (const p of dryPaths) assert.equal(existsSync(p), false);

    // Real install writes to CLAUDE_CONFIG_DIR/skills, CODEX_HOME/skills, and ~/.gemini/skills
    const real = runCli(['install-skill', '--target', 'all', '--json'], env);
    assert.equal(real.status, 0, real.stderr);
    const paths = JSON.parse(real.stdout).installed;
    assert.ok(paths.includes(join(customClaude, 'skills', 'autocompact', 'SKILL.md')));
    assert.ok(paths.includes(join(customCodex, 'skills', 'autocompact', 'SKILL.md')));
    assert.ok(paths.includes(join(fakeHome, '.gemini', 'skills', 'autocompact', 'SKILL.md')));
    for (const p of paths) assert.equal(existsSync(p), true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
