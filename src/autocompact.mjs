import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve, toNamespacedPath } from 'node:path';
import {
  findRootJsonObjectStart,
  formatSimpleObject,
  patchJsonObjectSpan,
  scanJsonObject,
} from './json-edit.mjs';
import { editTomlRootIntKey, readTomlRootIntKey } from './toml-edit.mjs';

export const CODEX_MIN_TOKENS = 32_000;
export const CLAUDE_MIN_TOKENS = 100_000;
export const MIN_TOKENS = CODEX_MIN_TOKENS;
export const MAX_TOKENS = 2_000_000;
export const BACKUP_SUFFIX = '.bak-autocompact';
const LOCK_MAGIC = 'malsa-autocompact-lock-v1';
const RECLAIM_MAGIC = 'malsa-autocompact-reclaim-v1';

export function toWinFsPath(p) {
  if (process.platform === 'win32' && !p.startsWith('\\\\?\\') && p.length >= 248) {
    return toNamespacedPath(p);
  }
  return p;
}

/**
 * Create missing directories one level at a time (non-recursive) so we record ONLY
 * directories actually created by THIS process (if another process created a parent
 * concurrently, `mkdirSync` throws EEXIST and we never claim ownership of it).
 */
export function mkdirTrackCreated(targetDir) {
  const abs = resolve(targetDir);
  const root = parse(abs).root;
  const toCreate = [];
  let cur = abs;
  while (cur && cur !== root && !/^[A-Za-z]:$/.test(cur) && !/^\\\\\?\\[A-Za-z]:\\?$/.test(cur)) {
    if (existsSync(toWinFsPath(cur))) {
      const st = lstatSync(toWinFsPath(cur));
      if (st.isSymbolicLink() && !SYSTEM_SYMLINK_ANCESTORS.has(normalizePathKey(cur))) {
        throw new Error(`Refusing to traverse symbolic link parent directory: ${cur}. Pass the resolved target path directly.`);
      }
      if (!st.isDirectory()) {
        throw new Error(`Expected parent directory but found non-directory: ${cur}`);
      }
      break;
    }
    toCreate.unshift(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  const created = [];
  try {
    for (const dir of toCreate) {
      const fsDir = toWinFsPath(dir);
      try {
        mkdirSync(fsDir);
        created.push(dir);
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          const st = lstatSync(fsDir);
          if (st.isSymbolicLink() && !SYSTEM_SYMLINK_ANCESTORS.has(normalizePathKey(dir))) {
            throw new Error(`Refusing to traverse symbolic link parent directory: ${dir}. Pass the resolved target path directly.`);
          }
          if (!st.isDirectory()) {
            throw new Error(`Expected parent directory but found non-directory: ${dir}`);
          }
          continue;
        }
        throw err;
      }
    }
    return created;
  } catch (err) {
    err.createdDirs = created;
    throw err;
  }
}

export function getLockFilePath(filePath) {
  const abs = resolveCanonicalRealPath(filePath);
  const dir = dirname(abs);
  const hash = createHash('sha256').update(canonicalPathKey(abs)).digest('hex').slice(0, 16);
  return toWinFsPath(join(dir, `.autocompact-${hash}.lock`));
}

function getReclaimLockPath(lockPath, deadToken) {
  const dir = dirname(lockPath);
  const hash = createHash('sha256').update(`${canonicalPathKey(lockPath)}:${deadToken}`).digest('hex').slice(0, 16);
  return toWinFsPath(join(dir, `.autocompact-reclaim-${hash}.lock`));
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function sha256Buf(buf) {
  return buf === null ? null : createHash('sha256').update(buf).digest('hex');
}

function stripWinExtendedPrefix(p) {
  if (process.platform !== 'win32') return p;
  if (p.startsWith('\\\\?\\UNC\\')) return '\\\\' + p.slice(8);
  if (p.startsWith('\\\\?\\')) return p.slice(4);
  return p;
}

export function normalizePathKey(p) {
  const abs = stripWinExtendedPrefix(resolve(p));
  return process.platform === 'win32'
    ? abs.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32))
    : abs;
}

/**
 * Canonicalize a path via `realpathSync.native` on its nearest existing ancestor so
 * Windows 8.3 short names (e.g. `NATIVE~1` vs `native-alias`) resolve to the exact same key.
 */
export function canonicalPathKey(p) {
  const abs = resolve(p);
  let cur = abs;
  const tail = [];
  while (true) {
    try {
      const curFs = toWinFsPath(cur);
      const real = realpathSync.native ? realpathSync.native(curFs) : realpathSync(curFs);
      const joined = tail.length > 0 ? resolve(stripWinExtendedPrefix(real), ...tail) : stripWinExtendedPrefix(real);
      return normalizePathKey(joined);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const parent = dirname(cur);
        if (parent === cur) break;
        const seg = cur.slice(parent.length).replace(/^[\\/]+/, '');
        if (seg) tail.unshift(seg);
        cur = parent;
        continue;
      }
      break;
    }
  }
  return normalizePathKey(abs);
}

function getFileIdentityKey(p) {
  try {
    const st = statSync(toWinFsPath(p), { bigint: true });
    if (st.isFile() && st.ino !== 0n) {
      return `ino:${st.dev}:${st.ino}`;
    }
  } catch {
    // ignore missing
  }
  return null;
}

export function claudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR ? resolve(process.env.CLAUDE_CONFIG_DIR) : join(homedir(), '.claude');
}

export function codexHomeDir() {
  return process.env.CODEX_HOME ? resolve(process.env.CODEX_HOME) : join(homedir(), '.codex');
}

export function defaultClaudeSettingsPath() {
  return join(claudeConfigDir(), 'settings.json');
}

export function defaultCodexConfigPath() {
  return join(codexHomeDir(), 'config.toml');
}

/**
 * Collect well-known POSIX top-level OS symlink directories (e.g. macOS `/var -> /private/var`,
 * `/tmp -> /private/tmp`) so legitimate OS temp paths work while any user/attacker symlink
 * directory (including a symlinked HOME, CLAUDE_CONFIG_DIR, or CODEX_HOME) is strictly blocked.
 */
function collectSystemSymlinkAncestors() {
  const allowed = new Set();
  if (process.platform === 'win32') return allowed;
  for (const sysDir of ['/tmp', '/var', '/etc']) {
    try {
      if (lstatSync(sysDir).isSymbolicLink()) allowed.add(normalizePathKey(sysDir));
    } catch {
      // ignore missing
    }
  }
  return allowed;
}

const SYSTEM_SYMLINK_ANCESTORS = collectSystemSymlinkAncestors();

/**
 * Parse human token specs: "500" (-> 500_000), "500k", "500K", "500,000", "500_000", "1m", "default"/"reset"/"auto" (-> null).
 */
export function parseTokenSpec(raw, { minTokens = MIN_TOKENS, maxTokens = MAX_TOKENS } = {}) {
  const trimmed = String(raw ?? '').trim().toLowerCase();
  if (!trimmed) throw new Error('Empty token specification');
  if (trimmed === 'off' || trimmed === 'disable') {
    throw new Error(
      '"off" disables auto-compaction rather than resetting thresholds. Use "default" to reset thresholds, or "autocompact off --claude" to set autoCompactEnabled=false in Claude Code.',
    );
  }
  if (trimmed === 'default' || trimmed === 'reset' || trimmed === 'auto') return null;

  const m = trimmed.match(/^((?:\d+(?:_\d+)*|\d{1,3}(?:,\d{3})+)(?:\.\d+)?)\s*([km])?$/);
  if (!m) {
    throw new Error(`Invalid token value "${raw}" (examples: 500, 500k, 500000, 1m, default)`);
  }
  const num = Number(m[1].replace(/[,_]/g, ''));
  const unit = m[2];
  let tokens;
  if (unit === 'm') tokens = Math.round(num * 1_000_000);
  else if (unit === 'k') tokens = Math.round(num * 1_000);
  else tokens = num <= 2000 ? Math.round(num * 1_000) : Math.round(num);

  if (!Number.isSafeInteger(tokens) || tokens < minTokens || tokens > maxTokens) {
    throw new Error(
      `Token threshold must be between ${minTokens.toLocaleString()} and ${maxTokens.toLocaleString()} (got ${tokens.toLocaleString()})`,
    );
  }
  return tokens;
}

/**
 * Parse percentage override specs: strict decimal integer 1..100 (optional trailing %) or "default"/"reset"/"auto" (-> null).
 */
export function parsePctSpec(raw) {
  const trimmed = String(raw ?? '').trim().toLowerCase();
  if (!trimmed) throw new Error('Empty percentage specification');
  if (trimmed === 'default' || trimmed === 'reset' || trimmed === 'auto') return null;
  const digits = trimmed.endsWith('%') ? trimmed.slice(0, -1) : trimmed;
  if (!/^\d+$/.test(digits)) {
    throw new Error(`Invalid percentage "${raw}" (expected integer 1..100 or default)`);
  }
  const n = Number.parseInt(digits, 10);
  if (!Number.isSafeInteger(n) || n < 1 || n > 100) {
    throw new Error(`Invalid percentage "${raw}" (expected integer 1..100 or default)`);
  }
  return n;
}

export function formatTokens(val) {
  if (val == null) return 'default (unset)';
  if (typeof val === 'number' && val % 1000 === 0) return `${val.toLocaleString()} (${val / 1000}k)`;
  return typeof val === 'number' ? val.toLocaleString() : String(val);
}

/**
 * Ensure neither `filePath` nor any non-system ancestor directory is a symbolic link,
 * and `filePath` is a regular file (or missing when `allowMissing` is true).
 */
export function assertSafeFilePath(filePath, { allowMissing = true, label = 'file' } = {}) {
  const abs = resolve(filePath);
  const root = parse(abs).root;

  // Walk existing ancestor directories (stopping before OS volume/drive root) to reject symlink traversal
  const ancestors = [];
  let cur = dirname(abs);
  while (cur && cur !== root && !/^[A-Za-z]:$/.test(cur) && !/^\\\\\?\\[A-Za-z]:\\?$/.test(cur)) {
    ancestors.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const dir = ancestors[i];
    if (SYSTEM_SYMLINK_ANCESTORS.has(normalizePathKey(dir))) continue;
    let dst;
    try {
      dst = lstatSync(toWinFsPath(dir));
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    if (dst.isSymbolicLink()) {
      throw new Error(
        `Refusing to traverse symbolic link parent directory (${label}): ${dir}. Pass the resolved target path directly.`,
      );
    }
    if (!dst.isDirectory()) {
      throw new Error(`Expected parent directory (${label}) but found non-directory: ${dir}`);
    }
  }

  let st;
  try {
    st = lstatSync(toWinFsPath(abs));
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      if (allowMissing) return { exists: false };
      throw new Error(`${label} not found: ${abs}`);
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to operate on symbolic link (${label}): ${abs}. Pass the resolved target file directly.`);
  }
  if (st.isDirectory()) {
    const e = new Error(`Expected a regular file (${label}) but found a directory: ${abs}`);
    e.code = 'EISDIR';
    throw e;
  }
  if (!st.isFile()) {
    throw new Error(`Expected a regular file (${label}): ${abs}`);
  }
  return { exists: true };
}

/**
 * Resolve Windows 8.3 short filenames (e.g. `SETTIN~1.JSO` -> `settings-long-name.json`)
 * and short parent dir names via `realpathSync.native` AFTER symlink checks have passed,
 * so `renameSync` never destroys the real long filename and replaces it with the 8.3 alias!
 */
export function resolveCanonicalRealPath(filePath) {
  const abs = resolve(filePath);
  const hadWinExt = process.platform === 'win32' && abs.startsWith('\\\\?\\');
  let cur = abs;
  const tail = [];
  while (true) {
    try {
      const curFs = toWinFsPath(cur);
      const real = realpathSync.native ? realpathSync.native(curFs) : realpathSync(curFs);
      const joined = tail.length > 0 ? resolve(real, ...tail) : real;
      if (process.platform === 'win32' && !hadWinExt && joined.length < 248) {
        return stripWinExtendedPrefix(joined);
      }
      return joined;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const parent = dirname(cur);
        if (parent === cur) break;
        const seg = cur.slice(parent.length).replace(/^[\\/]+/, '');
        if (seg) tail.unshift(seg);
        cur = parent;
        continue;
      }
      break;
    }
  }
  return abs;
}

export function readCurrentSha256(absPath) {
  try {
    return sha256Buf(readFileSync(toWinFsPath(absPath)));
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

// Non-periodic retry schedule (~820ms total across 38 attempts) with dense early probes
// plus small jitter so transient Windows reader locks (Node/AV handles without FILE_SHARE_DELETE)
// slip between opens without lockstep resonance, while permanent locks still fail promptly.
const WIN_RETRY_DELAYS_MS = [
  1, 1, 2, 1, 3, 1, 2, 1, 3, 2,
  1, 4, 2, 3, 2, 5, 3, 4, 6, 4,
  7, 5, 9, 6, 11, 8, 13, 10, 16, 20,
  25, 30, 35, 45, 55, 65, 80, 95,
];
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));
let cachedCurrentWinSid = undefined;

function syncSleepMs(ms) {
  Atomics.wait(SLEEP_ARR, 0, 0, ms);
}

function syncRetryBackoff(attempt) {
  const base = WIN_RETRY_DELAYS_MS[attempt] ?? 50;
  const jitter = attempt < 15 ? (randomBytes(1)[0] % 4) : (randomBytes(1)[0] % 12);
  syncSleepMs(base + jitter);
}

function isRetryableWinFsErr(err) {
  return (
    process.platform === 'win32' &&
    Boolean(err) &&
    (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY')
  );
}

export function unlinkWithRetry(fsPath) {
  for (let attempt = 0; ; attempt++) {
    try {
      unlinkSync(fsPath);
      return;
    } catch (err) {
      if (!isRetryableWinFsErr(err) || attempt >= WIN_RETRY_DELAYS_MS.length) throw err;
      syncRetryBackoff(attempt);
    }
  }
}

function getWinSystem32Dir() {
  const rawRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const sysRoot = isAbsolute(rawRoot) ? rawRoot : 'C:\\Windows';
  return join(sysRoot, 'System32');
}

const WIN_WHOAMI_EXE = join(getWinSystem32Dir(), 'whoami.exe');
const WIN_ICACLS_EXE = join(getWinSystem32Dir(), 'icacls.exe');
const WIN_POWERSHELL_EXE = join(getWinSystem32Dir(), 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function safeWinExecEnv(extra = {}) {
  return {
    ...process.env,
    NoDefaultCurrentDirectoryInExePath: '1',
    ...extra,
  };
}

function getCurrentWinUserSid() {
  if (cachedCurrentWinSid !== undefined) return cachedCurrentWinSid;
  try {
    const out = execFileSync(WIN_WHOAMI_EXE, ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
      env: safeWinExecEnv(),
    }).trim();
    const parts = out.split(',');
    const sid = parts.length >= 2 ? parts[parts.length - 1].replace(/"/g, '').trim() : '';
    cachedCurrentWinSid = /^S-\d+(?:-\d+)+$/.test(sid) ? sid : null;
  } catch {
    cachedCurrentWinSid = null;
  }
  return cachedCurrentWinSid;
}

function hasCustomWindowsDacl(sddl) {
  if (typeof sddl !== 'string') return false;
  const dIdx = sddl.indexOf('D:');
  if (dIdx === -1) return false;
  let body = sddl.slice(dIdx + 2);
  const sIdx = body.indexOf('S:');
  if (sIdx !== -1) body = body.slice(0, sIdx);
  const firstParen = body.indexOf('(');
  const flags = firstParen === -1 ? body : body.slice(0, firstParen);
  if (flags.includes('P')) return true;
  if (firstParen === -1) return false;
  const aceMatches = body.slice(firstParen).match(/\([^)]*\)/g) || [];
  for (const ace of aceMatches) {
    const fields = ace.slice(1, -1).split(';');
    const aceFlags = fields[1] || '';
    if (!aceFlags.includes('ID')) return true;
  }
  return false;
}

function readWindowsSddlViaIcacls(srcFsPath, dirPath) {
  const aclTmp = toWinFsPath(join(dirPath, `.acl-${randomBytes(4).toString('hex')}`));
  try {
    execFileSync(WIN_ICACLS_EXE, [srcFsPath, '/save', aclTmp], {
      encoding: 'utf8',
      windowsHide: true,
      env: safeWinExecEnv(),
    });
    const text = readFileSync(aclTmp).toString('utf16le');
    const lines = text.split(/\r?\n/).filter(Boolean);
    return lines.length >= 2 ? lines[1].trim() : null;
  } catch {
    return null;
  } finally {
    try { unlinkSync(aclTmp); } catch { /* ignore */ }
  }
}

function restrictWindowsFileToCurrentUser(dstFsPath, { throwOnError = false } = {}) {
  const sid = getCurrentWinUserSid();
  if (!sid) {
    if (throwOnError) {
      throw new Error(
        `Failed to determine current Windows user SID via "${WIN_WHOAMI_EXE}"; refusing to write restricted file with inherited permissions.`,
      );
    }
    return false;
  }
  try {
    execFileSync(WIN_ICACLS_EXE, [dstFsPath, '/inheritance:r', '/grant:r', `*${sid}:(F)`], {
      encoding: 'utf8',
      windowsHide: true,
      env: safeWinExecEnv(),
    });
    return true;
  } catch (err) {
    if (throwOnError) {
      throw new Error(
        `Failed to lock down Windows ACL on "${dstFsPath}" via "${WIN_ICACLS_EXE}": ${err.message}`,
      );
    }
    return false;
  }
}

function copyWindowsDaclViaPowerShell(srcFsPath, dstFsPath) {
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    '$src = $env:AC_ACL_SRC',
    '$dst = $env:AC_ACL_DST',
    '$sec = [System.IO.File]::GetAccessControl($src, [System.Security.AccessControl.AccessControlSections]::Access)',
    '$sddl = $sec.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access)',
    '$dstSec = New-Object System.Security.AccessControl.FileSecurity',
    '$dstSec.SetSecurityDescriptorSddlForm($sddl, [System.Security.AccessControl.AccessControlSections]::Access)',
    '[System.IO.File]::SetAccessControl($dst, $dstSec)',
  ].join('; ');
  execFileSync(WIN_POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    env: safeWinExecEnv({ AC_ACL_SRC: srcFsPath, AC_ACL_DST: dstFsPath }),
    encoding: 'utf8',
    windowsHide: true,
  });
}

export function atomicWriteBuffer(
  filePath,
  buf,
  {
    expectedSha256 = undefined,
    beforeRename = null,
    defaultMode = 0o600,
    sourceAclPath = null,
    preferSourceAcl = false,
    restrictNewFile = false,
  } = {},
) {
  assertSafeFilePath(filePath, { allowMissing: true, label: 'target file' });
  const abs = resolveCanonicalRealPath(filePath);
  const absFs = toWinFsPath(abs);
  const dir = dirname(abs);
  mkdirSync(toWinFsPath(dir), { recursive: true });
  const tmp = toWinFsPath(join(dir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`));
  let renamed = false;
  let createFailedBecauseExists = false;

  const targetExists = existsSync(absFs);
  const sourceAclFs = sourceAclPath ? toWinFsPath(resolveCanonicalRealPath(sourceAclPath)) : null;
  const sourceAclExists = Boolean(sourceAclFs && existsSync(sourceAclFs));
  const aclOriginFs = preferSourceAcl
    ? (sourceAclExists ? sourceAclFs : (targetExists ? absFs : null))
    : (targetExists ? absFs : (sourceAclExists ? sourceAclFs : null));

  // Determine target POSIX file mode before creating tmp
  let finalPosixMode = defaultMode;
  if (process.platform !== 'win32') {
    if (aclOriginFs) {
      try {
        const stMode = statSync(aclOriginFs).mode & 0o7777;
        finalPosixMode = restrictNewFile ? ((stMode & 0o600) || 0o600) : stMode;
      } catch {
        finalPosixMode = defaultMode;
      }
    } else {
      finalPosixMode = defaultMode;
    }
  }

  // Inspect Windows source DACL (fast icacls /save check; only invokes PowerShell if custom/protected)
  let needsWinCustomCopy = false;
  let needsWinRestrict = false;
  if (process.platform === 'win32') {
    if (aclOriginFs) {
      const sddl = readWindowsSddlViaIcacls(aclOriginFs, dir);
      if (sddl === null) {
        needsWinCustomCopy = true;
      } else if (hasCustomWindowsDacl(sddl)) {
        needsWinCustomCopy = true;
      } else if (restrictNewFile && (!targetExists || preferSourceAcl)) {
        needsWinRestrict = true;
      }
    } else if (restrictNewFile) {
      needsWinRestrict = true;
    }
  }

  try {
    // 1. Create empty temp file exclusively (0 bytes on disk while locking down permissions)
    try {
      const createMode = process.platform !== 'win32' ? 0o600 : undefined;
      writeFileSync(tmp, Buffer.alloc(0), createMode !== undefined ? { flag: 'wx', mode: createMode } : { flag: 'wx' });
    } catch (err) {
      if (err && err.code === 'EEXIST') createFailedBecauseExists = true;
      throw err;
    }

    // 2. Lock temp file permissions BEFORE writing secret bytes to disk (0ms exposure window, fail-closed)
    if (process.platform !== 'win32') {
      chmodSync(tmp, 0o600);
    } else if (needsWinCustomCopy || needsWinRestrict) {
      restrictWindowsFileToCurrentUser(tmp, { throwOnError: true });
    }

    // 3. Write payload bytes into the already-protected temp file
    writeFileSync(tmp, buf);

    // 4. Apply exact final mode / Windows DACL before atomic rename
    if (process.platform !== 'win32') {
      if (finalPosixMode !== 0o600) {
        chmodSync(tmp, finalPosixMode);
      }
    } else if (needsWinCustomCopy && aclOriginFs) {
      copyWindowsDaclViaPowerShell(aclOriginFs, tmp);
    }

    // 5. Verify freshness and commit rename (with bounded retry on transient Windows EPERM/EACCES/EBUSY)
    for (let attempt = 0; ; attempt++) {
      if (typeof beforeRename === 'function') {
        beforeRename();
      }
      if (expectedSha256 !== undefined) {
        const currentHash = readCurrentSha256(absFs);
        if (currentHash !== expectedSha256) {
          throw new Error(
            `Concurrent modification detected for "${abs}" before commit/rollback; refusing to overwrite newer file content.`,
          );
        }
      }
      try {
        renameSync(tmp, absFs);
        renamed = true;
        break;
      } catch (err) {
        if (!isRetryableWinFsErr(err) || attempt >= WIN_RETRY_DELAYS_MS.length) {
          throw err;
        }
        syncRetryBackoff(attempt);
      }
    }
  } finally {
    if (!renamed && !createFailedBecauseExists) {
      try {
        unlinkWithRetry(tmp);
      } catch {
        if (process.platform === 'win32') {
          restrictWindowsFileToCurrentUser(tmp);
          try { unlinkSync(tmp); } catch { /* ignore */ }
        }
      }
    }
  }
}

function extractModelAutoCompactOverrides(data) {
  const overrides = {};
  if (isPlainObject(data.modelSettings)) {
    for (const [modelName, cfg] of Object.entries(data.modelSettings)) {
      if (isPlainObject(cfg) && cfg.autoCompactWindow !== undefined) {
        overrides[modelName] = cfg.autoCompactWindow;
      }
    }
  }
  return overrides;
}

function validateClaudeObject(data) {
  if (!isPlainObject(data)) {
    throw new Error('Invalid Claude settings.json: root value must be a JSON object');
  }
  if (data.env !== undefined && !isPlainObject(data.env)) {
    throw new Error('Invalid Claude settings.json: "env" must be a JSON object (record)');
  }
}

export function readClaudeStatus(settingsPath = defaultClaudeSettingsPath()) {
  const info = assertSafeFilePath(settingsPath, { allowMissing: true, label: 'Claude settings.json' });
  if (!info.exists) {
    return {
      exists: false,
      path: settingsPath,
      autoCompactWindow: null,
      autoCompactEnabled: null,
      pctOverride: null,
      envWindowOverride: null,
      modelOverrides: {},
    };
  }
  const raw = readFileSync(toWinFsPath(settingsPath), 'utf8').replace(/^\uFEFF/, '');
  const data = JSON.parse(raw);
  validateClaudeObject(data);
  return {
    exists: true,
    path: settingsPath,
    autoCompactWindow: data.autoCompactWindow ?? null,
    autoCompactEnabled: typeof data.autoCompactEnabled === 'boolean' ? data.autoCompactEnabled : null,
    pctOverride: data.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE ?? null,
    envWindowOverride: data.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? null,
    modelOverrides: extractModelAutoCompactOverrides(data),
  };
}

function validateClaudeTokensArg(tokens) {
  if (tokens === null) return;
  if (typeof tokens !== 'number' || !Number.isSafeInteger(tokens)) {
    throw new TypeError(`Invalid tokens value for Claude Code: expected safe integer or null (got ${String(tokens)})`);
  }
  if (tokens < CLAUDE_MIN_TOKENS || tokens > MAX_TOKENS) {
    throw new RangeError(
      `Claude Code autoCompactWindow must be between ${CLAUDE_MIN_TOKENS.toLocaleString()} and ${MAX_TOKENS.toLocaleString()} (got ${tokens.toLocaleString()}). Values below 100,000 are ignored by Claude Code; pass --codex to configure Codex-only limits down to ${CODEX_MIN_TOKENS.toLocaleString()}.`,
    );
  }
}

function validateCodexTokensArg(tokens) {
  if (tokens === null) return;
  if (typeof tokens !== 'number' || !Number.isSafeInteger(tokens)) {
    throw new TypeError(`Invalid tokens value for Codex: expected safe integer or null (got ${String(tokens)})`);
  }
  if (tokens < CODEX_MIN_TOKENS || tokens > MAX_TOKENS) {
    throw new RangeError(
      `Codex model_auto_compact_token_limit must be between ${CODEX_MIN_TOKENS.toLocaleString()} and ${MAX_TOKENS.toLocaleString()} (got ${tokens.toLocaleString()})`,
    );
  }
}

function validatePctArg(pct) {
  if (pct === null) return;
  if (typeof pct !== 'number' || !Number.isSafeInteger(pct) || pct < 1 || pct > 100) {
    throw new RangeError(`Invalid percentage for Claude Code: expected integer 1..100 or null (got ${String(pct)})`);
  }
}

function patchClaudeJsonText(origText, { rootOps, envOps, removeEnvIfEmpty }) {
  const { hasBom, body, rootStart } = findRootJsonObjectStart(origText);
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const unitMatch = body.match(/\r?\n([ \t]+)"/);
  const unit = unitMatch ? unitMatch[1] : '  ';

  let nextBody = body;

  // 1. Apply env changes first (either patch existing env span, remove env, or create env)
  if (envOps.length > 0) {
    const rootObj = scanJsonObject(nextBody, rootStart);
    const envMatches = rootObj.members.filter((m) => m.key === 'env');
    if (envMatches.length > 0) {
      const envMem = envMatches[envMatches.length - 1];
      const envStart = envMem.valStart;
      // Determine indentation of the `env` line itself
      let ls = envMem.keyStart;
      while (ls > 0 && nextBody[ls - 1] !== '\n' && nextBody[ls - 1] !== '\r') ls--;
      const envIndent = /^[ \t]*$/.test(nextBody.slice(ls, envMem.keyStart))
        ? nextBody.slice(ls, envMem.keyStart)
        : unit;

      nextBody = patchJsonObjectSpan(nextBody, envStart, envOps, {
        parentIndent: envIndent,
        defaultUnit: unit,
      });

      if (removeEnvIfEmpty) {
        const refreshedRoot = scanJsonObject(nextBody, rootStart);
        const refreshedEnv = refreshedRoot.members.filter((m) => m.key === 'env');
        if (refreshedEnv.length > 0) {
          const innerEnv = scanJsonObject(nextBody, refreshedEnv[refreshedEnv.length - 1].valStart);
          if (innerEnv.members.length === 0) {
            nextBody = patchJsonObjectSpan(nextBody, rootStart, [{ key: 'env', action: 'delete' }], {
              defaultUnit: unit,
            });
          }
        }
      }
    } else {
      const setEntries = envOps.filter((o) => o.action === 'set').map((o) => [o.key, JSON.parse(o.rawJson)]);
      if (setEntries.length > 0) {
        const envRaw = formatSimpleObject(setEntries, unit, eol);
        nextBody = patchJsonObjectSpan(nextBody, rootStart, [{ key: 'env', action: 'set', rawJson: envRaw }], {
          defaultUnit: unit,
        });
      }
    }
  }

  // 2. Apply root-level key changes
  if (rootOps.length > 0) {
    nextBody = patchJsonObjectSpan(nextBody, rootStart, rootOps, { defaultUnit: unit });
  }

  const rendered = (hasBom ? '\uFEFF' : '') + nextBody;
  // Post-edit JSON syntax verification
  JSON.parse(nextBody);
  return rendered;
}

/**
 * Prepare a validated Claude Code settings.json mutation without touching disk.
 */
export function planClaudeUpdate(settingsPath, options = {}) {
  const { tokens = undefined, pct = undefined, enabled = undefined, dryRun = false, create = false } = options;
  const modeCount = (tokens !== undefined ? 1 : 0) + (pct !== undefined ? 1 : 0) + (enabled !== undefined ? 1 : 0);
  if (modeCount !== 1) {
    throw new TypeError('updateClaude requires exactly one of { tokens, pct, enabled }');
  }
  if (tokens !== undefined) validateClaudeTokensArg(tokens);
  if (pct !== undefined) validatePctArg(pct);
  if (enabled !== undefined && enabled !== null && typeof enabled !== 'boolean') {
    throw new TypeError(`Invalid enabled value: expected boolean or null (got ${String(enabled)})`);
  }

  const rawAbs = resolve(settingsPath);
  const info = assertSafeFilePath(rawAbs, { allowMissing: true, label: 'Claude settings.json' });
  const absPath = resolveCanonicalRealPath(rawAbs);
  const backupPath = `${absPath}${BACKUP_SUFFIX}`;
  assertSafeFilePath(backupPath, { allowMissing: true, label: 'Claude backup file' });

  if (!info.exists && !create) {
    return {
      kind: 'claude',
      skipped: true,
      changed: false,
      filePath: absPath,
      backupPath: null,
      origSha256: null,
      result: { updated: false, skipped: true, reason: 'settings.json not found', path: absPath },
    };
  }

  const origBuf = info.exists ? readFileSync(toWinFsPath(absPath)) : null;
  const origText = origBuf ? origBuf.toString('utf8') : '{}\n';
  const data = JSON.parse(origText.replace(/^\uFEFF/, ''));
  validateClaudeObject(data);

  const oldTokens = data.autoCompactWindow ?? null;
  const oldPct = data.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE ?? null;
  const oldEnvWindow = data.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? null;
  const oldEnabled = typeof data.autoCompactEnabled === 'boolean' ? data.autoCompactEnabled : null;
  const warnings = [];

  const rootOps = [];
  const envOps = [];
  let removeEnvIfEmpty = false;
  let semanticChanged = false;

  // Track expected post-edit values
  let nextTokens = oldTokens;
  let nextPct = oldPct;
  let nextEnvWindow = oldEnvWindow;
  let nextEnabled = oldEnabled;

  if (enabled !== undefined) {
    if (enabled === null || enabled === true) {
      if ('autoCompactEnabled' in data) {
        rootOps.push({ key: 'autoCompactEnabled', action: 'delete' });
        nextEnabled = null;
        semanticChanged = true;
      }
    } else if (data.autoCompactEnabled !== false) {
      rootOps.push({ key: 'autoCompactEnabled', action: 'set', rawJson: 'false' });
      nextEnabled = false;
      semanticChanged = true;
    }
  } else if (pct !== undefined) {
    // Modify only CLAUDE_AUTOCOMPACT_PCT_OVERRIDE; preserve autoCompactWindow.
    if (pct === null) {
      if (data.env && 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE' in data.env) {
        envOps.push({ key: 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', action: 'delete' });
        removeEnvIfEmpty = true;
        nextPct = null;
        semanticChanged = true;
      }
    } else {
      const strPct = String(pct);
      if (data.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE !== strPct) {
        envOps.push({ key: 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', action: 'set', rawJson: JSON.stringify(strPct) });
        nextPct = strPct;
        semanticChanged = true;
      }
    }
  } else {
    if (tokens === null) {
      if ('autoCompactWindow' in data) {
        rootOps.push({ key: 'autoCompactWindow', action: 'delete' });
        nextTokens = null;
        semanticChanged = true;
      }
    } else if (data.autoCompactWindow !== tokens) {
      rootOps.push({ key: 'autoCompactWindow', action: 'set', rawJson: String(tokens) });
      nextTokens = tokens;
      semanticChanged = true;
    }

    if (data.env) {
      for (const envKey of ['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW']) {
        if (envKey in data.env) {
          envOps.push({ key: envKey, action: 'delete' });
          removeEnvIfEmpty = true;
          if (envKey === 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE') nextPct = null;
          if (envKey === 'CLAUDE_CODE_AUTO_COMPACT_WINDOW') nextEnvWindow = null;
          semanticChanged = true;
        }
      }
    }
  }

  const modelOverrides = extractModelAutoCompactOverrides(data);
  const overrideModels = Object.keys(modelOverrides);
  if (tokens !== undefined && overrideModels.length > 0) {
    warnings.push(
      `modelSettings overrides top-level autoCompactWindow for: ${overrideModels.join(', ')}. Update or remove those modelSettings entries if you want the global window to apply to them.`,
    );
  }
  if (tokens !== undefined && tokens !== null && nextEnabled === false) {
    warnings.push('autoCompactEnabled is currently false; run "autocompact on --claude" to re-enable auto-compaction.');
  }

  const shouldWrite = !info.exists || semanticChanged;
  const rendered = shouldWrite
    ? patchClaudeJsonText(origText, { rootOps, envOps, removeEnvIfEmpty })
    : origText;
  const newBuf = Buffer.from(rendered, 'utf8');

  const result = {
    updated: shouldWrite,
    unchanged: !shouldWrite,
    dryRun,
    path: absPath,
    backupPath: info.exists && shouldWrite ? backupPath : null,
    old: oldTokens,
    new: nextTokens,
    oldPct,
    newPct: nextPct,
    oldEnvWindow,
    newEnvWindow: nextEnvWindow,
    oldEnabled,
    newEnabled: nextEnabled,
    ...(warnings.length > 0 ? { warnings } : {}),
  };

  return {
    kind: 'claude',
    skipped: false,
    changed: shouldWrite,
    dryRun,
    filePath: absPath,
    backupPath,
    existed: info.exists,
    origBuf,
    origSha256: sha256Buf(origBuf),
    newBuf,
    result,
  };
}

/**
 * Prepare a validated Codex config.toml mutation without touching disk.
 */
export function planCodexUpdate(configPath, options = {}) {
  const { tokens = undefined, dryRun = false, create = false } = options;
  validateCodexTokensArg(tokens);

  const rawAbs = resolve(configPath);
  const info = assertSafeFilePath(rawAbs, { allowMissing: true, label: 'Codex config.toml' });
  const absPath = resolveCanonicalRealPath(rawAbs);
  const backupPath = `${absPath}${BACKUP_SUFFIX}`;
  assertSafeFilePath(backupPath, { allowMissing: true, label: 'Codex backup file' });

  if (!info.exists && !create) {
    return {
      kind: 'codex',
      skipped: true,
      changed: false,
      filePath: absPath,
      backupPath: null,
      origSha256: null,
      result: { updated: false, skipped: true, reason: 'config.toml not found', path: absPath },
    };
  }

  const origBuf = info.exists ? readFileSync(toWinFsPath(absPath)) : null;
  const origText = origBuf ? origBuf.toString('utf8') : '';
  const edited = editTomlRootIntKey(origText, 'model_auto_compact_token_limit', tokens);
  const shouldWrite = !info.exists || edited.changed;
  const newBuf = Buffer.from(edited.rendered, 'utf8');

  const result = {
    updated: shouldWrite,
    unchanged: !shouldWrite,
    dryRun,
    path: absPath,
    backupPath: info.exists && shouldWrite ? backupPath : null,
    old: edited.old,
    new: tokens,
  };

  return {
    kind: 'codex',
    skipped: false,
    changed: shouldWrite,
    dryRun,
    filePath: absPath,
    backupPath,
    existed: info.exists,
    origBuf,
    origSha256: sha256Buf(origBuf),
    newBuf,
    result,
  };
}

function assertNoPathConflicts(plans) {
  const seenPaths = new Map();
  const seenInodes = new Map();
  const claim = (rawPath, role) => {
    if (!rawPath) return;
    const key = canonicalPathKey(rawPath);
    if (seenPaths.has(key)) {
      throw new Error(
        `Conflicting file paths across targets: "${rawPath}" (${role}) collides with "${seenPaths.get(key).rawPath}" (${seenPaths.get(key).role}).`,
      );
    }
    seenPaths.set(key, { rawPath, role });

    const inoKey = getFileIdentityKey(rawPath);
    if (inoKey) {
      if (seenInodes.has(inoKey)) {
        throw new Error(
          `Conflicting underlying file identity across targets: "${rawPath}" (${role}) aliases "${seenInodes.get(inoKey).rawPath}" (${seenInodes.get(inoKey).role}).`,
        );
      }
      seenInodes.set(inoKey, { rawPath, role });
    }
  };
  for (const plan of plans) {
    if (!plan || plan.skipped) continue;
    claim(plan.filePath, `${plan.kind || 'file'} target`);
    if (plan.backupPath && (plan.existed || plan.kind === 'restore')) {
      claim(plan.backupPath, `${plan.kind || 'file'} backup`);
    }
    claim(getLockFilePath(plan.filePath), `${plan.kind || 'file'} lock`);
  }
}

function assertBackupNotStale(plan) {
  if (plan.backupSha256 !== undefined) {
    const bInfo = assertSafeFilePath(plan.backupPath, { allowMissing: true, label: 'backup file' });
    const bBuf = bInfo.exists ? readFileSync(toWinFsPath(plan.backupPath)) : null;
    if (sha256Buf(bBuf) !== plan.backupSha256) {
      throw new Error(
        `Stale restore plan: backup "${plan.backupPath}" changed on disk since planning. Re-plan before committing.`,
      );
    }
  }
}

function assertPlanNotStale(plan) {
  assertBackupNotStale(plan);
  const info = assertSafeFilePath(plan.filePath, { allowMissing: true, label: 'target file' });
  const currentBuf = info.exists ? readFileSync(toWinFsPath(plan.filePath)) : null;
  const currentHash = sha256Buf(currentBuf);
  if (currentHash !== plan.origSha256) {
    throw new Error(
      `Stale plan: "${plan.filePath}" changed on disk since planning. Re-plan before committing.`,
    );
  }
}

function buildRollbackFailureError(primaryErr, rollbackErrors) {
  const detail = rollbackErrors.map((r) => `${r.path}: ${r.message}`).join('; ');
  const combined = new Error(
    `${primaryErr.message} — CRITICAL: rollback failed for ${rollbackErrors.length} file(s), partial changes may remain on disk (${detail}). Inspect target and .bak-autocompact files manually; for any provider whose target was not rolled back, recover its pre-run state with "autocompact restore --claude" or "autocompact restore --codex".`,
  );
  combined.cause = primaryErr;
  combined.rollbackErrors = rollbackErrors;
  return combined;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !(err && err.code === 'ESRCH');
  }
}

function readLockRecord(lockPath, expectedMagic) {
  let raw;
  try {
    raw = readFileSync(lockPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { missing: true, valid: false, info: null };
    throw err;
  }
  try {
    const info = JSON.parse(raw);
    if (
      isPlainObject(info) &&
      info.magic === expectedMagic &&
      Number.isInteger(info.pid) &&
      info.pid > 0 &&
      typeof info.token === 'string' &&
      info.token.length >= 16
    ) {
      return { missing: false, valid: true, info };
    }
    return { missing: false, valid: false, info: null };
  } catch {
    return { missing: false, valid: false, info: null };
  }
}

function releaseOwnedLockFile(lockPath, expectedMagic, myToken) {
  const rec = readLockRecord(lockPath, expectedMagic);
  if (rec.valid && rec.info.token === myToken) {
    try { unlinkSync(lockPath); } catch { /* ignore */ }
  }
}

/**
 * Acquire a cooperative lock file with race-free stale-lock reclamation:
 * - Never deletes or overwrites any file that lacks our exact `LOCK_MAGIC` + token schema.
 * - Serializes reclamation of a specific dead lock token via an exclusive per-token reclaim
 *   lock (`wx`), then re-verifies that the lock file STILL holds that exact dead token before
 *   unlinking, so two processes racing to reclaim a dead lock can never delete a live winner's lock.
 */
function acquireLockFile(lockPath) {
  assertSafeFilePath(lockPath, { allowMissing: true, label: 'lock file' });
  const myToken = randomBytes(16).toString('hex');
  const payload = JSON.stringify({ magic: LOCK_MAGIC, pid: process.pid, token: myToken, at: Date.now() });

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(lockPath, payload, { flag: 'wx' });
      return { lockPath, token: myToken };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;

      let rec = readLockRecord(lockPath, LOCK_MAGIC);
      // Avoid racing an in-flight creator that just opened the 0-byte lock file
      for (let rTry = 0; !rec.missing && !rec.valid && rTry < 2; rTry++) {
        try {
          if (statSync(lockPath).size !== 0) break;
        } catch {
          break;
        }
        syncSleepMs(5 * (rTry + 1));
        rec = readLockRecord(lockPath, LOCK_MAGIC);
      }
      if (rec.missing) continue;
      if (!rec.valid) {
        throw new Error(
          `Refusing to overwrite or remove unrecognized file at lock path "${lockPath}".`,
        );
      }
      if (isPidAlive(rec.info.pid)) {
        throw new Error(
          `Another autocompact process (pid ${rec.info.pid}) holds lock "${lockPath}". Retry after it finishes.`,
        );
      }

      // Dead owner confirmed; acquire exclusive per-token reclaim gate before unlinking
      const deadToken = rec.info.token;
      const reclaimPath = getReclaimLockPath(lockPath, deadToken);
      assertSafeFilePath(reclaimPath, { allowMissing: true, label: 'reclaim lock file' });
      const reclaimToken = randomBytes(16).toString('hex');
      const reclaimPayload = JSON.stringify({
        magic: RECLAIM_MAGIC,
        pid: process.pid,
        token: reclaimToken,
        targetToken: deadToken,
        at: Date.now(),
      });

      let acquiredReclaim = false;
      try {
        writeFileSync(reclaimPath, reclaimPayload, { flag: 'wx' });
        acquiredReclaim = true;
      } catch (rErr) {
        if (!rErr || rErr.code !== 'EEXIST') throw rErr;
        const rRec = readLockRecord(reclaimPath, RECLAIM_MAGIC);
        if (rRec.missing) continue;
        if (!rRec.valid) {
          throw new Error(
            `Refusing to overwrite unrecognized file at reclaim lock path "${reclaimPath}".`,
          );
        }
        if (isPidAlive(rRec.info.pid)) {
          throw new Error(
            `Another autocompact process (pid ${rRec.info.pid}) is reclaiming lock "${lockPath}". Retry after it finishes.`,
          );
        }
        throw new Error(
          `Stale reclaim lock "${reclaimPath}" left by dead pid ${rRec.info.pid}. Remove it manually if no autocompact process is running.`,
        );
      }

      try {
        // Re-read the lock file AFTER winning the exclusive reclaim gate for `deadToken`
        const recheck = readLockRecord(lockPath, LOCK_MAGIC);
        if (!recheck.missing) {
          if (!recheck.valid) {
            throw new Error(
              `Refusing to overwrite or remove unrecognized file at lock path "${lockPath}".`,
            );
          }
          if (recheck.info.token !== deadToken) {
            if (isPidAlive(recheck.info.pid)) {
              throw new Error(
                `Another autocompact process (pid ${recheck.info.pid}) holds lock "${lockPath}". Retry after it finishes.`,
              );
            }
            continue;
          }
          unlinkSync(lockPath);
        }
        try {
          writeFileSync(lockPath, payload, { flag: 'wx' });
          return { lockPath, token: myToken };
        } catch (wErr) {
          if (wErr && wErr.code === 'EEXIST') continue;
          throw wErr;
        }
      } finally {
        if (acquiredReclaim) {
          releaseOwnedLockFile(reclaimPath, RECLAIM_MAGIC, reclaimToken);
        }
      }
    }
  }

  throw new Error(`Another autocompact process holds lock "${lockPath}". Retry after it finishes.`);
}

function withCooperativeLocks(filePaths, fn) {
  const uniquePaths = [];
  const seen = new Set();
  for (const p of filePaths) {
    if (!p) continue;
    const key = canonicalPathKey(p);
    if (seen.has(key)) continue;
    seen.add(key);
    const absPath = resolveCanonicalRealPath(p);
    uniquePaths.push({ key, absPath, lockPath: getLockFilePath(absPath) });
  }
  uniquePaths.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const acquired = [];
  const createdDirs = [];
  let succeeded = false;
  try {
    for (const item of uniquePaths) {
      // Ensure parent directory exists BEFORE acquiring the lock (so `--create` with missing parents
      // is still serialized by the lock, and only directories WE create are cleaned up on failure).
      try {
        const made = mkdirTrackCreated(dirname(item.absPath));
        createdDirs.push(...made);
      } catch (mkErr) {
        if (Array.isArray(mkErr.createdDirs)) createdDirs.push(...mkErr.createdDirs);
        throw mkErr;
      }
      acquired.push(acquireLockFile(item.lockPath));
    }
    const res = fn();
    succeeded = true;
    return res;
  } finally {
    for (let i = acquired.length - 1; i >= 0; i--) {
      releaseOwnedLockFile(acquired[i].lockPath, LOCK_MAGIC, acquired[i].token);
    }
    if (!succeeded && createdDirs.length > 0) {
      const dedupDirs = [...new Set(createdDirs)].sort((a, b) => b.length - a.length);
      for (const dirPath of dedupDirs) {
        try { rmdirSync(toWinFsPath(dirPath)); } catch { /* ignore if non-empty or already removed */ }
      }
    }
  }
}

export function commitPlans(plans) {
  assertNoPathConflicts(plans);

  const nonDry = plans.filter((p) => p && !p.skipped && !p.dryRun);
  return withCooperativeLocks(nonDry.map((p) => p.filePath), () => {
    // Check freshness for ALL non-skipped plans — INCLUDING unchanged (no-op) plans!
    for (const plan of nonDry) {
      assertPlanNotStale(plan);
      if (plan.changed && plan.existed && plan.backupPath) {
        assertSafeFilePath(plan.backupPath, { allowMissing: true, label: 'backup file' });
      }
    }

    const active = nonDry.filter((p) => p.changed);
    const writtenTargets = [];
    const writtenBackups = [];
    try {
      // Phase 2A: write backups FIRST so even if a subsequent target rollback permanently fails
      // (CRITICAL), the backup already preserves the exact pre-run snapshot for `restore`.
      for (const plan of active) {
        if (plan.existed && plan.origBuf !== null && plan.backupPath) {
          assertPlanNotStale(plan);
          const bFs = toWinFsPath(plan.backupPath);
          const hadBackup = existsSync(bFs);
          const prevBackupBuf = hadBackup ? readFileSync(bFs) : null;
          const prevBackupSha256 = sha256Buf(prevBackupBuf);
          atomicWriteBuffer(plan.backupPath, plan.origBuf, {
            expectedSha256: prevBackupSha256,
            beforeRename: () => assertPlanNotStale(plan),
            defaultMode: 0o600,
            sourceAclPath: plan.filePath,
            preferSourceAcl: true,
            restrictNewFile: true,
          });
          writtenBackups.push({
            plan,
            hadBackup,
            prevBackupBuf,
            writtenBackupSha256: sha256Buf(plan.origBuf),
          });
        }
      }
      // Phase 2B: write all target files with immediate pre-rename SHA-256 verification
      for (const plan of active) {
        assertPlanNotStale(plan);
        atomicWriteBuffer(plan.filePath, plan.newBuf, {
          expectedSha256: plan.origSha256,
          defaultMode: 0o600,
          sourceAclPath: plan.existed ? plan.filePath : null,
          restrictNewFile: !plan.existed,
        });
        writtenTargets.push({ plan, writtenSha256: sha256Buf(plan.newBuf) });
      }
    } catch (err) {
      const rollbackErrors = [];
      const failedTargetPlans = new Set();
      // Roll back targets FIRST; if a target fails to roll back (remains at newBuf), preserve its
      // newly written pre-run backup so `autocompact restore` recovers the exact pre-run state!
      for (let i = writtenTargets.length - 1; i >= 0; i--) {
        const { plan, writtenSha256 } = writtenTargets[i];
        try {
          const tFs = toWinFsPath(plan.filePath);
          if (plan.existed && plan.origBuf !== null) {
            // Refuse to overwrite newer concurrent edits made after our target write!
            atomicWriteBuffer(plan.filePath, plan.origBuf, {
              expectedSha256: writtenSha256,
              defaultMode: 0o600,
              sourceAclPath: plan.filePath,
            });
          } else if (!plan.existed && existsSync(tFs)) {
            if (readCurrentSha256(plan.filePath) !== writtenSha256) {
              throw new Error('Concurrent external modification detected on new target during rollback');
            }
            unlinkWithRetry(tFs);
          }
        } catch (rbErr) {
          failedTargetPlans.add(plan);
          rollbackErrors.push({ path: plan.filePath, message: rbErr.message });
        }
      }
      for (let i = writtenBackups.length - 1; i >= 0; i--) {
        const b = writtenBackups[i];
        if (failedTargetPlans.has(b.plan)) continue;
        try {
          const bFs = toWinFsPath(b.plan.backupPath);
          if (b.hadBackup && b.prevBackupBuf !== null) {
            atomicWriteBuffer(b.plan.backupPath, b.prevBackupBuf, {
              expectedSha256: b.writtenBackupSha256,
              defaultMode: 0o600,
              sourceAclPath: b.plan.backupPath,
            });
          } else if (!b.hadBackup && existsSync(bFs)) {
            if (readCurrentSha256(b.plan.backupPath) !== b.writtenBackupSha256) {
              throw new Error('Concurrent external modification detected on backup during rollback');
            }
            unlinkWithRetry(bFs);
          }
        } catch (rbErr) {
          rollbackErrors.push({ path: b.plan.backupPath, message: rbErr.message });
        }
      }
      if (rollbackErrors.length > 0) {
        throw buildRollbackFailureError(err, rollbackErrors);
      }
      throw err;
    }

    return plans.map((p) => p.result);
  });
}

export function updateClaude(settingsPath, options = {}) {
  const plan = planClaudeUpdate(settingsPath, options);
  commitPlans([plan]);
  return plan.result;
}

export function readCodexStatus(configPath = defaultCodexConfigPath()) {
  const info = assertSafeFilePath(configPath, { allowMissing: true, label: 'Codex config.toml' });
  if (!info.exists) {
    return { exists: false, path: configPath, model_auto_compact_token_limit: null };
  }
  const raw = readFileSync(toWinFsPath(configPath), 'utf8');
  const found = readTomlRootIntKey(raw, 'model_auto_compact_token_limit');
  if (found.conflict) {
    throw new Error(`Invalid Codex config.toml for "model_auto_compact_token_limit": ${found.conflict}`);
  }
  return {
    exists: true,
    path: configPath,
    model_auto_compact_token_limit: found.found ? found.value : null,
  };
}

export function updateCodex(configPath, options = {}) {
  const plan = planCodexUpdate(configPath, options);
  commitPlans([plan]);
  return plan.result;
}

/**
 * Prepare a validated backup restore plan without touching disk.
 */
export function planRestoreBackup(filePath, { dryRun = false } = {}) {
  const rawAbs = resolve(filePath);
  const targetInfo = assertSafeFilePath(rawAbs, { allowMissing: true, label: 'target file' });
  const absPath = resolveCanonicalRealPath(rawAbs);
  const backupPath = `${absPath}${BACKUP_SUFFIX}`;
  const backupInfo = assertSafeFilePath(backupPath, { allowMissing: true, label: 'backup file' });
  if (!backupInfo.exists) {
    return {
      kind: 'restore',
      skipped: true,
      changed: false,
      targetExists: targetInfo.exists,
      filePath: absPath,
      backupPath,
      origSha256: null,
      backupSha256: null,
      result: { restored: false, dryRun, reason: `No backup found at ${backupPath}`, path: absPath },
    };
  }
  const backupBuf = readFileSync(toWinFsPath(backupPath));
  const origBuf = targetInfo.exists ? readFileSync(toWinFsPath(absPath)) : null;
  const changed = !origBuf || !origBuf.equals(backupBuf);
  return {
    kind: 'restore',
    skipped: false,
    changed,
    dryRun,
    targetExists: targetInfo.exists,
    existed: targetInfo.exists,
    filePath: absPath,
    backupPath,
    origBuf,
    origSha256: sha256Buf(origBuf),
    backupSha256: sha256Buf(backupBuf),
    newBuf: backupBuf,
    result: { restored: true, unchanged: !changed, dryRun, path: absPath, from: backupPath },
  };
}

export function commitRestorePlans(plans) {
  assertNoPathConflicts(plans);

  const nonDry = plans.filter((p) => p && !p.skipped && !p.dryRun);
  return withCooperativeLocks(nonDry.map((p) => p.filePath), () => {
    // Check freshness for ALL non-skipped restore plans — INCLUDING unchanged (no-op) plans!
    for (const plan of nonDry) {
      assertPlanNotStale(plan);
    }

    const active = nonDry.filter((p) => p.changed);
    const committed = [];
    try {
      for (const plan of active) {
        assertPlanNotStale(plan);
        atomicWriteBuffer(plan.filePath, plan.newBuf, {
          expectedSha256: plan.origSha256,
          beforeRename: () => assertBackupNotStale(plan),
          defaultMode: 0o600,
          sourceAclPath: plan.existed ? plan.filePath : plan.backupPath,
          restrictNewFile: !plan.existed,
        });
        committed.push({ plan, writtenSha256: sha256Buf(plan.newBuf) });
      }
    } catch (err) {
      const rollbackErrors = [];
      for (let i = committed.length - 1; i >= 0; i--) {
        const { plan, writtenSha256 } = committed[i];
        try {
          const tFs = toWinFsPath(plan.filePath);
          if (plan.existed && plan.origBuf !== null) {
            atomicWriteBuffer(plan.filePath, plan.origBuf, {
              expectedSha256: writtenSha256,
              defaultMode: 0o600,
              sourceAclPath: plan.filePath,
            });
          } else if (!plan.existed && existsSync(tFs)) {
            if (readCurrentSha256(plan.filePath) !== writtenSha256) {
              throw new Error('Concurrent external modification detected during restore rollback');
            }
            unlinkWithRetry(tFs);
          }
        } catch (rbErr) {
          rollbackErrors.push({ path: plan.filePath, message: rbErr.message });
        }
      }
      if (rollbackErrors.length > 0) {
        throw buildRollbackFailureError(err, rollbackErrors);
      }
      throw err;
    }
    return plans.map((p) => p.result);
  });
}

export function restoreBackup(filePath, { dryRun = false } = {}) {
  const plan = planRestoreBackup(filePath, { dryRun });
  commitRestorePlans([plan]);
  return plan.result;
}
