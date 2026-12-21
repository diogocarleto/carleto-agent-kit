// Claude Code reader for sessions.mjs: <CLAUDE_CONFIG_DIR or ~/.claude>/projects/<dir>/<id>.jsonl, read-only.
// Loaded by sessions.mjs, which owns the root, budget and rendering; never run on its own.
// Folders match by name prefix, so a bad file in a sibling such as proj-lab can show among proj's skip lines:
// the encoded name alone cannot tell proj-lab from proj/lab.

import fs from "node:fs";
import path from "node:path";

export const harness = "claude";

export class UnreadableFormat extends Error {
  constructor(message, { file, line } = {}) {
    super(`${message} (line ${line})`);
    this.name = "UnreadableFormat";
    this.file = file;
    this.line = line;
  }
}

const INJECTED = ["<task-notification>", "<local-command-stdout>", "<bash-stdout>", "<command-message>", "<system-reminder>"];
const INTERRUPTED = "[Request interrupted by user";
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const HEAD_LINES_AFTER_PROMPT = 30;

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

const isRecord = (r) => r !== null && typeof r === "object" && !Array.isArray(r);
const hasContent = (c) => typeof c === "string" || Array.isArray(c);

// The user-typed text of a `user` record's content, and how many images came with it.
function userText(content) {
  if (typeof content === "string") return { text: content, images: 0 };
  const blocks = Array.isArray(content) ? content : [];
  return {
    text: blocks.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n"),
    images: blocks.filter((b) => b?.type === "image").length,
  };
}
const startsWithAny = (text, prefixes) => prefixes.some((p) => text.trimStart().startsWith(p));
// A prompt the user typed: not injected, not an interrupt marker.
const isPrompt = (text) => text.trim() !== "" && !startsWithAny(text, INJECTED) && !text.trimStart().startsWith(INTERRUPTED);

export function candidates(ctx) {
  const base = path.join(ctx.env.CLAUDE_CONFIG_DIR || path.join(ctx.home, ".claude"), "projects");
  const encoded = ctx.root.replace(/[^A-Za-z0-9]/g, "-");
  let dirs = [];
  try {
    dirs = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith(encoded));
  } catch {}
  const files = [];
  for (const d of dirs.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const dir = path.join(base, d.name);
    for (const f of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (f.isFile() && f.name.endsWith(".jsonl")) files.push(path.join(dir, f.name));
    }
  }
  return files;
}

// Reads the whole file (over ~512 MB the read throws, and sessions.mjs reports the file) but parses only a
// bounded head: cwd, entrypoint, start and first prompt. The title is the last ai-title anywhere in it.
// null: another project's, an sdk-cli run, or nothing to port. A throw: the format no longer matches.
export function scan(file, ctx) {
  const text = fs.readFileSync(file, "utf8");
  let cwd, entrypoint, started, firstPrompt, firstLine = 0, after = 0;
  let nonEmpty = 0, records = 0, withMessage = 0, typed = 0, typedWithMessage = 0, users = 0, shaped = 0;
  for (let pos = 0, n = 0; pos < text.length; ) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = text.length;
    const line = text.slice(pos, nl);
    pos = nl + 1;
    n++;
    if (!line.trim()) continue;
    nonEmpty++;
    firstLine ||= n;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(r)) continue;
    records++;
    if (cwd === undefined && typeof r.cwd === "string") {
      cwd = r.cwd;
      // The folder prefix over-matches (proj also matches proj-lab): only this check puts a file in the project.
      if (!within(ctx.root, cwd)) return null;
    }
    if (entrypoint === undefined && typeof r.entrypoint === "string") {
      entrypoint = r.entrypoint;
      if (entrypoint === "sdk-cli") return null;
    }
    if (started === undefined && typeof r.timestamp === "string") started = r.timestamp;
    if (r.message !== undefined) withMessage++;
    if (r.type === "user" || r.type === "assistant") {
      typed++;
      if (isRecord(r.message)) typedWithMessage++;
      if (r.type === "user" && !r.isMeta && !r.isSidechain) {
        users++;
        if (hasContent(r.message?.content)) shaped++;
      }
    }
    if (firstPrompt === undefined && r.type === "user" && !r.isMeta && !r.isSidechain && !r.isCompactSummary) {
      const { text: t } = userText(r.message?.content);
      if (isPrompt(t)) firstPrompt = t;
    }
    // Stopping early is safe: a prompt implies a shaped user record, and cwd is already known.
    if (firstPrompt !== undefined && cwd !== undefined) {
      if (entrypoint !== undefined && started !== undefined) break;
      if (++after > HEAD_LINES_AFTER_PROMPT) break;
    }
  }
  if (nonEmpty === 0) return null;
  if (records === 0) {
    if (nonEmpty === 1) return null; // one unparseable line: a transcript still being written
    throw new UnreadableFormat("no line parses to a record", { file, line: firstLine });
  }
  if (typed === 0) {
    if (withMessage === 0) return null; // meta records only
    throw new UnreadableFormat("message records of no user or assistant type", { file, line: firstLine });
  }
  if (typedWithMessage === 0) throw new UnreadableFormat("user or assistant records carry no message", { file, line: firstLine });
  if (users > 0 && shaped === 0) throw new UnreadableFormat("user records carry no message.content", { file, line: firstLine });
  if (cwd === undefined) throw new UnreadableFormat("no record carries cwd", { file, line: firstLine });
  if (firstPrompt === undefined) return null;

  let title = "";
  for (let i = text.length; (i = text.lastIndexOf('"ai-title"', i - 1)) >= 0; ) {
    const s = text.lastIndexOf("\n", i) + 1;
    let e = text.indexOf("\n", i);
    if (e < 0) e = text.length;
    try {
      const r = JSON.parse(text.slice(s, e));
      if (r?.type === "ai-title" && typeof r.aiTitle === "string") {
        title = r.aiTitle;
        break;
      }
    } catch {}
    if (i === 0) break;
  }
  const id = path.basename(file, ".jsonl");
  return {
    id,
    file,
    title: title || firstPrompt,
    firstPrompt,
    started: started ?? null,
    current: id === ctx.env.CLAUDE_CODE_SESSION_ID,
  };
}

const firstLineOf = (s) => String(s).split("\n")[0];
function toolTarget(input) {
  const i = input && typeof input === "object" ? input : {};
  if (typeof i.file_path === "string") return i.file_path;
  if (typeof i.command === "string") return firstLineOf(i.command);
  if (typeof i.pattern === "string") return i.pattern;
  if (typeof i.description === "string") return i.description;
  return JSON.stringify(input ?? {});
}
const outputText = (c) =>
  typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("\n") : "";

export function read(session) {
  const root = session.root;
  const text = fs.readFileSync(session.file, "utf8");
  const lines = text.split("\n");
  let last = lines.length - 1;
  while (last >= 0 && !lines[last].trim()) last--;

  const events = [];
  const files = [];
  const dropped = {};
  const count = (k, n = 1) => (dropped[k] = (dropped[k] ?? 0) + n);
  let folder = null, branch = null, interrupted = false, mapped = false, parsed = false, firstLine = 0, withMsg = 0, users = 0, shaped = 0;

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
    if (folder === null && typeof r.cwd === "string") folder = r.cwd;
    if (branch === null && typeof r.gitBranch === "string") branch = r.gitBranch;
    if (r.type !== "user" && r.type !== "assistant") continue;
    mapped = true;
    if (isRecord(r.message)) withMsg++;
    if (r.isSidechain) {
      count("subagent");
      continue;
    }
    if (r.isMeta) continue;
    if (r.type === "user") {
      users++;
      if (hasContent(r.message?.content)) shaped++;
    }
    const content = r.message?.content;
    if (r.type === "user" ? !hasContent(content) : content === undefined || content === null) {
      count("malformed");
      continue;
    }
    const at = typeof r.timestamp === "string" ? r.timestamp : null;

    if (r.type === "user") {
      const { text: t, images } = userText(content);
      if (images) count("images", images);
      if (r.isCompactSummary) {
        events.push({ role: "compaction", text: t, at, error: false });
        continue;
      }
      for (const b of Array.isArray(content) ? content : []) {
        if (b?.type === "tool_result") events.push({ role: "output", text: outputText(b.content), at, error: b.is_error === true });
      }
      if (t.trim() === "") continue;
      if (t.trimStart().startsWith(INTERRUPTED)) interrupted = true;
      else if (startsWithAny(t, INJECTED)) count("injected");
      else {
        interrupted = false;
        events.push({ role: "user", text: t, at, error: false });
      }
      continue;
    }

    for (const b of typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : []) {
      if (b?.type === "text" && typeof b.text === "string") {
        if (b.text.trim()) {
          interrupted = false;
          events.push({ role: "assistant", text: b.text, at, error: false });
        }
      } else if (b?.type === "tool_use" && typeof b.name === "string") {
        events.push({ role: "tool", text: `${b.name}: ${toolTarget(b.input)}`, at, error: false });
        const p = b.input?.file_path ?? b.input?.notebook_path;
        if (EDIT_TOOLS.has(b.name) && typeof p === "string") files.push(relative(root, p));
      } else if (b?.type === "thinking" || b?.type === "redacted_thinking") count("reasoning");
    }
  }
  if (!mapped) {
    throw new UnreadableFormat(parsed ? "message records of no user or assistant type" : "no line parses to a record", { file: session.file, line: firstLine || 1 });
  }
  if (withMsg === 0) throw new UnreadableFormat("user or assistant records carry no message", { file: session.file, line: firstLine });
  if (users > 0 && shaped === 0) throw new UnreadableFormat("user records carry no message.content", { file: session.file, line: firstLine });
  if (folder === null) throw new UnreadableFormat("no record carries cwd", { file: session.file, line: firstLine });
  const tail = events[events.length - 1];
  return {
    folder,
    branch,
    events,
    files,
    dropped,
    endedMidTurn: interrupted || (tail !== undefined && tail.role !== "assistant"),
  };
}
