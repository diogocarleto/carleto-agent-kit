// Codex CLI reader for sessions.mjs: <CODEX_HOME or ~/.codex>/sessions/**/rollout-*.jsonl, read-only.
// Loaded by sessions.mjs, which owns the root, budget and rendering; never run on its own.
// scan never reads a whole rollout (the first line alone can be tens of KB): it reads a bounded head.

import fs from "node:fs";
import path from "node:path";

export const harness = "codex";

export class UnreadableFormat extends Error {
  constructor(message, { file, line } = {}) {
    super(`${message} (line ${line})`);
    this.name = "UnreadableFormat";
    this.file = file;
    this.line = line;
  }
}

const INJECTED = [
  "<environment_context>", "<turn_aborted>", "# AGENTS.md instructions", "<subagent_notification>",
  "<recommended_plugins>", "<permissions instructions>", "<INSTRUCTIONS>", "<skill>",
];
const ABORTED = "<turn_aborted>";
const MAPPED = new Set(["message", "function_call", "custom_tool_call", "function_call_output", "custom_tool_call_output", "reasoning"]);
const META_LINES = 64;
const CHUNK = 64 * 1024;
const HEAD_CAP = 2 * 1024 * 1024;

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
const startsWithAny = (text, prefixes) => prefixes.some((p) => text.trimStart().startsWith(p));
const isPrompt = (text) => text.trim() !== "" && !startsWithAny(text, INJECTED);
const firstLineOf = (s) => String(s).split("\n")[0];
// The joined text of a message's content items of one kind.
// A user content type the reader knows: text, or an image pasted without text.
const hasInputText = (content) => Array.isArray(content) && content.some((b) => b?.type === "input_text" || b?.type === "input_image");
const joinText = (content, kind) =>
  Array.isArray(content) ? content.filter((b) => b?.type === kind && typeof b.text === "string").map((b) => b.text).join("\n") : "";

function walk(dir, out) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(".jsonl")) out.push(p);
  }
}

const codexHome = (ctx) => ctx.env.CODEX_HOME || path.join(ctx.home, ".codex");

export function candidates(ctx) {
  const files = [];
  walk(path.join(codexHome(ctx), "sessions"), files);
  return files;
}

// thread_name by id from session_index.jsonl, read once per run; the last line for an id wins.
const indexes = new Map();
function threadNames(ctx) {
  const file = path.join(codexHome(ctx), "session_index.jsonl");
  if (!indexes.has(file)) {
    const names = new Map();
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {}
    for (const line of text.split("\n")) {
      try {
        const r = JSON.parse(line);
        if (isRecord(r) && typeof r.id === "string" && typeof r.thread_name === "string" && r.thread_name.trim()) names.set(r.id, r.thread_name);
      } catch {}
    }
    indexes.set(file, names);
  }
  return indexes.get(file);
}

// Feeds each complete line of the file's head to onLine until it returns true, the file ends or HEAD_CAP bytes
// are read. Returns why it stopped: "stop" | "eof" | "cap". A line cut by the cap is not fed.
function headLines(file, onLine) {
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.alloc(CHUNK);
    let pending = Buffer.alloc(0);
    let total = 0;
    for (;;) {
      const got = fs.readSync(fd, chunk, 0, CHUNK, null);
      if (got === 0) {
        if (pending.length && onLine(pending.toString("utf8"))) return "stop";
        return "eof";
      }
      total += got;
      pending = Buffer.concat([pending, chunk.subarray(0, got)]);
      for (let nl; (nl = pending.indexOf(10)) >= 0; ) {
        const line = pending.subarray(0, nl).toString("utf8");
        pending = pending.subarray(nl + 1);
        if (onLine(line)) return "stop";
      }
      if (total >= HEAD_CAP) return "cap";
    }
  } finally {
    fs.closeSync(fd);
  }
}

// null: another project's, an exec or subagent run, or nothing to port. A throw: the format no longer matches.
// A prompt not found within HEAD_CAP counts as no prompt: that is the cap, not drift.
export function scan(file, ctx) {
  let n = 0, nonEmpty = 0, records = 0, firstLine = 0, responses = 0, mapped = 0;
  let meta, firstPrompt, skip = false, userMsgs = 0, userInput = 0;
  const fail = (why) => new UnreadableFormat(why, { file, line: firstLine || 1 });
  const how = headLines(file, (line) => {
    n++;
    if (!line.trim()) return false;
    nonEmpty++;
    firstLine ||= n;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      return false;
    }
    if (!isRecord(r)) return false;
    records++;
    // The first session_meta wins: a subagent rollout carries its parent's cli one second.
    if (meta === undefined && r.type === "session_meta" && n <= META_LINES) {
      const p = r.payload;
      if (!isRecord(p) || typeof p.id !== "string" || typeof p.cwd !== "string") throw fail("session_meta carries no string id or cwd");
      meta = {
        id: p.id,
        started: typeof p.timestamp === "string" ? p.timestamp : typeof r.timestamp === "string" ? r.timestamp : null,
      };
      if ((p.source !== "cli" && p.source !== "vscode") || !within(ctx.root, p.cwd)) {
        skip = true;
        return true;
      }
    } else if (meta === undefined && n >= META_LINES) throw fail(`no session_meta in the first ${META_LINES} lines`);
    if (meta !== undefined && r.type === "response_item" && isRecord(r.payload)) {
      responses++;
      if (MAPPED.has(r.payload.type)) mapped++;
      if (r.payload.type === "message" && r.payload.role === "user") {
        userMsgs++;
        if (hasInputText(r.payload.content)) userInput++;
        const t = joinText(r.payload.content, "input_text");
        if (isPrompt(t)) {
          firstPrompt = t;
          return true;
        }
      }
    }
    return false;
  });
  if (skip) return null;
  if (how === "cap" && meta === undefined) throw fail("no complete line within the first 2 MB");
  if (nonEmpty === 0) return null;
  if (records === 0) {
    if (nonEmpty === 1) return null; // one unparseable line: a rollout still being written
    throw fail("no line parses to a record");
  }
  if (meta === undefined) throw fail(`no session_meta in the first ${META_LINES} lines`);
  if (firstPrompt === undefined) {
    if (how === "eof" && responses > 0 && mapped === 0) throw fail("response_item records of no mapped type");
    if (how === "eof" && userMsgs > 0 && userInput === 0) throw fail("user messages carry no input_text content");
    return null;
  }
  const title = threadNames(ctx).get(meta.id);
  return {
    id: meta.id,
    file,
    title: title || firstPrompt,
    firstPrompt,
    started: meta.started,
    current: meta.id === ctx.env.CODEX_THREAD_ID,
  };
}

// Patch headers, also inside the JavaScript string literals of an exec call: a path ends at a real newline,
// a backslash, a quote or a backtick. A relative path resolves against the rollout's own cwd.
function patchPaths(input, cwd, root) {
  const out = [];
  for (const m of input.matchAll(/\*\*\* (?:(?:Add|Update|Delete) File|Move to): ([^\n\\"'`]+)/g)) {
    const p = m[1].trim();
    if (p) out.push(relative(root, path.isAbsolute(p) ? p : path.resolve(cwd ?? root, p)));
  }
  return out;
}

// A JavaScript string literal's value, never eval'd: a double-quoted one is JSON when it parses; otherwise (and for
// single and backtick ones) only the common escapes are decoded, and any other escape is left raw.
function literalValue(lit) {
  if (lit[0] === '"') {
    try {
      return JSON.parse(lit);
    } catch {
      // a legal JavaScript escape JSON lacks (\'): decode it below
    }
  }
  const esc = { n: "\n", t: "\t", r: "\r", "\\": "\\", '"': '"', "'": "'", "`": "`", $: "$" };
  return lit.slice(1, -1).replace(/\\([ntr\\"'`$])/g, (_, c) => esc[c]);
}

// The index after the `)` closing a call whose arguments start at `i`, skipping string literals; -1 if it never closes.
function callEnd(s, i) {
  let depth = 1;
  while (i < s.length) {
    const c = s[i++];
    if (c === '"' || c === "'" || c === "`") {
      while (i < s.length && s[i] !== c) i += s[i] === "\\" ? 2 : 1;
      i++;
    } else if (c === "(" || c === "[" || c === "{") depth++;
    else if ((c === ")" || c === "]" || c === "}") && --depth === 0) return i;
  }
  return -1;
}

// Code mode's `exec` input is JavaScript calling tools.<name>(…): name each call, with its command or patch paths.
// Null when it cannot be read: no tools. call, or a call that cannot be (a non-literal cmd, an unclosed argument).
// A call's own arguments are skipped; a `tools.` in a top-level string or comment still counts (accepted).
function execTarget(input, paths) {
  const re = /\btools\.([A-Za-z_$][\w$]*)\(/g;
  const parts = [];
  let patched = false;
  for (let m; (m = re.exec(input)); ) {
    const end = callEnd(input, re.lastIndex);
    if (end < 0) return null;
    const args = input.slice(re.lastIndex, end);
    re.lastIndex = end;
    if (m[1] === "exec_command") {
      const lit = args.match(/(?:"cmd"|\bcmd)\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)(?=\s*[,}])/);
      const cmd = lit ? literalValue(lit[1]) : null;
      if (cmd === null) return null;
      parts.push(`exec_command: ${firstLineOf(cmd.trimStart())}`);
    } else if (m[1] === "apply_patch") {
      // paths cannot be split per call (the patch is usually a variable), so the first call carries them all
      parts.push(paths.length && !patched ? `apply_patch: ${paths.join(", ")}` : "apply_patch");
      patched = true;
    } else parts.push(m[1]);
  }
  return parts.length ? parts.join(" · ") : null;
}

function parseArgs(raw) {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
const outputText = (o) => (typeof o === "string" ? o : Array.isArray(o) ? joinText(o, "input_text") : "");

export function read(session) {
  const root = session.root;
  const lines = fs.readFileSync(session.file, "utf8").split("\n");
  let last = lines.length - 1;
  while (last >= 0 && !lines[last].trim()) last--;

  const events = [];
  const files = [];
  const dropped = {};
  const count = (k, c = 1) => (dropped[k] = (dropped[k] ?? 0) + c);
  let folder = null, branch = null, interrupted = false, metaSeen = false, parsed = false, firstLine = 0, responses = 0, mapped = 0, userMsgs = 0, userInput = 0;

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
    const at = typeof r.timestamp === "string" ? r.timestamp : null;
    const p = r.payload;
    if (r.type === "session_meta") {
      if (!metaSeen && i < META_LINES && isRecord(p)) {
        metaSeen = true;
        if (typeof p.cwd === "string") folder = p.cwd;
        if (typeof p.git?.branch === "string") branch = p.git.branch;
      }
      continue;
    }
    // Encrypted: the record's message is empty, so there is no summary to carry.
    if (r.type === "compacted") {
      count("compaction-encrypted");
      continue;
    }
    if (r.type !== "response_item" || !isRecord(p)) continue;
    responses++;
    if (!MAPPED.has(p.type)) continue;
    mapped++;

    if (p.type === "message") {
      if (p.role === "assistant") {
        const t = joinText(p.content, "output_text");
        if (t.trim()) {
          interrupted = false;
          events.push({ role: "assistant", text: t, at, error: false });
        }
      } else if (p.role === "user") {
        userMsgs++;
        if (hasInputText(p.content)) userInput++;
        if (!Array.isArray(p.content)) {
          count("malformed");
          continue;
        }
        const images = p.content.filter((b) => b?.type === "input_image").length;
        if (images) count("images", images);
        const t = joinText(p.content, "input_text");
        if (t.trim() === "") continue;
        if (startsWithAny(t, INJECTED)) {
          count("injected");
          if (t.trimStart().startsWith(ABORTED)) interrupted = true;
        } else {
          interrupted = false;
          events.push({ role: "user", text: t, at, error: false });
        }
      }
    } else if (p.type === "function_call") {
      const args = parseArgs(p.arguments);
      const key = { exec_command: "cmd", shell_command: "command" }[p.name];
      if (typeof p.name !== "string" || (key && typeof args?.[key] !== "string")) {
        count("malformed");
        continue;
      }
      const target = key ? firstLineOf(args[key]) : typeof p.arguments === "string" ? p.arguments : JSON.stringify(p.arguments ?? {});
      events.push({ role: "tool", text: `${p.name}: ${target}`, at, error: false });
    } else if (p.type === "custom_tool_call") {
      if (typeof p.name !== "string" || typeof p.input !== "string") {
        count("malformed");
        continue;
      }
      let target = firstLineOf(p.input);
      let text = null;
      if (p.name === "apply_patch" || (p.name === "exec" && p.input.includes("apply_patch"))) {
        const paths = patchPaths(p.input, folder, root);
        files.push(...paths);
        if (p.name === "apply_patch" && paths.length) target = paths.join(", ");
        if (p.name === "exec") text = execTarget(p.input, paths);
      } else if (p.name === "exec") text = execTarget(p.input, []);
      events.push({ role: "tool", text: text ?? `${p.name}: ${target}`, at, error: false });
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const images = Array.isArray(p.output) ? p.output.filter((b) => b?.type === "input_image").length : 0;
      if (images) count("images", images);
      const text = outputText(p.output);
      if (!(images && text.trim() === "")) events.push({ role: "output", text, at, error: false });
    } else if (p.type === "reasoning") count("reasoning");
  }
  const fail = (why) => new UnreadableFormat(why, { file: session.file, line: firstLine || 1 });
  if (!parsed) throw fail("no line parses to a record");
  if (!metaSeen) throw fail(`no session_meta in the first ${META_LINES} lines`);
  if (responses > 0 && mapped === 0) throw fail("response_item records of no mapped type");
  if (userMsgs > 0 && userInput === 0) throw fail("user messages carry no input_text content");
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
