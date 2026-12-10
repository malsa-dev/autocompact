/**
 * Precision TOML 1.0/1.1 root-table scanner & span-preserving editor for Codex config.toml.
 *
 * Parses root-level statements before the first `[table]` / `[[array]]` header AND scans
 * subsequent table headers across the whole document so:
 * - Multiline basic/literal strings (`"""`, `'''`), nested arrays, inline tables, comments,
 *   quoted keys, TOML 1.1 escapes (`\e`, `\xHH`), and dec/hex/oct/bin integers are parsed accurately.
 * - Conflicts with `[model_auto_compact_token_limit]`, `[[model_auto_compact_token_limit]]`,
 *   or dotted keys (`model_auto_compact_token_limit.x = ...`) are rejected instead of producing
 *   duplicate-key corruption.
 * - Untouched bytes (UTF-8 BOM, mixed EOLs, comments, formatting) stay byte-for-byte intact.
 */

function isWs(ch) {
  return ch === ' ' || ch === '\t';
}

function isBareKeyChar(ch) {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    (c >= 48 && c <= 57) || // 0-9
    c === 95 || // _
    c === 45 // -
  );
}

function skipWs(text, i) {
  while (i < text.length && isWs(text[i])) i++;
  return i;
}

function skipLineComment(text, i) {
  if (i < text.length && text[i] === '#') {
    while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
  }
  return i;
}

function skipLineBreak(text, i) {
  if (i < text.length && text[i] === '\r') {
    return i + 1 < text.length && text[i + 1] === '\n' ? i + 2 : i + 1;
  }
  if (i < text.length && text[i] === '\n') return i + 1;
  return i;
}

function decodeEscape(text, i) {
  const next = text[i + 1];
  if (next === undefined) throw new SyntaxError('Incomplete TOML escape sequence');
  switch (next) {
    case 'b': return { char: '\b', end: i + 2 };
    case 't': return { char: '\t', end: i + 2 };
    case 'n': return { char: '\n', end: i + 2 };
    case 'f': return { char: '\f', end: i + 2 };
    case 'r': return { char: '\r', end: i + 2 };
    case 'e': return { char: '\x1b', end: i + 2 }; // TOML 1.1 ESC (accepted by Codex Rust toml crate)
    case '"': return { char: '"', end: i + 2 };
    case '\\': return { char: '\\', end: i + 2 };
    case 'x': {
      // TOML 1.1 \xHH
      const hex = text.slice(i + 2, i + 4);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new SyntaxError(`Invalid \\x escape: \\x${hex}`);
      return { char: String.fromCodePoint(parseInt(hex, 16)), end: i + 4 };
    }
    case 'u': {
      const hex = text.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new SyntaxError(`Invalid \\u escape: \\u${hex}`);
      return { char: String.fromCodePoint(parseInt(hex, 16)), end: i + 6 };
    }
    case 'U': {
      const hex = text.slice(i + 2, i + 10);
      if (!/^[0-9a-fA-F]{8}$/.test(hex)) throw new SyntaxError(`Invalid \\U escape: \\U${hex}`);
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff) throw new SyntaxError(`Out-of-range \\U escape: \\U${hex}`);
      return { char: String.fromCodePoint(cp), end: i + 10 };
    }
    default:
      throw new SyntaxError(`Invalid TOML escape sequence: \\${next}`);
  }
}

function parseBasicString(text, start, allowMultiline) {
  const n = text.length;
  if (allowMultiline && text.startsWith('"""', start)) {
    let i = start + 3;
    if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
    else if (text[i] === '\n') i += 1;
    let out = '';
    while (i < n) {
      const ch = text[i];
      if (ch === '\\') {
        const next = text[i + 1];
        if (next === ' ' || next === '\t' || next === '\r' || next === '\n') {
          let j = i + 1;
          while (j < n && (text[j] === ' ' || text[j] === '\t')) j++;
          if (text[j] === '\r' || text[j] === '\n') {
            while (j < n && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r' || text[j] === '\n')) j++;
            i = j;
            continue;
          }
        }
        const esc = decodeEscape(text, i);
        out += esc.char;
        i = esc.end;
        continue;
      }
      if (ch === '"') {
        let q = 0;
        while (i + q < n && text[i + q] === '"') q++;
        if (q >= 3) {
          if (q > 5) throw new SyntaxError('Invalid TOML multiline basic string closing quotes');
          out += '"'.repeat(q - 3);
          return { value: out, end: i + q };
        }
        out += '"'.repeat(q);
        i += q;
        continue;
      }
      out += ch;
      i++;
    }
    throw new SyntaxError('Unterminated TOML multiline basic string');
  }

  let i = start + 1;
  let out = '';
  while (i < n) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') throw new SyntaxError('Unterminated TOML basic string');
    if (ch === '\\') {
      const esc = decodeEscape(text, i);
      out += esc.char;
      i = esc.end;
      continue;
    }
    if (ch === '"') return { value: out, end: i + 1 };
    out += ch;
    i++;
  }
  throw new SyntaxError('Unterminated TOML basic string');
}

function parseLiteralString(text, start, allowMultiline) {
  const n = text.length;
  if (allowMultiline && text.startsWith("'''", start)) {
    let i = start + 3;
    if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
    else if (text[i] === '\n') i += 1;
    const bodyStart = i;
    while (i < n) {
      if (text[i] === "'") {
        let q = 0;
        while (i + q < n && text[i + q] === "'") q++;
        if (q >= 3) {
          if (q > 5) throw new SyntaxError('Invalid TOML multiline literal string closing quotes');
          const value = text.slice(bodyStart, i) + "'".repeat(q - 3);
          return { value, end: i + q };
        }
        i += q;
        continue;
      }
      i++;
    }
    throw new SyntaxError('Unterminated TOML multiline literal string');
  }

  let i = start + 1;
  const bodyStart = i;
  while (i < n) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') throw new SyntaxError('Unterminated TOML literal string');
    if (ch === "'") return { value: text.slice(bodyStart, i), end: i + 1 };
    i++;
  }
  throw new SyntaxError('Unterminated TOML literal string');
}

function parseKeySegment(text, start) {
  const ch = text[start];
  if (ch === '"') return parseBasicString(text, start, false);
  if (ch === "'") return parseLiteralString(text, start, false);
  let i = start;
  while (i < text.length && isBareKeyChar(text[i])) i++;
  if (i === start) throw new SyntaxError(`Expected TOML key at offset ${start}`);
  return { value: text.slice(start, i), end: i };
}

function parseKeyPath(text, start) {
  const segments = [];
  let i = start;
  while (true) {
    const seg = parseKeySegment(text, i);
    segments.push(seg.value);
    i = skipWs(text, seg.end);
    if (text[i] === '.') {
      i = skipWs(text, i + 1);
      continue;
    }
    break;
  }
  return { segments, end: i };
}

function parseDelimitedValue(text, start, openCh, closeCh) {
  const n = text.length;
  let i = start + 1;
  while (i < n) {
    const ch = text[i];
    if (ch === '"') {
      i = parseBasicString(text, i, true).end;
      continue;
    }
    if (ch === "'") {
      i = parseLiteralString(text, i, true).end;
      continue;
    }
    if (ch === '#') {
      i = skipLineComment(text, i);
      continue;
    }
    if (ch === '[') {
      i = parseDelimitedValue(text, i, '[', ']');
      continue;
    }
    if (ch === '{') {
      i = parseDelimitedValue(text, i, '{', '}');
      continue;
    }
    if (ch === closeCh) {
      return i + 1;
    }
    if (ch === ']' || ch === '}') {
      throw new SyntaxError(`Mismatched TOML delimiter '${ch}' inside ${openCh}...${closeCh}`);
    }
    i++;
  }
  throw new SyntaxError(`Unterminated TOML ${openCh}...${closeCh} value`);
}

function parseValue(text, start) {
  const ch = text[start];
  if (ch === undefined || ch === '\r' || ch === '\n' || ch === '#') {
    throw new SyntaxError(`Missing TOML value at offset ${start}`);
  }
  if (ch === '"') return parseBasicString(text, start, true).end;
  if (ch === "'") return parseLiteralString(text, start, true).end;
  if (ch === '[') return parseDelimitedValue(text, start, '[', ']');
  if (ch === '{') return parseDelimitedValue(text, start, '{', '}');

  let i = start;
  while (i < text.length && text[i] !== '#' && text[i] !== '\r' && text[i] !== '\n') i++;
  while (i > start && isWs(text[i - 1])) i--;
  if (i === start) throw new SyntaxError(`Empty TOML value at offset ${start}`);
  return i;
}

function parseTableHeader(text, start) {
  const isArray = text[start + 1] === '[';
  let cursor = skipWs(text, start + (isArray ? 2 : 1));
  const key = parseKeyPath(text, cursor);
  cursor = skipWs(text, key.end);
  if (isArray) {
    if (text[cursor] !== ']' || text[cursor + 1] !== ']') {
      throw new SyntaxError(`Expected ']]' to close TOML array table header at offset ${cursor}`);
    }
    cursor += 2;
  } else {
    if (text[cursor] !== ']') {
      throw new SyntaxError(`Expected ']' to close TOML table header at offset ${cursor}`);
    }
    cursor += 1;
  }
  cursor = skipWs(text, cursor);
  if (text[cursor] === '#') cursor = skipLineComment(text, cursor);
  if (cursor < text.length && text[cursor] !== '\r' && text[cursor] !== '\n') {
    throw new SyntaxError(`Unexpected trailing token after TOML table header at offset ${cursor}`);
  }
  return { isArray, segments: key.segments, end: skipLineBreak(text, cursor) };
}

export function parseTomlInteger(rawValue) {
  const s = String(rawValue ?? '').trim();
  if (/^[+-]?(?:0|[1-9](?:_?[0-9])*)$/.test(s)) {
    const n = Number(s.replace(/_/g, ''));
    return Number.isSafeInteger(n) ? n : null;
  }
  if (/^0x[0-9a-fA-F](?:_?[0-9a-fA-F])*$/.test(s)) {
    const n = Number.parseInt(s.slice(2).replace(/_/g, ''), 16);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (/^0o[0-7](?:_?[0-7])*$/.test(s)) {
    const n = Number.parseInt(s.slice(2).replace(/_/g, ''), 8);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (/^0b[01](?:_?[01])*$/.test(s)) {
    const n = Number.parseInt(s.slice(2).replace(/_/g, ''), 2);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

/**
 * Scan the entire TOML document structure:
 * - collects every root-table statement before the first `[table]` / `[[array]]`
 * - collects every top-level table header across the rest of the file to detect name conflicts
 */
export function scanTomlRoot(raw) {
  const hasBom = raw.startsWith('\uFEFF');
  const text = hasBom ? raw.slice(1) : raw;
  const n = text.length;
  const statements = [];
  const tableHeaders = [];
  let rootEnd = n;
  let inRoot = true;
  let lastNonEmptyLineEnd = 0;

  let i = 0;
  while (i < n) {
    const lineStart = i;
    const afterWs = skipWs(text, i);
    if (afterWs >= n) break;

    const ch = text[afterWs];
    if (ch === '\r' || ch === '\n') {
      i = skipLineBreak(text, afterWs);
      continue;
    }
    if (ch === '#') {
      const commentEnd = skipLineComment(text, afterWs);
      const next = skipLineBreak(text, commentEnd);
      if (inRoot) lastNonEmptyLineEnd = next;
      i = next;
      continue;
    }
    if (ch === '[') {
      if (inRoot) {
        rootEnd = lineStart;
        inRoot = false;
      }
      const hdr = parseTableHeader(text, afterWs);
      tableHeaders.push({ isArray: hdr.isArray, segments: hdr.segments, start: lineStart, end: hdr.end });
      i = hdr.end;
      continue;
    }

    // Key-value statement (in root or inside a table)
    const keyStart = afterWs;
    const key = parseKeyPath(text, keyStart);
    let cursor = skipWs(text, key.end);
    if (text[cursor] !== '=') {
      throw new SyntaxError(`Expected '=' after TOML key "${key.segments.join('.')}" at offset ${cursor}`);
    }
    cursor = skipWs(text, cursor + 1);
    const valStart = cursor;
    const valEnd = parseValue(text, valStart);
    let lineEnd = skipWs(text, valEnd);
    if (text[lineEnd] === '#') {
      lineEnd = skipLineComment(text, lineEnd);
    }
    if (lineEnd < n && text[lineEnd] !== '\r' && text[lineEnd] !== '\n') {
      throw new SyntaxError(`Unexpected trailing token in TOML at offset ${lineEnd}`);
    }
    const stmtEnd = skipLineBreak(text, lineEnd);

    if (inRoot) {
      statements.push({
        start: lineStart,
        contentEnd: lineEnd,
        end: stmtEnd,
        indent: text.slice(lineStart, keyStart),
        segments: key.segments,
        valStart,
        valEnd,
        rawValue: text.slice(valStart, valEnd),
        trailing: text.slice(valEnd, lineEnd),
        eol: text.slice(lineEnd, stmtEnd),
      });
      lastNonEmptyLineEnd = stmtEnd;
    }
    i = stmtEnd;
  }

  return { hasBom, text, statements, tableHeaders, rootEnd, lastNonEmptyLineEnd };
}

function detectDefaultEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function findRootKeyConflict(parsed, keyName) {
  const dotted = parsed.statements.find((s) => s.segments.length > 1 && s.segments[0] === keyName);
  if (dotted) {
    return `dotted key "${dotted.segments.join('.')}" defines "${keyName}" as a table`;
  }
  const inlineStruct = parsed.statements.find(
    (s) => s.segments.length === 1 && s.segments[0] === keyName && (s.rawValue.startsWith('{') || s.rawValue.startsWith('[')),
  );
  if (inlineStruct) {
    const kind = inlineStruct.rawValue.startsWith('{') ? 'inline table' : 'array';
    return `${kind} assignment defines "${keyName}" as a non-scalar structure`;
  }
  const table = parsed.tableHeaders.find((h) => h.segments.length >= 1 && h.segments[0] === keyName);
  if (table) {
    const bracket = table.isArray ? `[[${table.segments.join('.')}]]` : `[${table.segments.join('.')}]`;
    return `table header ${bracket} defines "${keyName}" as a table`;
  }
  return null;
}

/**
 * Read a root-level integer key from TOML.
 */
export function readTomlRootIntKey(raw, keyName) {
  const parsed = scanTomlRoot(raw);
  const conflict = findRootKeyConflict(parsed, keyName);
  const matches = parsed.statements.filter((s) => s.segments.length === 1 && s.segments[0] === keyName);
  if (matches.length === 0) return { found: false, value: null, duplicates: 0, conflict };
  const value = parseTomlInteger(matches[0].rawValue);
  return { found: true, value, rawValue: matches[0].rawValue, duplicates: Math.max(0, matches.length - 1), conflict };
}

/**
 * Set or remove a root-level integer key in TOML without disturbing unrelated bytes,
 * multiline strings, arrays, sub-tables, BOM, or mixed line endings.
 */
export function editTomlRootIntKey(raw, keyName, newValue) {
  const parsed = scanTomlRoot(raw);
  const conflict = findRootKeyConflict(parsed, keyName);
  if (conflict) {
    throw new Error(`Conflicting TOML structure for "${keyName}": ${conflict}. Remove or rename that table before editing "${keyName}".`);
  }

  const { hasBom, text, statements, rootEnd, lastNonEmptyLineEnd } = parsed;
  const eol = detectDefaultEol(text);
  const matches = statements.filter((s) => s.segments.length === 1 && s.segments[0] === keyName);
  const old = matches.length > 0 ? parseTomlInteger(matches[0].rawValue) : null;

  // No-op detection: already at target state with zero duplicates
  if (newValue === null && matches.length === 0) {
    return { rendered: raw, changed: false, old: null, new: null };
  }
  if (newValue !== null && matches.length === 1 && old === newValue) {
    return { rendered: raw, changed: false, old, new: newValue };
  }

  let updatedText;
  if (matches.length > 0) {
    const edits = [];
    if (newValue === null) {
      for (const m of matches) {
        edits.push({ start: m.start, end: m.end, replacement: '' });
      }
    } else {
      const first = matches[0];
      edits.push({
        start: first.start,
        end: first.contentEnd,
        replacement: `${first.indent}${keyName} = ${newValue}${first.trailing}`,
      });
      for (let k = 1; k < matches.length; k++) {
        edits.push({ start: matches[k].start, end: matches[k].end, replacement: '' });
      }
    }
    edits.sort((a, b) => b.start - a.start);
    updatedText = text;
    for (const e of edits) {
      updatedText = updatedText.slice(0, e.start) + e.replacement + updatedText.slice(e.end);
    }
  } else {
    const insertStmt = `${keyName} = ${newValue}`;
    const modelStmt = statements.find((s) => s.segments.length === 1 && s.segments[0] === 'model');

    let insertPos;
    let needsLeadingEol = false;
    let trailingEol = eol;

    if (modelStmt) {
      insertPos = modelStmt.end;
      if (modelStmt.eol === '') {
        needsLeadingEol = true;
        trailingEol = '';
      }
    } else if (statements.length > 0) {
      const last = statements[statements.length - 1];
      insertPos = last.end;
      if (last.eol === '') {
        needsLeadingEol = true;
        trailingEol = '';
      }
    } else if (lastNonEmptyLineEnd > 0) {
      insertPos = lastNonEmptyLineEnd;
      if (!text.slice(0, insertPos).endsWith('\n') && !text.slice(0, insertPos).endsWith('\r')) {
        needsLeadingEol = true;
        trailingEol = '';
      }
    } else {
      insertPos = 0;
      if (rootEnd === 0 && text.length > 0) {
        trailingEol = eol + eol;
      }
    }

    const insertion = `${needsLeadingEol ? eol : ''}${insertStmt}${trailingEol}`;
    updatedText = text.slice(0, insertPos) + insertion + text.slice(insertPos);
  }

  const rendered = (hasBom ? '\uFEFF' : '') + updatedText;

  // Post-edit self-verification
  const verified = readTomlRootIntKey(rendered, keyName);
  if (verified.conflict) {
    throw new Error(`Post-edit TOML verification detected conflict: ${verified.conflict}`);
  }
  if (newValue === null) {
    if (verified.found) {
      throw new Error(`Post-edit TOML verification failed: "${keyName}" still present after removal`);
    }
  } else if (!verified.found || verified.value !== newValue || verified.duplicates !== 0) {
    throw new Error(`Post-edit TOML verification failed for "${keyName}"`);
  }

  return { rendered, changed: rendered !== raw, old, new: newValue };
}
