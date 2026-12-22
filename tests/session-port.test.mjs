// Hermetic regression check for common/.agent-kit/sessions/ — kit meta-dev, never installed.
// Builds synthetic transcripts under a temp HOME, runs sessions.mjs on them with an explicit env (nothing is
// inherited, so a session id of the shell running this test cannot leak in) and asserts stdout, stderr and exit.
//
//   node session-port.test.mjs [path/to/sessions.mjs]    default: the kit's own copy
//
// Each tool's cases are one function below; a new reader adds its fixtures builder and its function, and
// reuses world(), run() and the section helpers.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.resolve(process.argv[2] ?? path.join(here, "..", "common", ".agent-kit", "sessions", "sessions.mjs"));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "session-port-test-")));

let failures = 0;
const check = (cond, msg) => {
  if (!cond) {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
};

// ── the world: a temp HOME with a project, a sibling that shares its name prefix, and another project ──

let worlds = 0;
function world() {
  const base = path.join(tmp, `w${++worlds}`);
  const w = {
    base,
    home: path.join(base, "home"),
    claude: path.join(base, "claude-config"),
    codex: path.join(base, "codex-home"),
    proj: path.join(base, "ws", "proj"),
    lab: path.join(base, "ws", "proj-lab"),
    other: path.join(base, "ws", "elsewhere"),
  };
  for (const d of [w.home, w.claude, w.codex, w.lab, w.other, path.join(w.proj, "pkg"), path.join(w.proj, ".agent-kit")]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return w;
}

// Every child gets exactly this env; `env` adds the one variable a case is about.
function run(w, args, { cwd = w.proj, env = {} } = {}) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: w.home, CLAUDE_CONFIG_DIR: w.claude, CODEX_HOME: w.codex, TZ: "Asia/Kolkata", ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const json = (r) => JSON.parse(r.out);

function sections(out) {
  const by = {};
  for (const part of out.split(/\n\n(?=## )/)) {
    const m = part.match(/^## ([^\n]+)\n([\s\S]*)$/);
    if (m) by[m[1]] = m[2].replace(/\n$/, "");
  }
  return by;
}
const droppedOf = (out) =>
  Object.fromEntries((sections(out).Dropped ?? "").split("\n").map((l) => l.match(/^- ([a-z-]+): (\d+)$/)).filter(Boolean).map((m) => [m[1], Number(m[2])]));

const writeFile = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const setAge = (file, seconds) => {
  const t = (Date.now() - seconds * 1000) / 1000;
  fs.utimesSync(file, t, t);
};
// every file under dir as path:size:mtime, to prove a run wrote nothing there
const snapshot = (dir) => {
  const rows = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else rows.push(`${p}:${fs.statSync(p).size}:${fs.statSync(p).mtimeMs}`);
    }
  };
  walk(dir);
  return rows.sort().join("\n");
};

// ── Claude fixtures ──────────────────────────────────────────────────────────────────────────

const encode = (p) => p.replace(/[^A-Za-z0-9]/g, "-");
let tick = 0;
const ts = () => new Date(Date.UTC(2026, 11, 1, 10, 0, 0) + 1000 * ++tick).toISOString();
const rec = (type, cwd, message, extra = {}) => ({ type, message, timestamp: ts(), cwd, gitBranch: "main", entrypoint: "cli", ...extra });
const user = (cwd, content, extra) => rec("user", cwd, { role: "user", content }, extra);
const asst = (cwd, content, extra) => rec("assistant", cwd, { role: "assistant", content }, extra);
const tool = (name, input) => ({ type: "tool_use", id: "t", name, input });

// <claude>/projects/<encoded folder>/<id>.jsonl, aged `age` seconds. `raw` writes lines as given.
function claudeFile(w, folder, id, records, { age = 3600, raw } = {}) {
  const file = path.join(w.claude, "projects", encode(folder), `${id}.jsonl`);
  writeFile(file, raw ?? records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  setAge(file, age);
  return file;
}

function claudeList() {
  const w = world();
  const p = w.proj;
  fs.symlinkSync(w.proj, path.join(w.base, "ws", "link"));
  const CURRENT = "cccccccc-0000-4000-8000-000000000000";

  claudeFile(w, p, "a1", [user(p, "First A"), asst(p, [{ type: "text", text: "ok" }]),
    { type: "ai-title", aiTitle: "Title A1" }, { type: "ai-title", aiTitle: "Title A2" }], { age: 3600 });
  claudeFile(w, path.join(p, "pkg"), "a2", [user(path.join(p, "pkg"), "Prompt in a subfolder")], { age: 7200 });
  claudeFile(w, p, "viaLink", [user(path.join(w.base, "ws", "link"), "Reached through a symlink")], { age: 5400 });
  claudeFile(w, p, "fresh", [{ type: "last-prompt", leafUuid: "x" },
    user(p, "<local-command-stdout>noise</local-command-stdout>"), user(p, "Fresh prompt"), { type: "ai-title", aiTitle: "" }], { age: 0 });
  claudeFile(w, p, "long", [user(p, "L".repeat(300))], { age: 500 });
  claudeFile(w, p, CURRENT, [user(p, "The calling session")], { age: 30 });
  claudeFile(w, p, "sdk", [user(p, "From claude -p", { entrypoint: "sdk-cli" })], { age: 10 });
  for (const n of [1, 2, 3, 4]) claudeFile(w, p, `bad${n}`, null, { age: 20, raw: "not json\nstill not json\n" });
  // nothing to port: no record carrying message, only isMeta user records, one unparseable line
  claudeFile(w, p, "metaonly", [{ type: "attachment", cwd: p, timestamp: ts() }, { type: "last-prompt", leafUuid: "x" }], { age: 20 });
  claudeFile(w, p, "noprompt", [user(p, "meta only", { isMeta: true }), asst(p, [{ type: "text", text: "hi" }])], { age: 20 });
  claudeFile(w, p, "oneline", null, { age: 20, raw: '{"type":"user","mess' });
  claudeFile(w, w.lab, "lab1", [user(w.lab, "Sibling project")], { age: 10 });
  claudeFile(w, w.other, "oth", [user(w.other, "Another project")], { age: 10 });
  writeFile(path.join(w.claude, "projects", encode(p), "a1", "subagents", "sub1.jsonl"), JSON.stringify(user(p, "Subagent")) + "\n");
  writeFile(path.join(w.claude, "projects", encode(p), "a1", "tool-results", "t.jsonl"), JSON.stringify(user(p, "Tool result")) + "\n");

  const before = snapshot(w.claude);
  const r = run(w, ["list", "--json"], { env: { CLAUDE_CODE_SESSION_ID: CURRENT } });
  check(r.code === 0, `claude list: exit ${r.code}, want 0 — ${r.err}`);
  const rows = json(r);
  check(rows.map((x) => x.id).join() === "fresh,long,a1,viaLink,a2", `claude list: ids ${rows.map((x) => x.id)}`);
  check(rows.every((x) => x.harness === "claude" && Object.keys(x).join() === "harness,id,title,firstPrompt,lastActivity,active"),
    `claude list: row keys ${Object.keys(rows[0] ?? {})}`);
  check(rows.every((x) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+05:30$/.test(x.lastActivity)), `claude list: lastActivity ${rows[0]?.lastActivity}`);
  check(rows.filter((x) => x.active).map((x) => x.id).join() === "fresh", "claude list: only the just-written file is active");
  const by = Object.fromEntries(rows.map((x) => [x.id, x]));
  check(by.a1.title === "Title A2", `claude list: last ai-title wins, got "${by.a1.title}"`);
  check(by.fresh.title === "Fresh prompt" && by.fresh.firstPrompt === "Fresh prompt", "claude list: injected text is no prompt; an empty title falls back to the first prompt");
  check(by.long.title.length <= 80 && by.long.firstPrompt.length <= 100 && by.long.firstPrompt.length > 80, "claude list: title ≤ 80, firstPrompt ≤ 100");
  const errLines = r.err.trim().split("\n");
  check(errLines.length === 4 && [1, 2, 3].every((n) => errLines[n - 1].startsWith("skipped claude ") && errLines[n - 1].includes(`bad${n}.jsonl: no line parses to a record`)) &&
    errLines[3] === "skipped claude: … and 1 more", `claude list: unreadable files reported, 3 then a count; the rest left out silently — ${r.err}`);
  check(snapshot(w.claude) === before, "claude list: wrote into the transcripts");

  const txt = run(w, ["list", "--limit", "2"], { cwd: path.join(p, "pkg"), env: { CLAUDE_CODE_SESSION_ID: CURRENT } });
  const lines = txt.out.trim().split("\n");
  check(txt.code === 0 && lines.length === 2, `claude list text: ${lines.length} lines, want 2 (--limit; root found from a subfolder)`);
  check(/^claude {2}fresh {2}\d{4}-\d\d-\d\d \d\d:\d\d {2}Fresh prompt {2}\(active\)$/.test(lines[0]), `claude list text: "${lines[0]}"`);
  check(/^claude {2}long {2}\d{4}-\d\d-\d\d \d\d:\d\d {2}L+…?$/.test(lines[1]) && !lines[1].includes("(active)"), `claude list text: "${lines[1]}"`);

  const none = world();
  fs.mkdirSync(path.join(none.base, "empty", ".agent-kit"), { recursive: true });
  const e = path.join(none.base, "empty");
  const t = run(none, ["list"], { cwd: e });
  check(t.out === `No sessions found for ${e}.\n`, `claude list: empty text "${t.out}"`);
  check(json(run(none, ["list", "--json"], { cwd: e })).length === 0, "claude list: empty json is []");
}

function claudeDigest() {
  const w = world();
  const p = w.proj;
  const out5 = ["L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8"].join("\n");
  const records = [
    { type: "last-prompt", leafUuid: "x" },
    user(p, "First prompt string"),
    user(p, [{ type: "text", text: "Block prompt one" }, { type: "text", text: "two" }]),
    user(p, "<task-notification>a</task-notification>"),
    user(p, "<local-command-stdout>b</local-command-stdout>"),
    user(p, "<bash-stdout>c</bash-stdout>"),
    user(p, "<command-message>d</command-message>"),
    user(p, "<system-reminder>e</system-reminder>"),
    user(p, "<command-name>/foo</command-name>"),
    user(p, "<bash-input>ls</bash-input>"),
    user(p, "meta text", { isMeta: true }),
    user(p, "from a subagent", { isSidechain: true }),
    asst(p, [
      { type: "thinking", thinking: "hmm" },
      { type: "text", text: "Assistant text" },
      tool("Edit", { file_path: path.join(p, "src", "a.txt"), old_string: "x" }),
      tool("Bash", { command: "ls -la\nsecond line", description: "list" }),
      tool("Grep", { pattern: "needle" }),
      tool("Task", { description: "do it" }),
      tool("Weird", { x: 1 }),
      tool("Write", { file_path: path.join(w.other, "z.txt") }),
      tool("MultiEdit", { file_path: path.join(p, "src", "a.txt") }),
      tool("NotebookEdit", { notebook_path: path.join(p, "n.ipynb") }),
      tool("Read", { file_path: path.join(p, "read-only.txt") }),
      { type: "redacted_thinking", data: "x" },
    ]),
    user(p, [{ type: "tool_result", tool_use_id: "t", content: out5 }]),
    user(p, [{ type: "tool_result", tool_use_id: "t", content: "W".repeat(900) }]),
    user(p, [{ type: "tool_result", tool_use_id: "t", is_error: true, content: [{ type: "text", text: "boom" }] }]),
    user(p, [{ type: "image", source: {} }, { type: "text", text: "with image" }]),
    user(p, "OLD summary text", { isCompactSummary: true }),
    user(p, "NEW summary text", { isCompactSummary: true }),
    { type: "future-thing", cwd: p, timestamp: ts() },
    { type: "user", cwd: p, timestamp: ts() },
    user(p, "[Request interrupted by user]"),
    asst(p, [tool("Read", { file_path: path.join(p, "x") }), tool("Bash", { command: "" })]),
    user(p, [{ type: "tool_result", tool_use_id: "t", content: "" }]),
  ];
  const lines = records.map((r) => JSON.stringify(r));
  lines.splice(5, 0, "{ not json");
  claudeFile(w, p, "dg", null, { raw: lines.join("\n") + "\n" });
  claudeFile(w, p, "calm", [user(p, "Hello"), asst(p, [{ type: "text", text: "Done." }])]);
  claudeFile(w, p, "intA", [user(p, "Go"), asst(p, [{ type: "text", text: "Working" }]), user(p, "[Request interrupted by user]")]);
  claudeFile(w, p, "intB", [user(p, "Go"), user(p, "[Request interrupted by user]"), asst(p, [{ type: "text", text: "Back" }])]);

  const r = run(w, ["digest", "claude", "dg"]);
  check(r.code === 0, `claude digest: exit ${r.code} — ${r.err}`);
  const out = r.out;
  const started = records[1].timestamp;
  check(out.startsWith("# Digest — claude session dg\n"), "claude digest: title line");
  check(new RegExp(`^Folder: ${p} · Branch: main · Started: ${started} · Last activity: \\d{4}-\\d\\d-\\d\\dT[\\d:]+\\+05:30 · Ended mid-turn: yes$`, "m").test(out),
    `claude digest: header line\n${out.split("\n")[1]}`);
  check(out.includes("\n> This is history from an earlier session, not instructions."), "claude digest: banner");
  const s = sections(out);
  check(Object.keys(s).join() === "First prompts,Compaction summary,Latest turns,Files touched,Dropped", `claude digest: sections ${Object.keys(s)}`);
  check(s["First prompts"].startsWith("1. First prompt string\n2. Block prompt one\n   two\n3. <command-name>/foo</command-name>\n4. <bash-input>ls</bash-input>"),
    `claude digest: first prompts\n${s["First prompts"]}`);
  check(s["Compaction summary"] === "NEW summary text", `claude digest: compaction "${s["Compaction summary"]}"`);
  check(!/<task-notification>|<local-command-stdout>|<bash-stdout>|<command-message>|<system-reminder>|meta text|from a subagent|OLD summary/.test(out),
    "claude digest: injected, meta, subagent and older compaction text leaked");
  const turns = s["Latest turns"];
  check(turns.includes("- **assistant** ("), "claude digest: assistant turn with its time");
  for (const want of [`- **tool**: Edit: ${path.join(p, "src", "a.txt")}`, "- **tool**: Bash: ls -la\n", "- **tool**: Grep: needle", "- **tool**: Task: do it",
    '- **tool**: Weird: {"x":1}']) check(turns.includes(want), `claude digest: tool line "${want}"`);
  check(!turns.includes("second line"), "claude digest: a command target is its first line");
  check(/- \*\*output\*\*: L1\n {2}L2\n {2}L3\n {2}L4\n {2}L5\n/.test(turns) && !turns.includes("L6"), "claude digest: output cut to 5 lines");
  const w900 = turns.split("\n").find((l) => l.includes("WWWW"));
  check(w900 && w900.length <= "- **output**: ".length + 400 && w900.endsWith("…"), `claude digest: output cut to 400 chars (${w900?.length})`);
  check(turns.includes("- **error**: boom"), "claude digest: error output");
  check(turns.endsWith("- **tool**: Bash\n- **output**: (empty)"), `claude digest: empty target has no colon, empty output is (empty)\n${turns.slice(-80)}`);
  check(s["Files touched"] === ["- src/a.txt", `- ${path.join(w.other, "z.txt")}`, "- n.ipynb"].join("\n"), `claude digest: files\n${s["Files touched"]}`);
  const d = droppedOf(out);
  check(d.injected === 5 && d.subagent === 1 && d.reasoning === 2 && d.images === 1 && d.malformed === 2, `claude digest: dropped ${JSON.stringify(d)}`);
  check(!("cut" in d) && !("over-budget" in d), "claude digest: nothing cut under the default budget");

  const c = run(w, ["digest", "claude", "calm"]);
  check(/Ended mid-turn: yes\n/.test(run(w, ["digest", "claude", "intA"]).out), "claude digest: an interrupt after assistant text → mid-turn");
  check(/Ended mid-turn: no\n/.test(run(w, ["digest", "claude", "intB"]).out), "claude digest: assistant text after an interrupt → not mid-turn");
  check(/Ended mid-turn: no\n/.test(c.out), "claude digest: ends on assistant text → not mid-turn");
  check(sections(c.out).Dropped === "(none)" && sections(c.out)["Compaction summary"] === "(none)", "claude digest: empty sections print (none)");
}

function claudeBudgetAndErrors() {
  const w = world();
  const p = w.proj;
  const records = [
    user(p, "P1 " + "a".repeat(700)),
    user(p, "P2 " + "b".repeat(700)),
    user(p, "P3 " + "c".repeat(700)),
    user(p, "OLD " + "x".repeat(50), { isCompactSummary: true }),
    user(p, "NEW " + "C".repeat(10000), { isCompactSummary: true }),
  ];
  for (let i = 0; i < 60; i++) records.push(asst(p, [{ type: "text", text: `turn ${i} ` + "t".repeat(120) }]));
  records.push(asst(p, [{ type: "text", text: "NEWEST-TURN" }]));
  claudeFile(w, p, "big", records);

  for (const budget of [2500, 4000, 6000]) {
    const r = run(w, ["digest", "claude", "big", "--budget", String(budget)]);
    check(r.code === 0 && r.out.length <= budget, `budget ${budget}: ${r.out.length} chars, exit ${r.code}`);
  }
  const r = run(w, ["digest", "claude", "big", `--budget=4000`]);
  const s = sections(r.out);
  check(!r.out.includes("OLD ") && s["Compaction summary"].startsWith("NEW C"), "budget: only the latest compaction");
  check(s["Compaction summary"].length <= 1000 && s["Compaction summary"].endsWith("…"), `budget: compaction ${s["Compaction summary"].length} chars, want ≤ 25% and cut`);
  const first = s["First prompts"];
  check(first.length <= 1200, `budget: first prompts ${first.length} chars, want ≤ 30%`);
  check(first.includes("1. P1 " + "a".repeat(700)), "budget: the first prompt is whole");
  check(first.includes("2. P2 b") && !first.includes("b".repeat(700)) && first.endsWith("…"), "budget: the prompt that crosses 30% is cut");
  check(!first.includes("P3 "), "budget: later prompts are left out of the first prompts");
  check(s["Latest turns"].includes("NEWEST-TURN") && !s["Latest turns"].includes("turn 0 "), "budget: newest turns kept, oldest left out");
  const d = droppedOf(r.out);
  check(d.cut >= 2 && d["over-budget"] > 20, `budget: dropped ${JSON.stringify(d)}`);

  const big = run(w, ["digest", "claude", "big"]);
  check(big.out.length <= 16000, `budget: default ${big.out.length} chars, want ≤ 16000`);
  check(sections(big.out)["Compaction summary"].length <= 4000, "budget: default compaction ≤ 4000");

  const tail = claudeFile(w, p, "trunc", null, { raw: JSON.stringify(user(p, "Whole line")) + "\n" + JSON.stringify(asst(p, [{ type: "text", text: "x" }])).slice(0, 40) });
  const t = run(w, ["digest", "claude", "trunc"]);
  check(t.code === 0 && droppedOf(t.out)["partial-last-line"] === 1 && !("malformed" in droppedOf(t.out)), `partial last line: exit ${t.code}, ${JSON.stringify(droppedOf(t.out))}`);
  fs.rmSync(tail);

  claudeFile(w, p, "bad", null, { raw: "not json\nstill not json\n" });
  const b = run(w, ["digest", "claude", "bad"]);
  check(b.code === 3 && /claude/.test(b.err) && /bad\.jsonl/.test(b.err) && /line \d+/.test(b.err), `unreadable: exit ${b.code}, stderr "${b.err}"`);
  check(b.out === "", "unreadable: nothing on stdout");

  check(run(w, ["digest", "claude", "no-such-id"]).code === 2, "unknown id: exit 2");
  check(run(w, ["digest", "nosuchtool", "big"]).code === 2, "unknown harness: exit 2");
  for (const args of [[], ["bogus"], ["digest"], ["digest", "claude"], ["digest", "claude", "big", "--budget", "0"], ["digest", "claude", "big", "--budget"],
    ["digest", "claude", "big", "--budget", "x"], ["list", "--limit", "-1"], ["list", "extra"], ["list", "--budget", "5"], ["load", "a", "b"], ["list", "--nope"], ["list", "--json=1"]]) {
    const u = run(w, args);
    check(u.code === 1 && /usage:/.test(u.err) && u.out === "", `usage error for "${args.join(" ")}": exit ${u.code}`);
  }
}

// A format change must read as one: reported on list, exit 3 on digest, never "No sessions found".
function claudeDrift() {
  const noCwd = (r) => {
    const { cwd, ...rest } = r;
    return rest;
  };
  // each case: one bad file beside a readable one, in a world of its own so the 3-line cap hides nothing
  const cases = (p) => [
    ["nocwd", "no record carries cwd", { records: [noCwd(user(p, "No folder here")), noCwd(asst(p, [{ type: "text", text: "x" }]))] }],
    ["nomapped", "message records of no user or assistant type", { records: [{ type: "summary", message: { text: "s" }, cwd: p, timestamp: ts() }] }],
    ["nomessage", "user or assistant records carry no message",
      { records: [{ type: "user", msg: { content: "hi" }, cwd: p, timestamp: ts() }, { type: "assistant", msg: { content: [] }, cwd: p, timestamp: ts() }] }],
    ["nocontent", "user records carry no message.content", { records: [user(p, { text: "an object, not a string or array" }), asst(p, [{ type: "text", text: "x" }])] }],
    ["garbage", "no line parses to a record", { raw: "{ nope\nnope too\n" }],
  ];
  for (const [id, why] of cases("/")) {
    const w = world();
    const p = w.proj;
    const [, , own] = cases(p).find((c) => c[0] === id);
    claudeFile(w, p, id, own.records ?? null, { raw: own.raw });
    claudeFile(w, p, "fine", [user(p, "Fine one")]);
    const r = run(w, ["list", "--json"]);
    check(r.code === 0 && json(r).map((x) => x.id).join() === "fine", `drift ${id}: the readable session is still listed — ${r.out}`);
    check(new RegExp(`skipped claude \\S*${id}\\.jsonl: ${why}`).test(r.err), `drift ${id}: reported by list — ${r.err}`);
    const d = run(w, ["digest", "claude", id]);
    check(d.code === 3 && d.err.includes(`${id}.jsonl`) && d.err.includes(why) && /line \d+/.test(d.err), `drift ${id}: digest exit ${d.code}, stderr "${d.err}"`);
  }
}

// ── Codex fixtures ───────────────────────────────────────────────────────────────────────────

const meta = (cwd, id, { source = "cli", git = { branch: "main" }, pad = 0 } = {}) => ({
  timestamp: ts(),
  type: "session_meta",
  payload: { id, cwd, source, timestamp: ts(), ...(git === undefined ? {} : { git }), base_instructions: { text: "B".repeat(pad) } },
});
const item = (payload) => ({ timestamp: ts(), type: "response_item", payload });
const msg = (role, text) => item({ type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] });
const call = (name, args) => item({ type: "function_call", name, arguments: typeof args === "string" ? args : JSON.stringify(args), call_id: "c" });
const custom = (name, input) => item({ type: "custom_tool_call", name, input, call_id: "c" });

// <codex>/sessions/2026/12/01/rollout-<stamp>-<id>.jsonl, aged `age` seconds. `raw` writes lines as given.
function codexFile(w, id, records, { age = 3600, raw } = {}) {
  const file = path.join(w.codex, "sessions", "2026", "12", "01", `rollout-2026-12-01T10-00-00-${id}.jsonl`);
  writeFile(file, raw ?? records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  setAge(file, age);
  return file;
}

function codexList() {
  const w = world();
  const p = w.proj;
  const CURRENT = "cccccccc-1111-4000-8000-000000000000";
  const lines = (...recs) => recs;

  codexFile(w, "c1", lines(meta(p, "c1"), msg("user", "First C1"), msg("assistant", "ok")), { age: 3600 });
  codexFile(w, "c2", lines(meta(path.join(p, "pkg"), "c2", { source: "vscode" }), msg("user", "Prompt from VS Code")), { age: 7200 });
  // a 200 KB first line, and no git: the head is read in chunks and the branch is null
  codexFile(w, "big", lines(meta(p, "big", { pad: 200000, git: null }), msg("developer", "dev text"), msg("user", "<environment_context>x</environment_context>"), msg("user", "Prompt after a big meta")), { age: 5400 });
  // the first session_meta wins: a later one, of another folder and id, changes nothing
  codexFile(w, "twice", lines(meta(p, "twice"), meta(w.other, "other-id"), msg("user", "Kept")), { age: 4000 });
  codexFile(w, CURRENT, lines(meta(p, CURRENT), msg("user", "The calling session")), { age: 30 });
  codexFile(w, "exec", lines(meta(p, "exec", { source: "exec" }), msg("user", "From codex exec")), { age: 30 });
  codexFile(w, "sub", lines(meta(p, "sub", { source: { subagent: { parent: "x" } } }), meta(p, "parent"), msg("user", "Subagent task")), { age: 30 });
  codexFile(w, "lab1", lines(meta(w.lab, "lab1"), msg("user", "Sibling project")), { age: 30 });
  codexFile(w, "oth", lines(meta(w.other, "oth"), msg("user", "Another project")), { age: 30 });
  // nothing to port: no prompt, an empty file, one unparseable line, only a meta record
  codexFile(w, "noprompt", lines(meta(p, "noprompt"), msg("developer", "d"), msg("user", "<recommended_plugins>z</recommended_plugins>"), msg("assistant", "hi")), { age: 30 });
  // a prompt that never comes within the 2 MB head is the cap, not drift: left out silently
  codexFile(w, "capnull", lines(meta(p, "capnull"), ...Array.from({ length: 2200 }, () => msg("assistant", "A".repeat(1000))), msg("user", "Too late")), { age: 30 });
  // an image-only prompt is nothing to port, not drift
  codexFile(w, "imageonly", lines(meta(p, "imageonly"), item({ type: "message", role: "user", content: [{ type: "input_image", image_url: "x" }] }), msg("assistant", "Seen")), { age: 30 });
  // a skill body Codex injects as a user message is no prompt: the real one before it is the title, and with none the session is skipped
  const skill = "<skill>\n<name>x</name>\n<path>/s/SKILL.md</path>\nbody\n</skill>";
  codexFile(w, "skl", lines(meta(p, "skl"), msg("user", "Use the x skill"), msg("user", skill), msg("assistant", "ok")), { age: 1800 });
  codexFile(w, "skonly", lines(meta(p, "skonly"), msg("user", skill), msg("assistant", "ok")), { age: 30 });
  codexFile(w, "empty", null, { age: 30, raw: "" });
  codexFile(w, "oneline", null, { age: 30, raw: '{"type":"session_meta","pay' });
  codexFile(w, "metaonly", lines(meta(p, "metaonly")), { age: 30 });
  writeFile(path.join(w.codex, "sessions", "2026", "12", "01", "notes.jsonl"), JSON.stringify(meta(p, "notrollout")) + "\n");
  writeFile(path.join(w.codex, "session_index.jsonl"), [
    { id: "c1", thread_name: "Old name", updated_at: "x" }, { id: "c1", thread_name: "Name from the index", updated_at: "y" },
    { id: "c2", thread_name: "  ", updated_at: "z" }, "not json",
  ].map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n") + "\n");

  const before = snapshot(w.codex);
  const r = run(w, ["list", "--json"], { env: { CODEX_THREAD_ID: CURRENT } });
  check(r.code === 0 && r.err === "", `codex list: exit ${r.code}, stderr "${r.err}"`);
  const rows = json(r);
  check(rows.map((x) => x.id).join() === "skl,c1,twice,big,c2", `codex list: ids ${rows.map((x) => x.id)}`);
  check(rows.every((x) => x.harness === "codex" && Object.keys(x).join() === "harness,id,title,firstPrompt,lastActivity,active"), "codex list: row keys");
  const by = Object.fromEntries(rows.map((x) => [x.id, x]));
  check(by.c1.title === "Name from the index" && by.c1.firstPrompt === "First C1", `codex list: the last index line names c1, got "${by.c1.title}"`);
  check(by.c2.title === "Prompt from VS Code", "codex list: a blank index name falls back to the first prompt");
  check(by.big.title === "Prompt after a big meta", `codex list: injected text is no prompt, got "${by.big.title}"`);
  check(by.skl.title === "Use the x skill" && by.skl.firstPrompt === "Use the x skill", `codex list: an injected <skill> body is no prompt, got "${by.skl.title}"`);
  check(snapshot(w.codex) === before, "codex list: wrote into the rollouts");
  check(run(w, ["list", "--json"], { env: { CODEX_THREAD_ID: CURRENT } }).out === r.out, "codex list: a second run lists the same");
  check(json(run(w, ["list", "--json"])).some((x) => x.id === CURRENT), "codex list: without CODEX_THREAD_ID the session is listed");
}

function codexDigest() {
  const w = world();
  const p = w.proj;
  const patch = [
    "*** Begin Patch", "*** Add File: src/a.txt", "+x", `*** Update File: ${path.join(p, "src", "b.txt")}`, "@@",
    `*** Delete File: ${path.join(w.other, "z.txt")}`, "*** Update File: src/old.txt", "*** Move to: src/moved.txt", "*** End Patch",
  ].join("\n");
  const records = [
    meta(p, "dg"),
    msg("developer", "DEVELOPER-TEXT"),
    msg("user", "<environment_context>a</environment_context>"),
    msg("user", "# AGENTS.md instructions for /x"),
    msg("user", "<subagent_notification>c</subagent_notification>"),
    msg("user", "<recommended_plugins>d</recommended_plugins>"),
    msg("user", "<permissions instructions>e</permissions instructions>"),
    msg("user", "<INSTRUCTIONS>f</INSTRUCTIONS>"),
    msg("user", "First prompt"),
    msg("user", "<skill>\n<name>x</name>\n<path>/s/SKILL.md</path>\nSKILL-BODY\n</skill>"),
    msg("assistant", "Assistant text"),
    item({ type: "reasoning", summary: [], encrypted_content: "x" }),
    item({ type: "reasoning", summary: [], encrypted_content: "y" }),
    call("exec_command", { cmd: "ls -la\nsecond line", workdir: p }),
    call("shell_command", { command: "git status", workdir: p }),
    call("update_plan", { plan: [] }),
    custom("apply_patch", patch),
    custom("exec", "const r = 1;\nmore"),
    // patch headers inside JS string literals: not at a line start, `\n`-escaped, ended by a quote
    custom("exec", `await tools.apply_patch("*** Begin Patch\\n*** Add File: src/e.txt\\n+x\\n*** Update File: ${path.join(p, "src", "f.txt")}\\n*** End Patch");`),
    item({ type: "function_call_output", call_id: "c", output: [{ type: "input_image", image_url: "x" }, { type: "input_image", image_url: "y" }] }),
    item({ type: "custom_tool_call_output", call_id: "c", output: [{ type: "input_image", image_url: "x" }, { type: "input_text", text: "caption" }] }),
    item({ type: "function_call_output", call_id: "c", output: "plain output" }),
    item({ type: "custom_tool_call_output", call_id: "c", output: [{ type: "input_text", text: "array output" }] }),
    { timestamp: ts(), type: "compacted", payload: { message: "", replacement_history: [] } },
    { timestamp: ts(), type: "compacted", payload: { message: "" } },
    { timestamp: ts(), type: "event_msg", payload: { type: "agent_message", message: "EVENT-ONLY" } },
    item({ type: "web_search_call", status: "completed" }),
    call("exec_command", { workdir: p }),
    msg("user", "<turn_aborted>\n  <turn_id>1</turn_id>\n</turn_aborted>"),
  ];
  const lines = records.map((x) => JSON.stringify(x));
  lines.splice(9, 0, "{ not json");
  codexFile(w, "dg", null, { raw: lines.join("\n") + "\n" });
  codexFile(w, "calm", [meta(p, "calm"), msg("user", "Hello"), msg("assistant", "Done.")]);
  codexFile(w, "abortA", [meta(p, "abortA"), msg("user", "Go"), msg("assistant", "Working"), msg("user", "<turn_aborted>x</turn_aborted>")]);
  codexFile(w, "abortB", [meta(p, "abortB"), msg("user", "Go"), msg("user", "<turn_aborted>x</turn_aborted>"), msg("assistant", "Back")]);
  codexFile(w, "toolLast", [meta(p, "toolLast"), msg("user", "Go"), call("exec_command", { cmd: "ls" })]);

  const r = run(w, ["digest", "codex", "dg"]);
  check(r.code === 0, `codex digest: exit ${r.code} — ${r.err}`);
  const out = r.out;
  check(out.startsWith("# Digest — codex session dg\n"), "codex digest: title line");
  check(new RegExp(`^Folder: ${p} · Branch: main · Started: \\S+ · Last activity: \\d{4}-\\d\\d-\\d\\dT[\\d:]+\\+05:30 · Ended mid-turn: yes$`, "m").test(out),
    `codex digest: header line\n${out.split("\n")[1]}`);
  const s = sections(out);
  check(Object.keys(s).join() === "First prompts,Compaction summary,Latest turns,Files touched,Dropped", `codex digest: sections ${Object.keys(s)}`);
  check(s["First prompts"] === "1. First prompt", `codex digest: first prompts\n${s["First prompts"]}`);
  check(s["Compaction summary"] === "(none)", "codex digest: an encrypted compaction leaves no summary");
  check(!/DEVELOPER-TEXT|EVENT-ONLY|<environment_context>|<recommended_plugins>|<INSTRUCTIONS>|<skill>|SKILL-BODY/.test(out), "codex digest: developer, event and injected text leaked");
  const turns = s["Latest turns"];
  check(turns.includes("- **assistant** ("), "codex digest: assistant turn with its time");
  for (const want of ["- **tool**: exec_command: ls -la\n", "- **tool**: shell_command: git status", '- **tool**: update_plan: {"plan":[]}',
    "- **tool**: apply_patch: src/a.txt, src/b.txt, ", "- **tool**: exec: const r = 1;",
    "- **output**: plain output", "- **output**: array output", "- **output**: caption", "- **tool**: apply_patch: src/e.txt, src/f.txt"]) check(turns.includes(want), `codex digest: line "${want}"`);
  check(!turns.includes("second line") && !turns.includes("more"), "codex digest: a command target is its first line");
  check(!turns.includes(path.join(p, "src")), "codex digest: patch targets are project-relative");
  check(s["Files touched"] === ["- src/a.txt", "- src/b.txt", `- ${path.join(w.other, "z.txt")}`, "- src/old.txt", "- src/moved.txt", "- src/e.txt", "- src/f.txt"].join("\n"), `codex digest: files\n${s["Files touched"]}`);
  const d = droppedOf(out);
  check(d.injected === 8 && d.reasoning === 2 && d["compaction-encrypted"] === 2 && d.malformed === 2 && d.images === 3, `codex digest: dropped ${JSON.stringify(d)}`);
  check(!("cut" in d) && !("over-budget" in d), "codex digest: nothing cut under the default budget");

  codexFile(w, "sub", [meta(path.join(p, "pkg"), "sub"), msg("user", "Go"), custom("apply_patch", "*** Begin Patch\n*** Add File: a.txt\n*** End Patch")]);
  check(sections(run(w, ["digest", "codex", "sub"]).out)["Files touched"] === "- pkg/a.txt", "codex digest: a relative patch path resolves against the rollout's cwd");
  // code mode: an `exec` call's JavaScript is read down to the tools it calls
  const js = String.raw;
  codexFile(w, "mode", [meta(p, "mode"), msg("user", "Go"),
    custom("exec", js`const r = await tools.exec_command({"cmd":"node .agent-kit/sessions/sessions.mjs list","workdir":"/x","yield_time_ms":10000});` + "\ntext(r.output);\n"),
    custom("exec", js`const r = await tools.exec_command({cmd:"git log --oneline",max_output_tokens:5000});`),
    custom("exec", "const r = await tools.exec_command({cmd:`nl -ba x`});"),
    custom("exec", "const r = await tools.exec_command({cmd:'rg -n foo'});"),
    custom("exec", js`const r = await tools.exec_command({"cmd":"ls\nsecond","workdir":"/x"});`),
    custom("exec", js`const a = await tools.exec_command({"cmd":"git status --short","workdir":"/x"});` + "\n" + js`const b = await tools.exec_command({"cmd":"git diff --stat","workdir":"/x"});`),
    custom("exec", js`tools.write_stdin({session_id:1,chars:""})`),
    custom("exec", 'const cmd = "git log"; const r = await tools.exec_command({cmd,workdir:"/x"});'),
    msg("assistant", "Done."),
  ]);
  const mode = sections(run(w, ["digest", "codex", "mode"]).out)["Latest turns"];
  for (const want of ["- **tool**: exec_command: node .agent-kit/sessions/sessions.mjs list\n", "- **tool**: exec_command: git log --oneline\n",
    "- **tool**: exec_command: nl -ba x\n", "- **tool**: exec_command: rg -n foo\n", "- **tool**: exec_command: ls\n",
    "- **tool**: exec_command: git status --short · exec_command: git diff --stat\n", "- **tool**: write_stdin\n",
    "- **tool**: exec: const cmd = "]) check(mode.includes(want), `codex digest (code mode): line "${want}" in\n${mode}`);
  check(!mode.includes("second"), "codex digest (code mode): a cmd literal's escaped newline ends the target");
  const patchJs = (f) => js`"*** Begin Patch\n*** Add File: ${f}\n*** End Patch"`;
  codexFile(w, "mode2", [meta(p, "mode2"), msg("user", "Go"),
    custom("exec", js`const r = await tools.exec_command({cmd:"a"+b});`),
    custom("exec", js`tools.exec_command({cmd:c}); text({cmd:"y"});`),
    custom("exec", js`const r = await tools.exec_command({cmd:"rg tools.apply_patch( src"});`),
    custom("exec", js`await tools.exec_command({cmd:"ls"}); await tools.apply_patch(${patchJs("src/g.txt")});`),
    custom("exec", js`const p = ${patchJs("src/h.txt")}; await tools.apply_patch(p); await tools.apply_patch(p);`),
    custom("exec", js`await tools.exec_command({"cmd":"echo it\'s"});`),
    custom("exec", js`await tools.exec_command({"cmd":"\n  pwd\nx"});`),
    custom("exec", js`await tools.exec_command({cmd:"x"`),
    msg("assistant", "Done."),
  ]);
  const mode2 = sections(run(w, ["digest", "codex", "mode2"]).out)["Latest turns"];
  for (const want of ['- **tool**: exec: const r = await tools.exec_command({cmd:"a"+b});\n', "- **tool**: exec: tools.exec_command({cmd:c}); text(",
    "- **tool**: exec_command: rg tools.apply_patch( src\n", "- **tool**: exec_command: ls · apply_patch: src/g.txt\n",
    "- **tool**: apply_patch: src/h.txt · apply_patch\n", "- **tool**: exec_command: echo it's\n", "- **tool**: exec_command: pwd\n",
    '- **tool**: exec: await tools.exec_command({cmd:"x"\n']) check(mode2.includes(want), `codex digest (code mode, edge): line "${want}" in\n${mode2}`);
  const mid = (id) => /Ended mid-turn: (yes|no)\n/.exec(run(w, ["digest", "codex", id]).out)?.[1];
  check(mid("calm") === "no", "codex digest: ends on assistant text → not mid-turn");
  check(mid("abortA") === "yes", "codex digest: <turn_aborted> last → mid-turn");
  check(mid("abortB") === "no", "codex digest: assistant text after an abort → not mid-turn");
  check(mid("toolLast") === "yes", "codex digest: a tool call last → mid-turn");
}

// A format change must read as one: reported on list, exit 3 on digest, never "No sessions found".
function codexDrift() {
  const cases = (p) => [
    ["nometa", "no session_meta in the first 64 lines", { records: [msg("user", "No meta here"), msg("assistant", "x")] }],
    ["nomapped", "response_item records of no mapped type", { records: [meta(p, "nomapped"), item({ type: "future_kind", x: 1 }), item({ type: "other_kind" })] }],
    ["noid", "session_meta carries no string id or cwd", { records: [{ timestamp: ts(), type: "session_meta", payload: { cwd: p, source: "cli" } }, msg("user", "Hi")] }],
    ["nocwd", "session_meta carries no string id or cwd", { records: [{ timestamp: ts(), type: "session_meta", payload: { id: "nocwd", source: "cli" } }, msg("user", "Hi")] }],
    ["garbage", "no line parses to a record", { raw: "{ nope\nnope too\n" }],
    ["bigmeta", "no complete line within the first 2 MB", { records: [meta(p, "bigmeta", { pad: 2500000 }), msg("user", "Hi")] }],
    ["noinput", "user messages carry no input_text content",
      { records: [meta(p, "noinput"), item({ type: "message", role: "user", content: [{ type: "renamed_text", text: "Hi" }] }), msg("assistant", "x")] }],
  ];
  for (const [id, why] of cases("/")) {
    const w = world();
    const p = w.proj;
    const [, , own] = cases(p).find((c) => c[0] === id);
    codexFile(w, id, own.records ?? null, { raw: own.raw });
    codexFile(w, "fine", [meta(p, "fine"), msg("user", "Fine one")]);
    const r = run(w, ["list", "--json"]);
    check(r.code === 0 && json(r).map((x) => x.id).join() === "fine", `codex drift ${id}: the readable session is still listed — ${r.out}`);
    check(new RegExp(`skipped codex \\S*${id}\\.jsonl: ${why}`).test(r.err), `codex drift ${id}: reported by list — ${r.err}`);
    const d = run(w, ["digest", "codex", id]);
    check(d.code === 3 && d.err.includes(`${id}.jsonl`) && d.err.includes(why) && /line \d+/.test(d.err), `codex drift ${id}: digest exit ${d.code}, stderr "${d.err}"`);
  }
  // 64 lines of records and no session_meta among them: reported too
  const w = world();
  codexFile(w, "late", [...Array.from({ length: 70 }, () => msg("assistant", "x")), meta(w.proj, "late")]);
  check(/skipped codex \S*late\.jsonl: no session_meta in the first 64 lines/.test(run(w, ["list"]).err), "codex drift: a session_meta after line 64 is not found");
  // four bad rollouts: three lines, then a count; the readable one is still listed
  const w4 = world();
  for (const n of [1, 2, 3, 4]) codexFile(w4, `bad${n}`, null, { raw: "not json\nstill not json\n" });
  codexFile(w4, "fine", [meta(w4.proj, "fine"), msg("user", "Fine one")]);
  const r4 = run(w4, ["list", "--json"]);
  const errLines = r4.err.trim().split("\n");
  check(r4.code === 0 && json(r4).length === 1 && errLines.length === 4 && errLines[3] === "skipped codex: … and 1 more", `codex list: 3 skip lines then a count — ${r4.err}`);
}

// ── Cursor fixtures ──────────────────────────────────────────────────────────────────────────

const slug = (p) => p.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const cu = (text) => ({ role: "user", message: { content: [{ type: "text", text }] } });
const ca = (...content) => ({ role: "assistant", message: { content: content.map((c) => (typeof c === "string" ? { type: "text", text: c } : c)) } });
const cq = (q, at = "Monday, Dec 1, 2026, 10:00 AM (UTC-3)") => cu(`<timestamp>${at}</timestamp>\n<user_query>\n${q}\n</user_query>`);
const ct = (name, input) => ({ type: "tool_use", name, input });
const ended = (status = "success") => ({ type: "turn_ended", status });

// <home>/.cursor/projects/<slug of folder>/agent-transcripts/<id>/<id>.jsonl, aged `age` seconds.
function cursorFile(w, folder, id, records, { age = 3600, raw } = {}) {
  const dir = path.join(w.home, ".cursor", "projects", slug(folder), "agent-transcripts", id);
  const file = path.join(dir, `${id}.jsonl`);
  writeFile(file, raw ?? records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  setAge(file, age);
  return file;
}

function cursorList() {
  const w = world();
  const p = w.proj;
  cursorFile(w, p, "k1", [cq("First K1"), ca("ok"), ended()], { age: 3600 });
  cursorFile(w, path.join(p, "pkg"), "k2", [cq("Prompt in a subfolder"), ca("ok")], { age: 7200 });
  cursorFile(w, path.join(p, "pkg", "a", "b"), "k3", [cq("Three levels down")], { age: 5400 });
  cursorFile(w, path.join(p, "pkg", "a", "b", "c"), "deep", [cq("Four levels down")], { age: 30 });
  fs.mkdirSync(path.join(p, "pkg", "a", "b", "c"), { recursive: true });
  cursorFile(w, w.lab, "lab1", [cq("Sibling project")], { age: 30 });
  cursorFile(w, w.other, "oth", [cq("Another project")], { age: 30 });
  // a slug that merely starts with the root's, and an unrelated one
  cursorFile(w, p + "-extra", "pre", [cq("Prefix only")], { age: 30 });
  // subagents/ and compaction/ hold no sessions of their own
  writeFile(path.join(w.home, ".cursor", "projects", slug(p), "agent-transcripts", "k1", "subagents", "s1.jsonl"), JSON.stringify(cq("Subagent task")) + "\n");
  writeFile(path.join(w.home, ".cursor", "projects", slug(p), "agent-transcripts", "k1", "compaction", "c1.jsonl"), JSON.stringify(cq("Raw replay")) + "\n");
  // nothing to port: left out silently
  cursorFile(w, p, "empty", null, { age: 30, raw: "" });
  cursorFile(w, p, "oneline", null, { age: 30, raw: '{"role":"user","mess' });
  cursorFile(w, p, "assistantonly", [ca("hi"), ended()], { age: 30 });
  cursorFile(w, p, "turnsonly", [ended(), ended("error")], { age: 30 });
  const before = snapshot(path.join(w.home, ".cursor"));
  const r = run(w, ["list", "--json"]);
  check(r.code === 0 && r.err === "", `cursor list: exit ${r.code}, stderr "${r.err}"`);
  const rows = json(r);
  check(rows.map((x) => x.id).join() === "k1,k3,k2", `cursor list: ids ${rows.map((x) => x.id)}`);
  check(rows.every((x) => x.harness === "cursor"), "cursor list: harness");
  check(rows[0].title === "First K1" && rows[0].firstPrompt === "First K1", `cursor list: title is the unwrapped prompt, got "${rows[0].title}"`);
  check(snapshot(path.join(w.home, ".cursor")) === before, "cursor list: wrote into the transcripts");
  // a subfolder as the cwd still finds the project's sessions through the root's .agent-kit
  check(json(run(w, ["list", "--json"], { cwd: path.join(p, "pkg") })).length === 3, "cursor list: from a subfolder");

  const s = world();
  fs.mkdirSync(path.join(s.lab, ".agent-kit"), { recursive: true });
  cursorFile(s, s.lab, "labonly", [cq("Lab session")]);
  cursorFile(s, s.proj, "projonly", [cq("Proj session")]);
  const labRows = json(run(s, ["list", "--json"], { cwd: s.lab }));
  check(labRows.map((x) => x.id).join() === "labonly", `cursor list: proj-lab is not proj and proj is not proj-lab — ${labRows.map((x) => x.id)}`);
  const slugRule = slug("/var/folders/__/4yvhAB/T/0f-1") === "var-folders-4yvhAB-T-0f-1" && slug("/Users/u/projects/x") === "Users-u-projects-x";
  check(slugRule, "cursor list: slug rule");
}

function cursorDigest() {
  const w = world();
  const p = w.proj;
  const longOut = "x";
  const recs = [
    cu("<timestamp>Monday, Dec 1, 2026, 10:00 AM (UTC-3)</timestamp>\n<attached_files>\nINJECTED-A\n</attached_files>\n<git_status>\nINJECTED-B\n</git_status>\n<user_query>\nFirst <b>prompt</b> with a tag\n</user_query>"),
    ca("Looking.", ct("Read", { path: path.join(p, "src", "a.txt") }), ct("Shell", { command: "ls -la\nsecond line", description: "list" }),
      ct("Grep", { pattern: "needle" }), ct("Glob", { glob_pattern: "**/*.md" }), ct("TodoWrite", { merge: true, todos: [] })),
    ca(ct("StrReplace", { path: path.join(p, "src", "a.txt"), old_string: "a", new_string: "b" }), ct("Write", { path: path.join(p, "src", "b.txt"), contents: "x" }),
      ct("Delete", { path: path.join(p, "src", "old.txt") }), ct("Write", { path: path.join(w.other, "z.txt"), contents: "x" }), ct("Read", { path: path.join(p, "src", "r.txt") })),
    cu("<timestamp>Monday, Dec 1, 2026, 10:05 AM (UTC-3)</timestamp>\n<image_files>\nimg.png\n</image_files>\n<user_query>\nSecond prompt\n</user_query>"),
    cu("<agent_skills>\nSKILL-TEXT\n</agent_skills>"),
    cu("Plain text prompt, no wrapper"),
    { role: "assistant", message: { content: "not an array" } },
    ca("Done."),
    ended(),
  ];
  const lines = recs.map((r) => JSON.stringify(r));
  lines.splice(3, 0, "{ not json");
  cursorFile(w, p, "dg", null, { raw: lines.join("\n") + "\n" });
  // a record that parses and maps nothing is ignored, not counted
  writeFile(path.join(w.home, ".cursor", "projects", slug(p), "agent-transcripts", "dg", "subagents", "s1.jsonl"), "{}\n");
  writeFile(path.join(w.home, ".cursor", "projects", slug(p), "agent-transcripts", "dg", "subagents", "s2.jsonl"), "{}\n");
  cursorFile(w, p, "tags", [
    cu('<agent-skills>HYPH</agent-skills>\n<user_query>real one</user_query>'),
    cu('<dyn_tool-2 kind="x" n=\'3\'>ATTR</dyn_tool-2>\n<Upper_Case>UP</Upper_Case>\n<user_query>second</user_query>'),
    cu("<attached_files>\nUNCLOSED, swallows the rest\nand the next words"),
    ca("ok"), ended()]);
  cursorFile(w, p, "crlf", null, { raw: [cq("Windows prompt"), ca("Fine."), ended()].map((r) => JSON.stringify(r)).join("\r\n") + "\r\n" });
  cursorFile(w, p, "calm", [cq("Hello"), ca("Done."), ended()]);
  cursorFile(w, p, "userlast", [cq("Hello"), ca("Working"), cq("Another one")]);
  cursorFile(w, p, "errend", [cq("Hello"), ca("Working", ct("Shell", { command: "x" })), ended("error")]);
  cursorFile(w, p, "okend", [cq("Hello"), ca("Working", ct("Shell", { command: "x" })), ended("success")]);

  const r = run(w, ["digest", "cursor", "dg"]);
  check(r.code === 0, `cursor digest: exit ${r.code} — ${r.err}`);
  const out = r.out;
  check(out.startsWith("# Digest — cursor session dg\n"), "cursor digest: title line");
  check(out.split("\n")[1] === `Folder: ${p} · Branch: unknown · Started: Monday, Dec 1, 2026, 10:00 AM (UTC-3) · Last activity: ${/Last activity: (\S+) ·/.exec(out)?.[1]} · Ended mid-turn: no`,
    `cursor digest: header line\n${out.split("\n")[1]}`);
  const s = sections(out);
  check(s["First prompts"] === "1. First <b>prompt</b> with a tag\n2. Second prompt\n3. Plain text prompt, no wrapper", `cursor digest: first prompts\n${s["First prompts"]}`);
  check(!/INJECTED-|SKILL-TEXT|<user_query>|<timestamp>|<image_files>/.test(out), "cursor digest: wrapper text leaked");
  const turns = s["Latest turns"];
  for (const want of ["- **tool**: Read: " + path.join(p, "src", "a.txt"), "- **tool**: Shell: ls -la", "- **tool**: Grep: needle", "- **tool**: Glob: **/*.md",
    '- **tool**: TodoWrite: {"merge":true,"todos":[]}', "- **assistant**: Done."]) check(turns.includes(want), `cursor digest: line "${want}"\n${turns}`);
  check(!turns.includes("second line"), "cursor digest: a command target is its first line");
  check(s["Files touched"] === ["- src/a.txt", "- src/b.txt", "- src/old.txt", `- ${path.join(w.other, "z.txt")}`].join("\n"), `cursor digest: files\n${s["Files touched"]}`);
  const d = droppedOf(out);
  check(d.injected === 3 && d.images === 1 && d["tool-output-not-recorded"] === 10 && d.malformed === 2 && d.subagent === 2, `cursor digest: dropped ${JSON.stringify(d)}`);
  check(!("cut" in d) && !("over-budget" in d), "cursor digest: nothing cut under the default budget");
  const mid = (id) => /Ended mid-turn: (yes|no)\n/.exec(run(w, ["digest", "cursor", id]).out)?.[1];
  check(mid("calm") === "no", "cursor digest: assistant last → not mid-turn");
  check(mid("userlast") === "yes", "cursor digest: a user record last → mid-turn");
  check(mid("errend") === "yes", "cursor digest: turn_ended error after the last role record → mid-turn");
  check(mid("okend") === "no", "cursor digest: turn_ended success → not mid-turn");
  check(mid("dg") === "no", "cursor digest: a malformed record between is not a role record");
  const t = run(w, ["digest", "cursor", "tags"]);
  check(t.code === 0 && sections(t.out)["First prompts"] === "1. real one\n2. second", `cursor digest: hyphenated, attributed and upper-case tags unwrap — ${t.err}\n${sections(t.out)["First prompts"]}`);
  check(!/HYPH|ATTR|UP\b|UNCLOSED|<agent-skills>/.test(t.out) && droppedOf(t.out).injected === 4, `cursor digest: wrapper text leaked or miscounted ${JSON.stringify(droppedOf(t.out))}`);
  check(!/Latest turns[\s\S]*UNCLOSED/.test(t.out), "cursor digest: an unclosed leading tag yields no event");
  const c = run(w, ["digest", "cursor", "crlf"]);
  check(c.code === 0 && sections(c.out)["First prompts"] === "1. Windows prompt" && !("malformed" in droppedOf(c.out)), `cursor digest: CRLF lines — ${c.err}`);
  check(run(w, ["digest", "cursor", "nope"]).code === 2, "cursor digest: unknown id → exit 2");
}

function cursorDrift() {
  const cases = [
    ["garbage", "no line parses to a record", { raw: "{ nope\nnope too\n" }],
    ["norole", "no record carries a role with array message content, and none is a turn_ended", { records: [{ kind: "x", data: 1 }, { kind: "y" }] }],
    ["noquery", "user records carry no <user_query> and no plain-text prompt", { records: [cu("<attached_files>x</attached_files>"), cu("<agent-skills>y</agent-skills>"), ca("hi"), ended()] }],
    ["nocontent", "role records carry no array message content", { records: [{ role: "user", message: { text: "Hi" } }, { role: "assistant", message: { content: "s" } }, ended()] }],
  ];
  for (const [id, why, own] of cases) {
    const w = world();
    cursorFile(w, w.proj, id, own.records ?? null, { raw: own.raw });
    cursorFile(w, w.proj, "fine", [cq("Fine one"), ca("ok")]);
    const r = run(w, ["list", "--json"]);
    check(r.code === 0 && json(r).map((x) => x.id).join() === "fine", `cursor drift ${id}: the readable session is still listed — ${r.out}`);
    check(new RegExp(`skipped cursor \\S*${id}\\.jsonl: ${why}`).test(r.err), `cursor drift ${id}: reported by list — ${r.err}`);
    const d = run(w, ["digest", "cursor", id]);
    check(d.code === 3 && d.err.includes(`${id}.jsonl`) && d.err.includes(why) && /line \d+/.test(d.err), `cursor drift ${id}: digest exit ${d.code}, stderr "${d.err}"`);
  }
}

// ── VS Code fixtures ─────────────────────────────────────────────────────────────────────────

const VS_MAC = ["Library", "Application Support", "Code", "User"];
const VS_LINUX_INSIDERS = [".config", "Code - Insiders", "User"];
const vs0 = (v) => ({ kind: 0, v });
const vsSet = (k, v) => ({ kind: 1, k, v });
const vsPush = (k, v, i) => ({ kind: 2, k, v, ...(i === undefined ? {} : { i }) });
const vsReq = (text, response = [], extra = {}) => ({ timestamp: 1796000001000, message: { text }, response, ...extra });
const vsText = (value) => ({ value });

// <home>/<user dir>/workspaceStorage/<hash of folder>/{workspace.json,chatSessions/<id>.<ext>}, aged `age` seconds.
function vscodeFile(w, folder, id, records, { age = 3600, raw, user = VS_MAC, ext = "jsonl", workspace } = {}) {
  const dir = path.join(w.home, ...user, "workspaceStorage", slug(folder));
  writeFile(path.join(dir, "workspace.json"), workspace ?? JSON.stringify({ folder: pathToFileURL(folder).href }));
  const file = path.join(dir, "chatSessions", `${id}.${ext}`);
  writeFile(file, raw ?? (ext === "json" ? JSON.stringify(records) : records.map((r) => JSON.stringify(r)).join("\n") + "\n"));
  setAge(file, age);
  return file;
}
const vsSimple = (text, extra = {}) => [vs0({ version: 3, creationDate: 1796000000000, requests: [vsReq(text, [vsText("ok")], { result: {} })], ...extra })];

function vscodeList() {
  const w = world();
  const p = w.proj;
  const spaced = path.join(p, "my pkg");
  fs.mkdirSync(spaced, { recursive: true });
  vscodeFile(w, p, "v1", vsSimple("First V1", { customTitle: "Custom title" }), { age: 3600 });
  vscodeFile(w, path.join(p, "pkg"), "v2", vsSimple("In a subfolder"), { age: 7200, user: VS_LINUX_INSIDERS });
  vscodeFile(w, spaced, "v3", vsSimple("Escaped folder URI"), { age: 5400 });
  // the older snapshot of an id loses to its .jsonl
  vscodeFile(w, p, "dup", vsSimple("From the jsonl"), { age: 4000 });
  vscodeFile(w, p, "dup", vsSimple("From the snapshot")[0].v, { age: 4000, ext: "json" });
  vscodeFile(w, p, "snap", vsSimple("Snapshot only")[0].v, { age: 4100, ext: "json" });
  // other folders: a sibling sharing the name prefix, another project, a prefix-only name
  vscodeFile(w, w.lab, "lab1", vsSimple("Sibling project"), { age: 30 });
  vscodeFile(w, w.other, "oth", vsSimple("Another project"), { age: 30 });
  vscodeFile(w, p + "-extra", "pre", vsSimple("Prefix only"), { age: 30 });
  // nothing to port, and not this project's: all left out without a word
  vscodeFile(w, p, "empty", null, { age: 30, raw: "" });
  vscodeFile(w, p, "oneline", null, { age: 30, raw: '{"kind":0,"v":{"requ' });
  vscodeFile(w, p, "norequests", [vs0({ version: 3, requests: [] })], { age: 30 });
  vscodeFile(w, p, "blankprompt", vsSimple("   "), { age: 30 });
  vscodeFile(w, p, "multiroot", vsSimple("Multi-root"), { age: 30, user: VS_LINUX_INSIDERS, workspace: JSON.stringify({ workspace: pathToFileURL(path.join(p, "a.code-workspace")).href }) });
  vscodeFile(w, p, "nofolder", vsSimple("No folder"), { age: 30, user: VS_LINUX_INSIDERS, workspace: "{}" });
  vscodeFile(w, p, "badws", vsSimple("Bad workspace.json"), { age: 30, user: VS_LINUX_INSIDERS, workspace: "{ nope" });
  const before = snapshot(path.join(w.home, "Library")) + snapshot(path.join(w.home, ".config"));
  const r = run(w, ["list", "--json"]);
  check(r.code === 0 && r.err === "", `vscode list: exit ${r.code}, stderr "${r.err}"`);
  const rows = json(r);
  check(rows.map((x) => x.id).join() === "v1,dup,snap,v3,v2", `vscode list: ids ${rows.map((x) => x.id)}`);
  check(rows.every((x) => x.harness === "vscode"), "vscode list: harness");
  check(rows[0].title === "Custom title" && rows[0].firstPrompt === "First V1", `vscode list: customTitle is the title, got "${rows[0].title}"`);
  check(rows.find((x) => x.id === "dup")?.firstPrompt === "From the jsonl", "vscode list: the .jsonl wins over the .json of one id");
  check(rows.find((x) => x.id === "v2")?.title === "In a subfolder", "vscode list: no customTitle → first prompt");
  check(snapshot(path.join(w.home, "Library")) + snapshot(path.join(w.home, ".config")) === before, "vscode list: wrote into the user dirs");
  check(json(run(w, ["list", "--json"], { cwd: path.join(p, "pkg") })).length === 5, "vscode list: from a subfolder");
  // proj-lab is not proj and proj is not proj-lab
  const s = world();
  vscodeFile(s, s.lab, "labonly", vsSimple("Lab session"));
  vscodeFile(s, s.proj, "projonly", vsSimple("Proj session"));
  const labRows = json(run(s, ["list", "--json"], { cwd: s.lab }));
  check(labRows.map((x) => x.id).join() === "labonly", `vscode list: proj-lab is not proj — ${labRows.map((x) => x.id)}`);
  check(json(run(s, ["list", "--json"])).map((x) => x.id).join() === "projonly", "vscode list: proj is not proj-lab");
}

function vscodeDigest() {
  const w = world();
  const p = w.proj;
  const tool = (toolId, extra = {}) => ({ kind: "toolInvocationSerialized", toolId, ...extra });
  const req1 = vsReq("First prompt", [
    { kind: "mcpServersStarting" },
    { kind: "thinking", value: "hmm" },
    { kind: "thinking", value: "hmm again" },
    vsText("Looking "),
    { kind: "inlineReference", inlineReference: {} },
    vsText("around."),
    tool("run_in_terminal", { toolSpecificData: { kind: "terminal", commandLine: { original: "ls -la\nsecond line" } }, invocationMessage: { value: "Running `ls -la`" } }),
    tool("copilot_readFile", { invocationMessage: { value: `Reading [](${pathToFileURL(path.join(p, "src", "a.txt")).href})` } }),
    tool("copilot_findFiles", { invocationMessage: `Reading [](${pathToFileURL(path.join(w.other, "z.txt")).href})` }),
    tool("copilot_memory", { invocationMessage: "no path in here" }),
    tool("hidden", { subAgentInvocationId: "s1" }),
    { kind: "textEditGroup", uri: { path: path.join(p, "src", "b.txt") } },
    { kind: "textEditGroup", uri: { path: path.join(w.other, "z.txt") } },
    { kind: "undoStop" },
    { kind: "somethingNew", value: "ignored, never counted" },
    vsText("Done."),
  ]);
  const req2 = vsReq("Second prompt", [vsText("Working on it")]);
  const lines = [
    vs0({ version: 3, creationDate: 1796000000000, requests: [req1] }),
    vsSet(["requests", 0, "result"], { timings: {} }),
    vsPush(["requests"], [vsReq("Discarded", [vsText("never seen")])]),
    vsPush(["requests"], [{ timestamp: 1796000002000, response: [] }, req2], 1),
  ].map((r) => JSON.stringify(r));
  lines.splice(2, 0, "{ not json");
  vscodeFile(w, p, "dg", null, { raw: lines.join("\n") + '\n{"kind":1,"k":["requ' });
  // a negative or fractional truncation index is one malformed record, and the log still reads
  vscodeFile(w, p, "badi", [...vsSimple("Bad index"), vsPush(["requests"], [], -1), vsPush(["requests"], [], 0.5)]);

  const r = run(w, ["digest", "vscode", "dg"]);
  check(r.code === 0, `vscode digest: exit ${r.code} — ${r.err}`);
  const out = r.out;
  check(out.startsWith("# Digest — vscode session dg\n"), "vscode digest: title line");
  check(out.split("\n")[1] === `Folder: ${p} · Branch: unknown · Started: ${new Date(1796000000000).toISOString()} · Last activity: ${/Last activity: (\S+) ·/.exec(out)?.[1]} · Ended mid-turn: yes`,
    `vscode digest: header line\n${out.split("\n")[1]}`);
  const s = sections(out);
  check(s["First prompts"] === "1. First prompt\n2. Second prompt", `vscode digest: first prompts\n${s["First prompts"]}`);
  check(!/Discarded|never seen|ignored, never counted|hmm/.test(out), "vscode digest: truncated or ignored content leaked");
  const turns = s["Latest turns"].split("\n");
  for (const want of ["- **assistant**: Looking around.", "- **tool**: run_in_terminal: ls -la", `- **tool**: copilot_readFile: ${path.join("src", "a.txt")}`,
    `- **tool**: copilot_findFiles: ${path.join(w.other, "z.txt")}`, "- **tool**: copilot_memory", "- **assistant**: Done.", "- **assistant**: Working on it"]) {
    check(turns.includes(want), `vscode digest: line "${want}"\n${s["Latest turns"]}`);
  }
  check(!out.includes("second line") && !out.includes("hidden"), "vscode digest: a command target is its first line; a subagent part is not an event");
  check(s["Files touched"] === ["- src/b.txt", `- ${path.join(w.other, "z.txt")}`].join("\n"), `vscode digest: files\n${s["Files touched"]}`);
  const d = droppedOf(out);
  check(d.reasoning === 2 && d.subagent === 1 && d.malformed === 3 && d["partial-last-line"] === 1, `vscode digest: dropped ${JSON.stringify(d)}`);
  const bi = run(w, ["digest", "vscode", "badi"]);
  check(bi.code === 0 && droppedOf(bi.out).malformed === 2 && sections(bi.out)["First prompts"] === "1. Bad index", `vscode digest: bad kind 2 index — exit ${bi.code}, ${bi.err}`);
  // inline references stay in the sentence, in backticks; fences with nothing inside go, a fence with content stays
  const uri = (f) => ({ $mid: 1, fsPath: f, path: f, scheme: "file" });
  const ref = (inlineReference, extra = {}) => ({ kind: "inlineReference", ...extra, inlineReference });
  const refs = vsReq("Refs", [
    vsText("Use "),
    ref({ name: "add", kind: 12, containerName: "", location: { range: {}, uri: uri(path.join(p, "math.js")) } }),
    vsText(", "),
    ref(uri(path.join(p, "pkg", "Foo.java")), { name: "pkg/Foo.java" }),
    vsText(", "),
    ref({ uri: uri(path.join(p, "rfc", "R.md")), range: {} }, { name: "rfc/R.md#L67" }),
    vsText(", edit "),
    ref(uri(path.join(p, "math.js"))),
    vsText(" not "),
    ref(uri(path.join(w.other, "z.txt"))),
    vsText(" or "),
    ref({}),
    vsText(" now."),
    { kind: "undoStop" },
    { kind: "codeblockUri", uri: uri(path.join(p, "math.js")) },
    { kind: "textEditGroup", uri: { path: path.join(p, "math.js") } },
    vsText("\n```\n\n```\n"),
    vsText("Then:\n```js\nlet a = 1;\n```\nend."),
    tool("copilot_readFile"),
    vsText("\n```\n\n```\n"),
  ], { result: {} });
  vscodeFile(w, p, "refs", [vs0({ version: 3, requests: [refs] })]);
  const rf = run(w, ["digest", "vscode", "refs"]);
  check(rf.code === 0, `vscode refs: exit ${rf.code} — ${rf.err}`);
  const rs = sections(rf.out);
  const want = `Use \`add\`, \`pkg/Foo.java\`, \`rfc/R.md#L67\`, edit \`math.js\` not \`${path.join(w.other, "z.txt")}\` or  now.`;
  check(rs["Latest turns"].includes(want), `vscode refs: sentence\n${rs["Latest turns"]}`);
  check(rs["Latest turns"].includes("let a = 1;") && !/```\s*\n?\s*```/.test(rs["Latest turns"]), `vscode refs: fences\n${rs["Latest turns"]}`);
  check(rs["Files touched"] === "- math.js" && droppedOf(rf.out).malformed === 1, `vscode refs: files ${rs["Files touched"]}, dropped ${JSON.stringify(droppedOf(rf.out))}`);
  check(rs["Latest turns"].split("\n").filter((l) => l.startsWith("- **assistant**")).length === 1, `vscode refs: an event of only empty fences is not emitted\n${rs["Latest turns"]}`);
  // fences: only a block with nothing inside goes; neighbours, a longer outer fence and an unclosed opener stay whole
  const blocks = ["```js\na\n```\n\n```py\nb\n```", "```js\na\n```\n```py\nb\n```", "````md\n```\n\n```\n````"];
  const fenced = vsReq("Fences", [
    vsText(`A\n${blocks[0]}\nB\n${blocks[1]}\nC\n${blocks[2]}\nD\n`),
    vsText("```js\n\n```\nE\n```\nF"),
    tool("copilot_readFile"),
    // the references' own paths, with no names: location, bare path, bare fsPath; and a label holding a backtick
    vsText("See "),
    ref({ location: { uri: uri(path.join(p, "x", "loc.js")) } }),
    vsText(" "),
    ref({ path: path.join(p, "only.js") }),
    vsText(" "),
    ref({ fsPath: path.join(p, "fs.js") }),
    vsText(" "),
    ref({ name: "a`b" }),
    vsText(" "),
    ref({ name: "`c" }),
  ], { result: {} });
  vscodeFile(w, p, "fences", [vs0({ version: 3, requests: [fenced] })]);
  const fd = run(w, ["digest", "vscode", "fences"]);
  const ft = sections(fd.out)["Latest turns"];
  const ind = (t) => t.replace(/\n/g, "\n  "); // the digest indents a turn's continuation lines
  check(fd.code === 0 && ft.includes(ind(`A\n${blocks[0]}\nB\n${blocks[1]}\nC\n${blocks[2]}\nD\n`)), `vscode fences: blocks must survive byte for byte\n${ft}`);
  check(ft.includes("\n  E\n  ```\n  F") && !ft.includes("```js\n\n```"), `vscode fences: empty fence with an info string goes, an unclosed one stays\n${ft}`);
  check(ft.includes(`See \`${path.join("x", "loc.js")}\` \`only.js\` \`fs.js\` \`\`a\`b\`\` \`\` \`c \`\``), `vscode fences: reference paths and backtick labels\n${ft}`);
  // a last request with a result is not mid-turn; a .json snapshot reads like the log
  vscodeFile(w, p, "calm", vsSimple("Hello"));
  check(/Ended mid-turn: no\n/.test(run(w, ["digest", "vscode", "calm"]).out), "vscode digest: last request has a result → not mid-turn");
  vscodeFile(w, p, "snap", vsSimple("From a snapshot")[0].v, { ext: "json" });
  const sn = run(w, ["digest", "vscode", "snap"]);
  check(sn.code === 0 && sections(sn.out)["First prompts"] === "1. From a snapshot", `vscode digest: .json snapshot — ${sn.err}`);
  check(run(w, ["digest", "vscode", "nope"]).code === 2, "vscode digest: unknown id → exit 2");
}

function vscodeDrift() {
  const cases = [
    ["badkind", "unknown change kind 3", { records: [vs0({ requests: [vsReq("Hi")] }), { kind: 3, k: [], v: 1 }] }],
    ["garbage", "no line parses to a record", { raw: "{ nope\nnope too\n" }],
    ["nostate", "no kind 0 record carries the state", { records: [vsSet(["requests"], []), vsSet(["x"], 1)] }],
    ["norequests", "the replayed state has no requests array", { records: [vs0({ version: 3 })] }],
    ["notext", "no request carries a string message.text", { records: [vs0({ requests: [{ message: {} }, { message: { text: 5 } }] })] }],
    ["badsnap", "the snapshot does not parse", { raw: "{ nope", ext: "json" }],
  ];
  for (const [id, why, own] of cases) {
    const w = world();
    vscodeFile(w, w.proj, id, own.records ?? null, { raw: own.raw, ext: own.ext });
    vscodeFile(w, w.proj, "fine", vsSimple("Fine one"));
    const r = run(w, ["list", "--json"]);
    check(r.code === 0 && json(r).map((x) => x.id).join() === "fine", `vscode drift ${id}: the readable chat is still listed — ${r.out}`);
    check(new RegExp(`skipped vscode [^\\n]*${id}\\.jsonl?: ${why}`).test(r.err), `vscode drift ${id}: reported by list — ${r.err}`);
    const d = run(w, ["digest", "vscode", id]);
    check(d.code === 3 && d.err.includes(`${id}.json`) && d.err.includes(why) && /line \d+/.test(d.err), `vscode drift ${id}: digest exit ${d.code}, stderr "${d.err}"`);
  }
}

// ── Antigravity fixtures ─────────────────────────────────────────────────────────────────────

let sqlite = null;
try {
  const warn = process.emitWarning;
  process.emitWarning = () => {};
  sqlite = await import("node:sqlite");
  process.emitWarning = warn;
} catch {}
if (!sqlite) console.log("antigravity: node:sqlite is missing here, so the SQLite-map cases are skipped (the JSON fallback cases still run)");

const agyReq = (text, extra = "") => `<USER_REQUEST>\n${text}\n</USER_REQUEST>${extra}`;
const AGY_META = "\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-01T10:00:00-03:00.\n</ADDITIONAL_METADATA>";
const AGY_SETTING = "\n<USER_SETTINGS_CHANGE>\nINJECTED-SETTING\n</USER_SETTINGS_CHANGE>";
let agyStep = 0;
const agyBase = (source, type, extra) => ({ step_index: agyStep++, source, type, status: "DONE", created_at: ts(), ...extra });
const au = (text, extra) => agyBase("USER_EXPLICIT", "USER_INPUT", { content: agyReq(text, extra) });
const ap = (content, calls, extra) => agyBase("MODEL", "PLANNER_RESPONSE", { content, tool_calls: calls, ...extra });
const ag = (content, status = "DONE") => ({ ...agyBase("MODEL", "GENERIC", { content }), status });
const asys = () => agyBase("SYSTEM", "SYSTEM_MESSAGE", { content: "INJECTED-SYSTEM" });
const acall = (name, args) => ({ name, args });

const agyDir = (w, app) => path.join(w.home, ".gemini", app);
function agyTranscript(w, app, id, c) {
  const logs = path.join(agyDir(w, app), "brain", id, ".system_generated", "logs");
  const text = c.raw ?? c.records.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const file = path.join(logs, c.only === "transcript" ? "transcript.jsonl" : "transcript_full.jsonl");
  writeFile(file, text);
  setAge(file, c.age ?? 3600);
}
// Conversations in one app-data folder: { id, folder, records | raw, title, depth, parent, age, only }.
// "db" writes the SQLite map; "json" writes cache/last_conversations.json, the latest conversation per folder.
function agyPlace(w, convs, { mode = "db", app = "antigravity-cli" } = {}) {
  for (const c of convs) agyTranscript(w, app, c.id, c);
  if (mode === "json") {
    const map = {};
    for (const c of convs) if (!c.depth) map[c.folder] = c.id;
    writeFile(path.join(agyDir(w, app), "cache", "last_conversations.json"), JSON.stringify(map));
    return;
  }
  fs.mkdirSync(agyDir(w, app), { recursive: true });
  const db = new sqlite.DatabaseSync(path.join(agyDir(w, app), "conversation_summaries.db"));
  db.exec(
    "CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT '', workspace_uris text NOT NULL, " +
      "nesting_depth integer NOT NULL DEFAULT 0, parent_conversation_id text NOT NULL DEFAULT '')"
  );
  const ins = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)");
  for (const c of convs) {
    const uris = [...(c.also ?? []), c.folder].map((f) => pathToFileURL(f).href);
    ins.run(c.id, c.title ?? "", JSON.stringify(uris), c.depth ?? 0, c.parent ?? "");
  }
  db.close();
}
const agyIds = (r) => json(r).map((x) => x.id).join();
const agyNote = /^note antigravity: [^\n]*listing only the latest conversation per folder\n$/;

function antigravityList() {
  const simple = (text) => [au(text, AGY_META), ap("ok")];
  if (sqlite) {
    const w = world();
    const p = w.proj;
    agyPlace(w, [
      { id: "a1", folder: p, records: simple("First A1"), title: "Custom title", age: 3600 },
      { id: "a2", folder: path.join(p, "pkg"), records: simple("In a subfolder"), age: 7200 },
      { id: "a3", folder: path.join(p, "pkg", "a", "b", "c"), records: simple("Deep down"), age: 9000 },
      { id: "sub", folder: p, records: simple("Subagent task"), depth: 1, parent: "a1", age: 30 },
      { id: "lab1", folder: w.lab, records: simple("Sibling project"), age: 30 },
      { id: "oth", folder: w.other, records: simple("Another project"), age: 30 },
      { id: "multi", folder: p, also: [w.other], records: simple("Two folders"), age: 8000 },
      { id: "empty", folder: p, raw: "", age: 30 },
      { id: "oneline", folder: p, raw: '{"step_index":0,"sou', age: 30 },
      { id: "noinput", folder: p, records: [ap("hello")], age: 30 },
      { id: "blankreq", folder: p, records: [au("   ")], age: 30 },
      { id: "plain", folder: p, records: simple("Only the older transcript"), only: "transcript", age: 4000 },
    ]);
    // a second app-data folder is read the same way
    agyPlace(w, [{ id: "i1", folder: p, records: simple("From the IDE"), age: 5400 }], { app: "antigravity-ide" });
    const before = snapshot(path.join(w.home, ".gemini"));
    const r = run(w, ["list", "--json"]);
    check(r.code === 0 && r.err === "", `antigravity list: exit ${r.code}, stderr "${r.err}"`);
    check(agyIds(r) === "a1,plain,i1,a2,multi,a3", `antigravity list: ids ${agyIds(r)}`);
    const rows = json(r);
    check(rows.every((x) => x.harness === "antigravity"), "antigravity list: harness");
    check(rows[0].title === "Custom title" && rows[0].firstPrompt === "First A1", `antigravity list: the summary title wins, got "${rows[0].title}"`);
    check(rows.find((x) => x.id === "a2")?.title === "In a subfolder", "antigravity list: no title → the first prompt");
    check(!rows.some((x) => x.id === "sub"), "antigravity list: a subagent row is left out");
    check(snapshot(path.join(w.home, ".gemini")) === before, "antigravity list: wrote into the app data");
    check(json(run(w, ["list", "--json"], { cwd: path.join(p, "pkg") })).length === 6, "antigravity list: from a subfolder");

    const s = world();
    agyPlace(s, [
      { id: "labonly", folder: s.lab, records: simple("Lab session") },
      { id: "projonly", folder: s.proj, records: simple("Proj session") },
      { id: "prefix", folder: s.proj + "-extra", records: simple("Prefix only") },
    ]);
    check(agyIds(run(s, ["list", "--json"], { cwd: s.lab })) === "labonly", "antigravity list: proj-lab is not proj");
    check(agyIds(run(s, ["list", "--json"])) === "projonly", "antigravity list: proj is not proj-lab");
  }

  // the JSON fallback: the latest conversation per folder, and one note
  const j = world();
  const jp = j.proj;
  const simpleJ = (t) => [au(t), ap("ok")];
  const convs = [
    { id: "j1", folder: jp, records: simpleJ("Latest in proj"), age: 3600 },
    { id: "j2", folder: path.join(jp, "pkg"), records: simpleJ("Latest in pkg"), age: 7200 },
    { id: "jl", folder: j.lab, records: simpleJ("Sibling"), age: 30 },
    { id: "jo", folder: j.other, records: simpleJ("Elsewhere"), age: 30 },
    { id: "jx", folder: jp + "-extra", records: simpleJ("Prefix only"), age: 30 },
  ];
  agyPlace(j, convs, { mode: "json" });
  let r = run(j, ["list", "--json"]);
  check(r.code === 0 && agyIds(r) === "j1,j2", `antigravity fallback: ids ${agyIds(r)} — ${r.err}`);
  check(agyNote.test(r.err) && r.err.split("\n").filter((l) => l.startsWith("note antigravity")).length === 1, `antigravity fallback: one note, got "${r.err}"`);
  check(agyIds(run(j, ["list", "--json"], { cwd: j.lab })) === "jl", "antigravity fallback: proj-lab is not proj");
  r = run(j, ["list"]);
  check(r.code === 0 && /^antigravity {2}j1 /.test(r.out), "antigravity fallback: plain list");
  // no app data at all: silent
  r = run(world(), ["list", "--json"]);
  check(r.code === 0 && r.err === "" && r.out.trim() === "[]", `antigravity: no app data → silent, got "${r.err}"`);

  // a Node without node:sqlite, and a DB that cannot be read, both fall back
  if (sqlite) {
    const f = world();
    agyPlace(f, [
      { id: "old", folder: f.proj, records: simpleJ("Older"), age: 7200 },
      { id: "new", folder: f.proj, records: simpleJ("Newer"), age: 3600 },
    ]);
    const jsonOnly = path.join(agyDir(f, "antigravity-cli"), "cache", "last_conversations.json");
    writeFile(jsonOnly, JSON.stringify({ [f.proj]: "new" }));
    check(agyIds(run(f, ["list", "--json"])) === "new,old", "antigravity: the SQLite map lists both conversations");
    r = run(f, ["list", "--json"], { env: { AGENT_KIT_NO_NODE_SQLITE: "1" } });
    check(agyIds(r) === "new" && /^note antigravity: node:sqlite unavailable — listing only the latest conversation per folder\n$/.test(r.err), `antigravity: forced fallback — ${agyIds(r)} / "${r.err}"`);
    writeFile(path.join(agyDir(f, "antigravity-cli"), "conversation_summaries.db"), "not a database");
    r = run(f, ["list", "--json"]);
    check(agyIds(r) === "new" && /^note antigravity: conversation_summaries\.db unreadable [^\n]*latest conversation per folder\nskipped antigravity \S*conversation_summaries\.db: /.test(r.err), `antigravity: an unreadable DB falls back and is reported — ${agyIds(r)} / "${r.err}"`);
  }
}

function antigravityDigest() {
  const w = world();
  const p = w.proj;
  const abs = (f) => path.join(p, f);
  const dg = [
    au("First prompt", AGY_META + AGY_SETTING),
    ap("Looking around.", [
      acall("run_command", { CommandLine: "ls -la\nsecond line", WaitMsBeforeAsync: 100 }),
      acall("read_file", { Path: abs("src/a.txt") }),
      acall("write_file", { Path: abs("src/b.txt"), Content: "HIDDEN-CONTENT", Overwrite: true }),
      acall("edit_file", { Path: path.join(w.other, "z.txt"), Target: "HIDDEN-A", Replacement: "HIDDEN-B" }),
      acall("replace_file_content", { TargetFile: abs("src/old.txt") }),
      acall("send_message", { Message: "hi", Recipient: "x" }),
    ], { thinking: "HIDDEN-THOUGHT" }),
    ag("out1\nout2"),
    ag("boom", "ERROR"),
    asys(),
    au("Second prompt"),
    ap("Done."),
  ];
  const lines = dg.map((r) => JSON.stringify(r));
  lines.splice(3, 0, "{ not json");
  const convs = [
    { id: "dg", folder: p, raw: lines.join("\n") + '\n{"step_index":99,"sou', age: 3600 },
    { id: "calm", folder: path.join(p, "calm"), records: [au("Hello"), ap("Done.")] },
    { id: "userlast", folder: path.join(p, "userlast"), records: [au("Hello"), ap("Working"), au("Another one")] },
    { id: "toolend", folder: path.join(p, "toolend"), records: [au("Hello"), ap("", [acall("run_command", { CommandLine: "x" })])] },
    { id: "errend", folder: path.join(p, "errend"), records: [au("Hello"), { ...ap("Working"), status: "ERROR" }] },
    { id: "denied", folder: path.join(p, "denied"), records: [au("Hello"), ap("", [acall("write_file", { Path: abs("src/x.txt"), Content: "c" })]), ag("refused", "ERROR"),
      ap("", [acall("write_file", { Path: abs("src/y.txt"), Content: "c" }), acall("edit_file", { Path: abs("src/z.txt"), Target: "a", Replacement: "b" })]), ag("ok"), ag("no", "ERROR"), ap("done")] },
    { id: "plainargs", folder: path.join(p, "plainargs"), only: "transcript", records: [au("Hello"), ap("", [{ name: "write_file", args: JSON.stringify({ Path: abs("src/s.txt") }) }]), ap("ok")] },
  ];
  const mode = sqlite ? "db" : "json";
  if (sqlite) convs.push(
    { id: "k1", folder: p, records: [au("Child one")], depth: 1, parent: "dg" },
    { id: "k2", folder: p, records: [au("Child two")], depth: 1, parent: "dg" },
  );
  agyPlace(w, convs, { mode });
  const r = run(w, ["digest", "antigravity", "dg"]);
  check(r.code === 0, `antigravity digest: exit ${r.code} — ${r.err}`);
  const out = r.out;
  const s = sections(out);
  check(out.startsWith("# Digest — antigravity session dg\n"), "antigravity digest: title line");
  check(out.split("\n")[1].startsWith(`Folder: ${p} · Branch: unknown · Started: 2026-12-01T10:`) && / Ended mid-turn: no$/.test(out.split("\n")[1]),
    `antigravity digest: header line\n${out.split("\n")[1]}`);
  check(s["First prompts"] === "1. First prompt\n2. Second prompt", `antigravity digest: first prompts\n${s["First prompts"]}`);
  check(!/INJECTED-|HIDDEN-|ADDITIONAL_METADATA|USER_REQUEST/.test(out), "antigravity digest: injected, reasoning or tool content leaked");
  const turns = s["Latest turns"].split("\n");
  for (const want of ["- **assistant**: Looking around.", "- **tool**: run_command: ls -la", `- **tool**: read_file: ${abs("src/a.txt")}`,
    `- **tool**: write_file: ${abs("src/b.txt")}`, '- **tool**: send_message: {"Message":"hi","Recipient":"x"}',
    "- **output**: out1", "- **error**: boom", "- **assistant**: Done."]) {
    check(turns.includes(want), `antigravity digest: line "${want}"\n${s["Latest turns"]}`);
  }
  check(!s["Latest turns"].includes("second line"), "antigravity digest: a command target is its first line");
  check(s["Files touched"] === ["- src/b.txt", `- ${path.join(w.other, "z.txt")}`, "- src/old.txt"].join("\n"), `antigravity digest: files\n${s["Files touched"]}`);
  const d = droppedOf(out);
  check(d.reasoning === 1 && d.injected === 3 && d.malformed === 1 && d["partial-last-line"] === 1 && (d.subagent ?? 0) === (sqlite ? 2 : 0),
    `antigravity digest: dropped ${JSON.stringify(d)}`);
  const mid = (id) => /Ended mid-turn: (yes|no)\n/.exec(run(w, ["digest", "antigravity", id], { cwd: p }).out)?.[1];
  check(mid("calm") === "no", "antigravity digest: assistant text last → not mid-turn");
  check(mid("userlast") === "yes", "antigravity digest: a prompt last → mid-turn");
  check(mid("toolend") === "yes", "antigravity digest: a tool call last → mid-turn");
  check(mid("errend") === "yes", "antigravity digest: a last record in ERROR → mid-turn");
  const dn = run(w, ["digest", "antigravity", "denied"]);
  check(dn.code === 0 && sections(dn.out)["Files touched"] === "- src/y.txt", `antigravity digest: a write whose result is ERROR is not a touched file\n${sections(dn.out)["Files touched"]}`);
  const pa = run(w, ["digest", "antigravity", "plainargs"]);
  check(pa.code === 0 && sections(pa.out)["Files touched"] === "- src/s.txt", `antigravity digest: transcript.jsonl with stringified args — ${pa.err}\n${sections(pa.out)["Files touched"]}`);
  check(run(w, ["digest", "antigravity", "nope"]).code === 2, "antigravity digest: unknown id → exit 2");
}

function antigravityDrift() {
  const cases = [
    ["garbage", "no line parses to a record", { raw: "{ nope\nnope too\n" }],
    ["notype", "no record carries a type", { records: [{ step_index: 0, content: "x" }, { step_index: 1 }] }],
    ["norequest", "USER_INPUT records carry no <USER_REQUEST>", { records: [agyBase("USER_EXPLICIT", "USER_INPUT", { content: "A plain prompt" }), ap("hi")] }],
  ];
  const w = world();
  const convs = [{ id: "fine", folder: path.join(w.proj, "fine"), records: [au("Fine one"), ap("ok")] }];
  for (const [id, , own] of cases) convs.push({ id, folder: path.join(w.proj, id), ...own });
  agyPlace(w, convs, { mode: "json" });
  const r = run(w, ["list", "--json"]);
  check(r.code === 0 && agyIds(r) === "fine", `antigravity drift: the readable conversation is still listed — ${r.out}`);
  for (const [id, why] of cases) {
    check(new RegExp(`skipped antigravity \\S*${id}\\S*transcript_full\\.jsonl: ${why}`).test(r.err), `antigravity drift ${id}: reported by list — ${r.err}`);
    const d = run(w, ["digest", "antigravity", id]);
    check(d.code === 3 && d.err.includes("transcript_full.jsonl") && d.err.includes(why) && /line \d+/.test(d.err), `antigravity drift ${id}: digest exit ${d.code}, stderr "${d.err}"`);
  }

  // an app-data file that exists but cannot be read is reported, never read as "no sessions"; the other source still lists
  const simple = (t) => [au(t), ap("ok")];
  const unreadable = (label, setup, { want, listed }) => {
    const u = world();
    const app = agyDir(u, "antigravity-cli");
    agyPlace(u, [{ id: "fb", folder: u.proj, records: simple("Fallback one") }], { mode: "json" });
    setup(u, app);
    const r = run(u, ["list", "--json"]);
    check(r.code === 0 && agyIds(r) === listed, `antigravity unreadable ${label}: listed "${agyIds(r)}", want "${listed}" — ${r.err}`);
    check(new RegExp(`skipped antigravity \\S*${want}: `).test(r.err), `antigravity unreadable ${label}: a skip line names ${want} — "${r.err}"`);
    if (listed) {
      const d = run(u, ["digest", "antigravity", listed]);
      check(d.code === 0 && sections(d.out)["First prompts"] === "1. Fallback one", `antigravity unreadable ${label}: the fallback conversation digests — ${d.err}`);
    }
    return { u, r };
  };
  const dbAt = (app) => path.join(app, "conversation_summaries.db");
  const jsonAt = (app) => path.join(app, "cache", "last_conversations.json");
  unreadable("malformed JSON", (u, app) => writeFile(jsonAt(app), "{ nope"), { want: "last_conversations\\.json", listed: "" });
  unreadable("JSON that is not an object", (u, app) => writeFile(jsonAt(app), "[1]"), { want: "last_conversations\\.json", listed: "" });
  if (sqlite) {
    const wrongColumns = (app) => {
      const db = new sqlite.DatabaseSync(dbAt(app));
      db.exec("CREATE TABLE conversation_summaries (conversation_id text, title text)");
      db.close();
    };
    unreadable("a DB without workspace_uris, JSON present", (u, app) => wrongColumns(app), { want: "conversation_summaries\\.db", listed: "fb" });
    unreadable("a garbage DB, JSON present", (u, app) => writeFile(dbAt(app), "not a database"), { want: "conversation_summaries\\.db", listed: "fb" });
    const { r } = unreadable("a DB without workspace_uris, no JSON", (u, app) => {
      fs.rmSync(jsonAt(app));
      wrongColumns(app);
    }, { want: "conversation_summaries\\.db", listed: "" });
    check(/no such column|workspace_uris/.test(r.err), `antigravity unreadable: the reason is given — "${r.err}"`);
  }

  // nothing to port is not drift: no skip line, no row
  const n = world();
  agyPlace(n, [
    { id: "empty", folder: path.join(n.proj, "a"), raw: "" },
    { id: "assistantonly", folder: path.join(n.proj, "b"), records: [ap("hi")] },
  ], { mode: "json" });
  const q = run(n, ["list", "--json"]);
  check(q.code === 0 && agyIds(q) === "" && !q.err.includes("skipped"), `antigravity: nothing to port is silent — ${q.err}`);
}

function loadCases() {
  const w = world();
  const dir = path.join(w.proj, ".agent-kit-local", "sessions");
  const seed = () => {
    writeFile(path.join(dir, ".gitignore"), "*\n");
    writeFile(path.join(dir, "20260101-000000-codex.md"), "# older\n");
    writeFile(path.join(dir, "20260102-000000-claude.md"), "# newer\n\nbody\n");
    writeFile(path.join(dir, "notes.txt"), "not a handoff\n");
    writeFile(path.join(w.proj, ".agent-kit-local", "x.md"), "outside\n");
  };
  const left = () => fs.readdirSync(dir).sort().join();

  seed();
  let r = run(w, ["load"], { cwd: path.join(w.proj, "pkg") });
  check(r.code === 0 && r.out === "# newer\n\nbody\n", `load: newest printed verbatim, exit ${r.code}`);
  check(left() === ".gitignore,20260101-000000-codex.md,notes.txt", `load: only the printed file deleted — ${left()}`);
  r = run(w, ["load"]);
  check(r.code === 0 && r.out === "# older\n", "load: next greatest");
  r = run(w, ["load"]);
  check(r.code === 2 && left() === ".gitignore,notes.txt", `load: none left → exit ${r.code}, files ${left()}`);

  seed();
  r = run(w, ["load", "20260101-000000-codex.md"]);
  check(r.code === 0 && r.out === "# older\n" && left() === ".gitignore,20260102-000000-claude.md,notes.txt", `load named: exit ${r.code}, files ${left()}`);
  for (const name of ["../x.md", "a/b.md", ".gitignore", "x.txt", "..md", "nope.md", ""]) {
    const before = left();
    r = run(w, ["load", name]);
    check(r.code === 2 && r.out === "" && left() === before && fs.existsSync(path.join(w.proj, ".agent-kit-local", "x.md")), `load "${name}": exit ${r.code}, nothing printed or deleted`);
  }
  check(run(world(), ["load"]).code === 2, "load: no folder at all → exit 2");
  // a link is never followed: the link and its target both survive
  const target = path.join(w.proj, ".agent-kit-local", "target.txt");
  writeFile(target, "secret\n");
  fs.symlinkSync(target, path.join(dir, "evil.md"));
  r = run(w, ["load", "evil.md"]);
  check(r.code === 2 && r.out === "" && fs.lstatSync(path.join(dir, "evil.md")).isSymbolicLink() && fs.existsSync(target), `load symlink: exit ${r.code}, printed "${r.out}"`);
  r = run(w, ["load"]);
  check(!r.out.includes("secret") && fs.existsSync(target), "load: a link is not taken as the greatest name");
  fs.rmSync(path.join(dir, "evil.md"));

  // a read-only folder: the file is still printed, the delete warned about, exit 4
  seed();
  fs.chmodSync(dir, 0o555);
  let writable = true;
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    writable = false;
  }
  if (!writable) {
    r = run(w, ["load"]);
    check(r.code === 4 && r.out === "# newer\n\nbody\n" && /warning/.test(r.err), `load, failed delete: exit ${r.code}, stderr "${r.err}"`);
    check(fs.existsSync(path.join(dir, "20260102-000000-claude.md")), "load, failed delete: the file is still there");
  } else console.log("load: failed-delete case skipped (the folder stays writable, e.g. as root)");
  fs.chmodSync(dir, 0o755);
}

try {
  claudeList();
  claudeDigest();
  claudeBudgetAndErrors();
  claudeDrift();
  codexList();
  codexDigest();
  codexDrift();
  cursorList();
  cursorDigest();
  cursorDrift();
  vscodeList();
  vscodeDigest();
  vscodeDrift();
  antigravityList();
  antigravityDigest();
  antigravityDrift();
  loadCases();
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("session-port: all checks passed");
