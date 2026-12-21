// Antigravity reader for sessions.mjs: <home>/.gemini/<app data>/brain/<id>/.system_generated/logs/transcript_full.jsonl, read-only.
// Loaded by sessions.mjs, which owns the root, budget and rendering; never run on its own.
// A transcript records no folder. Antigravity's SQLite index (conversation_summaries.db) maps conversation → folder, and
// is read with node:sqlite when this Node has it. Without it only cache/last_conversations.json is left: the latest
// conversation per folder, and a note on stderr says so.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const harness = "antigravity";

export class UnreadableFormat extends Error {
  constructor(message, { file, line } = {}) {
    super(`${message} (line ${line})`);
    this.name = "UnreadableFormat";
    this.file = file;
    this.line = line;
  }
}

const APP_DIRS = ["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-acp"];
// Tools that write or edit a file, and the argument that holds its path: the current pair, then the retired legacy
// names an older transcript may hold.
const FILE_TOOLS = new Map([
  ["write_file", "Path"],
  ["edit_file", "Path"],
  ["write_to_file", "TargetFile"],
  ["replace_file_content", "TargetFile"],
  ["multi_replace_file_content", "TargetFile"],
]);
const TARGET_KEYS = ["CommandLine", "AbsolutePath", "TargetFile", "Path", "Query"];
// Test and smoke switch: behave as a Node without node:sqlite.
const NO_SQLITE = "AGENT_KIT_NO_NODE_SQLITE";

const isRecord = (r) => r !== null && typeof r === "object" && !Array.isArray(r);
const firstLineOf = (s) => String(s).split("\n")[0];

// realpath of the nearest existing ancestor, so /var and /private/var compare equal for paths that no longer exist.
const real = new Map();
function realish(p) {
  if (!real.has(p)) {
    let head = p;
    let tail = "";
    for (;;) {
      try {
        real.set(p, path.join(fs.realpathSync(head), tail));
        break;
      } catch {
        const up = path.dirname(head);
        if (up === head) {
          real.set(p, p);
          break;
        }
        tail = path.join(path.basename(head), tail);
        head = up;
      }
    }
  }
  return real.get(p);
}
function within(root, p) {
  const rel = path.relative(root, realish(p));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}
const relative = (root, p) => (path.isAbsolute(p) && within(root, p) ? path.relative(root, realish(p)) || "." : p);

// transcript file → { folder, title, children } for scan and read; filled by candidates.
const known = new Map();
let noted = false;

async function loadSqlite(env) {
  if (env?.[NO_SQLITE]) return null;
  // node:sqlite prints an ExperimentalWarning on some Node lines; that is noise in a list, so it is dropped here.
  const emit = process.emitWarning;
  process.emitWarning = (w, ...rest) => {
    if (/sqlite/i.test(String(w?.message ?? w))) return;
    return emit.call(process, w, ...rest);
  };
  try {
    return await import("node:sqlite");
  } catch {
    return null;
  } finally {
    process.emitWarning = emit;
  }
}

function transcriptOf(appDir, id) {
  const logs = path.join(appDir, "brain", id, ".system_generated", "logs");
  const full = path.join(logs, "transcript_full.jsonl");
  return fs.existsSync(full) ? full : path.join(logs, "transcript.jsonl");
}

// Rows of the SQLite index for this root: top-level conversations only, with the count of their children.
function fromDb(sqlite, dbFile, appDir, root) {
  const db = new sqlite.DatabaseSync(dbFile, { readOnly: true });
  try {
    const rows = db.prepare("SELECT conversation_id, title, workspace_uris, nesting_depth, parent_conversation_id FROM conversation_summaries").all();
    const children = new Map();
    for (const r of rows) if (r.parent_conversation_id) children.set(r.parent_conversation_id, (children.get(r.parent_conversation_id) ?? 0) + 1);
    const out = [];
    for (const r of rows) {
      if (Number(r.nesting_depth) !== 0 || typeof r.conversation_id !== "string") continue;
      let uris = [];
      try {
        uris = JSON.parse(r.workspace_uris);
      } catch {
        continue;
      }
      if (!Array.isArray(uris)) continue;
      let folder;
      for (const u of uris) {
        try {
          const p = fileURLToPath(u);
          if (within(root, p)) {
            folder = p;
            break;
          }
        } catch {}
      }
      if (folder === undefined) continue;
      out.push({ file: transcriptOf(appDir, r.conversation_id), folder, title: String(r.title ?? ""), children: children.get(r.conversation_id) ?? 0 });
    }
    return out;
  } finally {
    db.close();
  }
}

// The latest conversation per folder: cache/last_conversations.json, { "<folder>": "<id>" }.
function fromJson(jsonFile, appDir, root) {
  const map = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
  if (!isRecord(map)) throw new Error("last_conversations.json is not an object");
  const out = [];
  for (const [folder, id] of Object.entries(map)) {
    if (typeof id !== "string" || !path.isAbsolute(folder) || !within(root, folder)) continue;
    out.push({ file: transcriptOf(appDir, id), folder, title: "", children: 0 });
  }
  return out;
}

export async function candidates(ctx) {
  const files = [];
  const sqlite = await loadSqlite(ctx.env);
  for (const name of APP_DIRS) {
    const appDir = path.join(ctx.home, ".gemini", name);
    const dbFile = path.join(appDir, "conversation_summaries.db");
    const jsonFile = path.join(appDir, "cache", "last_conversations.json");
    let rows = null;
    let why = "node:sqlite unavailable";
    // A file that exists but cannot be read is handed to the central loop as a candidate of its own: scan throws
    // UnreadableFormat for it, so it prints a skip line instead of passing as "no sessions".
    const broken = (file, e) => {
      known.set(file, { broken: `${path.basename(file)}: ${String(e?.message ?? e).replace(/\s+/g, " ")}` });
      files.push(file);
    };
    if (sqlite && fs.existsSync(dbFile)) {
      try {
        rows = fromDb(sqlite, dbFile, appDir, ctx.root);
      } catch (e) {
        why = "conversation_summaries.db unreadable";
        broken(dbFile, e);
      }
    } else if (sqlite) why = "conversation_summaries.db missing";
    if (rows === null) {
      if (!fs.existsSync(jsonFile)) continue;
      try {
        rows = fromJson(jsonFile, appDir, ctx.root);
      } catch (e) {
        broken(jsonFile, e);
        continue;
      }
      if (!noted) {
        noted = true;
        process.stderr.write(`note antigravity: ${why} — listing only the latest conversation per folder\n`);
      }
    }
    for (const r of rows.sort((a, b) => (a.file < b.file ? -1 : 1))) {
      if (!fs.existsSync(r.file) || known.has(r.file)) continue;
      known.set(r.file, r);
      files.push(r.file);
    }
  }
  return files;
}

// The prompt of a USER_INPUT record, and how many other top-level blocks ride along with it.
function unwrap(content) {
  const text = typeof content === "string" ? content : "";
  const open = text.indexOf("<USER_REQUEST>");
  if (open < 0) return { query: undefined, injected: 0 };
  const close = text.lastIndexOf("</USER_REQUEST>");
  const inner = close < open ? text.slice(open + 14) : text.slice(open + 14, close);
  const rest = close < open ? "" : text.slice(close + 15);
  return { query: inner.trim() === "" ? undefined : inner.trim(), injected: (rest.match(/<[A-Z][A-Z_]*>/g) ?? []).length };
}

// null: nothing to port. A throw: the format no longer matches.
export function scan(file, ctx) {
  const meta = known.get(file);
  if (meta?.broken) throw new UnreadableFormat(meta.broken, { file, line: 1 });
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const fail = (why, line) => new UnreadableFormat(why, { file, line });
  let nonEmpty = 0, firstLine = 0, records = 0, typed = 0, inputs = 0;
  let firstPrompt, started = null;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    nonEmpty++;
    firstLine ||= i + 1;
    let r;
    try {
      r = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!isRecord(r)) continue;
    records++;
    if (started === null && typeof r.created_at === "string") started = r.created_at;
    if (typeof r.type !== "string") continue;
    typed++;
    if (r.type === "USER_INPUT") {
      inputs++;
      const u = unwrap(r.content);
      if (firstPrompt === undefined && u.query) firstPrompt = u.query;
    }
  }
  if (nonEmpty === 0) return null;
  if (records === 0) {
    if (nonEmpty === 1) return null; // one unparseable line: a transcript still being written
    throw fail("no line parses to a record", firstLine);
  }
  if (typed === 0) throw fail("no record carries a type", firstLine);
  if (firstPrompt === undefined) {
    if (inputs > 0 && !lines.some((l) => l.includes("<USER_REQUEST>"))) throw fail("USER_INPUT records carry no <USER_REQUEST>", firstLine);
    return null;
  }
  const folder = meta?.folder ?? ctx.root;
  return {
    id: path.basename(path.dirname(path.dirname(path.dirname(file)))),
    file,
    title: meta?.title || firstPrompt,
    firstPrompt,
    started,
    current: false,
    folder,
    children: meta?.children ?? 0,
  };
}

const compact = (v) => JSON.stringify(v ?? {});
function argsOf(call) {
  let a = call.args;
  if (typeof a === "string") {
    try {
      a = JSON.parse(a);
    } catch {}
  }
  return a;
}
function targetOf(args) {
  if (!isRecord(args)) return typeof args === "string" ? firstLineOf(args) : compact(args);
  for (const k of TARGET_KEYS) if (typeof args[k] === "string") return firstLineOf(args[k]);
  return compact(args);
}

export function read(session) {
  const root = session.root;
  const lines = fs.readFileSync(session.file, "utf8").split("\n");
  let last = lines.length - 1;
  while (last >= 0 && !lines[last].trim()) last--;

  const events = [];
  const files = [];
  const dropped = {};
  const count = (k, c = 1) => c > 0 && (dropped[k] = (dropped[k] ?? 0) + c);
  // The file each call of the last planner response writes, in order; each GENERIC result answers the next one, and
  // an ERROR result means the write was refused, so the file is not touched.
  let pending = [];
  let parsed = false, typed = 0, firstLine = 0, inputs = 0, prompts = 0, lastStatus = null;

  for (let i = 0; i <= last; i++) {
    if (!lines[i].trim()) continue;
    firstLine ||= i + 1;
    let r;
    try {
      r = JSON.parse(lines[i]);
    } catch {
      count(i === last ? "partial-last-line" : "malformed");
      continue;
    }
    if (!isRecord(r)) {
      count("malformed");
      continue;
    }
    parsed = true;
    if (typeof r.type !== "string") {
      count("malformed");
      continue;
    }
    typed++;
    lastStatus = r.status;
    const at = typeof r.created_at === "string" ? r.created_at : null;
    if (r.type === "USER_INPUT") {
      inputs++;
      const u = unwrap(r.content);
      count("injected", u.injected);
      if (u.query) {
        prompts++;
        events.push({ role: "user", text: u.query, at, error: false });
      }
    } else if (r.type === "PLANNER_RESPONSE") {
      if (typeof r.thinking === "string" && r.thinking.trim()) count("reasoning");
      if (typeof r.content === "string" && r.content.trim()) events.push({ role: "assistant", text: r.content, at: null, error: false });
      pending = [];
      for (const c of Array.isArray(r.tool_calls) ? r.tool_calls : []) {
        if (!isRecord(c) || typeof c.name !== "string") {
          count("malformed");
          continue;
        }
        const args = argsOf(c);
        events.push({ role: "tool", text: `${c.name}: ${targetOf(args)}`, at: null, error: false });
        const key = FILE_TOOLS.get(c.name);
        if (key && isRecord(args) && typeof args[key] === "string") {
          const entry = { file: relative(root, args[key]), denied: false };
          files.push(entry);
          pending.push(entry);
        } else pending.push(null);
      }
    } else if (r.type === "GENERIC") {
      const error = r.status === "ERROR";
      const answered = pending.shift();
      if (answered && error) answered.denied = true;
      const text = typeof r.content === "string" && r.content.trim() ? r.content : typeof r.error === "string" ? r.error : "";
      events.push({ role: "output", text, at: null, error });
    } else if (r.type === "SYSTEM_MESSAGE") count("injected");
  }
  const fail = (why) => new UnreadableFormat(why, { file: session.file, line: firstLine || 1 });
  if (!parsed) throw fail("no line parses to a record");
  if (typed === 0) throw fail("no record carries a type");
  if (inputs > 0 && prompts === 0) throw fail("USER_INPUT records carry no <USER_REQUEST>");
  count("subagent", session.children ?? 0);
  const tail = events.at(-1);
  return {
    folder: session.folder ?? root,
    branch: null,
    events,
    files: files.filter((f) => !f.denied).map((f) => f.file),
    dropped,
    endedMidTurn: tail === undefined || tail.role !== "assistant" || lastStatus === "ERROR",
  };
}
