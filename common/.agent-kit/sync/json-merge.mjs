// Strict JSON surgical text mergers replacing core/install.sh's embedded Python helpers
// (claude_settings_py and json_merge_py). Preserves BOM, CRLF, indentation, unrelated bytes,
// file mode and symlinks; refuses JSONC/comments rather than re-serializing and stripping them.

import fs from "node:fs";
import { encodeTextMeta, writeFileAtomic } from "./runtime.mjs";

const CLAUDE_KEY = "claudeMdExcludes";
const CLAUDE_SHAPE = [(x) => `**/${x}/CLAUDE.md`, (x) => `**/${x}/AGENTS.md`, (x) => `**/${x}/.claude/rules/**`];
const CLAUDE_NO_SET = '*?[]{}!()|"';
const WS = " \t\r\n";

// ---- strict RFC 8259 JSON span scanner (runs only after JSON.parse succeeds) ----

function skipWs(s, i) {
  while (i < s.length && WS.includes(s[i])) i++;
  return i;
}

function scanStringEnd(s, i) {
  // s[i] === '"'
  i++;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') return i + 1;
    i++;
  }
  throw new SyntaxError("unterminated JSON string");
}

function scanValueEnd(s, i) {
  const ch = s[i];
  if (ch === '"') return scanStringEnd(s, i);
  if (ch === "{") {
    i = skipWs(s, i + 1);
    if (s[i] === "}") return i + 1;
    while (true) {
      i = scanStringEnd(s, i);
      i = skipWs(s, i);
      if (s[i] !== ":") throw new SyntaxError("expected ':'");
      i = skipWs(s, i + 1);
      i = scanValueEnd(s, i);
      i = skipWs(s, i);
      if (s[i] === ",") {
        i = skipWs(s, i + 1);
        continue;
      }
      if (s[i] === "}") return i + 1;
      throw new SyntaxError("expected ',' or '}'");
    }
  }
  if (ch === "[") {
    i = skipWs(s, i + 1);
    if (s[i] === "]") return i + 1;
    while (true) {
      i = scanValueEnd(s, i);
      i = skipWs(s, i);
      if (s[i] === ",") {
        i = skipWs(s, i + 1);
        continue;
      }
      if (s[i] === "]") return i + 1;
      throw new SyntaxError("expected ',' or ']'");
    }
  }
  // Primitive: true, false, null, number
  let j = i;
  while (j < s.length && !WS.includes(s[j]) && !",}]".includes(s[j])) j++;
  return j;
}

// Each top-level member of strict-JSON object text as { key, k0, v0, v1, value }.
function topLevelMembers(raw) {
  const out = [];
  let i = skipWs(raw, skipWs(raw, 0) + 1);
  while (raw[i] !== "}") {
    const k0 = i;
    const k1 = scanStringEnd(raw, i);
    const key = JSON.parse(raw.slice(k0, k1));
    i = skipWs(raw, k1);
    if (raw[i] !== ":") throw new SyntaxError("expected ':'");
    const v0 = skipWs(raw, i + 1);
    const v1 = scanValueEnd(raw, v0);
    const value = JSON.parse(raw.slice(v0, v1));
    out.push({ key, k0, v0, v1, value });
    i = skipWs(raw, v1);
    if (raw[i] === ",") i = skipWs(raw, i + 1);
  }
  return out;
}

// Each element span [start, end] of the JSON array opening at raw[v0].
function arrayElements(raw, v0) {
  const out = [];
  let i = skipWs(raw, v0 + 1);
  while (raw[i] !== "]") {
    const start = i;
    const end = scanValueEnd(raw, i);
    out.push([start, end]);
    i = skipWs(raw, end);
    if (raw[i] === ",") i = skipWs(raw, i + 1);
  }
  return out;
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isStringArray(v) {
  return Array.isArray(v) && v.every((e) => typeof e === "string");
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.hasOwn(b, k) || !deepEqual(a[k], b[k])) return false;
  }
  return true;
}

// Compact JSON matching Python json.dumps default separators (", ", ": ").
function jsonCompact(value) {
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? "null" : jsonCompact(v))).join(", ")}]`;
  }
  if (isPlainObject(value)) {
    const pairs = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}: ${jsonCompact(value[k])}`);
    return `{${pairs.join(", ")}}`;
  }
  return JSON.stringify(value);
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function detectIndent(raw) {
  const m = /^([ \t]+)"/m.exec(raw);
  return m ? m[1] : "  ";
}

function detectNewline(raw) {
  return raw.includes("\r\n") ? "\r\n" : "\n";
}

function loadStrictJsonObject(filePath, targetKey = null) {
  let blob = Buffer.alloc(0);
  let bom = false;
  let raw = "";
  let cfg = null;
  let allMembers = [];
  let found = null;
  try {
    blob = fs.readFileSync(filePath);
    bom = blob.length >= 3 && blob[0] === 0xef && blob[1] === 0xbb && blob[2] === 0xbf;
    raw = STRICT_UTF8.decode(bom ? blob.subarray(3) : blob);
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed)) {
      cfg = parsed;
      allMembers = topLevelMembers(raw);
      if (targetKey !== null) {
        // The LAST duplicate is the one JSON.parse keeps.
        for (const m of allMembers) {
          if (m.key === targetKey) found = m;
        }
      }
    }
  } catch {
    cfg = null;
  }
  return { blob, bom, raw, cfg, allMembers, found };
}

// ---- Claude settings.json (claudeMdExcludes) ----

// Returns the file's bytes minus a well-formed top-level claudeMdExcludes member, or the raw bytes
// unchanged when the file is unreadable or holds no valid key (safe direction: counts as edited).
export function stripClaudeMdExcludes(filePath) {
  const { blob, bom, raw, cfg, found } = loadStrictJsonObject(filePath, CLAUDE_KEY);
  if (!cfg || !found || !isStringArray(found.value)) {
    return blob;
  }
  const { k0, v1 } = found;
  let j = k0 - 1;
  while (j >= 0 && WS.includes(raw[j])) j--;
  let updated;
  if (raw[j] === ",") {
    updated = raw.slice(0, j) + raw.slice(v1);
  } else {
    const n = skipWs(raw, v1);
    updated = raw.slice(0, k0) + (raw[n] === "," ? raw.slice(skipWs(raw, n + 1)) : raw.slice(v1));
  }
  return encodeTextMeta(updated, { bom });
}

// Mirrors core/install.sh's claude_settings_py exit codes:
//   0 written (or would write under probe) · 3 nothing to change · 4 not strict JSON object ·
//   6 write failed · 7 rebuilt text failed self-check / bad seed · 8 key not array of strings
export function mergeClaudeMdExcludes(
  filePath,
  { mode = "merge", seedPath = "", globs = [] } = {},
) {
  const loaded = loadStrictJsonObject(filePath, CLAUDE_KEY);
  if (!loaded.cfg) return { code: 4, replaced: "", error: "" };
  if (loaded.found && !isStringArray(loaded.found.value)) return { code: 8, replaced: "", error: "" };

  const have = loaded.found ? loaded.found.value : [];
  let stale = [];
  let ops = have.map((_, i) => ["keep", i]);

  if (globs.length > 0) {
    const sets = new Set();
    for (const e of have) {
      const m = /^\*\*\/([^/]+)\/CLAUDE\.md$/.exec(e);
      const x = m ? m[1] : "";
      if (
        x &&
        x !== ".claude" &&
        ![...x].some((c) => CLAUDE_NO_SET.includes(c)) &&
        CLAUDE_SHAPE.every((fn) => have.includes(fn(x)))
      ) {
        sets.add(x);
      }
    }
    stale = [...sets]
      .filter((x) => {
        const shape = CLAUDE_SHAPE.map((fn) => fn(x));
        return shape.length !== globs.length || shape.some((g, idx) => g !== globs[idx]);
      })
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const gone = new Set();
    for (const x of stale) {
      for (const fn of CLAUDE_SHAPE) gone.add(fn(x));
    }
    let first = null;
    for (let i = 0; i < have.length; i++) {
      if (gone.has(have[i])) {
        first = i;
        break;
      }
    }
    ops = [];
    for (let i = 0; i < have.length; i++) {
      if (!gone.has(have[i])) ops.push(["keep", i]);
    }
    const at = first === null ? ops.length : first;
    const adds = globs.filter((g) => !have.includes(g)).map((g) => ["add", g]);
    ops.splice(at, 0, ...adds);
  }

  const newList = ops.map(([kind, v]) => (kind === "keep" ? have[v] : v));
  const replaced =
    stale.length > 0
      ? `the set${stale.length > 1 ? "s" : ""} for ${stale.map((x) => `'${x}'`).join(", ")}`
      : "";

  let { bom, raw, cfg: baseCfg, found } = loaded;
  if (seedPath) {
    const seedLoaded = loadStrictJsonObject(seedPath, CLAUDE_KEY);
    if (!seedLoaded.cfg || seedLoaded.found !== null) {
      return {
        code: 7,
        replaced: "",
        error: `ERROR: ${seedPath} is not a strict-JSON object without ${CLAUDE_KEY} — ${filePath} left unchanged.`,
      };
    }
    bom = seedLoaded.bom;
    raw = seedLoaded.raw;
    baseCfg = seedLoaded.cfg;
    found = seedLoaded.found;
  } else if (deepEqual(newList, have)) {
    return { code: 3, replaced: "", error: "" };
  }

  if (mode === "probe") {
    return { code: 0, replaced, error: "" };
  }

  const nl = detectNewline(raw);
  const ind = detectIndent(raw);
  let updated;

  if (found === null && newList.length === 0) {
    updated = raw;
  } else if (found === null) {
    const close = raw.lastIndexOf("}");
    const head = raw.slice(0, close);
    const tail = raw.slice(close);
    const body = head.replace(/[ \t\r\n]+$/, "");
    const gap = head.slice(body.length) || nl;
    const items = newList.map((e) => `${ind}${ind}${JSON.stringify(e)}`).join(`,${nl}`);
    const comma = Object.keys(baseCfg).length > 0 ? "," : "";
    updated = `${body}${comma}${nl}${ind}${JSON.stringify(CLAUDE_KEY)}: [${nl}${items}${nl}${ind}]${gap}${tail}`;
  } else {
    const { k0, v0, v1 } = found;
    const spans = arrayElements(raw, v0);
    const ls = raw.lastIndexOf("\n", k0 - 1) + 1;
    const keyInd = raw.slice(ls, k0).trim() === "" ? raw.slice(ls, k0) : "";
    if (spans.length === 0) {
      const items = newList.map((e) => `${keyInd}${ind}${JSON.stringify(e)}`).join(`,${nl}`);
      updated = `${raw.slice(0, v0 + 1)}${nl}${items}${nl}${keyInd}${raw.slice(v1 - 1)}`;
    } else {
      let sep;
      if (raw.slice(v0, v1).includes("\n")) {
        const elLs = raw.lastIndexOf("\n", spans[0][0] - 1) + 1;
        const elInd = raw.slice(elLs, spans[0][0]);
        sep = `,${nl}${elLs > v0 && elInd.trim() === "" ? elInd : `${keyInd}${ind}`}`;
      } else {
        sep = ", ";
      }
      const parts = [];
      let prev = null;
      for (const [kind, v] of ops) {
        if (parts.length > 0) {
          parts.push(kind === "keep" && prev === v - 1 ? raw.slice(spans[prev][1], spans[v][0]) : sep);
        }
        parts.push(kind === "keep" ? raw.slice(spans[v][0], spans[v][1]) : JSON.stringify(v));
        prev = kind === "keep" ? v : null;
      }
      updated = raw.slice(0, spans[0][0]) + parts.join("") + raw.slice(spans[spans.length - 1][1]);
    }
  }

  let ok = false;
  try {
    const back = JSON.parse(updated);
    const backKeyVal = isPlainObject(back) && Object.hasOwn(back, CLAUDE_KEY) ? back[CLAUDE_KEY] : [];
    if (isPlainObject(back) && deepEqual(backKeyVal, newList)) {
      const backRest = Object.create(null);
      const baseRest = Object.create(null);
      for (const [k, v] of Object.entries(back)) {
        if (k !== CLAUDE_KEY) backRest[k] = v;
      }
      for (const [k, v] of Object.entries(baseCfg)) {
        if (k !== CLAUDE_KEY) baseRest[k] = v;
      }
      ok = deepEqual(backRest, baseRest);
    }
  } catch {
    ok = false;
  }
  if (!ok) {
    return {
      code: 7,
      replaced: "",
      error: `ERROR: ${filePath}: the rebuilt text did not parse back with ${CLAUDE_KEY} intact — left unchanged.`,
    };
  }

  try {
    writeFileAtomic(filePath, encodeTextMeta(updated, { bom }), { prefix: ".settings-" });
  } catch {
    return { code: 6, replaced: "", error: "" };
  }
  return { code: 0, replaced, error: "" };
}

// ---- generic JSON seed merger (VS Code chat keys, Antigravity skills.json & hooks.json) ----

function normalizeSkillPath(p) {
  if (typeof p !== "string") return p;
  let out = p.startsWith("./") ? p.slice(2) : p;
  if (out.endsWith("/") && out.length > 1) out = out.slice(0, -1);
  return out;
}

function sameSkillEntry(a, b) {
  if (deepEqual(a, b)) return true;
  return (
    isPlainObject(a) &&
    isPlainObject(b) &&
    Object.hasOwn(a, "path") &&
    Object.hasOwn(b, "path") &&
    deepEqual(normalizeSkillPath(a.path), normalizeSkillPath(b.path))
  );
}

// Mirrors core/install.sh's json_merge_py:
//   op = "keys"      args = [key1, key2, ...]
//   op = "add-item"  args = [key, itemObjectOrJson]
//   op = "regen-key" args = [key, valueObjectOrJson]
// Returns { code: 0|3|4|6, lines: string[] }
export function mergeJsonFile(filePath, { mode = "merge", op, args = [] } = {}) {
  const { bom, raw, cfg, allMembers } = loadStrictJsonObject(filePath);
  if (!cfg) return { code: 4, lines: [] };

  const nl = detectNewline(raw);
  const ind = detectIndent(raw);

  // Map each top-level key to its last value span [v0, v1] (matching Python's dict overwrite on duplicates).
  const where = Object.create(null);
  for (const m of allMembers) {
    where[m.key] = [m.v0, m.v1];
  }

  const dumpMemberValue = (value) => JSON.stringify(value, null, ind).replace(/\n/g, nl + ind);
  const formatMember = (k, v) => `${ind}${JSON.stringify(k)}: ${dumpMemberValue(v)}`;

  const result = [];
  const newMembers = [];
  const edits = []; // [start, end, replacementText]

  try {
    if (op === "keys") {
      if (!args.every((k) => typeof k === "string")) return { code: 4, lines: [] };
      for (const k of args) {
        if (Object.hasOwn(cfg, k)) {
          result.push(`kept ${k} ${jsonCompact(cfg[k])}`);
        } else {
          result.push(`merged ${k}`);
          newMembers.push(`${ind}${JSON.stringify(k)}: false`);
        }
      }
    } else if (op === "add-item") {
      if (args.length < 2 || typeof args[0] !== "string" || args[1] === undefined) {
        return { code: 4, lines: [] };
      }
      const k = args[0];
      const item = typeof args[1] === "string" ? JSON.parse(args[1]) : args[1];
      if (!Object.hasOwn(cfg, k)) {
        result.push(`merged ${k}`);
        newMembers.push(formatMember(k, [item]));
      } else if (!Array.isArray(cfg[k])) {
        return { code: 4, lines: [] };
      } else if (cfg[k].some((e) => sameSkillEntry(e, item))) {
        result.push(`kept ${k} ${jsonCompact(cfg[k])}`);
      } else {
        result.push(`merged ${k}`);
        const [s, e] = where[k];
        const before = raw.slice(s, e - 1);
        const body = before.replace(/[ \t\r\n]+$/, "");
        const text = jsonCompact(item);
        let arr;
        if (cfg[k].length === 0) {
          arr = `[${text}]`;
        } else if (raw.slice(s, e).includes("\n")) {
          arr = `${body},${nl}${ind}${ind}${text}${before.slice(body.length)}]`;
        } else {
          arr = `${body}, ${text}]`;
        }
        edits.push([s, e, arr]);
      }
    } else if (op === "regen-key") {
      if (args.length < 2 || typeof args[0] !== "string" || args[1] === undefined) {
        return { code: 4, lines: [] };
      }
      const k = args[0];
      const incoming = typeof args[1] === "string" ? JSON.parse(args[1]) : args[1];
      if (!Object.hasOwn(cfg, k)) {
        result.push(`merged ${k}`);
        newMembers.push(formatMember(k, incoming));
      } else {
        const old = cfg[k];
        let val = incoming;
        if (isPlainObject(old) && isPlainObject(incoming) && Object.hasOwn(old, "enabled")) {
          val = { ...incoming, enabled: old.enabled };
        }
        if (deepEqual(old, val)) {
          result.push(`kept ${k} ${jsonCompact(old)}`);
        } else {
          result.push(`merged ${k}`);
          const [s, e] = where[k];
          edits.push([s, e, dumpMemberValue(val)]);
        }
      }
    } else {
      return { code: 4, lines: [] };
    }
  } catch {
    return { code: 4, lines: [] };
  }

  if (newMembers.length === 0 && edits.length === 0) {
    return { code: 3, lines: result };
  }
  if (mode === "probe") {
    return { code: 0, lines: result };
  }

  let updated = raw;
  edits.sort((a, b) => b[0] - a[0]);
  for (const [s, e, text] of edits) {
    updated = updated.slice(0, s) + text + updated.slice(e);
  }
  if (newMembers.length > 0) {
    const close = updated.lastIndexOf("}");
    if (close === -1) return { code: 4, lines: [] };
    const head = updated.slice(0, close);
    const tail = updated.slice(close);
    const stripped = head.replace(/[ \t\r\n]+$/, "");
    const gap = head.slice(stripped.length) || nl;
    const comma = Object.keys(cfg).length > 0 ? "," : "";
    updated = `${stripped}${comma}${nl}${newMembers.join(`,${nl}`)}${gap}${tail}`;
  }

  try {
    writeFileAtomic(filePath, encodeTextMeta(updated, { bom }), { prefix: ".merge-" });
  } catch {
    return { code: 6, lines: [] };
  }
  return { code: 0, lines: result };
}
