// Cursor (Grok Build app) reader for sessions.mjs: <home>/.cursor/projects/<slug>/agent-transcripts/<id>/<id>.jsonl, read-only.
// Loaded by sessions.mjs, which owns the root, budget and rendering; never run on its own.
// A transcript records no folder, only its slug; a slug that belongs to the root or one of its subfolders places it.

import fs from "node:fs";
import path from "node:path";

export const harness = "cursor";

export class UnreadableFormat extends Error {
  constructor(message, { file, line } = {}) {
    super(`${message} (line ${line})`);
    this.name = "UnreadableFormat";
    this.file = file;
    this.line = line;
  }
}

const WALK_DEPTH = 3;
const FILE_TOOLS = new Set(["StrReplace", "Write", "Delete"]);

const isRecord = (r) => r !== null && typeof r === "object" && !Array.isArray(r);
const firstLineOf = (s) => String(s).split("\n")[0];
const slugOf = (p) => p.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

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

// slug → folder for the root and its real subfolders; symlinks are not followed.
const folders = new Map();
function slugFolders(root) {
  if (!folders.has(root)) {
    const map = new Map([[slugOf(root), root]]);
    const walk = (dir, depth) => {
      if (depth > WALK_DEPTH) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.name === "node_modules" || e.name.startsWith(".")) continue;
        const p = path.join(dir, e.name);
        const s = slugOf(p);
        // The slug cannot tell `proj/lab` from a sibling `proj-lab`: both map to one slug.
        if (!map.has(s)) map.set(s, p);
        walk(p, depth + 1);
      }
    };
    walk(root, 1);
    folders.set(root, map);
  }
  return folders.get(root);
}

export function candidates(ctx) {
  const projects = path.join(ctx.home, ".cursor", "projects");
  const wanted = slugFolders(ctx.root);
  const files = [];
  let names = [];
  try {
    names = fs.readdirSync(projects);
  } catch {
    return files;
  }
  // The slug must equal one of the wanted ones, never start with it: root `proj` must not match `proj-lab`.
  for (const name of names.sort()) {
    if (!wanted.has(name)) continue;
    const base = path.join(projects, name, "agent-transcripts");
    let ids = [];
    try {
      ids = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of ids.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const f = path.join(base, d.name, `${d.name}.jsonl`);
      if (d.isDirectory() && fs.existsSync(f)) files.push(f);
    }
  }
  return files;
}

// A user record's text as top-level <tag>…</tag> blocks: the prompt, the timestamp and what is injected.
function unwrap(text) {
  const out = { query: undefined, at: null, injected: 0, images: 0, blocks: false };
  let rest = text.trimStart();
  for (let m; (m = /^<([A-Za-z][\w-]*)(?:\s[^>]*)?>/.exec(rest)); ) {
    out.blocks = true;
    const tag = m[1];
    const close = `</${tag}>`;
    // The prompt may quote tags of its own, so it ends at the last close.
    const end = tag === "user_query" ? rest.lastIndexOf(close) : rest.indexOf(close);
    const inner = end < 0 ? rest.slice(m[0].length) : rest.slice(m[0].length, end);
    rest = end < 0 ? "" : rest.slice(end + close.length).trimStart();
    if (tag === "user_query") out.query = inner.trim();
    else if (tag === "timestamp") out.at = inner.trim();
    else if (tag === "image_files") out.images++;
    else out.injected++;
  }
  if (!out.blocks) out.query = text.trim() === "" ? undefined : text.trim();
  return out;
}

const textOf = (content) => content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");

// null: another project's, or nothing to port. A throw: the format no longer matches.
export function scan(file, ctx) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const fail = (why, line) => new UnreadableFormat(why, { file, line });
  let nonEmpty = 0, firstLine = 0, records = 0, roleRecords = 0, withContent = 0, turns = 0, userRecords = 0;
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
    if (r.type === "turn_ended") turns++;
    if (typeof r.role !== "string") continue;
    roleRecords++;
    if (!Array.isArray(r.message?.content)) continue;
    withContent++;
    if (r.role === "user") {
      userRecords++;
      const u = unwrap(textOf(r.message.content));
      if (started === null && u.at) started = u.at;
      if (firstPrompt === undefined && u.query) firstPrompt = u.query;
    }
  }
  if (nonEmpty === 0) return null;
  if (records === 0) {
    if (nonEmpty === 1) return null; // one unparseable line: a transcript still being written
    throw fail("no line parses to a record", firstLine);
  }
  if (withContent === 0 && turns === 0) throw fail("no record carries a role with array message content, and none is a turn_ended", firstLine);
  if (roleRecords > 0 && withContent === 0) throw fail("role records carry no array message content", firstLine);
  if (firstPrompt === undefined) {
    if (userRecords > 0) throw fail("user records carry no <user_query> and no plain-text prompt", firstLine);
    return null;
  }
  const slug = path.basename(path.dirname(path.dirname(path.dirname(file))));
  return {
    id: path.basename(file, ".jsonl"),
    file,
    title: firstPrompt,
    firstPrompt,
    started,
    current: false,
    folder: slugFolders(ctx.root).get(slug) ?? ctx.root,
  };
}

function subagentFiles(dir) {
  let n = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) n += e.isDirectory() ? subagentFiles(path.join(dir, e.name)) : 1;
  return n;
}

const compact = (v) => JSON.stringify(v ?? {});
function targetOf(input) {
  if (!isRecord(input)) return compact(input);
  for (const k of ["path", "command", "pattern", "glob_pattern"]) if (typeof input[k] === "string") return firstLineOf(input[k]);
  return compact(input);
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
  let parsed = false, firstLine = 0, roleRecords = 0, withContent = 0, turns = 0, userRecords = 0, prompts = 0;
  let lastRole = null, errorAfter = false, at = null;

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
    if (r.type === "turn_ended") {
      turns++;
      errorAfter = r.status === "error";
      continue;
    }
    if (typeof r.role !== "string") continue;
    roleRecords++;
    if (!Array.isArray(r.message?.content)) {
      count("malformed");
      continue;
    }
    withContent++;
    errorAfter = false;
    const content = r.message.content;
    if (r.role === "user") {
      lastRole = "user";
      userRecords++;
      const u = unwrap(textOf(content));
      if (u.at) at = u.at;
      count("injected", u.injected);
      count("images", u.images);
      if (u.query) prompts++;
      if (u.query) events.push({ role: "user", text: u.query, at, error: false });
    } else if (r.role === "assistant") {
      lastRole = "assistant";
      let text = [];
      const flush = () => {
        if (text.join("").trim()) events.push({ role: "assistant", text: text.join("\n"), at: null, error: false });
        text = [];
      };
      for (const b of content) {
        if (b?.type === "text" && typeof b.text === "string") text.push(b.text);
        else if (b?.type === "tool_use") {
          flush();
          if (typeof b.name !== "string") {
            count("malformed");
            continue;
          }
          count("tool-output-not-recorded");
          events.push({ role: "tool", text: `${b.name}: ${targetOf(b.input)}`, at: null, error: false });
          if (FILE_TOOLS.has(b.name) && typeof b.input?.path === "string") files.push(relative(root, b.input.path));
        }
      }
      flush();
    }
  }
  const fail = (why) => new UnreadableFormat(why, { file: session.file, line: firstLine || 1 });
  if (!parsed) throw fail("no line parses to a record");
  if (withContent === 0 && turns === 0) throw fail("no record carries a role with array message content, and none is a turn_ended");
  if (roleRecords > 0 && withContent === 0) throw fail("role records carry no array message content");
  if (userRecords > 0 && prompts === 0) throw fail("user records carry no <user_query> and no plain-text prompt");
  count("subagent", subagentFiles(path.join(path.dirname(session.file), "subagents")));
  return {
    folder: session.folder ?? root,
    branch: null,
    events,
    files,
    dropped,
    endedMidTurn: lastRole === "user" || errorAfter,
  };
}
