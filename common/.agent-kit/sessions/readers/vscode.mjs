// VS Code Copilot Chat reader for sessions.mjs: <user dir>/workspaceStorage/<hash>/chatSessions/<id>.jsonl (or older .json), read-only.
// Loaded by sessions.mjs, which owns the root, budget and rendering; never run on its own.
// A chat records no folder: its workspaceStorage hash holds a workspace.json whose folder places it.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const harness = "vscode";

export class UnreadableFormat extends Error {
  constructor(message, { file, line } = {}) {
    super(`${message} (line ${line})`);
    this.name = "UnreadableFormat";
    this.file = file;
    this.line = line;
  }
}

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

// The workspace's folder, or null for a multi-root or folder-less workspace and for a workspace.json that does not parse.
function workspaceFolder(hashDir) {
  try {
    const w = JSON.parse(fs.readFileSync(path.join(hashDir, "workspace.json"), "utf8"));
    if (!isRecord(w) || typeof w.folder !== "string" || !w.folder.startsWith("file://")) return null;
    return fileURLToPath(w.folder);
  } catch {
    return null;
  }
}

export function candidates(ctx) {
  const userDirs = [
    path.join(ctx.home, "Library", "Application Support", "Code", "User"),
    path.join(ctx.home, "Library", "Application Support", "Code - Insiders", "User"),
    path.join(ctx.home, ".config", "Code", "User"),
    path.join(ctx.home, ".config", "Code - Insiders", "User"),
  ];
  const files = [];
  for (const user of userDirs) {
    const storage = path.join(user, "workspaceStorage");
    let hashes = [];
    try {
      hashes = fs.readdirSync(storage).sort();
    } catch {
      continue;
    }
    for (const hash of hashes) {
      const dir = path.join(storage, hash);
      const folder = workspaceFolder(dir);
      if (folder === null || !within(ctx.root, folder)) continue;
      let names = [];
      try {
        names = fs.readdirSync(path.join(dir, "chatSessions")).sort();
      } catch {
        continue;
      }
      // For one id the .jsonl wins over the older .json snapshot.
      const jsonl = new Set(names.filter((n) => n.endsWith(".jsonl")).map((n) => n.slice(0, -6)));
      for (const n of names) {
        const ok = n.endsWith(".jsonl") || (n.endsWith(".json") && !jsonl.has(n.slice(0, -5)));
        if (ok) files.push(path.join(dir, "chatSessions", n));
      }
    }
  }
  return files;
}

// A log is a change log: kind 0 = the whole state, kind 1 = set `v` at path `k`, kind 2 = on the array at `k`,
// truncate to `i` when given, then append the items of `v`. A .json file is the state itself.
// → null (nothing to port) or { state, malformed, partial, firstLine }; a throw: the format no longer matches.
function load(file) {
  const fail = (why, line) => new UnreadableFormat(why, { file, line });
  const text = fs.readFileSync(file, "utf8");
  const out = { state: undefined, malformed: 0, partial: 0, firstLine: 0 };
  if (!text.trim()) return null;

  if (file.endsWith(".json")) {
    let state;
    try {
      state = JSON.parse(text);
    } catch {
      throw fail("the snapshot does not parse", 1);
    }
    out.state = state;
    out.firstLine = 1;
  } else {
    const lines = text.split("\n");
    let last = lines.length - 1;
    while (last >= 0 && !lines[last].trim()) last--;
    let nonEmpty = 0, parsed = 0;
    for (let i = 0; i <= last; i++) {
      if (!lines[i].trim()) continue;
      nonEmpty++;
      out.firstLine ||= i + 1;
      let r;
      try {
        r = JSON.parse(lines[i]);
      } catch {
        out[i === last ? "partial" : "malformed"]++;
        continue;
      }
      if (!isRecord(r)) {
        out.malformed++;
        continue;
      }
      parsed++;
      if (r.kind === 0) {
        out.state = r.v;
        continue;
      }
      if (r.kind !== 1 && r.kind !== 2) throw fail(`unknown change kind ${JSON.stringify(r.kind)}`, i + 1);
      const k = r.k;
      let parent = out.state;
      for (let j = 0; Array.isArray(k) && j < k.length - 1; j++) parent = parent !== null && typeof parent === "object" ? parent[k[j]] : undefined;
      const key = Array.isArray(k) ? k[k.length - 1] : undefined;
      if (!Array.isArray(k) || !k.length || k.includes("__proto__") || parent === null || typeof parent !== "object") {
        out.malformed++;
      } else if (r.kind === 1) {
        parent[key] = r.v;
      } else {
        const arr = parent[key] ?? (parent[key] = []);
        const badIndex = r.i != null && !(Number.isInteger(r.i) && r.i >= 0);
        if (!Array.isArray(arr) || badIndex || (r.v != null && !Array.isArray(r.v))) {
          out.malformed++;
          continue;
        }
        if (r.i != null) arr.length = Math.min(r.i, arr.length);
        for (const item of r.v ?? []) arr.push(item);
      }
    }
    if (nonEmpty === 0) return null;
    if (parsed === 0) {
      if (nonEmpty === 1) return null; // one unparseable line: a log still being written
      throw fail("no line parses to a record", out.firstLine);
    }
    if (out.state === undefined) throw fail("no kind 0 record carries the state", out.firstLine);
  }
  if (!isRecord(out.state) || !Array.isArray(out.state.requests)) throw fail("the replayed state has no requests array", out.firstLine);
  return out;
}

const textOf = (q) => (isRecord(q) && isRecord(q.message) && typeof q.message.text === "string" ? q.message.text : undefined);
const isoOf = (ms) => (typeof ms === "number" && Number.isFinite(ms) && !Number.isNaN(new Date(ms).getTime()) ? new Date(ms).toISOString() : null);

// null: nothing to port. A throw: the format no longer matches.
export function scan(file) {
  const loaded = load(file);
  if (!loaded || !loaded.state.requests.length) return null;
  const { state, firstLine } = loaded;
  let any = false, firstPrompt;
  for (const q of state.requests) {
    const t = textOf(q);
    if (t === undefined) continue;
    any = true;
    if (firstPrompt === undefined && t.trim()) firstPrompt = t.trim();
  }
  if (!any) throw new UnreadableFormat("no request carries a string message.text", { file, line: firstLine });
  if (firstPrompt === undefined) return null;
  const hashDir = path.dirname(path.dirname(file));
  return {
    id: path.basename(file).replace(/\.jsonl?$/, ""),
    file,
    title: typeof state.customTitle === "string" && state.customTitle.trim() ? state.customTitle.trim() : firstPrompt,
    firstPrompt,
    started: isoOf(state.creationDate),
    current: false,
    folder: workspaceFolder(hashDir) ?? undefined,
  };
}

const FILE_URL = /file:\/\/[^\s)\]`'"<>]+/;
function targetOf(part, root) {
  const original = part.toolSpecificData?.commandLine?.original;
  if (typeof original === "string" && original.trim()) return firstLineOf(original.trim());
  const msg = typeof part.invocationMessage === "string" ? part.invocationMessage : part.invocationMessage?.value;
  const m = typeof msg === "string" ? FILE_URL.exec(msg) : null;
  if (!m) return "";
  try {
    return relative(root, fileURLToPath(m[0]));
  } catch {
    return "";
  }
}

// VS Code wraps each file edit in a fence with nothing inside. Walk lines, not a regex: a closing fence
// must never pair with the next block's opener. Backtick fences only; VS Code emits no `~~~`.
function stripEmptyFences(s) {
  const lines = s.split("\n");
  const keep = lines.map(() => true);
  let open = null;
  lines.forEach((line, i) => {
    if (!open) {
      const m = /^ {0,3}(`{3,})([^`]*)$/.exec(line);
      if (m) open = { at: i, n: m[1].length };
      return;
    }
    const c = /^ {0,3}(`+)\s*$/.exec(line);
    if (!c || c[1].length < open.n) return;
    if (lines.slice(open.at + 1, i).every((l) => !l.trim())) for (let j = open.at; j <= i; j++) keep[j] = false;
    open = null;
  });
  return lines.filter((_, i) => keep[i]).join("\n");
}

// A code span fenced one backtick longer than the label's longest run, padded when the label edges on one.
function codeSpan(label) {
  const fence = "`".repeat(Math.max(0, ...(label.match(/`+/g) ?? []).map((r) => r.length)) + 1);
  const pad = label.startsWith("`") || label.endsWith("`") ? " " : "";
  return fence + pad + label + pad + fence;
}

// The part's own name, else a symbol's name, else the file path (bare URI or a location), project-relative.
// A non-file scheme (vscode-userdata:, untitled:) still renders its path: it is the word the sentence needs.
function referenceLabel(part, root) {
  const str = (v) => (typeof v === "string" && v ? v : undefined);
  const ref = isRecord(part.inlineReference) ? part.inlineReference : {};
  const loc = ref.location?.uri;
  const p = str(ref.path) ?? str(ref.fsPath) ?? str(ref.uri?.path) ?? str(ref.uri?.fsPath) ?? str(loc?.path) ?? str(loc?.fsPath);
  return str(part.name) ?? str(ref.name) ?? (p && relative(root, p));
}

export function read(session) {
  const root = session.root;
  const loaded = load(session.file);
  if (!loaded) throw new UnreadableFormat("nothing to read", { file: session.file, line: 1 });
  const { state, firstLine } = loaded;
  const events = [];
  const files = [];
  const dropped = {};
  const count = (k, c = 1) => c > 0 && (dropped[k] = (dropped[k] ?? 0) + c);
  count("malformed", loaded.malformed);
  count("partial-last-line", loaded.partial);

  let prompts = 0;
  for (const q of state.requests) {
    const t = textOf(q);
    if (t === undefined) {
      count("malformed");
      continue;
    }
    prompts++;
    const at = isoOf(q.timestamp);
    if (t.trim()) events.push({ role: "user", text: t.trim(), at, error: false });
    let text = [];
    const flush = () => {
      const cleaned = stripEmptyFences(text.join(""));
      if (cleaned.trim()) events.push({ role: "assistant", text: cleaned, at: null, error: false });
      text = [];
    };
    for (const part of Array.isArray(q.response) ? q.response : []) {
      if (!isRecord(part)) {
        count("malformed");
        continue;
      }
      if (part.subAgentInvocationId !== undefined) count("subagent");
      else if (part.kind === undefined) {
        if (typeof part.value === "string") text.push(part.value);
        else count("malformed");
      } else if (part.kind === "inlineReference") {
        // sits inside a sentence: joins the text, never flushes it
        const label = referenceLabel(part, root);
        if (label) text.push(codeSpan(label));
        else count("malformed");
      } else if (part.kind === "thinking") count("reasoning");
      else if (part.kind === "toolInvocationSerialized") {
        flush();
        if (typeof part.toolId !== "string") {
          count("malformed");
          continue;
        }
        const target = targetOf(part, root);
        events.push({ role: "tool", text: target ? `${part.toolId}: ${target}` : part.toolId, at: null, error: false });
      } else if (part.kind === "textEditGroup") {
        if (typeof part.uri?.path === "string") files.push(relative(root, part.uri.path));
        else count("malformed");
      }
    }
    flush();
  }
  if (prompts === 0 && state.requests.length) throw new UnreadableFormat("no request carries a string message.text", { file: session.file, line: firstLine });
  const lastReq = state.requests[state.requests.length - 1];
  return {
    folder: session.folder ?? root,
    branch: null,
    events,
    files,
    dropped,
    endedMidTurn: isRecord(lastReq) && (lastReq.result === undefined || lastReq.result === null),
  };
}
