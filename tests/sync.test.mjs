// Hermetic regression check for common/.agent-kit/sync/ — kit meta-dev, never installed.
//
//   node sync.test.mjs

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  EXIT_USAGE,
  MIN_GIT,
  MIN_NODE,
  PreflightError,
  assertPrerequisites,
  checkGitVersion,
  checkNodeVersion,
  compareSemver,
  encodeTextMeta,
  execGit,
  gitCatFileExists,
  gitHasTrackedFiles,
  gitIsDirty,
  gitShortHead,
  gitShowBuffer,
  gitShowPrefix,
  parseSemver,
  physicalDir,
  readTextMeta,
  safeRemoveOwned,
  writeFileAtomic,
} from "../common/.agent-kit/sync/runtime.mjs";
import {
  syncAddonSkills,
  syncCopilotInstructions,
  syncCursorRule,
  syncMainContext,
} from "../common/.agent-kit/sync/generate.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const coreRoot = path.join(here, "..");
const runtimePath = path.join(here, "..", "common", ".agent-kit", "sync", "runtime.mjs");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sync-test-")));

let failures = 0;
const check = (cond, msg) => {
  if (!cond) {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
};

function makeEmptyPathEnv(extra = {}) {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^path$/i.test(k)) continue;
    out[k] = v;
  }
  out.PATH = path.join(tmp, "no-such-bin");
  return { ...out, ...extra };
}

function makeFakeGit(name, scriptBody) {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  return p;
}

// ---- T2.1: version parsing, floors, missing/malformed executables, OS guidance ----

check(compareSemver(parseSemver("v22.0.0"), MIN_NODE) === 0, "parseSemver handles v-prefixed Node");
check(compareSemver(parseSemver("git version 2.54.0 (Apple Git-157)"), MIN_GIT) > 0, "parseSemver handles Apple Git");
check(compareSemver(parseSemver("git version 2.45.2.windows.1"), MIN_GIT) > 0, "parseSemver handles Git for Windows");
check(parseSemver("not-a-version") === null, "parseSemver returns null on malformed output");

// Node version checks: below floor, malformed, at/above floor, per-OS hints
for (const platform of ["darwin", "win32", "linux"]) {
  const low = checkNodeVersion({ version: "18.19.0", platform });
  check(!low.ok && low.message.includes("22.0.0") && low.message.includes("18.19.0"), `below-floor Node rejected on ${platform}`);
  if (platform === "darwin") check(low.message.includes("brew"), "darwin node hint mentions brew");
  if (platform === "win32") check(low.message.includes("winget"), "win32 node hint mentions winget");
  if (platform === "linux") check(low.message.includes("package manager"), "linux node hint mentions package manager");
}
const badNode = checkNodeVersion({ version: "garbage", platform: "linux" });
check(!badNode.ok && badNode.message.includes("22.0.0") && badNode.message.includes("package manager"), "malformed Node version fails with floor and OS hint");
check(checkNodeVersion({ version: "22.0.0" }).ok, "exact Node floor passes");
check(checkNodeVersion({ version: "26.4.0" }).ok, "above Node floor passes");

// Git version checks: missing executable, below floor, malformed, non-zero exit, passing
const emptyPathEnv = makeEmptyPathEnv();
const missingGit = checkGitVersion({ env: emptyPathEnv, platform: "win32" });
check(!missingGit.ok && missingGit.missing && missingGit.message.includes("winget"), "missing git detected with OS hint");

if (process.platform !== "win32") {
  const oldGit = makeFakeGit("git-old", 'echo "git version 2.19.2"');
  const oldGitRes = checkGitVersion({ gitBin: oldGit, platform: "darwin" });
  check(!oldGitRes.ok && !oldGitRes.missing && oldGitRes.message.includes("2.19.2") && oldGitRes.message.includes("2.20.0"), "too-old git rejected");

  const badGit = makeFakeGit("git-bad", 'echo "wat"');
  const badGitRes = checkGitVersion({ gitBin: badGit, platform: "darwin" });
  check(!badGitRes.ok && badGitRes.message.includes("2.20.0") && badGitRes.message.includes("brew"), "malformed git --version rejected with floor and OS hint");

  const failGit = makeFakeGit("git-fail", "exit 1");
  const failGitRes = checkGitVersion({ gitBin: failGit, platform: "linux" });
  check(!failGitRes.ok && failGitRes.message.includes("exited 1") && failGitRes.message.includes("2.20.0"), "non-zero git --version rejected");
}

check(checkGitVersion().ok, "system git passes floor");

// assertPrerequisites throws PreflightError with EXIT_USAGE and leaves target untouched
const untouched = path.join(tmp, "untouched-target");
fs.mkdirSync(untouched);
let caught = null;
try {
  assertPrerequisites({ nodeVersion: "20.11.0", toolName: "install.mjs" });
} catch (err) {
  caught = err;
}
check(caught instanceof PreflightError && caught.code === EXIT_USAGE && caught.message.includes("nothing was touched"), "assertPrerequisites throws PreflightError(2)");
check(fs.readdirSync(untouched).length === 0, "failed preflight leaves target untouched");

// Direct CLI probe (non-interactive / redirected stdin returns promptly with stable exit code)
const probeOk = spawnSync(process.execPath, [runtimePath, "--check-prereqs"], {
  input: "",
  encoding: "utf8",
  env: { ...process.env, CI: "true" },
});
check(probeOk.status === 0 && probeOk.stdout.includes("ok node="), `CLI probe passes in CI: ${probeOk.stdout} ${probeOk.stderr}`);

const probeNoGit = spawnSync(process.execPath, [runtimePath, "--check-prereqs"], {
  input: "",
  encoding: "utf8",
  env: makeEmptyPathEnv({ CI: "true" }),
});
check(probeNoGit.status === EXIT_USAGE && probeNoGit.stderr.includes("nothing was touched"), "CLI probe fails with exit 2 when git missing");

const probeSkipGit = spawnSync(process.execPath, [runtimePath, "--check-prereqs", "--no-git"], {
  input: "",
  encoding: "utf8",
  env: makeEmptyPathEnv({ CI: "true" }),
});
check(probeSkipGit.status === 0, "CLI probe --no-git passes without git");

// Direct CLI probe invoked through a symlink still triggers isMain
const runtimeLink = path.join(tmp, "runtime-link.mjs");
fs.symlinkSync(runtimePath, runtimeLink);
const probeSym = spawnSync(process.execPath, [runtimeLink, "--check-prereqs", "--no-git"], {
  input: "",
  encoding: "utf8",
});
check(probeSym.status === 0 && probeSym.stdout.includes("ok node="), "CLI probe runs when invoked through a symlink");

// ---- T2.2: arg-safe Git helpers, unversioned dirs, dirty/clean, missing history ----

const repo = path.join(tmp, "repo with spaces & $HOME");
fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
const cleanEnv = { ...process.env };
for (const k of Object.keys(cleanEnv)) {
  if (k.startsWith("GIT_")) delete cleanEnv[k];
}
const gitCfg = { env: cleanEnv };

check(execGit(repo, ["init", "-q", "-b", "main"], gitCfg).status === 0, "execGit handles spaces and shell metacharacters safely");
execGit(repo, ["config", "user.name", "Sync Test"], gitCfg);
execGit(repo, ["config", "user.email", "sync@example.test"], gitCfg);
execGit(repo, ["config", "commit.gpgsign", "false"], gitCfg);

// Before any commit: unversioned and no tracked files
check(gitShortHead(repo, gitCfg) === "unversioned", "empty repo reports unversioned");
check(!gitHasTrackedFiles(repo, gitCfg), "empty repo has no tracked files");

// Commit a file containing BOM + CRLF bytes so gitShowBuffer proves raw-byte fidelity
const seedRaw = encodeTextMeta("line1\r\nline2\r\n", { bom: true });
fs.writeFileSync(path.join(repo, "sub", "seed.txt"), seedRaw);
execGit(repo, ["add", "sub/seed.txt"], gitCfg);
execGit(repo, ["commit", "-q", "-m", "initial"], gitCfg);

const sha = gitShortHead(repo, gitCfg);
check(sha !== "unversioned" && /^[0-9a-f]{4,}$/.test(sha), `committed repo reports short SHA (${sha})`);
check(gitHasTrackedFiles(path.join(repo, "sub"), gitCfg), "tracked subdir reports tracked files");
check(!gitIsDirty(repo, gitCfg), "clean repo is not dirty");
check(gitShowPrefix(repo, gitCfg) === "", "gitShowPrefix returns empty string at repo root");
check(gitShowPrefix(path.join(repo, "sub"), gitCfg) === "sub/", "gitShowPrefix returns sub/");
check(gitCatFileExists(repo, `${sha}:sub/seed.txt`, gitCfg), "gitCatFileExists finds committed blob");
check(!gitCatFileExists(repo, "deadbeef:sub/seed.txt", gitCfg), "gitCatFileExists returns false for missing ref");
const shown = gitShowBuffer(repo, `${sha}:sub/seed.txt`, gitCfg);
check(shown !== null && Buffer.compare(shown, seedRaw) === 0, "gitShowBuffer preserves exact BOM + CRLF bytes");

// Ignored subdirectory inside a git repo must NOT count as having tracked files
fs.writeFileSync(path.join(repo, ".gitignore"), "ignored-dir/\n");
fs.mkdirSync(path.join(repo, "ignored-dir"));
fs.writeFileSync(path.join(repo, "ignored-dir", "f.txt"), "x\n");
check(!gitHasTrackedFiles(path.join(repo, "ignored-dir"), gitCfg), "ignored dir reports no tracked files");
check(gitIsDirty(repo, gitCfg), "modified repo reports dirty");

// Unversioned directory (no .git anywhere) vs missing git executable on execGit directly
const unv = path.join(tmp, "unversioned-dir");
fs.mkdirSync(unv);
const unvExec = execGit(unv, ["rev-parse", "--short", "HEAD"], gitCfg);
const missingExec = execGit(unv, ["rev-parse", "--short", "HEAD"], { env: emptyPathEnv });
check(!unvExec.error && unvExec.status === 128, "execGit reports status 128 on unversioned dir");
check(missingExec.error && missingExec.error.code === "ENOENT" && missingExec.status === null, "execGit reports ENOENT when git missing");
check(gitShortHead(unv, gitCfg) === "unversioned", "non-git dir reports unversioned");
check(!gitHasTrackedFiles(unv, gitCfg), "non-git dir has no tracked files");
check(!gitIsDirty(unv, gitCfg), "non-git dir is not dirty");
check(gitShowPrefix(unv, gitCfg) === null, "non-git dir has null prefix");

// ---- T2.2: BOM/CRLF, symlink-safe atomic writes, mode preservation, symlink-safe wipe ----

const bomFile = path.join(tmp, "bom-crlf.txt");
writeFileAtomic(bomFile, encodeTextMeta("a\r\nb\r\n", { bom: true }), { defaultMode: 0o644 });
const meta = readTextMeta(bomFile);
check(meta.bom === true && meta.nl === "\r\n" && meta.raw === "a\r\nb\r\n", "readTextMeta detects BOM and CRLF without corrupting text");
if (process.platform !== "win32") {
  check((fs.statSync(bomFile).mode & 0o777) === 0o644, "writeFileAtomic applies default 0644 mode on new files");
}

// Symlinked target file: symlink identity and real target's custom mode survive atomic replace
const extDir = path.join(tmp, "external-target");
const projDir = path.join(tmp, "project");
fs.mkdirSync(extDir, { recursive: true });
fs.mkdirSync(projDir, { recursive: true });
const realTarget = path.join(extDir, "settings.json");
const linkedTarget = path.join(projDir, "settings.json");
fs.writeFileSync(realTarget, '{"old":true}\n', { mode: 0o640 });
if (process.platform !== "win32") fs.chmodSync(realTarget, 0o640);
fs.symlinkSync(realTarget, linkedTarget);

writeFileAtomic(linkedTarget, '{"new":true}\n');
check(fs.lstatSync(linkedTarget).isSymbolicLink(), "writeFileAtomic preserves symlink instead of replacing it with a regular file");
check(fs.readFileSync(realTarget, "utf8") === '{"new":true}\n', "writeFileAtomic writes through to the real target");
if (process.platform !== "win32") {
  check((fs.statSync(realTarget).mode & 0o777) === 0o640, "writeFileAtomic preserves original custom file mode (0640)");
}

// Chained broken symlink: a -> b -> missing must create missing and leave both symlinks intact
const chainBase = path.join(tmp, "chain");
fs.mkdirSync(chainBase);
const chainMissing = path.join(chainBase, "final.json");
const chainB = path.join(chainBase, "b.json");
const chainA = path.join(chainBase, "a.json");
fs.symlinkSync("final.json", chainB);
fs.symlinkSync("b.json", chainA);
writeFileAtomic(chainA, '{"chain":true}\n');
check(fs.lstatSync(chainA).isSymbolicLink() && fs.lstatSync(chainB).isSymbolicLink(), "writeFileAtomic preserves chained broken symlinks");
check(fs.readFileSync(chainMissing, "utf8") === '{"chain":true}\n', "writeFileAtomic creates final target of broken symlink chain");

// Failed atomic write (renaming file over a directory fails) leaves target untouched and removes temp file
const failDir = path.join(tmp, "atomic-fail");
const dirAsFile = path.join(failDir, "cannot-replace");
fs.mkdirSync(dirAsFile, { recursive: true });
fs.writeFileSync(path.join(dirAsFile, "inside.txt"), "intact\n");
let writeFailed = false;
try {
  writeFileAtomic(dirAsFile, "overwrite\n");
} catch {
  writeFailed = true;
}
check(writeFailed, "writeFileAtomic throws when rename fails");
check(fs.readFileSync(path.join(dirAsFile, "inside.txt"), "utf8") === "intact\n", "failed atomic write leaves target untouched");
check(fs.readdirSync(failDir).filter((n) => n.endsWith(".tmp")).length === 0, "failed atomic write cleans up temp file");

// Symlinked owned directory (including trailing slash): safeRemoveOwned unlinks link without traversing
const extSecret = path.join(extDir, "keep-me.txt");
fs.writeFileSync(extSecret, "safe\n");
const linkedOwned = path.join(projDir, ".agent-kit");
fs.symlinkSync(extDir, linkedOwned);
safeRemoveOwned(`${linkedOwned}${path.sep}`);
check(!fs.existsSync(linkedOwned) && fs.existsSync(extSecret), "safeRemoveOwned unlinks symlinked dir (even with trailing separator) without traversing into external target");

// physicalDir returns physical path and null for absent paths
check(physicalDir(projDir) === fs.realpathSync(projDir), "physicalDir resolves existing dir");
check(physicalDir(path.join(tmp, "does-not-exist")) === null, "physicalDir returns null for missing path");

// ---- T3.1 & T3.2 (Phase 1): Context, add-on pointers, Cursor rule, Copilot backup parity vs Make ----

function seedInstalledTree(dest) {
  fs.mkdirSync(path.join(dest, ".agent-kit", "common", "process"), { recursive: true });
  fs.mkdirSync(path.join(dest, ".agent-kit-local", "context"), { recursive: true });
  fs.mkdirSync(path.join(dest, ".codex", "skills", "backend"), { recursive: true });
  fs.copyFileSync(
    path.join(coreRoot, "common", ".codex", "Makefile"),
    path.join(dest, ".codex", "Makefile"),
  );
  for (const f of ["planning.md", "agent-dispatch.md", "shell-hygiene.md", "terminology.md"]) {
    fs.copyFileSync(
      path.join(coreRoot, "common", ".agent-kit", "common", "process", f),
      path.join(dest, ".agent-kit", "common", "process", f),
    );
  }
  fs.copyFileSync(
    path.join(coreRoot, "stacks", "generic", "context", "build-commands.md"),
    path.join(dest, ".agent-kit-local", "context", "build-commands.md"),
  );
  fs.copyFileSync(
    path.join(coreRoot, "stacks", "generic", "context", "architecture.md"),
    path.join(dest, ".agent-kit-local", "context", "architecture.md"),
  );
  fs.copyFileSync(
    path.join(coreRoot, "common", ".codex", "skills", "backend", "SKILL.md"),
    path.join(dest, ".codex", "skills", "backend", "SKILL.md"),
  );
  // Two add-on skills (non-alphabetical creation order) plus an empty dir without SKILL.md
  for (const [name, desc] of [
    ["zeta-addon", "Zeta workflow for custom checks — UTF-8 café."],
    ["alpha-addon", "Alpha helper with colon: stays intact."],
  ]) {
    fs.mkdirSync(path.join(dest, ".codex", "skills", name), { recursive: true });
    fs.writeFileSync(
      path.join(dest, ".codex", "skills", name, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${desc}\n---\nBody.\n`,
    );
  }
  fs.mkdirSync(path.join(dest, ".codex", "skills", "empty-dir"), { recursive: true });
  // Hidden dir (.disabled) must be ignored like shell glob `skills/*/`
  fs.mkdirSync(path.join(dest, ".codex", "skills", ".hidden-addon"), { recursive: true });
  fs.writeFileSync(
    path.join(dest, ".codex", "skills", ".hidden-addon", "SKILL.md"),
    "---\nname: hidden-addon\ndescription: Must not appear.\n---\nBody.\n",
  );
  // Symlinked add-on skill directory + broken symlink
  const extSkill = path.join(tmp, "external-symlink-skill");
  if (!fs.existsSync(extSkill)) {
    fs.mkdirSync(extSkill, { recursive: true });
    fs.writeFileSync(
      path.join(extSkill, "SKILL.md"),
      "---\nname: linked-addon\ndescription: Symlinked skill discovered.\n---\nBody.\n",
    );
  }
  fs.symlinkSync(extSkill, path.join(dest, ".codex", "skills", "linked-addon"));
  fs.symlinkSync(path.join(tmp, "no-such-skill-dir"), path.join(dest, ".codex", "skills", "broken-addon"));
}

const makeDir = path.join(tmp, "gen-make");
const nodeDir = path.join(tmp, "gen-node");
seedInstalledTree(makeDir);
seedInstalledTree(nodeDir);

// Pre-existing project-owned copilot-instructions.md with custom mode to verify backup semantics
for (const d of [makeDir, nodeDir]) {
  fs.mkdirSync(path.join(d, ".github"), { recursive: true });
  const cp = path.join(d, ".github", "copilot-instructions.md");
  fs.writeFileSync(cp, "# House rules\n\nUse pnpm.\n", { mode: 0o640 });
  if (process.platform !== "win32") fs.chmodSync(cp, 0o640);
}

function runNodePhase1(d) {
  syncMainContext(d);
  syncAddonSkills(d);
  syncCursorRule(d);
  return syncCopilotInstructions(d);
}

const firstCopilot = runNodePhase1(nodeDir);
check(firstCopilot.warnings.length === 1 && firstCopilot.warnings[0].includes(".pre-agent-kit"), "first Copilot sync warns about backup");
check(
  fs.readFileSync(path.join(nodeDir, ".github", "copilot-instructions.md.pre-agent-kit"), "utf8") === "# House rules\n\nUse pnpm.\n",
  "first Copilot sync preserves project-owned copilot-instructions.md",
);
if (process.platform !== "win32") {
  check(
    (fs.statSync(path.join(nodeDir, ".github", "copilot-instructions.md.pre-agent-kit")).mode & 0o777) === 0o640,
    "Copilot backup preserves source file mode (0640)",
  );
}

// Verify hidden dir skipped, symlinked dir included, broken symlink skipped, and duplicate syncAddonSkills is idempotent
const agentsOnce = fs.readFileSync(path.join(nodeDir, ".codex", "AGENTS.md"), "utf8");
check(agentsOnce.includes("skills/linked-addon/SKILL.md"), "symlinked add-on skill discovered");
check(!agentsOnce.includes(".hidden-addon") && !agentsOnce.includes("broken-addon"), "hidden dir and broken symlink skipped");
const repeatAddon = syncAddonSkills(nodeDir);
check(repeatAddon.added.length === 0, "repeat syncAddonSkills without syncMainContext is idempotent");
check(
  (fs.readFileSync(path.join(nodeDir, ".codex", "AGENTS.md"), "utf8").match(/^## Additional Skills/gm) ?? []).length === 1,
  "## Additional Skills heading is never duplicated",
);

// Edit context pair (UTF-8 + CRLF) and regenerate twice without catalog access
for (const d of [makeDir, nodeDir]) {
  fs.appendFileSync(path.join(d, ".agent-kit-local", "context", "architecture.md"), "\nCustom note: café naïve\r\n");
}
const secondCopilot = runNodePhase1(nodeDir);
check(secondCopilot.warnings.length === 0 && secondCopilot.backupPath === null, "second Copilot sync produces no backup warning");
check(
  fs.readFileSync(path.join(nodeDir, ".github", "copilot-instructions.md.pre-agent-kit"), "utf8") === "# House rules\n\nUse pnpm.\n",
  "second Copilot sync never overwrites .pre-agent-kit backup",
);
const agentsAfter2 = fs.readFileSync(path.join(nodeDir, ".codex", "AGENTS.md"));
runNodePhase1(nodeDir);
check(Buffer.compare(agentsAfter2, fs.readFileSync(path.join(nodeDir, ".codex", "AGENTS.md"))) === 0, "regenerating twice is byte-identical");

// Byte-for-byte comparison against Make when make is installed
const hasMake = spawnSync("make", ["--version"], { stdio: "ignore" }).status === 0;
if (hasMake) {
  const mk1 = spawnSync(
    "make",
    ["-C", path.join(makeDir, ".codex"), "sync-main-context", "sync-addon-skills", "sync-cursor-rule", "sync-copilot-instructions"],
    { encoding: "utf8" },
  );
  check(mk1.status === 0, `Make phase-1 targets exited ${mk1.status}: ${mk1.stderr}`);
  const mk2 = spawnSync(
    "make",
    ["-C", path.join(makeDir, ".codex"), "sync-main-context", "sync-addon-skills", "sync-cursor-rule", "sync-copilot-instructions"],
    { encoding: "utf8" },
  );
  check(mk2.status === 0, `Make second run exited ${mk2.status}: ${mk2.stderr}`);

  for (const rel of [
    ".codex/AGENTS.md",
    ".cursor/rules/agent-kit.mdc",
    ".github/copilot-instructions.md",
    ".github/copilot-instructions.md.pre-agent-kit",
  ]) {
    const bMake = fs.readFileSync(path.join(makeDir, ...rel.split("/")));
    const bNode = fs.readFileSync(path.join(nodeDir, ...rel.split("/")));
    check(Buffer.compare(bMake, bNode) === 0, `byte-for-byte parity vs Make failed for ${rel}`);
  }
}

// CRLF SKILL.md descriptions never leak \r into AGENTS.md; fresh Copilot sync creates no backup
const crlfDir = path.join(tmp, "gen-crlf-fresh");
seedInstalledTree(crlfDir);
fs.mkdirSync(path.join(crlfDir, ".codex", "skills", "crlf-addon"), { recursive: true });
fs.writeFileSync(
  path.join(crlfDir, ".codex", "skills", "crlf-addon", "SKILL.md"),
  "\uFEFF---\r\nname: crlf-addon\r\ndescription: Clean CRLF description.\r\n---\r\nBody.\r\n",
);
fs.mkdirSync(path.join(crlfDir, ".codex", "skills", "crlf-empty"), { recursive: true });
fs.writeFileSync(
  path.join(crlfDir, ".codex", "skills", "crlf-empty", "SKILL.md"),
  "---\r\nname: crlf-empty\r\ndescription:\r\n---\r\nBody.\r\n",
);
const freshCopilot = runNodePhase1(crlfDir);
check(freshCopilot.backupPath === null && freshCopilot.warnings.length === 0, "fresh Copilot sync creates no backup or warning");
check(!fs.existsSync(path.join(crlfDir, ".github", "copilot-instructions.md.pre-agent-kit")), "fresh Copilot sync leaves no .pre-agent-kit");
const crlfAgents = fs.readFileSync(path.join(crlfDir, ".codex", "AGENTS.md"), "utf8");
check(crlfAgents.includes("- `.codex/skills/crlf-addon/SKILL.md` - Clean CRLF description.\n"), "CRLF SKILL.md description strips CR cleanly");
check(crlfAgents.includes("- `.codex/skills/crlf-empty/SKILL.md` - \n"), "empty CRLF SKILL.md description strips CR cleanly");
check(!crlfAgents.includes("\r"), "AGENTS.md contains no stray CR from CRLF SKILL.md");

// Missing Tier-0 doc fails fatally and leaves existing AGENTS.md and unmarked copilot-instructions.md intact (no backup created)
const brokenDir = path.join(tmp, "gen-missing-tier0");
seedInstalledTree(brokenDir);
runNodePhase1(brokenDir);
fs.writeFileSync(path.join(brokenDir, ".github", "copilot-instructions.md"), "# Unmarked user file\n");
const prevAgents = fs.readFileSync(path.join(brokenDir, ".codex", "AGENTS.md"));
const prevCopilot = fs.readFileSync(path.join(brokenDir, ".github", "copilot-instructions.md"));
fs.unlinkSync(path.join(brokenDir, ".agent-kit-local", "context", "architecture.md"));
let mainThrew = false;
try { syncMainContext(brokenDir); } catch { mainThrew = true; }
let copilotThrew = false;
try { syncCopilotInstructions(brokenDir); } catch { copilotThrew = true; }
check(mainThrew && copilotThrew, "missing Tier-0 doc fails fatally in syncMainContext and syncCopilotInstructions");
check(Buffer.compare(prevAgents, fs.readFileSync(path.join(brokenDir, ".codex", "AGENTS.md"))) === 0, "failed syncMainContext leaves AGENTS.md intact");
check(Buffer.compare(prevCopilot, fs.readFileSync(path.join(brokenDir, ".github", "copilot-instructions.md"))) === 0, "failed syncCopilotInstructions leaves unmarked copilot-instructions.md intact");
check(!fs.existsSync(path.join(brokenDir, ".github", "copilot-instructions.md.pre-agent-kit")), "failed syncCopilotInstructions creates no spurious .pre-agent-kit backup");

fs.rmSync(tmp, { recursive: true, force: true });
if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("sync: all checks passed");
