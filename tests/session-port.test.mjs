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
import { fileURLToPath } from "node:url";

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
  loadCases();
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("session-port: all checks passed");
