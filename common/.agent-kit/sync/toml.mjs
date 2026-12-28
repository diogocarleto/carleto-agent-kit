// Zero-dependency TOML 1.0 parser/validator and surgical .codex/config.toml block splicer,
// replacing .codex/sync-codex-config.py and core/install.sh's strip_codex_config_block.

import fs from "node:fs";
import path from "node:path";
import { encodeTextMeta, writeFileAtomic } from "./runtime.mjs";
import { TIER0_DOCS } from "./generate.mjs";

export const CODEX_BLOCK_OPEN = "# >>> agent-kit generated: do not edit — make -C .codex sync-agents";
export const CODEX_BLOCK_OPEN_NODE = "# >>> agent-kit generated: do not edit — node .agent-kit/sync/sync.mjs";
export const CODEX_BLOCK_OPEN_MARKERS = [CODEX_BLOCK_OPEN, CODEX_BLOCK_OPEN_NODE];
export const CODEX_BLOCK_CLOSE = "# <<< agent-kit generated";
export const CODEX_INSTRUCTIONS_KEY = "developer_instructions";
const Q3 = "'''";
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// ---- zero-dependency TOML 1.0 parser/validator ----

export class TomlError extends Error {
  constructor(message, pos = 0) {
    super(`TOML parse error at offset ${pos}: ${message}`);
    this.name = "TomlError";
    this.pos = pos;
  }
}

function isControlChar(code, allowTab = true) {
  if (allowTab && code === 0x09) return false;
  return (code >= 0x00 && code <= 0x08) || (code >= 0x0a && code <= 0x1f) || code === 0x7f;
}

function isBareKeyChar(ch) {
  return /[A-Za-z0-9_-]/.test(ch);
}

function makeTable() {
  return Object.create(null);
}

export function parseToml(input) {
  if (typeof input !== "string") throw new TomlError("input must be a string", 0);
  const s = input.startsWith("\uFEFF") ? input.slice(1) : input;
  const len = s.length;
  let i = 0;

  const root = makeTable();
  // Track table metadata to enforce TOML 1.0 redefinition/immutability rules.
  const explicitTables = new WeakSet();
  const inlineTables = new WeakSet();
  const dottedImplicit = new WeakSet();
  const arrayOfTables = new WeakSet();
  let curTable = root;

  function fail(msg, at = i) {
    throw new TomlError(msg, at);
  }

  function skipWs() {
    while (i < len && (s[i] === " " || s[i] === "\t")) i++;
  }

  function skipComment() {
    if (s[i] !== "#") return false;
    i++;
    while (i < len && s[i] !== "\n") {
      const code = s.charCodeAt(i);
      if (s[i] === "\r" && s[i + 1] === "\n") break;
      if (isControlChar(code, true)) fail("invalid control character in comment");
      i++;
    }
    return true;
  }

  function skipNewline() {
    if (s[i] === "\r" && s[i + 1] === "\n") {
      i += 2;
      return true;
    }
    if (s[i] === "\n") {
      i++;
      return true;
    }
    return false;
  }

  function skipWsAndNewlines() {
    while (i < len) {
      skipWs();
      if (skipComment()) continue;
      if (skipNewline()) continue;
      break;
    }
  }

  function expectLineEnd() {
    skipWs();
    skipComment();
    if (i >= len) return;
    if (!skipNewline()) fail(`unexpected token '${s[i]}' at end of line`);
  }

  function parseUnicodeEscape(digits) {
    const hex = s.slice(i, i + digits);
    if (hex.length !== digits || !/^[0-9A-Fa-f]+$/.test(hex)) {
      fail(`invalid \\u/\\U escape '${hex}'`);
    }
    const cp = parseInt(hex, 16);
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      fail(`invalid Unicode scalar value U+${hex}`);
    }
    i += digits;
    return String.fromCodePoint(cp);
  }

  function parseBasicEscape() {
    if (i >= len) fail("unterminated escape sequence");
    const ch = s[i++];
    switch (ch) {
      case "b": return "\b";
      case "t": return "\t";
      case "n": return "\n";
      case "f": return "\f";
      case "r": return "\r";
      case '"': return '"';
      case "\\": return "\\";
      case "u": return parseUnicodeEscape(4);
      case "U": return parseUnicodeEscape(8);
      default: fail(`invalid escape '\\${ch}'`);
    }
  }

  function parseBasicString() {
    i++; // consume '"'
    let out = "";
    while (i < len) {
      const ch = s[i];
      if (ch === '"') {
        i++;
        return out;
      }
      if (ch === "\\") {
        i++;
        out += parseBasicEscape();
        continue;
      }
      if (ch === "\n" || ch === "\r") fail("unescaped newline in basic string");
      if (isControlChar(s.charCodeAt(i), true)) fail("invalid control character in basic string");
      out += ch;
      i++;
    }
    fail("unterminated basic string");
  }

  function parseMultilineBasicString() {
    i += 3; // consume '"""'
    skipNewline(); // TOML 1.0: trim immediate first newline
    let out = "";
    while (i < len) {
      if (s[i] === '"' && s[i + 1] === '"' && s[i + 2] === '"') {
        let quotes = 0;
        while (s[i] === '"') {
          quotes++;
          i++;
        }
        if (quotes > 5) fail("too many consecutive quotes in multiline basic string");
        out += '"'.repeat(quotes - 3);
        return out;
      }
      if (s[i] === "\\") {
        i++;
        // Line-ending backslash trims whitespace and newlines
        let j = i;
        while (j < len && (s[j] === " " || s[j] === "\t")) j++;
        if (s[j] === "\n" || (s[j] === "\r" && s[j + 1] === "\n")) {
          i = j;
          while (i < len && (s[i] === " " || s[i] === "\t" || s[i] === "\n" || s[i] === "\r")) {
            if (s[i] === "\r" && s[i + 1] !== "\n") fail("bare CR in multiline basic string");
            i++;
          }
          continue;
        }
        out += parseBasicEscape();
        continue;
      }
      if (s[i] === "\r") {
        if (s[i + 1] === "\n") {
          out += "\n";
          i += 2;
          continue;
        }
        fail("bare CR in multiline basic string");
      }
      if (s[i] === "\n") {
        out += "\n";
        i++;
        continue;
      }
      if (isControlChar(s.charCodeAt(i), true)) fail("invalid control character in multiline basic string");
      out += s[i++];
    }
    fail("unterminated multiline basic string");
  }

  function parseLiteralString() {
    i++; // consume '\''
    let out = "";
    while (i < len) {
      const ch = s[i];
      if (ch === "'") {
        i++;
        return out;
      }
      if (ch === "\n" || ch === "\r") fail("newline in single-line literal string");
      if (isControlChar(s.charCodeAt(i), true)) fail("invalid control character in literal string");
      out += ch;
      i++;
    }
    fail("unterminated literal string");
  }

  function parseMultilineLiteralString() {
    i += 3; // consume "'''"
    skipNewline(); // TOML 1.0: trim immediate first newline
    let out = "";
    while (i < len) {
      if (s[i] === "'" && s[i + 1] === "'" && s[i + 2] === "'") {
        let quotes = 0;
        while (s[i] === "'") {
          quotes++;
          i++;
        }
        if (quotes > 5) fail("too many consecutive quotes in multiline literal string");
        out += "'".repeat(quotes - 3);
        return out;
      }
      if (s[i] === "\r") {
        if (s[i + 1] === "\n") {
          out += "\n";
          i += 2;
          continue;
        }
        fail("bare CR in multiline literal string");
      }
      if (s[i] === "\n") {
        out += "\n";
        i++;
        continue;
      }
      if (isControlChar(s.charCodeAt(i), true)) fail("invalid control character in multiline literal string");
      out += s[i++];
    }
    fail("unterminated multiline literal string");
  }

  function parseKeySegment() {
    skipWs();
    if (i >= len) fail("expected key");
    if (s[i] === '"') return parseBasicString();
    if (s[i] === "'") return parseLiteralString();
    const start = i;
    while (i < len && isBareKeyChar(s[i])) i++;
    if (i === start) fail(`invalid key character '${s[i]}'`);
    return s.slice(start, i);
  }

  function parseKeyPath() {
    const parts = [parseKeySegment()];
    while (true) {
      skipWs();
      if (s[i] !== ".") break;
      i++;
      parts.push(parseKeySegment());
    }
    return parts;
  }

  function parseArray() {
    i++; // consume '['
    const arr = [];
    while (true) {
      skipWsAndNewlines();
      if (i >= len) fail("unterminated array");
      if (s[i] === "]") {
        i++;
        return arr;
      }
      arr.push(parseValue());
      skipWsAndNewlines();
      if (s[i] === ",") {
        i++;
        continue;
      }
      if (s[i] === "]") {
        i++;
        return arr;
      }
      fail(`expected ',' or ']' in array, found '${s[i]}'`);
    }
  }

  function parseInlineTable() {
    i++; // consume '{'
    const tbl = makeTable();
    inlineTables.add(tbl);
    skipWs();
    if (s[i] === "}") {
      i++;
      return tbl;
    }
    while (true) {
      skipWs();
      if (i >= len) fail("unterminated inline table");
      if (s[i] === "\n" || s[i] === "\r") fail("newline not allowed in inline table");
      const keyParts = parseKeyPath();
      skipWs();
      if (s[i] !== "=") fail("expected '=' in inline table");
      i++;
      skipWs();
      const val = parseValue();
      assignKeyValue(tbl, keyParts, val, true);
      skipWs();
      if (s[i] === ",") {
        i++;
        skipWs();
        if (s[i] === "}") fail("trailing comma not allowed in inline table");
        continue;
      }
      if (s[i] === "}") {
        i++;
        return tbl;
      }
      fail(`expected ',' or '}' in inline table, found '${s[i]}'`);
    }
  }

  function parseScalar() {
    const start = i;
    // Allow space inside RFC 3339 date-time ("YYYY-MM-DD HH:MM:SS")
    while (i < len && !",]}#\r\n".includes(s[i])) {
      if (s[i] === " " || s[i] === "\t") {
        const prefix = s.slice(start, i);
        if (/^\d{4}-\d{2}-\d{2}$/.test(prefix) && /^\d{2}:\d{2}/.test(s.slice(i + 1))) {
          i++;
          continue;
        }
        break;
      }
      i++;
    }
    const tok = s.slice(start, i);
    if (!tok) fail("expected value", start);
    if (tok === "true") return true;
    if (tok === "false") return false;
    if (tok === "inf" || tok === "+inf") return Infinity;
    if (tok === "-inf") return -Infinity;
    if (tok === "nan" || tok === "+nan" || tok === "-nan") return NaN;

    // Date / Time (TOML 1.0 RFC 3339 subset with calendar/clock/offset range checks)
    if (isValidTomlDateTime(tok)) {
      return tok;
    }

    // Radix integers: 0x, 0o, 0b (no leading sign, no double/edge underscores)
    if (/^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/.test(tok)) return parseInt(tok.slice(2).replace(/_/g, ""), 16);
    if (/^0o[0-7](?:_?[0-7])*$/.test(tok)) return parseInt(tok.slice(2).replace(/_/g, ""), 8);
    if (/^0b[01](?:_?[01])*$/.test(tok)) return parseInt(tok.slice(2).replace(/_/g, ""), 2);

    // Decimal integer (no leading zero except single 0)
    if (/^[+-]?(?:0|[1-9](?:_?[0-9])*)$/.test(tok)) {
      return Number(tok.replace(/_/g, ""));
    }

    // Float
    if (
      /^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*(?:[eE][+-]?[0-9](?:_?[0-9])*)?|[eE][+-]?[0-9](?:_?[0-9])*)$/.test(
        tok,
      )
    ) {
      return Number(tok.replace(/_/g, ""));
    }

    fail(`invalid TOML value '${tok}'`, start);
  }

  function parseValue() {
    skipWs();
    if (i >= len) fail("unexpected end of input while reading value");
    if (s[i] === '"' && s[i + 1] === '"' && s[i + 2] === '"') return parseMultilineBasicString();
    if (s[i] === '"') return parseBasicString();
    if (s[i] === "'" && s[i + 1] === "'" && s[i + 2] === "'") return parseMultilineLiteralString();
    if (s[i] === "'") return parseLiteralString();
    if (s[i] === "[") return parseArray();
    if (s[i] === "{") return parseInlineTable();
    return parseScalar();
  }

  function isTableObj(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
  }

  function assignKeyValue(target, keyParts, value, insideInline = false) {
    let obj = target;
    for (let k = 0; k < keyParts.length - 1; k++) {
      const seg = keyParts[k];
      if (!Object.hasOwn(obj, seg)) {
        const next = makeTable();
        dottedImplicit.add(next);
        obj[seg] = next;
        obj = next;
      } else {
        const existing = obj[seg];
        if (!isTableObj(existing) || inlineTables.has(existing)) {
          fail(`cannot extend non-table or inline table '${seg}'`);
        }
        if (explicitTables.has(existing) && !insideInline) {
          fail(`cannot extend previously defined table '${seg}' with dotted key`);
        }
        dottedImplicit.add(existing);
        obj = existing;
      }
    }
    const leaf = keyParts[keyParts.length - 1];
    if (Object.hasOwn(obj, leaf)) {
      fail(`duplicate key '${leaf}'`);
    }
    obj[leaf] = value;
  }

  function resolveTableHeader(keyParts, isArrayTable) {
    let obj = root;
    for (let k = 0; k < keyParts.length - 1; k++) {
      const seg = keyParts[k];
      if (!Object.hasOwn(obj, seg)) {
        const next = makeTable();
        obj[seg] = next;
        obj = next;
      } else {
        const existing = obj[seg];
        if (Array.isArray(existing) && arrayOfTables.has(existing)) {
          obj = existing[existing.length - 1];
        } else if (isTableObj(existing) && !inlineTables.has(existing)) {
          obj = existing;
        } else {
          fail(`cannot define table under non-table '${seg}'`);
        }
      }
    }
    const leaf = keyParts[keyParts.length - 1];
    if (isArrayTable) {
      if (!Object.hasOwn(obj, leaf)) {
        const arr = [];
        arrayOfTables.add(arr);
        obj[leaf] = arr;
      } else if (!Array.isArray(obj[leaf]) || !arrayOfTables.has(obj[leaf])) {
        fail(`cannot redefine '${leaf}' as array of tables`);
      }
      const elem = makeTable();
      explicitTables.add(elem);
      obj[leaf].push(elem);
      return elem;
    }
    if (!Object.hasOwn(obj, leaf)) {
      const next = makeTable();
      explicitTables.add(next);
      obj[leaf] = next;
      return next;
    }
    const existing = obj[leaf];
    if (!isTableObj(existing) || explicitTables.has(existing) || inlineTables.has(existing) || dottedImplicit.has(existing)) {
      fail(`duplicate or conflicting table '[${keyParts.join(".")}]'`);
    }
    explicitTables.add(existing);
    return existing;
  }

  while (true) {
    skipWsAndNewlines();
    if (i >= len) break;
    if (s[i] === "[") {
      const isArr = s[i + 1] === "[";
      i += isArr ? 2 : 1;
      const keyParts = parseKeyPath();
      skipWs();
      if (isArr) {
        if (s[i] !== "]" || s[i + 1] !== "]") fail("expected ']]' to close array of tables header");
        i += 2;
      } else {
        if (s[i] !== "]") fail("expected ']' to close table header");
        i++;
      }
      expectLineEnd();
      curTable = resolveTableHeader(keyParts, isArr);
      continue;
    }
    const keyParts = parseKeyPath();
    skipWs();
    if (s[i] !== "=") fail("expected '=' after key");
    i++;
    const val = parseValue();
    expectLineEnd();
    assignKeyValue(curTable, keyParts, val, false);
  }

  return root;
}

function isValidTomlDate(y, m, d) {
  if (m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const maxDay = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  return d <= maxDay;
}

function isValidTomlTime(h, min, sec) {
  return h >= 0 && h <= 23 && min >= 0 && min <= 59 && sec >= 0 && sec <= 59;
}

function isValidTomlDateTime(tok) {
  const dt = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:([Zz])|([+-])(\d{2}):(\d{2}))?)?$/.exec(tok);
  if (dt) {
    if (!isValidTomlDate(Number(dt[1]), Number(dt[2]), Number(dt[3]))) return false;
    if (dt[4] !== undefined && !isValidTomlTime(Number(dt[4]), Number(dt[5]), Number(dt[6]))) return false;
    if (dt[9] !== undefined) {
      const oh = Number(dt[9]);
      const om = Number(dt[10]);
      if (oh > 23 || om > 59) return false;
    }
    return true;
  }
  const tm = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/.exec(tok);
  return Boolean(tm && isValidTomlTime(Number(tm[1]), Number(tm[2]), Number(tm[3])));
}

// ---- .codex/config.toml block stripping & surgical splicing ----

function isOpenMarkerLine(line) {
  return CODEX_BLOCK_OPEN_MARKERS.includes(line);
}

function isKeyLine(stripped, key) {
  for (const quoted of [key, `"${key}"`, `'${key}'`]) {
    if (stripped === quoted) return true;
    if (stripped.startsWith(quoted) && " \t=".includes(stripped[quoted.length] ?? "")) return true;
  }
  return false;
}

// Mirrors Python str.splitlines() for LF/CRLF/CR text.
function splitLinesPy(text) {
  if (text.length === 0) return [];
  const lines = text.split(/\r\n|\n|\r/);
  if (text.endsWith("\n") || text.endsWith("\r")) lines.pop();
  return lines;
}

// Scans lines with exact raw offsets so user content outside the generated block can be sliced verbatim
// (preserving mixed LF/CRLF line endings and presence/absence of a final trailing newline).
function scanRawLines(text) {
  const out = [];
  let i = 0;
  const len = text.length;
  while (i < len) {
    const start = i;
    while (i < len && text[i] !== "\n" && text[i] !== "\r") i++;
    const end = i;
    if (i < len) {
      if (text[i] === "\r" && i + 1 < len && text[i + 1] === "\n") i += 2;
      else i += 1;
    }
    out.push({ text: text.slice(start, end), start, end, lineEnd: i });
  }
  return out;
}

// Strips the top-anchored generated block from a .codex/config.toml file (returns Buffer).
// Recognizes both the legacy Make marker and the Node sync marker, preserving exact raw suffix bytes.
export function stripCodexConfigBlock(filePath) {
  let isFile = false;
  try {
    isFile = fs.statSync(filePath).isFile();
  } catch {}
  if (!isFile) return Buffer.alloc(0);
  const blob = fs.readFileSync(filePath);
  const bom = blob.length >= 3 && blob[0] === 0xef && blob[1] === 0xbb && blob[2] === 0xbf;
  let raw;
  try {
    raw = STRICT_UTF8.decode(bom ? blob.subarray(3) : blob);
  } catch {
    return blob;
  }
  const lines = scanRawLines(raw);
  if (lines.length === 0 || !isOpenMarkerLine(lines[0].text)) return blob;

  let closeIdx = -1;
  for (let idx = 1; idx < lines.length; idx++) {
    if (lines[idx].text === CODEX_BLOCK_CLOSE) {
      closeIdx = idx;
      break;
    }
  }
  if (closeIdx === -1) return blob;
  return encodeTextMeta(raw.slice(lines[closeIdx].lineEnd), { bom });
}

// Read-only preflight check for predictable Codex sync failures (malformed user TOML or ''' in Tier-0 docs)
// so install.mjs can refuse before wiping kit-owned trees. Orphan markers and foreign root keys are
// non-fatal warnings in syncCodexConfig and therefore pass preflight.
export function preflightCodexConfig({ configPath, tier0Entries = [], checkConfig = true } = {}) {
  for (const { rel, abs } of tier0Entries) {
    if (abs && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const docText = fs.readFileSync(abs, "utf8");
      if (docText.includes(Q3)) {
        return {
          ok: false,
          error: `ERROR: ../${rel} contains '''  — would end the developer_instructions TOML literal early`,
        };
      }
    }
  }

  if (!checkConfig || !configPath || !fs.existsSync(configPath) || !fs.statSync(configPath).isFile()) {
    return { ok: true, error: "" };
  }

  const blob = fs.readFileSync(configPath);
  const bom = blob.length >= 3 && blob[0] === 0xef && blob[1] === 0xbb && blob[2] === 0xbf;
  let raw;
  try {
    raw = STRICT_UTF8.decode(bom ? blob.subarray(3) : blob);
  } catch {
    return { ok: false, error: `ERROR: ${configPath} is not valid UTF-8 — left unchanged.` };
  }

  const nl = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = scanRawLines(raw);
  let openI = null;
  let closeI = null;
  if (lines.length > 0 && isOpenMarkerLine(lines[0].text)) {
    openI = 0;
    for (let idx = 1; idx < lines.length; idx++) {
      if (lines[idx].text === CODEX_BLOCK_CLOSE) {
        closeI = idx;
        break;
      }
    }
  }
  if (openI !== null && closeI === null) {
    return { ok: true, error: "" };
  }

  let seenTable = false;
  for (let idx = closeI !== null ? closeI + 1 : 0; idx < lines.length; idx++) {
    const stripped = lines[idx].text.trim();
    if (stripped.startsWith("[")) {
      seenTable = true;
      continue;
    }
    if (!seenTable && isKeyLine(stripped, CODEX_INSTRUCTIONS_KEY)) {
      return { ok: true, error: "" };
    }
  }

  const restRaw = openI !== null ? raw.slice(lines[closeI].lineEnd) : raw;
  const probeBlock = [
    CODEX_BLOCK_OPEN_NODE,
    `${CODEX_INSTRUCTIONS_KEY} = ${Q3}`,
    "probe",
    Q3,
    CODEX_BLOCK_CLOSE,
  ].join(nl);
  const probeContent = restRaw.length > 0 ? `${probeBlock}${nl}${restRaw}` : `${probeBlock}${nl}`;
  try {
    const parsed = parseToml(probeContent);
    if (String(parsed[CODEX_INSTRUCTIONS_KEY] ?? "").replace(/\r\n/g, "\n") !== "probe\n") {
      return {
        ok: false,
        error: `ERROR: ${configPath} would not parse back with ${CODEX_INSTRUCTIONS_KEY} intact — fix it (or pass --reset-defaults); nothing was touched.`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      error: `ERROR: ${configPath} is not valid TOML (${err.message}) — fix it (or pass --reset-defaults); nothing was touched.`,
    };
  }
  return { ok: true, error: "" };
}

// Writes the developer_instructions block into <projectRoot>/.codex/config.toml from .codex/AGENTS.md.
// Preserves user keys, comments, BOM, CRLF, symlink identity and mode; verifies result via parseToml.
export function syncCodexConfig(
  projectRoot,
  {
    configPath = path.join(projectRoot, ".codex", "config.toml"),
    agentsPath = path.join(projectRoot, ".codex", "AGENTS.md"),
    tier0Docs = TIER0_DOCS,
    openMarker = CODEX_BLOCK_OPEN_NODE,
    checkTier0TripleQuote = true,
  } = {},
) {
  if (checkTier0TripleQuote) {
    for (const rel of tier0Docs) {
      const abs = path.join(projectRoot, ...rel.split("/"));
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        const docText = fs.readFileSync(abs, "utf8");
        if (docText.includes(Q3)) {
          return {
            ok: false,
            code: 1,
            messages: [],
            warnings: [],
            error: `ERROR: ../${rel} contains '''  — would end the developer_instructions TOML literal early`,
          };
        }
      }
    }
  }

  if (!fs.existsSync(agentsPath)) {
    return {
      ok: false,
      code: 1,
      messages: [],
      warnings: [],
      error: `ERROR: missing ${agentsPath} — run syncMainContext first`,
    };
  }
  // Normalize CRLF -> LF on body read, matching Python open(..., "r") universal newlines.
  const body = fs.readFileSync(agentsPath, "utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (body.includes(Q3)) {
    return {
      ok: false,
      code: 1,
      messages: [],
      warnings: [],
      error: `ERROR: the generated AGENTS.md body contains ${Q3} — cannot build ${CODEX_INSTRUCTIONS_KEY}`,
    };
  }

  let bom = false;
  let nl = "\n";
  let raw = "";
  let oldLines = [];
  if (fs.existsSync(configPath)) {
    const blob = fs.readFileSync(configPath);
    bom = blob.length >= 3 && blob[0] === 0xef && blob[1] === 0xbb && blob[2] === 0xbf;
    try {
      raw = STRICT_UTF8.decode(bom ? blob.subarray(3) : blob);
    } catch {
      return {
        ok: false,
        code: 1,
        messages: [],
        warnings: [],
        error: `ERROR: ${configPath} is not valid UTF-8 — left unchanged.`,
      };
    }
    nl = raw.includes("\r\n") ? "\r\n" : "\n";
    oldLines = scanRawLines(raw);
  }

  let openI = null;
  let closeI = null;
  if (oldLines.length > 0 && isOpenMarkerLine(oldLines[0].text)) {
    openI = 0;
    for (let idx = 1; idx < oldLines.length; idx++) {
      if (oldLines[idx].text === CODEX_BLOCK_CLOSE) {
        closeI = idx;
        break;
      }
    }
  }

  if (openI !== null && closeI === null) {
    return {
      ok: true,
      code: 0,
      written: false,
      messages: [],
      warnings: [
        `WARNING: ${configPath} has a generated-block start marker with no matching end marker — left alone.\n` +
          "  Remove the stray marker line by hand, or restore the file from git, then re-run sync.",
      ],
      error: "",
    };
  }

  let foreignI = null;
  let seenTable = false;
  for (let idx = closeI !== null ? closeI + 1 : 0; idx < oldLines.length; idx++) {
    const stripped = oldLines[idx].text.trim();
    if (stripped.startsWith("[")) {
      seenTable = true;
      continue;
    }
    if (!seenTable && isKeyLine(stripped, CODEX_INSTRUCTIONS_KEY)) {
      foreignI = idx;
      break;
    }
  }

  if (foreignI !== null) {
    return {
      ok: true,
      code: 0,
      written: false,
      messages: [],
      warnings: [
        `WARNING: ${configPath} already sets ${CODEX_INSTRUCTIONS_KEY} outside the generated block — left alone.\n` +
          `  A second ${CODEX_INSTRUCTIONS_KEY} key would be invalid TOML, so the kit will not add its own.\n` +
          "  Remove that key, or delete the file, then re-run sync.",
      ],
      error: "",
    };
  }

  const blockText = [openMarker, `${CODEX_INSTRUCTIONS_KEY} = ${Q3}`, ...splitLinesPy(body), Q3, CODEX_BLOCK_CLOSE].join(nl);
  const restRaw = openI !== null ? raw.slice(oldLines[closeI].lineEnd) : raw;
  const newContent = restRaw.length > 0 ? `${blockText}${nl}${restRaw}` : `${blockText}${nl}`;

  // Mandatory TOML 1.0 readback validation before touching disk.
  let verified = false;
  try {
    const parsed = parseToml(newContent);
    verified = parsed[CODEX_INSTRUCTIONS_KEY] === body;
  } catch {
    verified = false;
  }
  if (!verified) {
    return {
      ok: false,
      code: 1,
      written: false,
      messages: [],
      warnings: [],
      error: `ERROR: the regenerated ${configPath} would not parse back with ${CODEX_INSTRUCTIONS_KEY} intact — left unchanged.`,
    };
  }

  writeFileAtomic(configPath, encodeTextMeta(newContent, { bom }), {
    defaultMode: 0o644,
    prefix: ".config-",
  });

  return {
    ok: true,
    code: 0,
    written: true,
    messages: [`${path.basename(configPath)} ${CODEX_INSTRUCTIONS_KEY} synced.`],
    warnings: [],
    error: "",
  };
}
