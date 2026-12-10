/**
 * Span-preserving JSON object editor for Claude Code settings.json.
 *
 * Modifies only the targeted key spans (`autoCompactWindow`, `autoCompactEnabled`, and
 * `env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` / `env.CLAUDE_CODE_AUTO_COMPACT_WINDOW`) so all
 * untouched bytes — UTF-8 BOM, mixed LF/CRLF line endings, arbitrary indentation widths
 * (>10 spaces, tabs), large/exponential numeric literals (`9.007199254740993e15`, `1e400`),
 * and key ordering — remain byte-for-byte intact.
 */

function isJsonWs(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

function skipWs(text, i) {
  while (i < text.length && isJsonWs(text[i])) i++;
  return i;
}

function scanJsonString(text, start) {
  let i = start + 1;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"') {
      return { value: JSON.parse(text.slice(start, i + 1)), end: i + 1 };
    }
    i++;
  }
  throw new SyntaxError('Unterminated JSON string');
}

function scanJsonValue(text, start) {
  const ch = text[start];
  if (ch === '"') return scanJsonString(text, start).end;
  if (ch === '{') return scanJsonObject(text, start).end;
  if (ch === '[') {
    let i = skipWs(text, start + 1);
    if (text[i] === ']') return i + 1;
    while (i < text.length) {
      i = scanJsonValue(text, i);
      i = skipWs(text, i);
      if (text[i] === ',') {
        i = skipWs(text, i + 1);
        continue;
      }
      if (text[i] === ']') return i + 1;
      throw new SyntaxError(`Expected ',' or ']' in JSON array at offset ${i}`);
    }
    throw new SyntaxError('Unterminated JSON array');
  }
  let i = start;
  while (i < text.length && !isJsonWs(text[i]) && text[i] !== ',' && text[i] !== '}' && text[i] !== ']') {
    i++;
  }
  if (i === start) throw new SyntaxError(`Unexpected token in JSON at offset ${start}`);
  return i;
}

export function scanJsonObject(text, start) {
  if (text[start] !== '{') throw new SyntaxError(`Expected '{' at offset ${start}`);
  const members = [];
  let i = skipWs(text, start + 1);
  if (text[i] === '}') {
    return { start, end: i + 1, closeBrace: i, members };
  }
  while (i < text.length) {
    if (text[i] !== '"') throw new SyntaxError(`Expected JSON string key at offset ${i}`);
    const keyStart = i;
    const key = scanJsonString(text, i);
    const keyEnd = key.end;
    i = skipWs(text, keyEnd);
    if (text[i] !== ':') throw new SyntaxError(`Expected ':' after JSON key at offset ${i}`);
    const colonPos = i;
    i = skipWs(text, i + 1);
    const valStart = i;
    const valEnd = scanJsonValue(text, valStart);
    i = skipWs(text, valEnd);
    let commaPos = -1;
    if (text[i] === ',') {
      commaPos = i;
      i = skipWs(text, i + 1);
    }
    members.push({
      key: key.value,
      keyStart,
      keyEnd,
      colonPos,
      valStart,
      valEnd,
      commaPos,
    });
    if (commaPos === -1) {
      if (text[i] !== '}') throw new SyntaxError(`Expected '}' at offset ${i}`);
      return { start, end: i + 1, closeBrace: i, members };
    }
  }
  throw new SyntaxError('Unterminated JSON object');
}

function lineIndentAt(text, pos) {
  let ls = pos;
  while (ls > 0 && text[ls - 1] !== '\n' && text[ls - 1] !== '\r') ls--;
  const prefix = text.slice(ls, pos);
  return /^[ \t]*$/.test(prefix) ? { lineStart: ls, indent: prefix } : null;
}

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function detectIndentUnit(text) {
  const m = text.match(/\r?\n([ \t]+)"/);
  return m ? m[1] : '  ';
}

function deleteMemberAt(text, objStart, idx) {
  const curObj = scanJsonObject(text, objStart);
  const mem = curObj.members[idx];
  if (curObj.members.length === 1) {
    return text.slice(0, curObj.start + 1) + text.slice(curObj.closeBrace);
  }
  if (idx === 0) {
    const next = curObj.members[1];
    const firstLine = lineIndentAt(text, mem.keyStart);
    const nextLine = lineIndentAt(text, next.keyStart);
    if (firstLine && nextLine) {
      return text.slice(0, firstLine.lineStart) + text.slice(nextLine.lineStart);
    }
    return text.slice(0, mem.keyStart) + text.slice(next.keyStart);
  }
  if (idx < curObj.members.length - 1) {
    // Middle member: delete from this member's start (or comma if comma is on this member's line)
    // through next member's start so the previous member's trailing comma and EOL stay untouched!
    const prev = curObj.members[idx - 1];
    const next = curObj.members[idx + 1];
    const curLine = lineIndentAt(text, mem.keyStart);
    const nextLine = lineIndentAt(text, next.keyStart);
    if (curLine && nextLine) {
      return text.slice(0, curLine.lineStart) + text.slice(nextLine.lineStart);
    }
    // Handle comma placed on the deleted member's own line (`"keep": 1\n  , "del": 2,\r\n  "next": 3`)
    if (prev.commaPos !== -1 && nextLine) {
      const commaLine = lineIndentAt(text, prev.commaPos);
      if (commaLine) {
        return text.slice(0, prev.valEnd) + ',' + text.slice(prev.valEnd, commaLine.lineStart) + text.slice(nextLine.lineStart);
      }
    }
    return text.slice(0, mem.keyStart) + text.slice(next.keyStart);
  }
  // Last member: remove previous member's comma and this member while preserving
  // the previous member's exact line ending (even when the comma sat on the next line
  // or the closing `}` sits on the same line as the deleted member!).
  const prev = curObj.members[idx - 1];
  let memLineEnd = mem.valEnd;
  while (memLineEnd < text.length && (text[memLineEnd] === ' ' || text[memLineEnd] === '\t')) memLineEnd++;
  let memHadEol = false;
  if (text[memLineEnd] === '\r' && text[memLineEnd + 1] === '\n') {
    memLineEnd += 2;
    memHadEol = true;
  } else if (text[memLineEnd] === '\n') {
    memLineEnd += 1;
    memHadEol = true;
  }

  const tailStart = memHadEol ? memLineEnd : mem.valEnd;
  if (prev.commaPos !== -1) {
    const betweenValAndComma = text.slice(prev.valEnd, prev.commaPos);
    const eolBeforeComma = betweenValAndComma.match(/\r\n|\n/);
    if (eolBeforeComma) {
      // Comma was on a subsequent line: keep prev's exact trailing ws + EOL before that line
      const keepPrefix = betweenValAndComma.slice(0, eolBeforeComma.index + eolBeforeComma[0].length);
      return text.slice(0, prev.valEnd) + keepPrefix + text.slice(tailStart);
    }
    const curLine = lineIndentAt(text, mem.keyStart);
    if (curLine) {
      return text.slice(0, prev.commaPos) + text.slice(prev.commaPos + 1, curLine.lineStart) + text.slice(tailStart);
    }
  }
  return text.slice(0, prev.valEnd) + text.slice(mem.valEnd);
}

/**
 * Patch a JSON object substring (text.slice(objStart, objEnd)) by setting or deleting
 * specific direct keys, preserving every untouched byte (including mixed EOLs, arbitrary
 * indentation width, and unrounded numeric literals).
 *
 * `ops`: Array of { key: string, action: 'set' | 'delete', rawJson?: string }
 */
export function patchJsonObjectSpan(fullText, objStart, ops, { parentIndent = '', defaultUnit = null } = {}) {
  let text = fullText;
  const eol = detectEol(text);
  const unit = defaultUnit || detectIndentUnit(text);

  for (const op of ops) {
    const obj = scanJsonObject(text, objStart);
    const matches = [];
    for (let idx = 0; idx < obj.members.length; idx++) {
      if (obj.members[idx].key === op.key) matches.push(idx);
    }

    if (op.action === 'delete') {
      if (matches.length === 0) continue;
      for (let m = matches.length - 1; m >= 0; m--) {
        text = deleteMemberAt(text, objStart, matches[m]);
      }
      continue;
    }

    if (op.action === 'set') {
      if (matches.length > 0) {
        // Update the last occurrence (matching JSON.parse duplicate-key precedence) and remove earlier duplicates
        const keepIdx = matches[matches.length - 1];
        const mem = obj.members[keepIdx];
        text = text.slice(0, mem.valStart) + op.rawJson + text.slice(mem.valEnd);
        for (let m = matches.length - 2; m >= 0; m--) {
          text = deleteMemberAt(text, objStart, matches[m]);
        }
      } else {
        // Insert new member
        const keyJson = JSON.stringify(op.key);
        if (obj.members.length === 0) {
          const memberIndent = parentIndent + unit;
          const indentedVal = indentBlock(op.rawJson, memberIndent, eol);
          const insertion = `${eol}${memberIndent}${keyJson}: ${indentedVal}${eol}${parentIndent}`;
          text = text.slice(0, obj.start + 1) + insertion + text.slice(obj.closeBrace);
        } else {
          const last = obj.members[obj.members.length - 1];
          const lastLine = lineIndentAt(text, last.keyStart);
          const colonGap = text.slice(last.colonPos + 1, last.valStart);
          const sep = colonGap.length > 0 && /^[ \t]+$/.test(colonGap) ? colonGap : ' ';
          if (lastLine) {
            const memberIndent = lastLine.indent;
            const indentedVal = indentBlock(op.rawJson, memberIndent, eol);
            const insertion = `,${eol}${memberIndent}${keyJson}:${sep}${indentedVal}`;
            text = text.slice(0, last.valEnd) + insertion + text.slice(last.valEnd);
          } else {
            const insertion = `, ${keyJson}:${sep}${op.rawJson}`;
            text = text.slice(0, last.valEnd) + insertion + text.slice(last.valEnd);
          }
        }
      }
    }
  }

  return text;
}

function indentBlock(rawJson, indent, eol) {
  if (!rawJson.includes('\n')) return rawJson;
  const lines = rawJson.split(/\r?\n/);
  return lines[0] + eol + lines.slice(1).map((l) => indent + l).join(eol);
}

/**
 * Find the character offset of the root `{` (after optional UTF-8 BOM and whitespace).
 */
export function findRootJsonObjectStart(rawText) {
  const hasBom = rawText.startsWith('\uFEFF');
  const body = hasBom ? rawText.slice(1) : rawText;
  const start = skipWs(body, 0);
  if (body[start] !== '{') {
    throw new Error('Invalid Claude settings.json: root value must be a JSON object');
  }
  return { hasBom, body, rootStart: start };
}

/**
 * Format a flat string-record object (like a newly created `env` object) with given unit and EOL.
 */
export function formatSimpleObject(entries, unit, eol) {
  if (entries.length === 0) return '{}';
  const lines = entries.map(([k, v]) => `${unit}${JSON.stringify(k)}: ${JSON.stringify(v)}`);
  return `{${eol}${lines.join(`,${eol}`)}${eol}}`;
}
