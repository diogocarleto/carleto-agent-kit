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
  syncAntigravityAgents,
  syncAntigravityRules,
  syncCodeReviewerAgent,
  syncCopilotInstructions,
  syncCursorRule,
  syncMainContext,
  validateSkills,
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

// ---- T3.2 (Phase 2): Antigravity rules & agents, Codex code-reviewer, validate-skills parity vs Make ----

function seedFullInstalledTree(dest) {
  fs.cpSync(path.join(coreRoot, "common", ".agent-kit"), path.join(dest, ".agent-kit"), { recursive: true });
  fs.cpSync(path.join(coreRoot, "common", ".claude", "skills"), path.join(dest, ".claude", "skills"), { recursive: true });
  fs.cpSync(path.join(coreRoot, "common", ".claude", "agents"), path.join(dest, ".claude", "agents"), { recursive: true });
  fs.cpSync(path.join(coreRoot, "common", ".codex", "skills"), path.join(dest, ".codex", "skills"), { recursive: true });
  fs.cpSync(path.join(coreRoot, "common", ".codex", "agents"), path.join(dest, ".codex", "agents"), { recursive: true });
  fs.copyFileSync(
    path.join(coreRoot, "common", ".codex", "Makefile"),
    path.join(dest, ".codex", "Makefile"),
  );
  // Install quarkus stack conventions + context so conventions/*/*.md and persistence variants are exercised
  fs.cpSync(
    path.join(coreRoot, "stacks", "quarkus", "conventions"),
    path.join(dest, ".agent-kit", "common", "conventions"),
    { recursive: true },
  );
  fs.cpSync(
    path.join(coreRoot, "stacks", "quarkus", "context"),
    path.join(dest, ".agent-kit-local", "context"),
    { recursive: true },
  );
}

const fullMakeDir = path.join(tmp, "full-make");
const fullNodeDir = path.join(tmp, "full-node");
seedFullInstalledTree(fullMakeDir);
seedFullInstalledTree(fullNodeDir);

const rulesRes = syncAntigravityRules(fullNodeDir);
check(rulesRes.warnings.length === 0, `syncAntigravityRules clean on quarkus tree: ${rulesRes.warnings.join("; ")}`);
const agentsRes = syncAntigravityAgents(fullNodeDir);
check(agentsRes.warnings.length === 0, `syncAntigravityAgents clean on kit agents: ${agentsRes.warnings.join("; ")}`);
syncCodeReviewerAgent(fullNodeDir);
const valOk = validateSkills(fullNodeDir);
check(valOk.ok && valOk.checked.length === 19, `validateSkills passes on 19 core skills: ${valOk.lines.join(" | ")}`);

if (hasMake) {
  const mkFull = spawnSync(
    "make",
    ["-C", path.join(fullMakeDir, ".codex"), "sync-antigravity-rules", "sync-antigravity-agents", "sync-code-reviewer-agent", "validate-skills"],
    { encoding: "utf8" },
  );
  check(mkFull.status === 0, `Make phase-2 targets exited ${mkFull.status}: ${mkFull.stderr}`);

  const makeRuleFiles = fs.readdirSync(path.join(fullMakeDir, ".agents", "rules")).sort();
  const nodeRuleFiles = fs.readdirSync(path.join(fullNodeDir, ".agents", "rules")).sort();
  check(JSON.stringify(makeRuleFiles) === JSON.stringify(nodeRuleFiles), "Antigravity rule file list matches Make");
  for (const f of makeRuleFiles) {
    check(
      Buffer.compare(
        fs.readFileSync(path.join(fullMakeDir, ".agents", "rules", f)),
        fs.readFileSync(path.join(fullNodeDir, ".agents", "rules", f)),
      ) === 0,
      `Antigravity rule ${f} matches Make byte-for-byte`,
    );
  }

  const makeAgentFiles = fs.readdirSync(path.join(fullMakeDir, ".agents", "agents")).sort();
  const nodeAgentFiles = fs.readdirSync(path.join(fullNodeDir, ".agents", "agents")).sort();
  check(JSON.stringify(makeAgentFiles) === JSON.stringify(nodeAgentFiles), "Antigravity agent file list matches Make");
  for (const f of makeAgentFiles) {
    check(
      Buffer.compare(
        fs.readFileSync(path.join(fullMakeDir, ".agents", "agents", f)),
        fs.readFileSync(path.join(fullNodeDir, ".agents", "agents", f)),
      ) === 0,
      `Antigravity agent ${f} matches Make byte-for-byte`,
    );
  }

  check(
    Buffer.compare(
      fs.readFileSync(path.join(fullMakeDir, ".codex", "agents", "code-reviewer.md")),
      fs.readFileSync(path.join(fullNodeDir, ".codex", "agents", "code-reviewer.md")),
    ) === 0,
    ".codex/agents/code-reviewer.md matches Make byte-for-byte",
  );
}

// Antigravity rules edge cases: stale marked rule removed, unmarked user rule kept with warning, oversize > 24000 warns, missing doc warns
const agEdgeDir = path.join(tmp, "ag-edge");
seedFullInstalledTree(agEdgeDir);
syncAntigravityRules(agEdgeDir);
fs.writeFileSync(
  path.join(agEdgeDir, ".agents", "rules", "agent-kit-stale.md"),
  "<!-- GENERATED by `make -C .codex sync-agents` from TIER0_DOCS — do not edit. -->\n",
);
fs.writeFileSync(path.join(agEdgeDir, ".agents", "rules", "agent-kit-planning.md"), "# User-owned rule\n");
fs.writeFileSync(path.join(agEdgeDir, ".agents", "rules", "custom-user.md"), "# Unrelated rule\n");
fs.appendFileSync(path.join(agEdgeDir, ".agent-kit-local", "context", "architecture.md"), "x".repeat(25000));
fs.unlinkSync(path.join(agEdgeDir, ".agent-kit-local", "context", "build-commands.md"));
const agRuleEdge = syncAntigravityRules(agEdgeDir);
check(!fs.existsSync(path.join(agEdgeDir, ".agents", "rules", "agent-kit-stale.md")), "stale marked Antigravity rule deleted");
check(fs.readFileSync(path.join(agEdgeDir, ".agents", "rules", "agent-kit-planning.md"), "utf8") === "# User-owned rule\n", "unmarked user rule with kit name preserved");
check(fs.existsSync(path.join(agEdgeDir, ".agents", "rules", "custom-user.md")), "unrelated user rule untouched");
check(agRuleEdge.warnings.some((w) => w.includes("over the 24000")), "oversize Tier-0 doc warns");
check(agRuleEdge.warnings.some((w) => w.includes("build-commands.md missing")), "missing Tier-0 doc warns in Antigravity rules");
check(agRuleEdge.warnings.some((w) => w.includes("kept the project own")), "unmarked collision warns in Antigravity rules");

// Antigravity agents edge cases: YAML colon quoting, unmapped tool skips & deletes stale kit file, unmarked user agent preserved, stale removed
const agAgentEdgeDir = path.join(tmp, "ag-agent-edge");
seedFullInstalledTree(agAgentEdgeDir);
syncAntigravityAgents(agAgentEdgeDir);
// Unmarked user agent taking kit name
fs.writeFileSync(path.join(agAgentEdgeDir, ".agents", "agents", "test-runner.md"), "# User agent\n");
// Stale marked agent whose Claude source is gone
fs.writeFileSync(
  path.join(agAgentEdgeDir, ".agents", "agents", "removed-agent.md"),
  "<!-- GENERATED by `make -C .codex sync-agents` from .claude/agents/removed-agent.md — do not edit. -->\n",
);
// Agent with colon + boolean-like values + backslash/quote escaping + CRLF frontmatter + unknown model dropped
fs.writeFileSync(
  path.join(agAgentEdgeDir, ".claude", "agents", "colon-agent.md"),
  "---\r\nname: true\r\ndescription: Checks A: B and # \"quoted\" \\path\r\ntools: Read, Bash, WebSearch\r\nmodel: sonnet\r\ncolor: blue\r\n---\r\nBody line 1.\n",
);
fs.writeFileSync(
  path.join(agAgentEdgeDir, ".claude", "agents", "num-quoted.md"),
  "---\nname: 123\ndescription: 'already quoted'\ntools: Read\nmodel: inherit\n---\nBody.\n",
);
// Skip cases: unmapped tool (also deletes previously generated file), prototype-named tool/model,
// multiline tools, empty tools, block scalar, unknown key, unreadable line, missing name, no/unclosed frontmatter
fs.writeFileSync(
  path.join(agAgentEdgeDir, ".claude", "agents", "backend-code-reviewer.md"),
  "---\nname: backend-code-reviewer\ndescription: Bad tool\ntools: Read, MagicTool\nmodel: opus\n---\nBody.\n",
);
fs.writeFileSync(
  path.join(agAgentEdgeDir, ".claude", "agents", "proto-tool.md"),
  "---\nname: proto-tool\ntools: toString\nmodel: constructor\n---\nBody.\n",
);
fs.writeFileSync(
  path.join(agAgentEdgeDir, ".claude", "agents", "proto-model.md"),
  "---\nname: proto-model\ntools: Read\nmodel: toString\n---\nBody.\n",
);
fs.writeFileSync(
  path.join(agAgentEdgeDir, ".claude", "agents", "multiline-tools.md"),
  "---\nname: multiline-tools\ntools:\n  - Read\n---\nBody.\n",
);
fs.writeFileSync(
  path.join(agAgentEdgeDir, ".claude", "agents", "empty-tools.md"),
  "---\nname: empty-tools\ntools:\n---\nBody.\n",
);
fs.writeFileSync(
  path.join(agAgentEdgeDir, ".claude", "agents", "block-scalar.md"),
  "---\nname: block-scalar\ndescription: >\n---\nBody.\n",
);
fs.writeFileSync(
  path.join(agAgentEdgeDir, ".claude", "agents", "unknown-key.md"),
  "---\nname: unknown-key\ndisallowed-tools: Bash\n---\nBody.\n",
);
fs.writeFileSync(
  path.join(agAgentEdgeDir, ".claude", "agents", "bad-line.md"),
  "---\nname: bad-line\nnot a key line\n---\nBody.\n",
);
fs.writeFileSync(
  path.join(agAgentEdgeDir, ".claude", "agents", "no-name.md"),
  "---\ndescription: nameless\n---\nBody.\n",
);
fs.writeFileSync(
  path.join(agAgentEdgeDir, ".claude", "agents", "no-fm.md"),
  "Just body.\n",
);
fs.writeFileSync(
  path.join(agAgentEdgeDir, ".claude", "agents", "unclosed-fm.md"),
  "---\nname: unclosed\n",
);
const agAgentEdge = syncAntigravityAgents(agAgentEdgeDir);
check(fs.readFileSync(path.join(agAgentEdgeDir, ".agents", "agents", "test-runner.md"), "utf8") === "# User agent\n", "unmarked user agent preserved");
check(!fs.existsSync(path.join(agAgentEdgeDir, ".agents", "agents", "removed-agent.md")), "stale marked agent deleted");
check(!fs.existsSync(path.join(agAgentEdgeDir, ".agents", "agents", "backend-code-reviewer.md")), "skipped agent removes stale generated output");
check(!fs.existsSync(path.join(agAgentEdgeDir, ".agents", "agents", "proto-tool.md")), "prototype-named tool skipped cleanly without throwing");
check(agAgentEdge.warnings.some((w) => w.includes("unmapped Claude tool MagicTool")), "unmapped tool warns");
check(agAgentEdge.warnings.some((w) => w.includes("unmapped Claude tool toString")), "prototype tool name warns as unmapped");
check(agAgentEdge.warnings.some((w) => w.includes("an empty tools value")), "empty tools warns");
check(agAgentEdge.warnings.some((w) => w.includes("a block scalar value")), "block scalar warns");
check(agAgentEdge.warnings.some((w) => w.includes("an unknown frontmatter key disallowed-tools")), "unknown key warns");
check(agAgentEdge.warnings.some((w) => w.includes("an unreadable frontmatter line")), "unreadable line warns");
check(agAgentEdge.warnings.some((w) => w.includes("no name in its frontmatter")), "missing name warns");
check(agAgentEdge.warnings.some((w) => w.includes("no frontmatter")), "missing frontmatter warns");
check(agAgentEdge.warnings.some((w) => w.includes("frontmatter never closed")), "unclosed frontmatter warns");
check(agAgentEdge.warnings.some((w) => w.includes("kept the project own")), "unmarked agent collision warns");
const colonOut = fs.readFileSync(path.join(agAgentEdgeDir, ".agents", "agents", "colon-agent.md"), "utf8");
check(
  colonOut.includes('name: "true"\n') &&
    colonOut.includes('description: "Checks A: B and # \\"quoted\\" \\\\path"\n') &&
    colonOut.includes("  - read_file\n  - run_command\n  - manage_task\n  - search_web\n") &&
    colonOut.includes("model: flash\n") &&
    !colonOut.includes("color:"),
  `colon-agent conversion matches Antigravity YAML rules:\n${colonOut}`,
);
const numOut = fs.readFileSync(path.join(agAgentEdgeDir, ".agents", "agents", "num-quoted.md"), "utf8");
check(
  numOut.includes('name: "123"\n') && numOut.includes("description: 'already quoted'\n") && !numOut.includes("model:"),
  `numeric/quoted/inherit agent conversion matches YAML rules:\n${numOut}`,
);
const protoModelOut = fs.readFileSync(path.join(agAgentEdgeDir, ".agents", "agents", "proto-model.md"), "utf8");
check(!protoModelOut.includes("model:"), "prototype-named model is dropped instead of emitting function source");

// Code reviewer: depth-1 exclusion of nested companion dir, plus fatal failure on empty review/ or authoring/ leaving existing file intact
const noReviewDir = path.join(tmp, "no-review");
seedFullInstalledTree(noReviewDir);
fs.mkdirSync(path.join(noReviewDir, ".agent-kit", "common", "conventions", "backend", "messaging"), { recursive: true });
fs.writeFileSync(
  path.join(noReviewDir, ".agent-kit", "common", "conventions", "backend", "messaging", "nested.md"),
  "# Must stay depth-2 excluded\n",
);
syncCodeReviewerAgent(noReviewDir);
const prevReviewer = fs.readFileSync(path.join(noReviewDir, ".codex", "agents", "code-reviewer.md"));
check(!prevReviewer.toString("utf8").includes("Must stay depth-2 excluded"), "syncCodeReviewerAgent excludes nested depth-2 companion docs");
for (const f of fs.readdirSync(path.join(noReviewDir, ".agent-kit", "common", "process", "review"))) {
  fs.unlinkSync(path.join(noReviewDir, ".agent-kit", "common", "process", "review", f));
}
let reviewerThrew = false;
try { syncCodeReviewerAgent(noReviewDir); } catch { reviewerThrew = true; }
check(reviewerThrew, "syncCodeReviewerAgent fails fatally when review/ has no *.md");
check(
  Buffer.compare(prevReviewer, fs.readFileSync(path.join(noReviewDir, ".codex", "agents", "code-reviewer.md"))) === 0,
  "failed syncCodeReviewerAgent leaves existing code-reviewer.md intact",
);
const noAuthoringDir = path.join(tmp, "no-authoring");
seedFullInstalledTree(noAuthoringDir);
for (const f of fs.readdirSync(path.join(noAuthoringDir, ".agent-kit", "common", "process", "authoring"))) {
  fs.unlinkSync(path.join(noAuthoringDir, ".agent-kit", "common", "process", "authoring", f));
}
let authoringThrew = false;
try { syncCodeReviewerAgent(noAuthoringDir); } catch { authoringThrew = true; }
check(authoringThrew, "syncCodeReviewerAgent fails fatally when authoring/ has no *.md");

// validateSkills: unstamped user skills, Tier-0 exclusion, trailing period/slash, placeholder drift, both-side stamped missing mirrors
const valDir = path.join(tmp, "val-skills");
seedFullInstalledTree(valDir);
fs.mkdirSync(path.join(valDir, ".claude", "skills", "my-custom"), { recursive: true });
fs.writeFileSync(path.join(valDir, ".claude", "skills", "my-custom", "SKILL.md"), "See `.agent-kit/only-here.md`.\n");
fs.appendFileSync(path.join(valDir, ".codex", "skills", "backend", "SKILL.md"), "\nRead `.agent-kit/common/process/planning.md`.\n");
check(validateSkills(valDir).ok, "validateSkills ignores unstamped user skill and Tier-0 depth-1 process doc difference");

// Trailing sentence period & trailing slash normalization
fs.mkdirSync(path.join(valDir, ".claude", "skills", "addon-one"), { recursive: true });
fs.mkdirSync(path.join(valDir, ".codex", "skills", "addon-one"), { recursive: true });
fs.writeFileSync(path.join(valDir, ".claude", "skills", "addon-one", ".synced-from"), "skill: addon-one\n");
fs.writeFileSync(
  path.join(valDir, ".claude", "skills", "addon-one", "SKILL.md"),
  "See .agent-kit/planning/TEMPLATE.md. Glob .agent-kit/common/conventions/backend/ and .agent-kit-local/modules/<module-name>/internals.md.\n",
);
fs.writeFileSync(
  path.join(valDir, ".codex", "skills", "addon-one", "SKILL.md"),
  "See .agent-kit/planning/TEMPLATE.md in context, .agent-kit/common/conventions/backend and .agent-kit-local/modules/<mod>/internals.md.\n",
);
check(validateSkills(valDir).ok, "validateSkills normalizes trailing sentence period, trailing slash and <placeholder>");

// Placeholder filename vs literal filename must NOT collapse together
fs.appendFileSync(path.join(valDir, ".codex", "skills", "addon-one", "SKILL.md"), "Also .agent-kit-local/modules/<mod>/<domain>.md.\n");
const valPhFile = validateSkills(valDir);
check(!valPhFile.ok && valPhFile.drifts.some((d) => d.skill === "addon-one" && d.onlyCodex.includes(".agent-kit-local/modules/<>/<>.md")), "validateSkills distinguishes <domain>.md from internals.md");

// Drift below a <placeholder> segment is caught
fs.writeFileSync(path.join(valDir, ".codex", "skills", "addon-one", "SKILL.md"), "See .agent-kit/planning/TEMPLATE.md and .agent-kit/common/conventions/backend and .agent-kit-local/modules/<mod>/DRIFTED.md.\n");
const valSubPh = validateSkills(valDir);
check(!valSubPh.ok && valSubPh.drifts.some((d) => d.skill === "addon-one" && d.onlyCodex.includes(".agent-kit-local/modules/<>/DRIFTED.md")), "validateSkills catches drift below <placeholder> segment");

// Codex-stamped add-on missing its Claude mirror fails
fs.mkdirSync(path.join(valDir, ".codex", "skills", "codex-only-addon"), { recursive: true });
fs.writeFileSync(path.join(valDir, ".codex", "skills", "codex-only-addon", "SKILL.md"), "Read `.agent-kit/x/a.md`.\n");
fs.writeFileSync(path.join(valDir, ".codex", "skills", "codex-only-addon", ".synced-from"), "skill: codex-only-addon\n");
const valCodexOnly = validateSkills(valDir);
check(!valCodexOnly.ok && valCodexOnly.missing.some((m) => m.skill === "codex-only-addon" && m.side === "claude"), "Codex-stamped add-on missing Claude mirror fails validateSkills");

fs.rmSync(tmp, { recursive: true, force: true });
if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("sync: all checks passed");
