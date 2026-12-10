import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, toNamespacedPath } from 'node:path';
import {
  CLAUDE_MIN_TOKENS,
  CODEX_MIN_TOKENS,
  atomicWriteBuffer,
  formatTokens,
  getLockFilePath,
  mkdirTrackCreated,
  parsePctSpec,
  parseTokenSpec,
  planClaudeUpdate,
  planCodexUpdate,
  commitPlans,
  readClaudeStatus,
  readCodexStatus,
  restoreBackup,
  sha256Buf,
  toWinFsPath,
  updateClaude,
  updateCodex,
} from '../src/autocompact.mjs';

test('parseTokenSpec and parsePctSpec enforce strict syntax and provider bounds', () => {
  assert.equal(parseTokenSpec('500'), 500_000);
  assert.equal(parseTokenSpec('500k'), 500_000);
  assert.equal(parseTokenSpec('500K'), 500_000);
  assert.equal(parseTokenSpec('500,000'), 500_000);
  assert.equal(parseTokenSpec('500_000'), 500_000);
  assert.equal(parseTokenSpec('1m'), 1_000_000);
  assert.equal(parseTokenSpec('1.5m'), 1_500_000);
  assert.equal(parseTokenSpec('32k', { minTokens: CODEX_MIN_TOKENS }), 32_000);
  assert.equal(parseTokenSpec('default'), null);
  assert.equal(parseTokenSpec('reset'), null);
  assert.equal(parseTokenSpec('auto'), null);

  // Ambiguous "off" and malformed separators/radices must throw
  assert.throws(() => parseTokenSpec('off'), /disables auto-compaction/);
  assert.throws(() => parseTokenSpec('_off_'), /Invalid token/);
  assert.throws(() => parseTokenSpec('5__0_0,,,'), /Invalid token/);
  assert.throws(() => parseTokenSpec('500,'), /Invalid token/);
  assert.throws(() => parseTokenSpec('0x100'), /Invalid token/);
  assert.throws(() => parseTokenSpec('1e5'), /Invalid token/);
  assert.throws(() => parseTokenSpec('5'), /between/);
  assert.throws(() => parseTokenSpec('3m'), /between/);
  assert.throws(() => parseTokenSpec('32k', { minTokens: CLAUDE_MIN_TOKENS }), /between/);

  assert.equal(parsePctSpec('80'), 80);
  assert.equal(parsePctSpec('80%'), 80);
  assert.equal(parsePctSpec('default'), null);
  assert.throws(() => parsePctSpec('0'), /Invalid percentage/);
  assert.throws(() => parsePctSpec('101'), /Invalid percentage/);
  assert.throws(() => parsePctSpec('0x50'), /Invalid percentage/);
  assert.throws(() => parsePctSpec('8e1'), /Invalid percentage/);
  assert.throws(() => parsePctSpec('_off_'), /Invalid percentage/);

  assert.equal(formatTokens(500_000), '500,000 (500k)');
  assert.equal(formatTokens(null), 'default (unset)');
});

test('updateClaude enforces >=100k, cleans env conflicts, preserves autoCompactWindow on --pct, warns on modelSettings, and preserves BOM/CRLF/BigInt', () => {
  const work = mkdtempSync(join(tmpdir(), 'ac-claude-'));
  try {
    const p = join(work, 'settings.json');
    const rawInitial =
      '\uFEFF{\r\n' +
      '    "autoCompactWindow": 400000,\r\n' +
      '    "unrelatedBig": 9007199254740993,\r\n' +
      '    "modelSettings": {\r\n' +
      '        "claude-opus-4-7": {\r\n' +
      '            "autoCompactWindow": 420000\r\n' +
      '        }\r\n' +
      '    },\r\n' +
      '    "env": {\r\n' +
      '        "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE": "75",\r\n' +
      '        "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "700000",\r\n' +
      '        "KEEP": "1"\r\n' +
      '    }\r\n' +
      '}\r\n';
    writeFileSync(p, rawInitial, 'utf8');

    // Values < 100k rejected for Claude
    assert.throws(() => updateClaude(p, { tokens: 32_000 }), /100,000/);
    assert.throws(() => updateClaude(p), /exactly one/);

    // dryRun leaves disk untouched
    const dry = updateClaude(p, { tokens: 500_000, dryRun: true });
    assert.equal(dry.new, 500_000);
    assert.equal(readClaudeStatus(p).autoCompactWindow, 400_000);

    // Real update cleans both env conflicts, warns about modelSettings, preserves BOM/CRLF/4-space/BigInt
    const r1 = updateClaude(p, { tokens: 500_000 });
    assert.equal(r1.updated, true);
    assert.equal(r1.old, 400_000);
    assert.equal(r1.new, 500_000);
    assert.equal(r1.newPct, null);
    assert.equal(r1.newEnvWindow, null);
    assert.ok(r1.warnings?.some((w) => w.includes('claude-opus-4-7')));
    assert.ok(existsSync(r1.backupPath));

    const saved = readFileSync(p, 'utf8');
    assert.ok(saved.startsWith('\uFEFF'), 'BOM must be preserved');
    assert.ok(saved.includes('\r\n'), 'CRLF must be preserved');
    assert.ok(saved.includes('    "autoCompactWindow": 500000'), '4-space indentation preserved');
    assert.ok(saved.includes('9007199254740993'), 'BigInt literal beyond MAX_SAFE_INTEGER must be preserved');
    assert.equal(JSON.parse(saved.replace(/^\uFEFF/, '')).env.KEEP, '1');

    // Re-running identical value is a no-op and does NOT clobber backup!
    const backupBeforeNoop = readFileSync(r1.backupPath, 'utf8');
    const rNoop = updateClaude(p, { tokens: 500_000 });
    assert.equal(rNoop.updated, false);
    assert.equal(rNoop.unchanged, true);
    assert.equal(readFileSync(r1.backupPath, 'utf8'), backupBeforeNoop);

    // Setting --pct preserves autoCompactWindow; clearing --pct default also preserves autoCompactWindow
    updateClaude(p, { pct: 80 });
    assert.equal(readClaudeStatus(p).autoCompactWindow, 500_000);
    assert.equal(readClaudeStatus(p).pctOverride, '80');
    updateClaude(p, { pct: null });
    assert.equal(readClaudeStatus(p).autoCompactWindow, 500_000);
    assert.equal(readClaudeStatus(p).pctOverride, null);

    // off / on toggles autoCompactEnabled without deleting autoCompactWindow
    updateClaude(p, { enabled: false });
    assert.equal(readClaudeStatus(p).autoCompactEnabled, false);
    assert.equal(readClaudeStatus(p).autoCompactWindow, 500_000);
    updateClaude(p, { enabled: true });
    assert.equal(readClaudeStatus(p).autoCompactEnabled, null);
    assert.equal(readClaudeStatus(p).autoCompactWindow, 500_000);

    // Reject non-object root or non-object env
    const badRoot = join(work, 'bad-root.json');
    writeFileSync(badRoot, '[]\n', 'utf8');
    assert.throws(() => updateClaude(badRoot, { tokens: 500_000 }), /root value must be a JSON object/);
    const badEnv = join(work, 'bad-env.json');
    writeFileSync(badEnv, '{"env": []}\n', 'utf8');
    assert.throws(() => updateClaude(badEnv, { pct: 80 }), /"env" must be a JSON object/);

    // Span-preserving JSON: mixed LF/CRLF, 12-space indent, scientific & overflow numbers stay byte-identical
    const exoticPath = join(work, 'exotic.json');
    const exoticRaw =
      '{\n' +
      '            "autoCompactWindow": 400000,\r\n' +
      '            "sci": 9.007199254740993e15,\n' +
      '            "huge": 1e400\r\n' +
      '}\n';
    writeFileSync(exoticPath, exoticRaw, 'utf8');
    updateClaude(exoticPath, { tokens: 500_000 });
    const exoticAfter = readFileSync(exoticPath, 'utf8');
    assert.equal(
      exoticAfter,
      '{\n' +
        '            "autoCompactWindow": 500000,\r\n' +
        '            "sci": 9.007199254740993e15,\n' +
        '            "huge": 1e400\r\n' +
        '}\n',
    );

    // Middle-key AND last-key deletion must preserve previous line's exact EOL (\n vs \r\n)
    const delMidPath = join(work, 'del-mid.json');
    writeFileSync(
      delMidPath,
      '{\n  "keep": 9.007199254740993e15,\n  "autoCompactWindow": 400000,\r\n  "tail": true\r\n}\n',
      'utf8',
    );
    updateClaude(delMidPath, { tokens: null });
    assert.equal(
      readFileSync(delMidPath, 'utf8'),
      '{\n  "keep": 9.007199254740993e15,\n  "tail": true\r\n}\n',
    );

    const delLastPath = join(work, 'del-last.json');
    writeFileSync(
      delLastPath,
      '{\n  "keep": 9.007199254740993e15,\n  "autoCompactWindow": 400000\r\n}\n',
      'utf8',
    );
    updateClaude(delLastPath, { tokens: null });
    assert.equal(
      readFileSync(delLastPath, 'utf8'),
      '{\n  "keep": 9.007199254740993e15\n}\n',
    );

    // Next-line comma AND duplicate-key cleanup preserve preceding line's exact LF
    const nextLineCommaPath = join(work, 'next-comma.json');
    writeFileSync(nextLineCommaPath, '{\r\n  "keep": 1\n  , "autoCompactWindow": 400000\r\n}\r\n', 'utf8');
    updateClaude(nextLineCommaPath, { tokens: null });
    assert.equal(readFileSync(nextLineCommaPath, 'utf8'), '{\r\n  "keep": 1\n}\r\n');

    // Same-line closing brace after next-line comma must ALSO preserve preceding line's LF
    const sameLineBracePath = join(work, 'same-line-brace.json');
    writeFileSync(sameLineBracePath, '{\r\n  "keep": 1\n  , "autoCompactWindow": 400000}\r\n', 'utf8');
    updateClaude(sameLineBracePath, { tokens: null });
    assert.equal(readFileSync(sameLineBracePath, 'utf8'), '{\r\n  "keep": 1\n}\r\n');

    const sameLineBraceAfterCommaPath = join(work, 'same-line-brace2.json');
    writeFileSync(sameLineBraceAfterCommaPath, '{\r\n  "keep": 1,\n  "autoCompactWindow": 400000}\r\n', 'utf8');
    updateClaude(sameLineBraceAfterCommaPath, { tokens: null });
    assert.equal(readFileSync(sameLineBraceAfterCommaPath, 'utf8'), '{\r\n  "keep": 1\n}\r\n');

    const dupKeyEolPath = join(work, 'dup-eol.json');
    writeFileSync(
      dupKeyEolPath,
      '{\r\n  "keep": 1,\n  "autoCompactWindow": 300000,\r\n  "autoCompactWindow": 400000\r\n}\r\n',
      'utf8',
    );
    updateClaude(dupKeyEolPath, { tokens: 500_000 });
    assert.equal(
      readFileSync(dupKeyEolPath, 'utf8'),
      '{\r\n  "keep": 1,\n  "autoCompactWindow": 500000\r\n}\r\n',
    );

    // Windows extended-length \\?\C:\... path must succeed
    const nsPath = toNamespacedPath(delLastPath);
    const nsRes = updateClaude(nsPath, { tokens: 500_000 });
    assert.equal(nsRes.new, 500_000);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('updateCodex handles quoted keys, alt-base ints, multiline strings, nested arrays, BOM, mixed EOLs, and public API validation', () => {
  const work = mkdtempSync(join(tmpdir(), 'ac-codex-'));
  try {
    // Public API rejects missing/undefined tokens
    const apiPath = join(work, 'api.toml');
    writeFileSync(apiPath, 'model_auto_compact_token_limit = 400000\n', 'utf8');
    assert.throws(() => updateCodex(apiPath), TypeError);
    assert.throws(() => updateCodex(apiPath, {}), TypeError);
    assert.equal(readCodexStatus(apiPath).model_auto_compact_token_limit, 400_000);

    // Quoted keys & hex/plus/octal/binary values must be replaced cleanly (no duplicate keys)
    const quotedPath = join(work, 'quoted.toml');
    writeFileSync(quotedPath, '"model_auto_compact_token_limit" = 0x61A80\n[features]\nfoo = true\n', 'utf8');
    assert.equal(readCodexStatus(quotedPath).model_auto_compact_token_limit, 0x61a80);
    const rq = updateCodex(quotedPath, { tokens: 500_000 });
    assert.equal(rq.old, 400_000);
    assert.equal(rq.new, 500_000);
    const qBody = readFileSync(quotedPath, 'utf8');
    assert.equal((qBody.match(/model_auto_compact_token_limit/g) || []).length, 1);
    assert.ok(qBody.includes('model_auto_compact_token_limit = 500000'));
    updateCodex(quotedPath, { tokens: null });
    assert.equal((readFileSync(quotedPath, 'utf8').match(/model_auto_compact_token_limit/g) || []).length, 0);

    // Plus-signed integer
    const plusPath = join(work, 'plus.toml');
    writeFileSync(plusPath, "'model_auto_compact_token_limit' = +400_000\n", 'utf8');
    assert.equal(readCodexStatus(plusPath).model_auto_compact_token_limit, 400_000);
    updateCodex(plusPath, { tokens: 500_000 });
    assert.equal((readFileSync(plusPath, 'utf8').match(/model_auto_compact_token_limit/g) || []).length, 1);

    // Multiline """ and ''' containing [example] and fake key lines, plus nested arrays + BOM + mixed EOLs
    const complexPath = join(work, 'complex.toml');
    const complexInitial =
      '\uFEFFdeveloper_instructions = """\r\n' +
      '[example]\r\n' +
      'hello\r\n' +
      '"""\r\n' +
      "literal_doc = '''\n" +
      'model_auto_compact_token_limit = 999999\n' +
      "'''\n" +
      'nested = [\n' +
      '  [1, 2],\n' +
      ']\n' +
      'model_auto_compact_token_limit=400000 # inline\r\n' +
      '[profiles.dev]\n' +
      'model_auto_compact_token_limit = 123456\n';
    writeFileSync(complexPath, complexInitial, 'utf8');

    assert.equal(readCodexStatus(complexPath).model_auto_compact_token_limit, 400_000);
    const rc1 = updateCodex(complexPath, { tokens: 500_000 });
    assert.equal(rc1.updated, true);
    const afterSet = readFileSync(complexPath, 'utf8');
    assert.ok(afterSet.startsWith('\uFEFF'), 'BOM preserved');
    assert.ok(afterSet.includes('"""\r\n[example]\r\nhello\r\n"""\r\n'), 'multiline basic string untouched');
    assert.ok(afterSet.includes("'''\nmodel_auto_compact_token_limit = 999999\n'''\n"), 'multiline literal untouched');
    assert.ok(afterSet.includes('nested = [\n  [1, 2],\n]\n'), 'nested array & LF untouched');
    assert.ok(afterSet.includes('model_auto_compact_token_limit = 500000 # inline\r\n'), 'root key updated with inline comment & CRLF');
    assert.ok(afterSet.includes('[profiles.dev]\nmodel_auto_compact_token_limit = 123456\n'), 'subtable key untouched');

    // Re-run 500k is no-op and preserves 400k backup
    const rcNoop = updateCodex(complexPath, { tokens: 500_000 });
    assert.equal(rcNoop.updated, false);
    assert.equal(rcNoop.unchanged, true);
    assert.equal(restoreBackup(complexPath).restored, true);
    assert.equal(readCodexStatus(complexPath).model_auto_compact_token_limit, 400_000);

    // Array-only root without existing key inserts AFTER the array, never inside it
    const arrPath = join(work, 'arr.toml');
    writeFileSync(arrPath, 'example = [\n  [1, 2],\n]\n', 'utf8');
    updateCodex(arrPath, { tokens: 500_000 });
    assert.equal(
      readFileSync(arrPath, 'utf8'),
      'example = [\n  [1, 2],\n]\nmodel_auto_compact_token_limit = 500000\n',
    );

    // TOML 1.1 escapes (\e, \x1b) accepted by Codex Rust loader must succeed
    const escPath = join(work, 'esc.toml');
    writeFileSync(escPath, 'developer_instructions = "A\\eB\\x1bC"\n', 'utf8');
    updateCodex(escPath, { tokens: 500_000 });
    assert.equal(readCodexStatus(escPath).model_auto_compact_token_limit, 500_000);
    assert.ok(readFileSync(escPath, 'utf8').includes('developer_instructions = "A\\eB\\x1bC"'));

    // Conflicting [model_auto_compact_token_limit] table or dotted key must be rejected
    const tableConflict = join(work, 'table-conflict.toml');
    writeFileSync(tableConflict, 'model = "gpt-5"\n[model_auto_compact_token_limit]\nx = 1\n', 'utf8');
    assert.throws(() => updateCodex(tableConflict, { tokens: 500_000 }), /Conflicting TOML/);
    const dottedConflict = join(work, 'dotted-conflict.toml');
    writeFileSync(dottedConflict, 'model_auto_compact_token_limit.x = 1\n', 'utf8');
    assert.throws(() => updateCodex(dottedConflict, { tokens: 500_000 }), /Conflicting TOML/);
    const inlineConflict = join(work, 'inline-conflict.toml');
    writeFileSync(inlineConflict, 'model_auto_compact_token_limit = { x = 1 }\n', 'utf8');
    assert.throws(() => updateCodex(inlineConflict, { tokens: null }), /Conflicting TOML/);
    assert.equal(readFileSync(inlineConflict, 'utf8'), 'model_auto_compact_token_limit = { x = 1 }\n');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('transactional multi-file plans prevent partial edits and reject symlinks', () => {
  const work = mkdtempSync(join(tmpdir(), 'ac-tx-'));
  try {
    const cPath = join(work, 'settings.json');
    const dirAsCodex = join(work, 'codex-dir');
    writeFileSync(cPath, '{"autoCompactWindow": 400000}\n', 'utf8');
    mkdtempSync(join(work, 'sub-'));
    writeFileSync(join(work, 'external.txt'), '{"external":true}\n', 'utf8');

    // Phase 1 failure on codex directory leaves Claude untouched
    assert.throws(() => {
      const p1 = planClaudeUpdate(cPath, { tokens: 500_000 });
      const p2 = planCodexUpdate(work, { tokens: 500_000 }); // directory!
      commitPlans([p1, p2]);
    }, /directory/);
    assert.equal(readClaudeStatus(cPath).autoCompactWindow, 400_000);

    // Path collision between one target and another target's backup must be rejected
    const codexFile = join(work, 'config.toml');
    const claudeAtCodexBak = `${codexFile}.bak-autocompact`;
    writeFileSync(codexFile, 'model = "gpt-5"\nmodel_auto_compact_token_limit = 400000\n', 'utf8');
    writeFileSync(claudeAtCodexBak, '{"autoCompactWindow": 400000}\n', 'utf8');
    assert.throws(() => {
      const p1 = planClaudeUpdate(claudeAtCodexBak, { tokens: 500_000 });
      const p2 = planCodexUpdate(codexFile, { tokens: 500_000 });
      commitPlans([p1, p2]);
    }, /Conflicting file paths/);
    assert.equal(readClaudeStatus(claudeAtCodexBak).autoCompactWindow, 400_000);
    assert.equal(readCodexStatus(codexFile).model_auto_compact_token_limit, 400_000);

    // Stale plan detection: concurrent edit between plan and commit must abort commit
    const stalePath = join(work, 'stale.json');
    writeFileSync(stalePath, '{"autoCompactWindow": 400000}\n', 'utf8');
    const stalePlan = planClaudeUpdate(stalePath, { tokens: 500_000 });
    updateClaude(stalePath, { enabled: false });
    assert.throws(() => commitPlans([stalePlan]), /Stale plan/);
    assert.equal(readClaudeStatus(stalePath).autoCompactEnabled, false);
    assert.equal(readClaudeStatus(stalePath).autoCompactWindow, 400_000);

    // Stale plan detection: ALSO catches unchanged (no-op) plans when disk changes before commit
    const noopPath = join(work, 'noop-stale.json');
    writeFileSync(noopPath, '{"autoCompactWindow": 500000}\n', 'utf8');
    const noopPlan = planClaudeUpdate(noopPath, { tokens: 500_000 });
    assert.equal(noopPlan.changed, false);
    writeFileSync(noopPath, '{"autoCompactWindow": 400000}\n', 'utf8');
    assert.throws(() => commitPlans([noopPlan]), /Stale plan/);

    // Parent directory symlink / junction defense
    const realDir = join(work, 'real-dir');
    const aliasDir = join(work, 'alias-dir');
    mkdirSync(realDir);
    writeFileSync(join(realDir, 'config.toml'), 'model = "gpt-5"\n', 'utf8');
    let dirLinkCreated = false;
    try {
      symlinkSync(realDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
      dirLinkCreated = true;
    } catch {
      // ignore if platform disallows links
    }
    if (dirLinkCreated) {
      assert.throws(() => updateCodex(join(aliasDir, 'config.toml'), { tokens: 500_000 }), /symbolic link parent/);
      assert.equal(readFileSync(join(realDir, 'config.toml'), 'utf8'), 'model = "gpt-5"\n');
    }

    // Symlink defense (best-effort if platform permits file symlinks)
    const linkBak = `${cPath}.bak-autocompact`;
    let symlinkCreated = false;
    try {
      symlinkSync(join(work, 'external.txt'), linkBak, 'file');
      symlinkCreated = true;
    } catch {
      // Skip symlink sub-assertion if Windows developer mode is off
    }
    if (symlinkCreated) {
      assert.throws(() => updateClaude(cPath, { tokens: 500_000 }), /symbolic link/);
      assert.equal(readFileSync(join(work, 'external.txt'), 'utf8'), '{"external":true}\n');
      assert.ok(lstatSync(linkBak).isSymbolicLink());
      // No leftover temp files
      assert.equal(readdirSync(work).filter((f) => f.startsWith('.tmp-')).length, 0);
    }
    void dirAsCodex;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('cooperative lock safety: never deletes unrecognized files, rejects lock-path collisions, handles 239-char filenames, and checks target hash after beforeRename', () => {
  const work = mkdtempSync(join(tmpdir(), 'ac-lock-'));
  try {
    // 1. A user config literally named settings.json.autocompact.lock works cleanly without collision or deletion
    const cPath = join(work, 'settings.json');
    const oldLockNameCodex = join(work, 'settings.json.autocompact.lock');
    writeFileSync(cPath, '{}\n', 'utf8');
    writeFileSync(oldLockNameCodex, 'model_auto_compact_token_limit = 400000\n', 'utf8');
    const p1 = planClaudeUpdate(cPath, { tokens: 500_000 });
    const p2 = planCodexUpdate(oldLockNameCodex, { tokens: 500_000 });
    commitPlans([p1, p2]);
    assert.equal(readClaudeStatus(cPath).autoCompactWindow, 500_000);
    assert.equal(readCodexStatus(oldLockNameCodex).model_auto_compact_token_limit, 500_000);

    // 2. Passing the exact hash lock path as another target is rejected BEFORE writing or deleting anything
    const exactLockPath = getLockFilePath(cPath);
    writeFileSync(exactLockPath, 'model_auto_compact_token_limit = 400000\n', 'utf8');
    assert.throws(() => {
      const pc = planClaudeUpdate(cPath, { tokens: 600_000 });
      const px = planCodexUpdate(exactLockPath, { tokens: 600_000 });
      commitPlans([pc, px]);
    }, /Conflicting file paths/);
    assert.equal(readFileSync(exactLockPath, 'utf8'), 'model_auto_compact_token_limit = 400000\n');

    // 3. Single-target update refuses to delete an unrecognized (non-magic) file occupying the lock path
    assert.throws(() => updateClaude(cPath, { tokens: 600_000 }), /unrecognized file at lock path/);
    assert.equal(readFileSync(exactLockPath, 'utf8'), 'model_auto_compact_token_limit = 400000\n');
    rmSync(exactLockPath);

    // 4. Stale lock with valid magic + dead PID is safely reclaimed, while live PID lock is rejected
    writeFileSync(
      exactLockPath,
      JSON.stringify({ magic: 'malsa-autocompact-lock-v1', pid: 99999999, token: 'deaddeaddeaddead0001', at: Date.now() }),
      'utf8',
    );
    const rDead = updateClaude(cPath, { tokens: 600_000 });
    assert.equal(rDead.new, 600_000);
    assert.equal(existsSync(exactLockPath), false);

    writeFileSync(
      exactLockPath,
      JSON.stringify({ magic: 'malsa-autocompact-lock-v1', pid: process.pid, token: 'livelivelivelive0001', at: Date.now() }),
      'utf8',
    );
    assert.throws(() => updateClaude(cPath, { tokens: 700_000 }), /holds lock/);
    assert.equal(existsSync(exactLockPath), true, 'Live lock file must remain untouched');
    rmSync(exactLockPath);

    // 5. 239-char filename (255-char backup) succeeds cleanly without ENOENT from overlong lock name
    const longFile = join(work, `${'x'.repeat(234)}.json`);
    writeFileSync(toWinFsPath(longFile), '{"autoCompactWindow": 400000}\n', 'utf8');
    const rLong = updateClaude(longFile, { tokens: 500_000 });
    assert.equal(rLong.new, 500_000);
    assert.equal(readClaudeStatus(longFile).autoCompactWindow, 500_000);
    const rLongRest = restoreBackup(longFile);
    assert.equal(rLongRest.restored, true);
    assert.equal(readClaudeStatus(longFile).autoCompactWindow, 400_000);

    // 6. atomicWriteBuffer runs beforeRename BEFORE checking expectedSha256 so edits during backup read are caught
    const raceTarget = join(work, 'race-target.json');
    const initBuf = Buffer.from('{"keep":"initial"}\n', 'utf8');
    writeFileSync(raceTarget, initBuf);
    assert.throws(() => {
      atomicWriteBuffer(raceTarget, Buffer.from('{"keep":"old backup"}\n', 'utf8'), {
        expectedSha256: sha256Buf(initBuf),
        beforeRename: () => {
          writeFileSync(raceTarget, '{"keep":"external during backup read"}\n', 'utf8');
        },
      });
    }, /Concurrent modification detected/);
    assert.equal(readFileSync(raceTarget, 'utf8'), '{"keep":"external during backup read"}\n');

    // 7. mkdirTrackCreated returns ONLY directories created by this call (never pre-existing/concurrent ones)
    const preExisting = join(work, 'codex-home', 'skills');
    mkdirSync(preExisting, { recursive: true });
    const leaf = join(preExisting, 'autocompact');
    const created = mkdirTrackCreated(leaf);
    assert.deepEqual(created, [leaf]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('P2-A & P2-B: preserves custom Windows ACL / POSIX mode across target, backup, and restore, and survives concurrent Windows reader contention', async () => {
  const work = mkdtempSync(join(tmpdir(), 'ac-acl-retry-'));
  try {
    const p = join(work, 'settings.json');
    const bak = `${p}.bak-autocompact`;
    writeFileSync(p, '{"autoCompactWindow": 400000, "token": "secret"}\n', 'utf8');

    if (process.platform === 'win32') {
      const sys32 = join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32');
      const winWhoami = join(sys32, 'whoami.exe');
      const winIcacls = join(sys32, 'icacls.exe');
      const readSddl = (targetFile) => {
        const aclTmp = join(work, `.sddl-${Math.random().toString(16).slice(2)}.acl`);
        try {
          execFileSync(winIcacls, [targetFile, '/save', aclTmp], { encoding: 'utf8', windowsHide: true });
          const lines = readFileSync(aclTmp).toString('utf16le').split(/\r?\n/).filter(Boolean);
          return lines.length >= 2 ? lines[1].trim() : '';
        } finally {
          try { rmSync(aclTmp, { force: true }); } catch { /* ignore */ }
        }
      };

      const isUserOnlyProtectedSddl = (sddl) => {
        const escSid = sid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`^D:P[A-Z]*\\(A;;FA;;;${escSid}\\)$`).test(sddl);
      };

      // Lock settings.json down to current user only (inheritance disabled, no CodexSandboxUsers/SYSTEM/Admins)
      const who = execFileSync(winWhoami, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true }).trim();
      const sid = who.split(',')[1].replace(/"/g, '').trim();
      execFileSync(winIcacls, [p, '/inheritance:r', '/grant:r', `*${sid}:(F)`], { encoding: 'utf8', windowsHide: true });

      const rSet = updateClaude(p, { tokens: 500_000 });
      assert.equal(rSet.updated, true);
      const targetSddl = readSddl(p);
      const backupSddl = readSddl(bak);
      assert.ok(isUserOnlyProtectedSddl(targetSddl), `Target SDDL must stay user-only protected: ${targetSddl}`);
      assert.ok(isUserOnlyProtectedSddl(backupSddl), `Backup SDDL must stay user-only protected: ${backupSddl}`);

      // Restore must also preserve the locked-down DACL
      const rRest = restoreBackup(p);
      assert.equal(rRest.restored, true);
      const restoredSddl = readSddl(p);
      assert.ok(isUserOnlyProtectedSddl(restoredSddl), `Restored target SDDL must stay user-only protected: ${restoredSddl}`);

      // Newly created config (--create) must be restricted to current user only
      const createdPath = join(work, 'created-settings.json');
      updateClaude(createdPath, { tokens: 500_000, create: true });
      const createdSddl = readSddl(createdPath);
      assert.ok(isUserOnlyProtectedSddl(createdSddl), `Newly created config SDDL must be user-only protected: ${createdSddl}`);

      // Concurrent reader hammering both target & backup on Windows must succeed via rename retry (0 CRITICALs!)
      const raceFile = join(work, 'contended.json');
      const raceBak = `${raceFile}.bak-autocompact`;
      writeFileSync(raceFile, '{"autoCompactWindow": 400000}\n', 'utf8');
      writeFileSync(raceBak, '{"autoCompactWindow": 300000}\n', 'utf8');
      const reader = spawn(
        process.execPath,
        [
          '-e',
          `const fs = require('node:fs'); const paths = [${JSON.stringify(raceFile)}, ${JSON.stringify(raceBak)}]; ` +
            'setInterval(() => { for (const f of paths) { try { fs.readFileSync(f); } catch {} } }, 0);',
        ],
        { stdio: 'ignore', windowsHide: true },
      );
      try {
        // Give reader a moment to start hammering
        await new Promise((res) => setTimeout(res, 60));
        for (let i = 0; i < 30; i++) {
          const nextVal = i % 2 === 0 ? 500_000 : 600_000;
          const res = updateClaude(raceFile, { tokens: nextVal });
          assert.equal(res.updated, true);
          assert.equal(res.new, nextVal);
        }
      } finally {
        reader.kill('SIGKILL');
      }
    } else {
      chmodSync(p, 0o600);
      updateClaude(p, { tokens: 500_000 });
      assert.equal(statSync(p).mode & 0o777, 0o600);
      assert.equal(statSync(bak).mode & 0o777, 0o600);
      const createdPath = join(work, 'created-settings.json');
      updateClaude(createdPath, { tokens: 500_000, create: true });
      assert.equal(statSync(createdPath).mode & 0o777, 0o600);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('R7 P1-1 & P2-1: Windows ACL calls use absolute System32 binaries (immune to cwd planting and MSYS/PATH whoami shadowing)', (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only System32 binary resolution test');
    return;
  }
  const work = mkdtempSync(join(tmpdir(), 'ac-sys32-'));
  try {
    const binScript = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'autocompact.mjs');
    const sys32 = join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32');
    const winWhoami = join(sys32, 'whoami.exe');
    const winIcacls = join(sys32, 'icacls.exe');
    const sid = execFileSync(winWhoami, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true })
      .trim()
      .split(',')[1]
      .replace(/"/g, '')
      .trim();

    const readSddl = (targetFile) => {
      const aclTmp = join(work, `.sddl-${Math.random().toString(16).slice(2)}.acl`);
      try {
        execFileSync(winIcacls, [targetFile, '/save', aclTmp], { encoding: 'utf8', windowsHide: true });
        const lines = readFileSync(aclTmp).toString('utf16le').split(/\r?\n/).filter(Boolean);
        return lines.length >= 2 ? lines[1].trim() : '';
      } finally {
        try { rmSync(aclTmp, { force: true }); } catch { /* ignore */ }
      }
    };

    // 1. Plant invalid/decoy executables in cwd AND a poisoned PATH dir shadowing whoami/icacls/powershell
    const evilCwd = join(work, 'untrusted-repo');
    const fakePathDir = join(work, 'fake-usr-bin');
    const cfgDir = join(work, 'cfg');
    mkdirSync(evilCwd, { recursive: true });
    mkdirSync(fakePathDir, { recursive: true });
    mkdirSync(cfgDir, { recursive: true });
    for (const exeName of ['icacls.exe', 'whoami.exe', 'powershell.exe']) {
      writeFileSync(join(evilCwd, exeName), 'NOT_A_VALID_PE_DECOY', 'utf8');
      writeFileSync(join(fakePathDir, exeName), 'NOT_A_VALID_PE_SHADOW', 'utf8');
    }

    const claudeCfg = join(cfgDir, 'settings.json');
    const codexCfg = join(cfgDir, 'config.toml');
    const childEnv = { ...process.env };
    delete childEnv.NoDefaultCurrentDirectoryInExePath;
    // Also prepend real Git Bash /usr/bin if present on this machine alongside fakePathDir
    const gitUsrBin = 'C:\\Program Files\\Git\\usr\\bin';
    const pathPrefix = existsSync(gitUsrBin) ? `${fakePathDir};${gitUsrBin}` : fakePathDir;
    childEnv.PATH = `${pathPrefix};${childEnv.PATH || ''}`;
    childEnv.Path = childEnv.PATH;

    // 2. Run CLI `--create`, update (triggering backup + custom ACL copy), and `restore` from evilCwd!
    const runCli = (args) =>
      execFileSync(process.execPath, [binScript, ...args], {
        cwd: evilCwd,
        env: childEnv,
        encoding: 'utf8',
        windowsHide: true,
      });

    const isUserOnlyProtectedSddl = (sddl) => {
      const escSid = sid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`^D:P[A-Z]*\\(A;;FA;;;${escSid}\\)$`).test(sddl);
    };

    runCli(['500', '--create', '--claude-path', claudeCfg, '--codex-path', codexCfg, '--json']);
    assert.ok(isUserOnlyProtectedSddl(readSddl(claudeCfg)), `Created Claude config must be protected: ${readSddl(claudeCfg)}`);
    assert.ok(isUserOnlyProtectedSddl(readSddl(codexCfg)), `Created Codex config must be protected: ${readSddl(codexCfg)}`);

    // Update again -> exercises PowerShell DACL copy on protected target + backup!
    runCli(['600', '--claude-path', claudeCfg, '--codex-path', codexCfg, '--json']);
    assert.ok(isUserOnlyProtectedSddl(readSddl(claudeCfg)));
    assert.ok(isUserOnlyProtectedSddl(readSddl(`${claudeCfg}.bak-autocompact`)));
    assert.ok(isUserOnlyProtectedSddl(readSddl(codexCfg)));
    assert.ok(isUserOnlyProtectedSddl(readSddl(`${codexCfg}.bak-autocompact`)));

    // Restore from evilCwd -> exercises PowerShell DACL copy on restore!
    runCli(['restore', '--claude-path', claudeCfg, '--codex-path', codexCfg, '--json']);
    assert.equal(readClaudeStatus(claudeCfg).autoCompactWindow, 500_000);
    assert.equal(readCodexStatus(codexCfg).model_auto_compact_token_limit, 500_000);
    assert.ok(isUserOnlyProtectedSddl(readSddl(claudeCfg)));
    assert.ok(isUserOnlyProtectedSddl(readSddl(codexCfg)));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
