// Hermetic regression check for common/.agent-kit/antigravity/approve.mjs — kit meta-dev, never installed.
// Lays out a temp copy of the script beside a grants file, so the script's own relative lookup is what runs.
//
//   node approve.test.mjs [path/to/approve.mjs]    default: the kit's own copy

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const real = path.resolve(process.argv[2] ?? path.join(here, "..", "common", ".agent-kit", "antigravity", "approve.mjs"));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "approve-test-")));

let failures = 0;
const check = (cond, msg) => {
  if (!cond) {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
};

// <root>/.agent-kit/antigravity/approve.mjs and <root>/.agents/agent-kit-permissions.json
let roots = 0;
function layout(grants) {
  const root = path.join(tmp, `r${++roots}`);
  fs.mkdirSync(path.join(root, ".agent-kit", "antigravity"), { recursive: true });
  fs.mkdirSync(path.join(root, ".agents"), { recursive: true });
  const script = path.join(root, ".agent-kit", "antigravity", "approve.mjs");
  fs.copyFileSync(real, script);
  if (grants !== null) fs.writeFileSync(path.join(root, ".agents", "agent-kit-permissions.json"), grants);
  return script;
}
const grantsJson = JSON.stringify({ permissions: { allow: ["command(git status)", "command(ls)", "command(grep)", "command(node .agent-kit/x.mjs)"] } });
const script = layout(grantsJson);

function run(stdin, s = script) {
  const r = spawnSync(process.execPath, [s], { input: stdin, encoding: "utf8", cwd: tmp });
  let parsed = null;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {}
  check(r.status === 0, `exit ${r.status} for ${stdin.slice(0, 60)}`);
  check(parsed && typeof parsed.decision === "string", `output has no decision for ${stdin.slice(0, 60)}: ${r.stdout}`);
  return parsed?.decision;
}
const cmd = (CommandLine) => JSON.stringify({ toolCall: { id: "1", name: "run_command", args: { CommandLine } }, cwd: "/x" });

const approves = ["git status", "git status -s", "ls", "git status && ls -la", "ls | grep foo", "ls ; grep x", "node .agent-kit/x.mjs list", "ls || grep x"];
for (const c of approves) check(run(cmd(c)) === "auto_approve", `should approve: ${c}`);

const refuses = [
  "git push", "ls && git push", "git statusx", "gitstatus", "node .agent-kit/y.mjs", "git",
  "ls\nls", "ls &", "ls & ls", "echo $HOME", "ls ${x}", "ls $((1))", "ls `ls`", "ls $(ls)", "ls {a,b}",
  "ls < f", "ls > f", "ls 2>&1", "ls (x)", "", "ls &&", "&& ls",
];
for (const c of refuses) check(run(cmd(c)) === "allow", `should refuse: ${JSON.stringify(c)}`);

check(run(JSON.stringify({ toolCall: { name: "read_file", args: { CommandLine: "git push" } } })) === "allow", "non-run_command tool");
check(run(JSON.stringify({ toolCall: { name: "run_command", args: {} } })) === "allow", "no CommandLine");
check(run("not json") === "allow", "bad stdin");
check(run("") === "allow", "empty stdin");
check(run(cmd("git status"), layout(null)) === "allow", "missing grants file");
check(run(cmd("git status"), layout("{not json")) === "allow", "invalid grants file");
check(run(cmd("git status"), layout("{}")) === "allow", "grants file without permissions");

fs.rmSync(tmp, { recursive: true, force: true });
if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("approve: all checks passed");
