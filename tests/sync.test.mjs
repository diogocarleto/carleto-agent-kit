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
import {
  mergeClaudeMdExcludes,
  mergeJsonFile,
  stripClaudeMdExcludes,
} from "../common/.agent-kit/sync/json-merge.mjs";
import {
  CODEX_BLOCK_CLOSE,
  CODEX_BLOCK_OPEN_NODE,
  TomlError,
  parseToml,
  stripCodexConfigBlock,
  syncCodexConfig,
} from "../common/.agent-kit/sync/toml.mjs";
import {
  applyInstall,
  classifyClaudeSettingsSeed,
  classifyCodexConfigSeed,
  classifyContextSeed,
  classifySeed,
  formatStackList,
  inspectInstallState,
  readRelease,
  readSyncedFrom,
  parseInstallArgs,
  readStackModules,
  resolveSeedBaseline,
} from "../install.mjs";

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
// Isolate test git repos from developer global ignores (e.g. ~/.gitignore ignoring .claude/.codex).
cleanEnv.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
cleanEnv.GIT_CONFIG_NOSYSTEM = "1";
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

const nodeDir = path.join(tmp, "gen-node");
seedInstalledTree(nodeDir);

// Pre-existing project-owned copilot-instructions.md with custom mode to verify backup semantics
fs.mkdirSync(path.join(nodeDir, ".github"), { recursive: true });
{
  const cp = path.join(nodeDir, ".github", "copilot-instructions.md");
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
fs.appendFileSync(path.join(nodeDir, ".agent-kit-local", "context", "architecture.md"), "\nCustom note: café naïve\r\n");
const secondCopilot = runNodePhase1(nodeDir);
check(secondCopilot.warnings.length === 0 && secondCopilot.backupPath === null, "second Copilot sync produces no backup warning");
check(
  fs.readFileSync(path.join(nodeDir, ".github", "copilot-instructions.md.pre-agent-kit"), "utf8") === "# House rules\n\nUse pnpm.\n",
  "second Copilot sync never overwrites .pre-agent-kit backup",
);
const agentsAfter2 = fs.readFileSync(path.join(nodeDir, ".codex", "AGENTS.md"));
runNodePhase1(nodeDir);
check(Buffer.compare(agentsAfter2, fs.readFileSync(path.join(nodeDir, ".codex", "AGENTS.md"))) === 0, "regenerating twice is byte-identical");
check(
  agentsAfter2.toString("utf8").includes("node .agent-kit/sync/sync.mjs"),
  "generated AGENTS.md references node .agent-kit/sync/sync.mjs",
);
check(
  fs.readFileSync(path.join(nodeDir, ".cursor", "rules", "agent-kit.mdc"), "utf8").includes("Custom note: café naïve"),
  "generated Cursor rule includes edited architecture.md",
);
check(
  fs.readFileSync(path.join(nodeDir, ".github", "copilot-instructions.md"), "utf8").includes("GENERATED by `node .agent-kit/sync/sync.mjs`"),
  "generated Copilot instructions carry Node sync marker",
);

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

const fullNodeDir = path.join(tmp, "full-node");
seedFullInstalledTree(fullNodeDir);

const rulesRes = syncAntigravityRules(fullNodeDir);
check(rulesRes.warnings.length === 0, `syncAntigravityRules clean on quarkus tree: ${rulesRes.warnings.join("; ")}`);
const agentsRes = syncAntigravityAgents(fullNodeDir);
check(agentsRes.warnings.length === 0, `syncAntigravityAgents clean on kit agents: ${agentsRes.warnings.join("; ")}`);
syncCodeReviewerAgent(fullNodeDir);
const valOk = validateSkills(fullNodeDir);
check(valOk.ok && valOk.checked.length === 19, `validateSkills passes on 19 core skills: ${valOk.lines.join(" | ")}`);
check(fs.readdirSync(path.join(fullNodeDir, ".agents", "rules")).length === 6, "syncAntigravityRules generated 6 Tier-0 rules");
check(fs.readdirSync(path.join(fullNodeDir, ".agents", "agents")).length === 4, "syncAntigravityAgents generated 4 agents");
check(
  fs.readFileSync(path.join(fullNodeDir, ".codex", "agents", "code-reviewer.md"), "utf8").includes("<!-- source: .agent-kit/backend/core.md -->"),
  "syncCodeReviewerAgent inlined neutral backend rules",
);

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

// ---- T4.1 & T4.3 (Slice 4 Phase 1): JSON seed handling (claudeMdExcludes, VS Code, Antigravity) ----

const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;
const jsonDir = path.join(tmp, "json-parity");
fs.mkdirSync(jsonDir, { recursive: true });
const claudeSeed = path.join(coreRoot, "common", ".claude", "settings.json");
const hooksSeed = path.join(coreRoot, "common", ".agents", "hooks.json");
const hooksGroup = JSON.parse(fs.readFileSync(hooksSeed, "utf8"))["agent-kit-permissions"];
const curGlobs = ["**/my-app/CLAUDE.md", "**/my-app/AGENTS.md", "**/my-app/.claude/rules/**"];

function runClaudeCase(name, initialBuf, { mode = "merge", seedPath = "", globs = curGlobs } = {}) {
  const nFile = path.join(jsonDir, `node-cl-${name}.json`);
  fs.writeFileSync(nFile, initialBuf);
  const nRes = mergeClaudeMdExcludes(nFile, { mode, seedPath, globs });
  return { nRes, nFile };
}

// 1. Fresh seed merge -> strip round-trips byte-identical back to seed
const freshSeedBuf = fs.readFileSync(claudeSeed);
const cFresh = runClaudeCase("fresh-seed", freshSeedBuf);
check(cFresh.nRes.code === 0, "claude fresh seed merges claudeMdExcludes");
check(Buffer.compare(stripClaudeMdExcludes(cFresh.nFile), freshSeedBuf) === 0, "stripClaudeMdExcludes round-trips back to pristine seed bytes");
// Repeat merge is a no-op (code 3)
const cNoop = runClaudeCase("noop", fs.readFileSync(cFresh.nFile));
check(cNoop.nRes.code === 3, "claude repeat merge returns code 3 (unchanged)");

// 2. Replace stale folder-name set in place while preserving user's own entries, BOM, CRLF & custom indent
const staleBuf = encodeTextMeta(
  '{\r\n    "permissions": {"allow": ["Bash(ls:*)"]},\r\n    "claudeMdExcludes": [\r\n      "**/old-name/CLAUDE.md",\r\n      "**/custom/keep.md",\r\n      "**/old-name/AGENTS.md",\r\n      "**/old-name/.claude/rules/**"\r\n    ]\r\n}\r\n',
  { bom: true },
);
const cStale = runClaudeCase("stale-bom-crlf", staleBuf);
check(cStale.nRes.code === 0 && cStale.nRes.replaced === "the set for 'old-name'", "claude replaces stale folder set and reports it");
check(fs.readFileSync(cStale.nFile).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), "claude merge preserves UTF-8 BOM");
check(fs.readFileSync(cStale.nFile, "utf8").includes("\r\n"), "claude merge preserves CRLF");

// 3. Single-line array, empty array, duplicate claudeMdExcludes key (last member wins), seed refresh carrying user entries
const cInline = runClaudeCase("inline-arr", Buffer.from('{"a": 1, "claudeMdExcludes": ["**/x/foo.md"]}\n'));
check(
  cInline.nRes.code === 0 &&
    fs.readFileSync(cInline.nFile, "utf8") ===
      '{"a": 1, "claudeMdExcludes": ["**/x/foo.md", "**/my-app/CLAUDE.md", "**/my-app/AGENTS.md", "**/my-app/.claude/rules/**"]}\n',
  "claude preserves inline array layout",
);
const cEmpty = runClaudeCase("empty-arr", Buffer.from('{"a": 1, "claudeMdExcludes": []}\n'));
check(cEmpty.nRes.code === 0 && JSON.parse(fs.readFileSync(cEmpty.nFile, "utf8")).claudeMdExcludes.length === 3, "claude expands empty array with all 3 globs");
const cDup = runClaudeCase("dup-key", Buffer.from('{"claudeMdExcludes": ["**/first/CLAUDE.md"], "claudeMdExcludes": ["**/keep/me.md"]}\n'));
check(cDup.nRes.code === 0 && JSON.parse(fs.readFileSync(cDup.nFile, "utf8")).claudeMdExcludes.includes("**/keep/me.md"), "claude duplicate key updates last member");
const refreshFromBuf = Buffer.from('{"permissions": {"allow": []}, "claudeMdExcludes": ["**/custom/x.md"]}\n');
const cRefresh = runClaudeCase("refresh", refreshFromBuf, { seedPath: claudeSeed });
check(cRefresh.nRes.code === 0 && fs.readFileSync(cRefresh.nFile, "utf8").includes("**/custom/x.md"), "claude seed refresh carries user excludes over");

// 4. Probe mode writes nothing; JSONC/commented/NaN/non-array-of-strings return exact error codes and leave bytes intact
const probeBuf = Buffer.from('{"permissions": {}}\n');
const cProbe = runClaudeCase("probe", probeBuf, { mode: "probe" });
check(cProbe.nRes.code === 0 && Buffer.compare(fs.readFileSync(cProbe.nFile), probeBuf) === 0, "claude probe returns 0 and writes nothing");
const cJsonc = runClaudeCase("jsonc", Buffer.from('{\n  // comment\n  "a": 1\n}\n'));
check(cJsonc.nRes.code === 4, "claude rejects JSONC with code 4");
const cNan = runClaudeCase("nan", Buffer.from('{"a": NaN}\n'));
check(cNan.nRes.code === 4, "claude rejects NaN with code 4");
const cBadType = runClaudeCase("bad-type", Buffer.from('{"claudeMdExcludes": "not-array"}\n'));
check(cBadType.nRes.code === 8, "claude rejects non-array claudeMdExcludes with code 8");
check(Buffer.compare(stripClaudeMdExcludes(cJsonc.nFile), fs.readFileSync(cJsonc.nFile)) === 0, "strip returns invalid JSON bytes unchanged");

// 5. Generic JSON seed merger: VS Code keys, Antigravity skills.json add-item, hooks.json regen-key
function runJsonCase(name, initialBuf, { mode = "merge", op, args }) {
  const nFile = path.join(jsonDir, `node-jm-${name}.json`);
  fs.writeFileSync(nFile, initialBuf);
  const nRes = mergeJsonFile(nFile, { mode, op, args });
  return { nRes, nFile };
}

// VS Code keys: missing both, explicit true on one + missing other, nested key doesn't count, empty {}, JSONC refused, BOM+CRLF
const vBoth = runJsonCase("vscode-both", Buffer.from('{\n  "editor.tabSize": 2\n}\n'), {
  op: "keys",
  args: ["chat.useClaudeMdFile", "chat.useAgentsMdFile"],
});
check(
  vBoth.nRes.code === 0 &&
    JSON.parse(fs.readFileSync(vBoth.nFile, "utf8"))["chat.useClaudeMdFile"] === false &&
    JSON.parse(fs.readFileSync(vBoth.nFile, "utf8"))["chat.useAgentsMdFile"] === false &&
    JSON.parse(fs.readFileSync(vBoth.nFile, "utf8"))["editor.tabSize"] === 2,
  "VS Code merge adds both missing keys and keeps existing settings",
);
const vExplicit = runJsonCase("vscode-explicit-true", Buffer.from('{\n  "chat.useClaudeMdFile": true\n}\n'), {
  op: "keys",
  args: ["chat.useClaudeMdFile", "chat.useAgentsMdFile"],
});
check(
  vExplicit.nRes.code === 0 &&
    vExplicit.nRes.lines[0] === "kept chat.useClaudeMdFile true" &&
    vExplicit.nRes.lines[1] === "merged chat.useAgentsMdFile",
  "VS Code merge keeps explicit true and adds only missing key",
);
const vNested = runJsonCase("vscode-nested", Buffer.from('{\n  "[python]": {\n    "chat.useClaudeMdFile": true\n  }\n}\n'), {
  op: "keys",
  args: ["chat.useClaudeMdFile", "chat.useAgentsMdFile"],
});
check(vNested.nRes.code === 0 && JSON.parse(fs.readFileSync(vNested.nFile, "utf8"))["chat.useClaudeMdFile"] === false, "nested language-block key does not satisfy top-level key");
const vEmpty = runJsonCase("vscode-empty", Buffer.from("{}\n"), {
  op: "keys",
  args: ["chat.useClaudeMdFile", "chat.useAgentsMdFile"],
});
check(vEmpty.nRes.code === 0 && JSON.parse(fs.readFileSync(vEmpty.nFile, "utf8"))["chat.useAgentsMdFile"] === false, "VS Code merge handles empty {} object");
const vBomCrlf = runJsonCase(
  "vscode-bom-crlf",
  encodeTextMeta('{\r\n    "editor.formatOnSave": true\r\n}\r\n', { bom: true }),
  { op: "keys", args: ["chat.useClaudeMdFile", "chat.useAgentsMdFile"] },
);
check(fs.readFileSync(vBomCrlf.nFile).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), "VS Code merge preserves BOM");
const vJsonc = runJsonCase("vscode-jsonc", Buffer.from('{\n  // user comment\n  "a": 1\n}\n'), {
  op: "keys",
  args: ["chat.useClaudeMdFile"],
});
check(vJsonc.nRes.code === 4, "VS Code merge refuses JSONC with code 4");

// Antigravity skills.json add-item: missing entries, empty entries, multiline entries, inline entries, normalized ./path/ already present
const skillEntry = { path: ".claude/skills" };
const sMissing = runJsonCase("skills-missing", Buffer.from('{"version": 1}\n'), { op: "add-item", args: ["entries", skillEntry] });
check(sMissing.nRes.code === 0 && JSON.parse(fs.readFileSync(sMissing.nFile, "utf8")).entries.length === 1, "skills.json creates missing entries array");
const sEmpty = runJsonCase("skills-empty", Buffer.from('{\n  "entries": []\n}\n'), { op: "add-item", args: ["entries", skillEntry] });
check(sEmpty.nRes.code === 0 && JSON.parse(fs.readFileSync(sEmpty.nFile, "utf8")).entries[0].path === ".claude/skills", "skills.json populates empty entries array");
const sMulti = runJsonCase("skills-multiline", Buffer.from('{\n  "entries": [\n    {"path": ".my/skills"}\n  ]\n}\n'), {
  op: "add-item",
  args: ["entries", skillEntry],
});
check(sMulti.nRes.code === 0 && JSON.parse(fs.readFileSync(sMulti.nFile, "utf8")).entries.length === 2, "skills.json appends to multiline entries array");
const sInline = runJsonCase("skills-inline", Buffer.from('{"entries": [{"path": ".my/skills"}]}\n'), {
  op: "add-item",
  args: ["entries", skillEntry],
});
check(sInline.nRes.code === 0 && fs.readFileSync(sInline.nFile, "utf8") === '{"entries": [{"path": ".my/skills"}, {"path": ".claude/skills"}]}\n', "skills.json appends in inline layout");
const sNorm = runJsonCase("skills-norm-present", Buffer.from('{"entries": [{"path": "./.claude/skills/"}]}\n'), {
  op: "add-item",
  args: ["entries", skillEntry],
});
check(sNorm.nRes.code === 3, "skills.json treats ./.claude/skills/ as already present (code 3)");
const sBadEntries = runJsonCase("skills-bad-type", Buffer.from('{"entries": "not-a-list"}\n'), {
  op: "add-item",
  args: ["entries", skillEntry],
});
check(sBadEntries.nRes.code === 4, "skills.json rejects non-array entries with code 4");

// Antigravity hooks.json regen-key: missing group, edited group preserving enabled:false, minified equal kept (code 3), unknown user groups untouched
const hMissing = runJsonCase("hooks-missing", Buffer.from('{\n  "user-group": {"enabled": true}\n}\n'), {
  op: "regen-key",
  args: ["agent-kit-permissions", hooksGroup],
});
check(hMissing.nRes.code === 0 && JSON.parse(fs.readFileSync(hMissing.nFile, "utf8"))["agent-kit-permissions"] !== undefined, "hooks.json adds missing agent-kit-permissions group");
const hDisabled = runJsonCase(
  "hooks-disabled",
  Buffer.from('{\n  "user-group": {"enabled": true},\n  "agent-kit-permissions": {"enabled": false, "hooks": []}\n}\n'),
  { op: "regen-key", args: ["agent-kit-permissions", hooksGroup] },
);
check(
  hDisabled.nRes.code === 0 &&
    JSON.parse(fs.readFileSync(hDisabled.nFile, "utf8"))["agent-kit-permissions"].enabled === false &&
    JSON.parse(fs.readFileSync(hDisabled.nFile, "utf8"))["user-group"].enabled === true,
  "hooks.json regen-key preserves enabled:false and unrelated user groups",
);
const hMinified = runJsonCase(
  "hooks-minified-eq",
  Buffer.from(JSON.stringify({ "agent-kit-permissions": hooksGroup }) + "\n"),
  { op: "regen-key", args: ["agent-kit-permissions", hooksGroup] },
);
check(hMinified.nRes.code === 3, "hooks.json regen-key keeps semantically equal minified group (code 3)");

// Symlink + custom file mode preserved on mergeJsonFile and mergeClaudeMdExcludes
const symJsonDir = path.join(tmp, "sym-json");
fs.mkdirSync(symJsonDir);
const realSettings = path.join(symJsonDir, "real-settings.json");
const linkSettings = path.join(symJsonDir, "link-settings.json");
fs.writeFileSync(realSettings, '{\n  "a": 1\n}\n', { mode: 0o640 });
if (process.platform !== "win32") fs.chmodSync(realSettings, 0o640);
fs.symlinkSync(realSettings, linkSettings);
const symRes = mergeJsonFile(linkSettings, { op: "keys", args: ["chat.useClaudeMdFile"] });
check(symRes.code === 0 && fs.lstatSync(linkSettings).isSymbolicLink(), "mergeJsonFile preserves symlink identity");
if (process.platform !== "win32") {
  check((fs.statSync(realSettings).mode & 0o777) === 0o640, "mergeJsonFile preserves custom 0640 mode");
}
const realClaude = path.join(symJsonDir, "real-claude.json");
const linkClaude = path.join(symJsonDir, "link-claude.json");
fs.writeFileSync(realClaude, '{\n  "permissions": {}\n}\n', { mode: 0o640 });
if (process.platform !== "win32") fs.chmodSync(realClaude, 0o640);
fs.symlinkSync(realClaude, linkClaude);
const symClRes = mergeClaudeMdExcludes(linkClaude, { globs: curGlobs });
check(symClRes.code === 0 && fs.lstatSync(linkClaude).isSymbolicLink(), "mergeClaudeMdExcludes preserves symlink identity");
if (process.platform !== "win32") {
  check((fs.statSync(realClaude).mode & 0o777) === 0o640, "mergeClaudeMdExcludes preserves custom 0640 mode");
}

// Regression cases: same-length string replacement, numeric/boolean regen diffs, invalid UTF-8, missing files,
// __proto__ preservation, multiple/non-stale sets, globs:[], bad seed, first/sole strip, probe, non-object roots,
// Unicode survival, duplicate keys, extra skill fields, and read-only write failure (code 6).
const sameLenBuf = Buffer.from(
  '{\n  "claudeMdExcludes": ["**/oldapp/CLAUDE.md", "**/oldapp/AGENTS.md", "**/oldapp/.claude/rules/**"]\n}\n',
);
const cSameLen = runClaudeCase("same-len-replace", sameLenBuf, {
  globs: ["**/newapp/CLAUDE.md", "**/newapp/AGENTS.md", "**/newapp/.claude/rules/**"],
});
check(cSameLen.nRes.code === 0 && cSameLen.nRes.replaced === "the set for 'oldapp'", "same-length stale folder replacement succeeds without stack overflow");

// Numeric & same-length string change in regen-key must trigger rewrite (code 0), never false code 3
const hooksNumDiff = { ...hooksGroup, timeout: 10 };
const hNum = runJsonCase(
  "hooks-num-diff",
  Buffer.from(JSON.stringify({ "agent-kit-permissions": { ...hooksGroup, timeout: 5 } }, null, 2) + "\n"),
  { op: "regen-key", args: ["agent-kit-permissions", hooksNumDiff] },
);
check(hNum.nRes.code === 0 && JSON.parse(fs.readFileSync(hNum.nFile, "utf8"))["agent-kit-permissions"].timeout === 10, "regen-key detects numeric value change");
const hStrSameLen = runJsonCase(
  "hooks-str-samelen",
  Buffer.from('{\n  "agent-kit-permissions": {"cmd": "aaaa"}\n}\n'),
  { op: "regen-key", args: ["agent-kit-permissions", { cmd: "bbbb" }] },
);
check(hStrSameLen.nRes.code === 0 && JSON.parse(fs.readFileSync(hStrSameLen.nFile, "utf8"))["agent-kit-permissions"].cmd === "bbbb", "regen-key detects same-length string change");

// Invalid UTF-8 bytes must fail with code 4 (never silently replaced with U+FFFD) and strip returns raw bytes
const badUtf8 = Buffer.concat([Buffer.from('{"a": "'), Buffer.from([0xe9]), Buffer.from('"}\n')]);
const cBadUtf8 = runClaudeCase("bad-utf8", badUtf8);
check(cBadUtf8.nRes.code === 4 && Buffer.compare(fs.readFileSync(cBadUtf8.nFile), badUtf8) === 0, "claude rejects invalid UTF-8 bytes without corruption");
check(Buffer.compare(stripClaudeMdExcludes(cBadUtf8.nFile), badUtf8) === 0, "strip returns invalid UTF-8 bytes verbatim");
const jBadUtf8 = runJsonCase("bad-utf8", badUtf8, { op: "keys", args: ["chat.useClaudeMdFile"] });
check(jBadUtf8.nRes.code === 4 && Buffer.compare(fs.readFileSync(jBadUtf8.nFile), badUtf8) === 0, "mergeJsonFile rejects invalid UTF-8 bytes without corruption");

// Missing file -> code 4 on mergers, empty buffer on strip
const missingJson = path.join(jsonDir, "does-not-exist.json");
check(mergeClaudeMdExcludes(missingJson, { globs: curGlobs }).code === 4, "mergeClaudeMdExcludes returns code 4 on missing file");
check(mergeJsonFile(missingJson, { op: "keys", args: ["a"] }).code === 4, "mergeJsonFile returns code 4 on missing file");
check(stripClaudeMdExcludes(missingJson).length === 0, "stripClaudeMdExcludes returns empty buffer on missing file");

// __proto__ member survives self-check and output; multiple stale sets + preserved non-stale sets + Unicode
const cProto = runClaudeCase("proto-key", Buffer.from('{\n  "__proto__": {"keep": 1},\n  "permissions": {}\n}\n'));
check(cProto.nRes.code === 0 && fs.readFileSync(cProto.nFile, "utf8").includes('"__proto__": {"keep": 1}'), "claude preserves __proto__ key cleanly");
const multiStale = Buffer.from(
  '{\n  "claudeMdExcludes": [\n' +
    '    "**/café/CLAUDE.md", "**/café/AGENTS.md", "**/café/.claude/rules/**",\n' +
    '    "**/beta/CLAUDE.md", "**/beta/AGENTS.md", "**/beta/.claude/rules/**",\n' +
    '    "**/.claude/CLAUDE.md", "**/.claude/AGENTS.md", "**/.claude/.claude/rules/**",\n' +
    '    "**/proj (1)/CLAUDE.md", "**/proj (1)/AGENTS.md", "**/proj (1)/.claude/rules/**",\n' +
    '    "**/partial/CLAUDE.md",\n' +
    '    "**/apps/web/CLAUDE.md"\n' +
    "  ]\n}\n",
);
const cMulti = runClaudeCase("multi-stale-unicode", multiStale);
check(
  cMulti.nRes.code === 0 && cMulti.nRes.replaced === "the sets for 'beta', 'café'",
  `claude replaces multiple stale sets including Unicode: ${cMulti.nRes.replaced}`,
);
const multiText = fs.readFileSync(cMulti.nFile, "utf8");
check(
  multiText.includes("**/.claude/CLAUDE.md") &&
    multiText.includes("**/proj (1)/CLAUDE.md") &&
    multiText.includes("**/partial/CLAUDE.md") &&
    multiText.includes("**/apps/web/CLAUDE.md"),
  "claude preserves .claude, metacharacter, partial and multi-segment sets",
);

// globs:[] with and without seedPath; bad seed (code 7); non-string array element (code 8); first/sole member strip
const cNoGlobsNoSeed = runClaudeCase("no-globs", Buffer.from('{"permissions": {}}\n'), { globs: [] });
check(cNoGlobsNoSeed.nRes.code === 3, "claude globs:[] without seed returns code 3");
const cNoGlobsRefresh = runClaudeCase("no-globs-refresh", Buffer.from('{"permissions": {}, "claudeMdExcludes": ["**/x/a.md"]}\n'), {
  globs: [],
  seedPath: claudeSeed,
});
check(cNoGlobsRefresh.nRes.code === 0 && fs.readFileSync(cNoGlobsRefresh.nFile, "utf8").includes("**/x/a.md"), "claude globs:[] with seed carries key into refreshed seed");
const badSeedFile = path.join(jsonDir, "bad-seed.json");
fs.writeFileSync(badSeedFile, '{"claudeMdExcludes": []}\n');
check(mergeClaudeMdExcludes(cNoGlobsNoSeed.nFile, { seedPath: badSeedFile, globs: curGlobs }).code === 7, "claude bad seed holding key returns code 7");
check(runClaudeCase("non-str-elem", Buffer.from('{"claudeMdExcludes": ["ok", 42]}\n')).nRes.code === 8, "claude non-string element returns code 8");

const firstMemFile = path.join(jsonDir, "strip-first.json");
fs.writeFileSync(firstMemFile, '{\n  "claudeMdExcludes": ["**/a/CLAUDE.md"],\n  "permissions": {}\n}\n');
check(JSON.parse(stripClaudeMdExcludes(firstMemFile).toString("utf8")).claudeMdExcludes === undefined, "strip removes first member cleanly");
const soleMemFile = path.join(jsonDir, "strip-sole.json");
fs.writeFileSync(soleMemFile, '{\n  "claudeMdExcludes": ["**/a/CLAUDE.md"]\n}\n');
check(Object.keys(JSON.parse(stripClaudeMdExcludes(soleMemFile).toString("utf8"))).length === 0, "strip removes sole member cleanly");

// mergeJsonFile: Unicode value, probe mode, non-object roots, extra fields on matching skill entry, duplicate keys, missing args
const vUni = runJsonCase("vscode-unicode", Buffer.from('{\n  "label": "Café Noir"\n}\n'), {
  op: "keys",
  args: ["chat.useClaudeMdFile"],
});
check(fs.readFileSync(vUni.nFile, "utf8").includes("Café Noir"), "mergeJsonFile preserves non-ASCII Unicode bytes");
const vProbe = runJsonCase("vscode-probe", Buffer.from('{"a": 1}\n'), {
  mode: "probe",
  op: "keys",
  args: ["chat.useClaudeMdFile"],
});
check(vProbe.nRes.code === 0 && fs.readFileSync(vProbe.nFile, "utf8") === '{"a": 1}\n', "mergeJsonFile probe returns 0 without writing");
for (const [label, body] of [["arr-root", "[]\n"], ["null-root", "null\n"], ["num-root", "123\n"]]) {
  check(runJsonCase(label, Buffer.from(body), { op: "keys", args: ["a"] }).nRes.code === 4, `mergeJsonFile rejects ${label} with code 4`);
}
check(
  runJsonCase("skills-extra-fields", Buffer.from('{"entries": [{"path": ".claude/skills", "enabled": false}]}\n'), {
    op: "add-item",
    args: ["entries", skillEntry],
  }).nRes.code === 3,
  "skills.json keeps existing entry with same path and extra fields (code 3)",
);
const sDup = runJsonCase("dup-entries", Buffer.from('{"entries": [{"path": ".claude/skills"}], "entries": [{"path": ".other"}]}\n'), {
  op: "add-item",
  args: ["entries", skillEntry],
});
check(sDup.nRes.code === 0 && JSON.parse(fs.readFileSync(sDup.nFile, "utf8")).entries.length === 2, "skills.json duplicate key updates last entries array");
check(mergeJsonFile(vProbe.nFile, { op: "add-item", args: ["entries"] }).code === 4, "mergeJsonFile add-item rejects missing arg with code 4");
check(mergeJsonFile(vProbe.nFile, { op: "regen-key", args: ["k", undefined] }).code === 4, "mergeJsonFile regen-key rejects undefined value with code 4");

// Failed write (read-only parent dir on non-root POSIX) returns code 6 and leaves original file untouched
if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
  const roDir = path.join(tmp, "ro-json-dir");
  fs.mkdirSync(roDir);
  const roFile = path.join(roDir, "settings.json");
  const roInit = '{\n  "a": 1\n}\n';
  fs.writeFileSync(roFile, roInit);
  fs.chmodSync(roDir, 0o555);
  try {
    check(mergeJsonFile(roFile, { op: "keys", args: ["chat.useClaudeMdFile"] }).code === 6, "mergeJsonFile returns code 6 when atomic write fails");
    check(mergeClaudeMdExcludes(roFile, { globs: curGlobs }).code === 6, "mergeClaudeMdExcludes returns code 6 when atomic write fails");
    check(fs.readFileSync(roFile, "utf8") === roInit, "failed JSON writes leave original file intact");
  } finally {
    fs.chmodSync(roDir, 0o755);
  }
}

// ---- T4.2 & T4.3 (Slice 4 Phase 2): Zero-dep TOML 1.0 parser, syncCodexConfig parity & standalone sync.mjs ----

// 1. Valid TOML 1.0 constructs
const complexToml = [
  "# top comment",
  'title = "Hello \\"World\\" \\u00E9 \\U0001F600"',
  "bare_key-1 = 1_000",
  "hex = 0xdead_beef",
  "oct = 0o755",
  "bin = 0b1010_0101",
  "flt = -3.14_15e+2",
  "inf_val = inf",
  "nan_val = nan",
  "flag = true",
  "date = 2026-12-28",
  "dt = 2026-12-28T14:30:00Z",
  "dt_space = 2026-12-28 14:30:00",
  "tm = 14:30:00.5",
  "lit = 'C:\\Users\\demo'",
  'ml_basic = """\nline1\\\n   line2 ""still inside""\n"""',
  "ml_lit = '''\r\nfirst\r\nsecond ''ok''\r\n'''",
  'arr = [\n  1,\n  # comment inside array\n  "two",\n  { k = "v", n = 2 },\n]',
  'a.b.c = "dotted"',
  '"__proto__" = "safe-proto"',
  'constructor = "safe-ctor"',
  "",
  "[sandbox]",
  "network_access = false",
  "",
  "[[items]]",
  'name = "first"',
  "[[items]]",
  'name = "second"',
].join("\n");

const parsedComplex = parseToml(complexToml);
check(parsedComplex.title === 'Hello "World" é 😀', "parseToml decodes escapes and Unicode");
check(parsedComplex["bare_key-1"] === 1000 && parsedComplex.hex === 0xdeadbeef && parsedComplex.oct === 0o755 && parsedComplex.bin === 0b10100101, "parseToml parses dec/hex/oct/bin ints");
check(parsedComplex.flt === -314.15 && parsedComplex.inf_val === Infinity && Number.isNaN(parsedComplex.nan_val), "parseToml parses floats, inf, nan");
check(parsedComplex.ml_basic === 'line1line2 ""still inside""\n', "parseToml handles multiline basic backslash trim and inner quotes");
check(parsedComplex.ml_lit === "first\nsecond ''ok''\n", "parseToml normalizes CRLF in multiline literal string");
check(parsedComplex.arr.length === 3 && parsedComplex.arr[2].k === "v", "parseToml parses multiline arrays and inline tables");
check(parsedComplex.a.b.c === "dotted", "parseToml parses dotted keys");
check(parsedComplex["__proto__"] === "safe-proto" && parsedComplex.constructor === "safe-ctor", "parseToml uses null-prototype tables for __proto__/constructor");
check(parsedComplex.sandbox.network_access === false && parsedComplex.items.length === 2 && parsedComplex.items[1].name === "second", "parseToml parses standard tables and array of tables");

if (hasPython3) {
  const pyCheckComplex = spawnSync(
    "python3",
    ["-c", "import sys, tomllib; d = tomllib.loads(sys.stdin.read()); assert d['ml_lit'] == \"first\\nsecond ''ok''\\n\""],
    { input: complexToml, encoding: "utf8" },
  );
  check(pyCheckComplex.status === 0, "complexToml fixture also parses identically in Python tomllib");
}

// 2. Invalid TOML must throw TomlError
const badTomlInputs = [
  ["unclosed-basic", 'a = "hello\n'],
  ["unclosed-lit", "a = 'hello\n"],
  ["unclosed-ml", "a = '''\nhello\n"],
  ["dup-root-key", 'a = 1\na = 2\n'],
  ["dup-table", "[t]\na = 1\n[t]\nb = 2\n"],
  ["dotted-extends-explicit", "[a]\nx = 1\n[other]\n[a.b]\ny = 2\n[a]\nz = 3\n"],
  ["inline-trailing-comma", "t = { a = 1, }\n"],
  ["inline-newline", "t = {\n a = 1 }\n"],
  ["leading-zero-int", "n = 01\n"],
  ["bad-escape", 's = "\\q"\n'],
  ["surrogate-escape", 's = "\\uD800"\n'],
  ["missing-eq", "a 1\n"],
  ["trailing-garbage", "a = 1 extra\n"],
  ["bare-ctrl-char", "a = \"ok\x00\"\n"],
  ["dotted-super-table-redef", "[a.b.c]\nz = 1\n[a]\nb.d = 2\n[a.b]\ne = 3\n"],
  ["bad-date-month", "d = 2026-99-01\n"],
  ["bad-date-non-leap", "d = 2026-02-29\n"],
  ["bad-date-century-non-leap", "d = 1900-02-29\n"],
  ["bad-date-apr31", "d = 2026-04-31\n"],
  ["bad-time-hour", "t = 24:00:00\n"],
  ["bad-time-min", "t = 12:60:00\n"],
  ["bad-time-sec", "t = 12:00:60\n"],
  ["bad-tz-offset", "dt = 2026-01-01T00:00:00+24:00\n"],
];
for (const [label, text] of badTomlInputs) {
  let threw = false;
  try { parseToml(text); } catch (err) { threw = err instanceof TomlError; }
  check(threw, `parseToml rejects invalid TOML (${label})`);
}
check(parseToml("d = 2024-02-29\nd2 = 2000-02-29\n").d === "2024-02-29", "parseToml accepts valid Gregorian leap dates");

// 3. syncCodexConfig edge cases & readback verification (zero Python required)
const tomlDir = path.join(tmp, "toml-parity");
fs.mkdirSync(tomlDir, { recursive: true });
const sampleAgentsPath = path.join(tomlDir, "AGENTS.md");
const sampleAgentsBody = "# Project Instructions\n\nLine 1 café\nLine 2\n";
fs.writeFileSync(sampleAgentsPath, sampleAgentsBody);

const tomlSeedBuf = fs.readFileSync(path.join(coreRoot, "common", ".codex", "config.toml"));
const tomlCases = [
  ["fresh-seed", tomlSeedBuf, true],
  ["pre-existing-table", Buffer.from('model = "gpt-5"\n\n[sandbox]\nnetwork_access = false\n'), true],
  ["foreign-root-key", Buffer.from('model = "gpt-5"\ndeveloper_instructions = "mine"\n'), false],
  ["nested-table-same-key", Buffer.from('[custom]\ndeveloper_instructions = "nested"\n'), true],
  ["orphan-open", Buffer.from("# >>> agent-kit generated: do not edit — make -C .codex sync-agents\nstuff\n"), false],
  ["bom-file", encodeTextMeta('model = "gpt-5"\n', { bom: true }), true],
  ["crlf-file", Buffer.from('model = "gpt-5"\r\nextra = 1\r\n'), true],
  ["lookalike-multiline", Buffer.from('notes = """\n# >>> agent-kit generated: do not edit — make -C .codex sync-agents\n[fake_table]\n# <<< agent-kit generated\n"""\n'), true],
  [
    "duplicate-markers",
    Buffer.from(
      "# >>> agent-kit generated: do not edit — make -C .codex sync-agents\ndeveloper_instructions = '''\na\n'''\n# <<< agent-kit generated\n" +
        "# >>> agent-kit generated: do not edit — make -C .codex sync-agents\ndeveloper_instructions = '''\nb\n'''\n# <<< agent-kit generated\n",
    ),
    false,
  ],
  ["broken-user-toml", Buffer.from('model = "unclosed\n'), false],
  ["duplicate-user-key", Buffer.from('model = "a"\nmodel = "b"\n'), false],
];

for (const [name, buf, expectWritten] of tomlCases) {
  const nCfg = path.join(tomlDir, `node-${name}.toml`);
  fs.writeFileSync(nCfg, buf);
  const nRes = syncCodexConfig(tomlDir, {
    configPath: nCfg,
    agentsPath: sampleAgentsPath,
    checkTier0TripleQuote: false,
  });
  check(nRes.written === expectWritten, `toml ${name}: expected written=${expectWritten}, got ${nRes.written}`);
  if (expectWritten) {
    const rawOut = fs.readFileSync(nCfg);
    const parsed = parseToml(rawOut.toString("utf8").replace(/^\uFEFF/, ""));
    check(parsed.developer_instructions === sampleAgentsBody, `toml ${name}: parsed developer_instructions matches body`);
  }
  if (name === "fresh-seed") {
    check(Buffer.compare(stripCodexConfigBlock(nCfg), tomlSeedBuf) === 0, "stripCodexConfigBlock round-trips fresh seed byte-identically");
    check(fs.readFileSync(nCfg, "utf8").startsWith(`${CODEX_BLOCK_OPEN_NODE}\n`), "fresh-seed writes Node sync marker");
  }
  if (name === "bom-file") {
    const rawOut = fs.readFileSync(nCfg);
    check(rawOut[0] === 0xef && rawOut[1] === 0xbb && rawOut[2] === 0xbf, "toml bom-file preserves UTF-8 BOM");
  }
  if (name === "crlf-file") {
    check(fs.readFileSync(nCfg, "utf8").includes('model = "gpt-5"\r\n'), "toml crlf-file preserves CRLF");
  }
  if (name === "broken-user-toml" || name === "duplicate-user-key") {
    check(!nRes.ok && nRes.code === 1 && Buffer.compare(fs.readFileSync(nCfg), buf) === 0, `toml ${name}: refused and file untouched`);
  }
  if (name === "foreign-root-key" || name === "orphan-open") {
    check(nRes.ok && nRes.warnings.length > 0 && Buffer.compare(fs.readFileSync(nCfg), buf) === 0, `toml ${name}: warned and left file untouched`);
  }
}

// Legacy Make marker AND new Node marker are both recognized by stripCodexConfigBlock and syncCodexConfig
const nodeMarkerCfg = path.join(tomlDir, "node-marker.toml");
fs.writeFileSync(
  nodeMarkerCfg,
  `${CODEX_BLOCK_OPEN_NODE}\ndeveloper_instructions = '''\nold\n'''\n${CODEX_BLOCK_CLOSE}\nproject_doc_max_bytes = 0\n`,
);
check(
  stripCodexConfigBlock(nodeMarkerCfg).toString("utf8") === "project_doc_max_bytes = 0\n",
  "stripCodexConfigBlock recognizes Node sync marker",
);
const refreshNodeMarker = syncCodexConfig(tomlDir, {
  configPath: nodeMarkerCfg,
  agentsPath: sampleAgentsPath,
  checkTier0TripleQuote: false,
});
check(refreshNodeMarker.ok && refreshNodeMarker.written, "syncCodexConfig replaces existing Node-marked block cleanly");
check(parseToml(fs.readFileSync(nodeMarkerCfg, "utf8")).developer_instructions === sampleAgentsBody, "re-synced config.toml parses back with exact body");

// Symlink + custom file mode preserved on syncCodexConfig
const realToml = path.join(tomlDir, "real-config.toml");
const linkToml = path.join(tomlDir, "link-config.toml");
fs.writeFileSync(realToml, "project_doc_max_bytes = 0\n", { mode: 0o640 });
if (process.platform !== "win32") fs.chmodSync(realToml, 0o640);
fs.symlinkSync(realToml, linkToml);
const symTomlRes = syncCodexConfig(tomlDir, {
  configPath: linkToml,
  agentsPath: sampleAgentsPath,
  checkTier0TripleQuote: false,
});
check(symTomlRes.ok && fs.lstatSync(linkToml).isSymbolicLink(), "syncCodexConfig preserves symlink identity");
if (process.platform !== "win32") {
  check((fs.statSync(realToml).mode & 0o777) === 0o640, "syncCodexConfig preserves custom 0640 mode");
}

// 4. Standalone sync.mjs CLI without catalog checkout, Make, Python, or Git on PATH
const standaloneNode = path.join(tmp, "standalone-node");
seedFullInstalledTree(standaloneNode);
fs.copyFileSync(path.join(coreRoot, "common", ".codex", "config.toml"), path.join(standaloneNode, ".codex", "config.toml"));

// Run standalone sync.mjs with empty PATH (no make, python3, git) and cwd inside the isolated project
const nodeOnlyEnv = makeEmptyPathEnv();
const syncScript = path.join(standaloneNode, ".agent-kit", "sync", "sync.mjs");
const cliRun1 = spawnSync(process.execPath, [syncScript], {
  cwd: standaloneNode,
  env: nodeOnlyEnv,
  encoding: "utf8",
});
check(cliRun1.status === 0 && cliRun1.stdout.includes("parity: OK"), `standalone sync.mjs failed: exit=${cliRun1.status} out=${cliRun1.stdout} err=${cliRun1.stderr}`);

// Edit context and run a second time (still no Make/Python/Git/catalog)
fs.appendFileSync(path.join(standaloneNode, ".agent-kit-local", "context", "architecture.md"), "\nStandalone edit: café\n");
const cliRun2 = spawnSync(process.execPath, [syncScript, "sync-agents"], {
  cwd: standaloneNode,
  env: nodeOnlyEnv,
  encoding: "utf8",
});
check(cliRun2.status === 0, `standalone sync.mjs second run failed: ${cliRun2.stderr}`);
for (const rel of [
  ".codex/AGENTS.md",
  ".codex/config.toml",
  ".codex/agents/code-reviewer.md",
  ".cursor/rules/agent-kit.mdc",
  ".github/copilot-instructions.md",
]) {
  check(
    fs.readFileSync(path.join(standaloneNode, ...rel.split("/")), "utf8").includes("Standalone edit: café"),
    `standalone sync.mjs propagated edit into ${rel}`,
  );
}

// Triple-quote in Tier-0 doc fails sync.mjs, names the offending doc, and leaves config.toml intact
const prevStandaloneToml = fs.readFileSync(path.join(standaloneNode, ".codex", "config.toml"));
fs.appendFileSync(path.join(standaloneNode, ".agent-kit-local", "context", "architecture.md"), "\nSample: '''\n");
const cliTriple = spawnSync(process.execPath, [syncScript, "sync-generate"], {
  cwd: standaloneNode,
  env: nodeOnlyEnv,
  encoding: "utf8",
});
check(
  cliTriple.status === 1 && cliTriple.stderr.includes("architecture.md contains '''"),
  `sync.mjs triple-quote rejection failed: exit=${cliTriple.status} err=${cliTriple.stderr}`,
);
check(
  Buffer.compare(prevStandaloneToml, fs.readFileSync(path.join(standaloneNode, ".codex", "config.toml"))) === 0,
  "failed sync.mjs triple-quote check leaves existing config.toml intact",
);

// CLI --help, --root, validate-skills, empty --root, and unknown command exit codes
const cliHelp = spawnSync(process.execPath, [syncScript, "--help"], { encoding: "utf8" });
check(cliHelp.status === 0 && cliHelp.stdout.includes("sync-agents"), "sync.mjs --help exits 0");
const cliValRoot = spawnSync(process.execPath, [syncScript, "validate-skills", "--root", standaloneNode], {
  cwd: tmp,
  env: nodeOnlyEnv,
  encoding: "utf8",
});
check(cliValRoot.status === 0 && cliValRoot.stdout.includes("parity: OK"), "sync.mjs validate-skills --root exits 0 from another cwd");
const cliEmptyRoot = spawnSync(process.execPath, [syncScript, "--root", ""], { encoding: "utf8" });
check(cliEmptyRoot.status === EXIT_USAGE, "sync.mjs --root '' exits 2");
const cliBadCmd = spawnSync(process.execPath, [syncScript, "nope"], { encoding: "utf8" });
check(cliBadCmd.status === EXIT_USAGE, "sync.mjs unknown command exits 2");
check(stripCodexConfigBlock(tomlDir).length === 0, "stripCodexConfigBlock returns empty buffer on a directory path");

if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
  const roTomlDir = path.join(tmp, "ro-toml-dir");
  fs.mkdirSync(roTomlDir);
  const roToml = path.join(roTomlDir, "config.toml");
  fs.writeFileSync(roToml, "project_doc_max_bytes = 0\n");
  fs.chmodSync(roTomlDir, 0o555);
  let tomlWriteFailed = false;
  try {
    syncCodexConfig(tomlDir, { configPath: roToml, agentsPath: sampleAgentsPath, checkTier0TripleQuote: false });
  } catch {
    tomlWriteFailed = true;
  } finally {
    fs.chmodSync(roTomlDir, 0o755);
  }
  check(tomlWriteFailed && fs.readFileSync(roToml, "utf8") === "project_doc_max_bytes = 0\n", "failed syncCodexConfig atomic write leaves original config.toml intact");
}

// ---- T5.1 & T5.2 (Slice 5 Phase 1): Read-only resolution, skip guard, external stacks & seed baseline ----

const installMjsPath = path.join(coreRoot, "install.mjs");
const installShPath = path.join(coreRoot, "install.sh");

// 1. CLI --list and --help match core/install.sh
const mjsHelp = spawnSync(process.execPath, [installMjsPath, "--help"], { encoding: "utf8" });
check(mjsHelp.status === 0 && mjsHelp.stdout.includes("USAGE"), "install.mjs --help exits 0");
const mjsNoArgs = spawnSync(process.execPath, [installMjsPath], { encoding: "utf8" });
check(mjsNoArgs.status === EXIT_USAGE && mjsNoArgs.stdout.includes("USAGE"), "install.mjs with no args exits 2");
const mjsList = spawnSync(process.execPath, [installMjsPath, "--list"], { encoding: "utf8" });
const shList = spawnSync(installShPath, ["--list"], { encoding: "utf8" });
check(mjsList.status === 0 && mjsList.stdout === shList.stdout, "install.mjs --list matches core/install.sh --list byte-for-byte");

// 2. External --stacks roots (repeatable, deduplicated, duplicate stack refused before writes)
const extRoot1 = path.join(tmp, "ext-stacks-1");
const extRoot2 = path.join(tmp, "ext-stacks-2");
fs.mkdirSync(path.join(extRoot1, "acme", "context"), { recursive: true });
fs.writeFileSync(
  path.join(extRoot1, "acme", "stack.yml"),
  "name: acme\ndescription: Acme stack.\nlayers:\n  - backend\nmodules:\n  # comment\n  - acme-core # inline\n  - acme-web\ncontext:\n  - architecture.md\n",
);
fs.writeFileSync(path.join(extRoot1, "acme", "context", "architecture.md"), "# Acme arch v1\n");
fs.mkdirSync(path.join(extRoot2, "acme"), { recursive: true });
fs.writeFileSync(path.join(extRoot2, "acme", "stack.yml"), "name: acme\ndescription: Duplicate.\n");

check(
  JSON.stringify(readStackModules(extRoot1, "acme")) === JSON.stringify(["acme-core", "acme-web"]),
  "readStackModules parses YAML list items and ignores comments/blanks",
);

const listWithExt = formatStackList([path.join(coreRoot, "stacks"), extRoot1, extRoot2], coreRoot);
check(listWithExt.includes("(duplicate — install refuses)"), "formatStackList flags duplicate stack names");

// Passing the same --stacks root twice (or via symlink) deduplicates instead of flagging a duplicate
const installTarget = path.join(tmp, "ro-install-target");
fs.mkdirSync(installTarget);
const extRoot1Link = path.join(tmp, "ext-stacks-1-link");
fs.symlinkSync(extRoot1, extRoot1Link);
const parsedDedup = parseInstallArgs(["acme", installTarget, "--stacks", extRoot1, "--stacks", extRoot1Link], {
  srcDir: coreRoot,
  cwd: tmp,
});
check(parsedDedup.action === "install" && parsedDedup.stackRoot === fs.realpathSync(extRoot1), "repeated and symlinked --stacks root deduplicates");

// CLI --stacks <dir> --list and --list --stacks <dir> both match core/install.sh
const mjsListExt1 = spawnSync(process.execPath, [installMjsPath, "--stacks", extRoot1, "--list"], { encoding: "utf8" });
const shListExt1 = spawnSync(installShPath, ["--stacks", extRoot1, "--list"], { encoding: "utf8" });
const mjsListExt2 = spawnSync(process.execPath, [installMjsPath, "--list", "--stacks", extRoot1], { encoding: "utf8" });
check(mjsListExt1.status === 0 && mjsListExt1.stdout === shListExt1.stdout, "install.mjs --stacks <dir> --list matches core/install.sh");
check(mjsListExt2.status === 0 && mjsListExt2.stdout === shListExt1.stdout, "install.mjs --list --stacks <dir> matches core/install.sh");

// Missing LICENSE or NOTICE refused before writes
const noLicKit = path.join(tmp, "no-lic-kit");
fs.mkdirSync(path.join(noLicKit, "stacks", "generic"), { recursive: true });
fs.writeFileSync(path.join(noLicKit, "stacks", "generic", "stack.yml"), "name: generic\ndescription: Generic\n");
let noLicErr = null;
try { parseInstallArgs(["generic", installTarget], { srcDir: noLicKit, cwd: tmp }); } catch (e) { noLicErr = e; }
check(noLicErr instanceof PreflightError && noLicErr.message.includes("LICENSE"), "missing LICENSE refused before writes");

// Duplicate stack across two distinct roots refuses cleanly with exit 2
let dupErr = null;
try {
  parseInstallArgs(["acme", installTarget, "--stacks", extRoot1, "--stacks", extRoot2], { srcDir: coreRoot, cwd: tmp });
} catch (err) {
  dupErr = err;
}
check(dupErr instanceof PreflightError && dupErr.code === EXIT_USAGE && dupErr.message.includes("more than one stacks root"), "duplicate stack across roots refused");

// Unknown stack, missing target, regular file target, broken symlink target, empty/flag --stacks, unknown flag all throw PreflightError(2)
const regularFileTarget = path.join(tmp, "not-a-dir.txt");
fs.writeFileSync(regularFileTarget, "x\n");
const brokenTargetLink = path.join(tmp, "broken-target-link");
fs.symlinkSync(path.join(tmp, "no-such-target"), brokenTargetLink);
for (const badArgs of [
  ["no-such-stack", installTarget],
  ["generic", path.join(tmp, "missing-target")],
  ["generic", regularFileTarget],
  ["generic", brokenTargetLink],
  ["generic", installTarget, "--stacks", path.join(tmp, "missing-root")],
  ["generic", installTarget, "--stacks", ""],
  ["generic", installTarget, "--stacks", "--list"],
  ["generic", installTarget, "--bogus-flag"],
  ["generic"],
]) {
  let errCaught = null;
  try { parseInstallArgs(badArgs, { srcDir: coreRoot, cwd: tmp }); } catch (e) { errCaught = e; }
  check(errCaught instanceof PreflightError && errCaught.code === EXIT_USAGE, `parseInstallArgs rejects ${JSON.stringify(badArgs)}`);
}

// 3. Git provenance, skip guard, dirty tree, residue, sentinel repair, legacy prefix fallback & seed classification
const simRepo = path.join(tmp, "sim-kit-repo");
const simCore = path.join(simRepo, "core");
fs.mkdirSync(path.join(simCore, "common", ".claude"), { recursive: true });
fs.mkdirSync(path.join(simCore, "common", ".codex"), { recursive: true });
fs.mkdirSync(path.join(simCore, "stacks", "demo", "context"), { recursive: true });
fs.mkdirSync(path.join(simCore, "stacks", "other", "context"), { recursive: true });
fs.writeFileSync(path.join(simCore, "LICENSE"), "MIT\n");
fs.writeFileSync(path.join(simCore, "NOTICE"), "NOTICE\n");
fs.writeFileSync(path.join(simCore, "stacks", "demo", "stack.yml"), "name: demo\ndescription: Demo\n");
fs.writeFileSync(path.join(simCore, "stacks", "other", "stack.yml"), "name: other\ndescription: Other\n");

// Commit 1 (legacy unprefixed layout before moving into core/)
execGit(simRepo, ["init", "-q", "-b", "main"], gitCfg);
execGit(simRepo, ["config", "user.name", "T"], gitCfg);
execGit(simRepo, ["config", "user.email", "t@e.t"], gitCfg);
execGit(simRepo, ["config", "commit.gpgsign", "false"], gitCfg);
fs.mkdirSync(path.join(simRepo, "common", ".claude"), { recursive: true });
fs.mkdirSync(path.join(simRepo, "stacks", "demo", "context"), { recursive: true });
fs.writeFileSync(path.join(simRepo, "common", ".claude", "CLAUDE.md"), "# Seed v1\n");
fs.writeFileSync(path.join(simRepo, "stacks", "demo", "context", "architecture.md"), "# Demo arch v1\n");
execGit(simRepo, ["add", "."], gitCfg);
execGit(simRepo, ["commit", "-q", "-m", "v1 unprefixed"], gitCfg);
const v1Sha = gitShortHead(simRepo, gitCfg);

// Commit 2 (moved into core/ with updated seeds)
fs.writeFileSync(path.join(simCore, "common", ".claude", "CLAUDE.md"), "# Seed v2\n");
fs.writeFileSync(path.join(simCore, "common", ".claude", "settings.json"), '{\n  "permissions": {"allow": ["Bash(ls:*)"]}\n}\n');
fs.writeFileSync(path.join(simCore, "common", ".codex", "config.toml"), "project_doc_max_bytes = 0\n");
fs.writeFileSync(path.join(simCore, "stacks", "demo", "context", "architecture.md"), "# Demo arch v2\n");
fs.writeFileSync(path.join(simCore, "stacks", "other", "context", "architecture.md"), "# Other arch v2\n");
fs.rmSync(path.join(simRepo, "common"), { recursive: true, force: true });
fs.rmSync(path.join(simRepo, "stacks"), { recursive: true, force: true });
execGit(simRepo, ["add", "-A"], gitCfg);
execGit(simRepo, ["commit", "-q", "-m", "v2 moved under core/"], gitCfg);
const v2Sha = gitShortHead(simCore, gitCfg);

// Verify legacy unprefixed baseline lookup, Windows backslash normalization, and missing-history fallback
const legacyPrev = { exists: true, stack: "demo", version: v1Sha, source: simCore, stackSource: "", stackVersion: "" };
const legacyKitBase = resolveSeedBaseline("kit", "common/.claude/CLAUDE.md", { srcDir: simCore, prev: legacyPrev, gitOpts: gitCfg });
check(legacyKitBase !== null && legacyKitBase.buf.toString("utf8") === "# Seed v1\n", "resolveSeedBaseline falls back to unprefixed path for legacy kit stamps");
const winRelBase = resolveSeedBaseline("kit", "common\\.claude\\CLAUDE.md", { srcDir: simCore, prev: legacyPrev, gitOpts: gitCfg });
check(winRelBase !== null && winRelBase.buf.toString("utf8") === "# Seed v1\n", "resolveSeedBaseline normalizes Windows backslashes for git specs");
const legacyStackBase = resolveSeedBaseline("stack", "demo/context/architecture.md", { srcDir: simCore, prev: legacyPrev, gitOpts: gitCfg });
check(legacyStackBase !== null && legacyStackBase.buf.toString("utf8") === "# Demo arch v1\n", "resolveSeedBaseline falls back to unprefixed stacks/ path for old stamps without stack_source");
const missingHistPrev = { ...legacyPrev, version: "deadbeef" };
check(
  resolveSeedBaseline("kit", "common/.claude/CLAUDE.md", { srcDir: simCore, prev: missingHistPrev, gitOpts: gitCfg }) === null,
  "resolveSeedBaseline returns null on missing history SHA (treated as edited)",
);

// External stack repo history: live stackSource resolves against external repo, vanished falls back to kit history
const extGitRepo = path.join(tmp, "ext-git-stacks");
fs.mkdirSync(path.join(extGitRepo, "extstack", "context"), { recursive: true });
fs.writeFileSync(path.join(extGitRepo, "extstack", "stack.yml"), "name: extstack\ndescription: Ext\n");
fs.writeFileSync(path.join(extGitRepo, "extstack", "context", "architecture.md"), "# Ext v1\n");
execGit(extGitRepo, ["init", "-q", "-b", "main"], gitCfg);
execGit(extGitRepo, ["config", "user.name", "T"], gitCfg);
execGit(extGitRepo, ["config", "user.email", "t@e.t"], gitCfg);
execGit(extGitRepo, ["config", "commit.gpgsign", "false"], gitCfg);
execGit(extGitRepo, ["add", "."], gitCfg);
execGit(extGitRepo, ["commit", "-q", "-m", "ext v1"], gitCfg);
const extV1 = gitShortHead(extGitRepo, gitCfg);
const extPrev = { exists: true, stack: "extstack", version: v2Sha, source: simCore, stackSource: extGitRepo, stackVersion: extV1 };
const extBase = resolveSeedBaseline("stack", "extstack/context/architecture.md", { srcDir: simCore, prev: extPrev, gitOpts: gitCfg });
check(extBase !== null && extBase.buf.toString("utf8") === "# Ext v1\n", "resolveSeedBaseline reads external stack repo history");

// Reset classifies as "reset" even when destination is absent (matching install.sh seed_once)
check(
  classifySeed({
    srcFile: path.join(simCore, "common", ".claude", "CLAUDE.md"),
    destFile: path.join(tmp, "absent-seed-dest.md"),
    resetDefaults: true,
    srcDir: simCore,
    prev: legacyPrev,
    gitOpts: gitCfg,
  }).action === "reset",
  "classifySeed returns reset when resetDefaults=true even if destFile is absent",
);

// Seed classification: untouched v1 seed refreshes; edited seed keeps; stack switch replaces untouched old-stack seed and keeps+warns edited
const simTarget = path.join(tmp, "sim-target");
fs.mkdirSync(path.join(simTarget, ".claude"), { recursive: true });
fs.mkdirSync(path.join(simTarget, ".codex"), { recursive: true });
fs.mkdirSync(path.join(simTarget, ".agent-kit-local", "context"), { recursive: true });
fs.writeFileSync(path.join(simTarget, ".claude", "CLAUDE.md"), "# Seed v1\n");
check(
  classifySeed({
    srcFile: path.join(simCore, "common", ".claude", "CLAUDE.md"),
    destFile: path.join(simTarget, ".claude", "CLAUDE.md"),
    rel: "common/.claude/CLAUDE.md",
    kind: "kit",
    srcDir: simCore,
    prev: legacyPrev,
    gitOpts: gitCfg,
  }).action === "refresh",
  "untouched legacy seed classifies as refresh",
);
fs.writeFileSync(path.join(simTarget, ".claude", "CLAUDE.md"), "# Custom project edit\n");
check(
  classifySeed({
    srcFile: path.join(simCore, "common", ".claude", "CLAUDE.md"),
    destFile: path.join(simTarget, ".claude", "CLAUDE.md"),
    rel: "common/.claude/CLAUDE.md",
    kind: "kit",
    srcDir: simCore,
    prev: legacyPrev,
    gitOpts: gitCfg,
  }).action === "keep",
  "edited seed classifies as keep",
);

// Block-blind codex config.toml and key-blind claude settings.json classify as up-to-date despite generated parts
fs.writeFileSync(
  path.join(simTarget, ".codex", "config.toml"),
  `${CODEX_BLOCK_OPEN_NODE}\ndeveloper_instructions = '''\nbody\n'''\n${CODEX_BLOCK_CLOSE}\nproject_doc_max_bytes = 0\n`,
);
check(
  classifyCodexConfigSeed({
    srcFile: path.join(simCore, "common", ".codex", "config.toml"),
    destFile: path.join(simTarget, ".codex", "config.toml"),
    rel: "common/.codex/config.toml",
    srcDir: simCore,
    prev: legacyPrev,
    gitOpts: gitCfg,
  }).action === "up-to-date",
  "classifyCodexConfigSeed ignores generated block",
);
fs.writeFileSync(
  path.join(simTarget, ".claude", "settings.json"),
  '{\n  "permissions": {"allow": ["Bash(ls:*)"]},\n  "claudeMdExcludes": ["**/x/CLAUDE.md"]\n}\n',
);
check(
  classifyClaudeSettingsSeed({
    srcFile: path.join(simCore, "common", ".claude", "settings.json"),
    destFile: path.join(simTarget, ".claude", "settings.json"),
    rel: "common/.claude/settings.json",
    srcDir: simCore,
    prev: legacyPrev,
    gitOpts: gitCfg,
  }).action === "up-to-date",
  "classifyClaudeSettingsSeed ignores claudeMdExcludes",
);

// Context switch: untouched v1 demo seed -> replace-prev-stack; edited -> keep-prev-stack-edited
fs.writeFileSync(path.join(simTarget, ".agent-kit-local", "context", "architecture.md"), "# Demo arch v1\n");
check(
  classifyContextSeed({
    srcFile: path.join(simCore, "stacks", "other", "context", "architecture.md"),
    destFile: path.join(simTarget, ".agent-kit-local", "context", "architecture.md"),
    basename: "architecture.md",
    stack: "other",
    stackRoots: [path.join(simCore, "stacks")],
    srcDir: simCore,
    prev: legacyPrev,
    gitOpts: gitCfg,
  }).action === "replace-prev-stack",
  "stack switch classifies untouched previous-stack context as replace-prev-stack",
);
fs.writeFileSync(path.join(simTarget, ".agent-kit-local", "context", "architecture.md"), "# Project custom arch\n");
check(
  classifyContextSeed({
    srcFile: path.join(simCore, "stacks", "other", "context", "architecture.md"),
    destFile: path.join(simTarget, ".agent-kit-local", "context", "architecture.md"),
    basename: "architecture.md",
    stack: "other",
    stackRoots: [path.join(simCore, "stacks")],
    srcDir: simCore,
    prev: legacyPrev,
    gitOpts: gitCfg,
  }).action === "keep-prev-stack-edited",
  "stack switch classifies edited previous-stack context as keep-prev-stack-edited",
);

// Skip guard: matching stamp + intact sentinels skips; missing sentinel triggers repair; add-on residue blocks skip; dirty blocks skip; --force overrides
const simStacksPhys = fs.realpathSync(path.join(simCore, "stacks"));
for (const s of [
  ".agent-kit/common/process/shell-hygiene.md",
  ".agent-kit/common/conventions/placeholder.md",
  ".agent-kit/sync/runtime.mjs",
  ".agent-kit/sync/generate.mjs",
  ".agent-kit/sync/json-merge.mjs",
  ".agent-kit/sync/toml.mjs",
  ".agent-kit/sync/sync.mjs",
  ".claude/skills/backend/SKILL.md",
  ".codex/skills/backend/SKILL.md",
]) {
  fs.mkdirSync(path.dirname(path.join(simTarget, ...s.split("/"))), { recursive: true });
  fs.writeFileSync(path.join(simTarget, ...s.split("/")), "ok\n");
}
fs.writeFileSync(
  path.join(simTarget, ".synced-from"),
  `stack: demo\nversion: ${v2Sha}\nsource: ${simCore}\ninstalled: 2026-12-28T00:00:00Z\nstack_source: ${simStacksPhys}\nstack_version: ${v2Sha}\n`,
);
const simReq = parseInstallArgs(["demo", simTarget], { srcDir: simCore, cwd: tmp });
const stClean = inspectInstallState(simReq, { srcDir: simCore, gitOpts: gitCfg });
check(stClean.shouldSkip && !stClean.repairNeeded, "matching clean stamp with intact sentinels skips");

const stForce = inspectInstallState({ ...simReq, force: true }, { srcDir: simCore, gitOpts: gitCfg });
check(!stForce.shouldSkip, "--force overrides skip guard");

// Add-on residue blocks skip
fs.mkdirSync(path.join(simTarget, ".claude", "skills", "addon"), { recursive: true });
fs.writeFileSync(path.join(simTarget, ".claude", "skills", "addon", ".synced-from"), "skill: addon\n");
const stResidue = inspectInstallState(simReq, { srcDir: simCore, gitOpts: gitCfg });
check(!stResidue.shouldSkip && stResidue.addonResidue, "stamped add-on skill blocks skip guard");
fs.rmSync(path.join(simTarget, ".claude", "skills", "addon"), { recursive: true, force: true });

// Missing sentinel (including generate.mjs) triggers repair instead of skipping
fs.unlinkSync(path.join(simTarget, ".agent-kit", "sync", "generate.mjs"));
const stMissingGen = inspectInstallState(simReq, { srcDir: simCore, gitOpts: gitCfg });
check(
  !stMissingGen.shouldSkip && stMissingGen.repairNeeded && stMissingGen.missingSentinels.includes(".agent-kit/sync/generate.mjs"),
  "missing generate.mjs sentinel triggers repair instead of skip",
);
fs.writeFileSync(path.join(simTarget, ".agent-kit", "sync", "generate.mjs"), "ok\n");

fs.unlinkSync(path.join(simTarget, ".agent-kit", "sync", "sync.mjs"));
const stDamaged = inspectInstallState(simReq, { srcDir: simCore, gitOpts: gitCfg });
check(!stDamaged.shouldSkip && stDamaged.repairNeeded && stDamaged.missingSentinels.includes(".agent-kit/sync/sync.mjs"), "missing sentinel triggers repair instead of skip");
fs.writeFileSync(path.join(simTarget, ".agent-kit", "sync", "sync.mjs"), "ok\n");

// Dirty kit checkout blocks skip
fs.writeFileSync(path.join(simCore, "dirty.tmp"), "x\n");
const stDirty = inspectInstallState(simReq, { srcDir: simCore, gitOpts: gitCfg });
check(!stDirty.shouldSkip && stDirty.kitDirty, "dirty kit checkout blocks skip guard");
fs.unlinkSync(path.join(simCore, "dirty.tmp"));

// --reset-defaults, .user-kit residue, .codex/skills stamped residue, broken-symlink sentinel, different stack_source,
// ignored external stacks root, dirty external stacks root, and unversioned kit all block skip
check(!inspectInstallState({ ...simReq, resetDefaults: true }, { srcDir: simCore, gitOpts: gitCfg }).shouldSkip, "--reset-defaults overrides skip guard");

fs.mkdirSync(path.join(simTarget, ".user-kit"), { recursive: true });
check(!inspectInstallState(simReq, { srcDir: simCore, gitOpts: gitCfg }).shouldSkip, ".user-kit directory blocks skip guard");
fs.rmSync(path.join(simTarget, ".user-kit"), { recursive: true, force: true });

fs.mkdirSync(path.join(simTarget, ".codex", "skills", "codex-addon"), { recursive: true });
fs.writeFileSync(path.join(simTarget, ".codex", "skills", "codex-addon", ".synced-from"), "skill: codex-addon\n");
check(!inspectInstallState(simReq, { srcDir: simCore, gitOpts: gitCfg }).shouldSkip, ".codex/skills stamped add-on blocks skip guard");
fs.rmSync(path.join(simTarget, ".codex", "skills", "codex-addon"), { recursive: true, force: true });

fs.unlinkSync(path.join(simTarget, ".agent-kit", "sync", "sync.mjs"));
fs.symlinkSync(path.join(tmp, "no-such-sync"), path.join(simTarget, ".agent-kit", "sync", "sync.mjs"));
check(inspectInstallState(simReq, { srcDir: simCore, gitOpts: gitCfg }).repairNeeded, "broken-symlink sentinel triggers repair");
fs.unlinkSync(path.join(simTarget, ".agent-kit", "sync", "sync.mjs"));
fs.writeFileSync(path.join(simTarget, ".agent-kit", "sync", "sync.mjs"), "ok\n");

// Ignored stacks root inside enclosing git repo reads as unversioned (never skips)
fs.writeFileSync(path.join(simRepo, ".gitignore"), "ignored-stacks/\n");
fs.mkdirSync(path.join(simRepo, "ignored-stacks", "ign", "context"), { recursive: true });
fs.writeFileSync(path.join(simRepo, "ignored-stacks", "ign", "stack.yml"), "name: ign\ndescription: Ignored\n");
const ignReq = parseInstallArgs(["ign", simTarget, "--stacks", path.join(simRepo, "ignored-stacks")], { srcDir: simCore, cwd: tmp });
check(inspectInstallState(ignReq, { srcDir: simCore, gitOpts: gitCfg }).stackVersion === "unversioned", "ignored stacks root inside git repo reports unversioned");
fs.unlinkSync(path.join(simRepo, ".gitignore"));
fs.rmSync(path.join(simRepo, "ignored-stacks"), { recursive: true, force: true });

// Dirty external stacks root while kit is clean blocks skip
fs.writeFileSync(path.join(extGitRepo, "dirty.txt"), "d\n");
const extReq = parseInstallArgs(["extstack", simTarget, "--stacks", extGitRepo], { srcDir: simCore, cwd: tmp });
const stExtDirty = inspectInstallState(extReq, { srcDir: simCore, gitOpts: gitCfg });
check(!stExtDirty.shouldSkip && !stExtDirty.kitDirty && stExtDirty.stackDirty, "dirty external stacks root blocks skip even when kit is clean");
fs.unlinkSync(path.join(extGitRepo, "dirty.txt"));

// Missing .synced-from blocks skip
fs.unlinkSync(path.join(simTarget, ".synced-from"));
check(!inspectInstallState(simReq, { srcDir: simCore, gitOpts: gitCfg }).shouldSkip, "missing .synced-from blocks skip guard");

// ---- T5.3 (Slice 5 Phase 2): Full apply lifecycle differential parity vs core/install.sh & recovery ----

function snapshotTree(rootDir) {
  const out = new Map();
  const walk = (dir, relBase) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = path.join(dir, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const lst = fs.lstatSync(full);
      if (lst.isDirectory()) {
        walk(full, rel);
      } else if (lst.isFile()) {
        out.set(rel, { buf: fs.readFileSync(full), mode: lst.mode & 0o777 });
      }
    }
  };
  walk(rootDir, "");
  return out;
}

function normalizeSyncedFrom(buf) {
  return buf.toString("utf8").replace(/^installed: .*$/m, "installed: <TS>");
}

// 1. Fresh install full tree byte-for-byte parity: core/install.mjs vs core/install.sh (same folder name so claudeMdExcludes matches!)
const diffBaseA = path.join(tmp, "diff-a", "same-app");
const diffBaseB = path.join(tmp, "diff-b", "same-app");
fs.mkdirSync(diffBaseA, { recursive: true });
fs.mkdirSync(diffBaseB, { recursive: true });

// Pre-seed user files to test foreign instructions, Copilot backup, VS Code merge, project-owned planning & non-declared modules
for (const d of [diffBaseA, diffBaseB]) {
  fs.writeFileSync(path.join(d, "CLAUDE.md"), "# Root CLAUDE\n");
  fs.writeFileSync(path.join(d, "AGENTS.md"), "# Root AGENTS\n");
  fs.mkdirSync(path.join(d, ".github"), { recursive: true });
  fs.writeFileSync(path.join(d, ".github", "copilot-instructions.md"), "# Existing Copilot\n");
  fs.mkdirSync(path.join(d, ".vscode"), { recursive: true });
  fs.writeFileSync(path.join(d, ".vscode", "settings.json"), '{\n  "editor.tabSize": 4\n}\n');
  fs.mkdirSync(path.join(d, ".agent-kit-local", "planning"), { recursive: true });
  fs.writeFileSync(path.join(d, ".agent-kit-local", "planning", "ROADMAP.md"), "# Keep me\n");
  fs.mkdirSync(path.join(d, ".agent-kit-local", "modules", "project-own"), { recursive: true });
  fs.writeFileSync(path.join(d, ".agent-kit-local", "modules", "project-own", "module.md"), "# Project own module\n");
}

// --check must write NOTHING to a fresh directory
const dryTarget = path.join(tmp, "dry-target");
fs.mkdirSync(dryTarget);
const dryRun = spawnSync(process.execPath, [installMjsPath, "quarkus", dryTarget, "--check"], { encoding: "utf8" });
check(dryRun.status === 0 && dryRun.stdout.includes("dry run") && fs.readdirSync(dryTarget).length === 0, "install.mjs --check writes nothing");

// Build a genuinely isolated PATH holding ONLY node and git (no make, no python3!)
function makeNodeAndGitOnlyEnv() {
  const finder = process.platform === "win32" ? "where" : "which";
  const gitLookup = spawnSync(finder, ["git"], { encoding: "utf8" });
  const gitPath = ((gitLookup.stdout ?? "").split(/\r?\n/)[0] ?? "").trim();
  if (process.platform === "win32") {
    const dirs = [path.dirname(process.execPath), gitPath ? path.dirname(gitPath) : ""].filter(Boolean);
    return makeEmptyPathEnv({ PATH: dirs.join(path.delimiter) });
  }
  const isolatedBin = path.join(tmp, "node-git-only-bin");
  fs.mkdirSync(isolatedBin, { recursive: true });
  const nodeLink = path.join(isolatedBin, "node");
  const gitLink = path.join(isolatedBin, "git");
  if (!fs.existsSync(nodeLink)) fs.symlinkSync(process.execPath, nodeLink);
  if (!fs.existsSync(gitLink) && gitPath) fs.symlinkSync(gitPath, gitLink);
  return makeEmptyPathEnv({ PATH: isolatedBin });
}

const nodeAndGitEnv = makeNodeAndGitOnlyEnv();
if (process.platform !== "win32") {
  check(spawnSync("make", ["--version"], { env: nodeAndGitEnv }).error?.code === "ENOENT", "isolated env genuinely excludes make");
  check(spawnSync("python3", ["--version"], { env: nodeAndGitEnv }).error?.code === "ENOENT", "isolated env genuinely excludes python3");
}

const mjsInstall = spawnSync(process.execPath, [installMjsPath, "quarkus", diffBaseA], {
  env: nodeAndGitEnv,
  encoding: "utf8",
});
check(mjsInstall.status === 0 && mjsInstall.stdout.includes("Done."), `install.mjs quarkus failed: exit=${mjsInstall.status}\n${mjsInstall.stdout}\n${mjsInstall.stderr}`);

if (process.platform !== "win32") {
  const shInstall = spawnSync(installShPath, ["quarkus", diffBaseB], { encoding: "utf8" });
  check(shInstall.status === 0, `core/install.sh quarkus failed: ${shInstall.stderr}`);

  const snapNode = snapshotTree(diffBaseA);
  const snapSh = snapshotTree(diffBaseB);
  const nodeKeys = [...snapNode.keys()].sort();
  const shKeys = [...snapSh.keys()].sort();
  check(JSON.stringify(nodeKeys) === JSON.stringify(shKeys), `installed file set differs: onlyNode=${nodeKeys.filter((k) => !snapSh.has(k))} onlySh=${shKeys.filter((k) => !snapNode.has(k))}`);
  for (const rel of shKeys) {
    if (!snapNode.has(rel)) continue;
    if (rel === ".synced-from") {
      check(
        normalizeSyncedFrom(snapNode.get(rel).buf) === normalizeSyncedFrom(snapSh.get(rel).buf),
        ".synced-from matches core/install.sh (modulo timestamp)",
      );
    } else {
      check(
        Buffer.compare(snapNode.get(rel).buf, snapSh.get(rel).buf) === 0,
        `full install byte-for-byte parity failed on ${rel}`,
      );
    }
    if (process.platform !== "win32") {
      check(
        snapNode.get(rel).mode === snapSh.get(rel).mode,
        `file mode parity failed on ${rel}: Node=${snapNode.get(rel).mode.toString(8)} vs Sh=${snapSh.get(rel).mode.toString(8)}`,
      );
    }
  }
}

// 2. Stack switch (quarkus -> spring-boot): untouched context replaced, edited context kept+warned
fs.appendFileSync(path.join(diffBaseA, ".agent-kit-local", "context", "build-commands.md"), "\n# My custom build cmd\n");
const switchRun = spawnSync(process.execPath, [installMjsPath, "spring-boot", diffBaseA], {
  env: nodeAndGitEnv,
  encoding: "utf8",
});
check(switchRun.status === 0, `stack switch failed: ${switchRun.stderr}`);
check(switchRun.stdout.includes("replaced untouched 'quarkus' seed: .agent-kit-local/context/architecture.md"), "stack switch replaces untouched context seed");
check(switchRun.stdout.includes("seeded by stack 'quarkus', edited since"), "stack switch keeps and warns on edited context seed");
check(fs.readFileSync(path.join(diffBaseA, ".agent-kit-local", "context", "build-commands.md"), "utf8").includes("My custom build cmd"), "edited context preserved across stack switch");

// 3. Declared stack modules + --reset-defaults scope + symlinked seed mode preservation + --check --reset-defaults cleanliness
const modRoot = path.join(tmp, "ext-mod-root");
fs.mkdirSync(path.join(modRoot, "modstack", "conventions", "backend"), { recursive: true });
fs.mkdirSync(path.join(modRoot, "modstack", "context"), { recursive: true });
fs.mkdirSync(path.join(modRoot, "modstack", "modules", "fw-core"), { recursive: true });
fs.writeFileSync(
  path.join(modRoot, "modstack", "stack.yml"),
  "name: modstack\ndescription: Stack with module\nlayers:\n  - backend\ncontext:\n  - architecture.md\n  - build-commands.md\nmodules:\n  - fw-core\n",
);
fs.writeFileSync(path.join(modRoot, "modstack", "conventions", "backend", "code-style.md"), "# Style\n");
fs.writeFileSync(path.join(modRoot, "modstack", "context", "architecture.md"), "# Arch\n");
fs.writeFileSync(path.join(modRoot, "modstack", "context", "build-commands.md"), "# Build\n");
fs.writeFileSync(path.join(modRoot, "modstack", "modules", "fw-core", "module.md"), "# FW core seed\n");

fs.writeFileSync(path.join(diffBaseA, ".claude", "settings.local.json"), '{"local": true}\n');
const modInstall = spawnSync(process.execPath, [installMjsPath, "modstack", diffBaseA, "--stacks", modRoot], {
  env: nodeAndGitEnv,
  encoding: "utf8",
});
check(modInstall.status === 0 && fs.readFileSync(path.join(diffBaseA, ".agent-kit-local", "modules", "fw-core", "module.md"), "utf8") === "# FW core seed\n", "declared stack module seeded");
fs.writeFileSync(path.join(diffBaseA, ".agent-kit-local", "modules", "fw-core", "module.md"), "# Edited fw-core\n");

// Symlinked seed with custom mode 0640 must survive --reset-defaults intact
const symSeedReal = path.join(tmp, "real-cursor-perms.json");
const symSeedLink = path.join(diffBaseA, ".cursor", "permissions.json");
fs.writeFileSync(symSeedReal, '{"edited": true}\n', { mode: 0o640 });
if (process.platform !== "win32") fs.chmodSync(symSeedReal, 0o640);
fs.unlinkSync(symSeedLink);
fs.symlinkSync(symSeedReal, symSeedLink);

// --check --reset-defaults on a JSONC .vscode/settings.json must NOT emit stale JSONC warnings (it previews post-reset seed)
fs.writeFileSync(path.join(diffBaseA, ".vscode", "settings.json"), '{\n  // comment\n  "chat.useClaudeMdFile": true\n}\n');
const checkReset = spawnSync(
  process.execPath,
  [installMjsPath, "modstack", diffBaseA, "--stacks", modRoot, "--check", "--reset-defaults"],
  { env: nodeAndGitEnv, encoding: "utf8" },
);
check(
  checkReset.status === 0 && !checkReset.stdout.includes("vscode: could not merge") && checkReset.stdout.includes("vscode: skips CLAUDE.md, AGENTS.md"),
  `--check --reset-defaults judges post-reset VS Code seed cleanly:\n${checkReset.stdout}`,
);

const modReset = spawnSync(process.execPath, [installMjsPath, "modstack", diffBaseA, "--stacks", modRoot, "--reset-defaults"], {
  env: nodeAndGitEnv,
  encoding: "utf8",
});
check(modReset.status === 0, `--reset-defaults failed: ${modReset.stderr}`);
check(fs.lstatSync(symSeedLink).isSymbolicLink(), "--reset-defaults preserves symlink identity on seed files");
if (process.platform !== "win32") {
  check((fs.statSync(symSeedReal).mode & 0o777) === 0o640, "--reset-defaults preserves custom 0640 mode on symlinked seed");
}
check(fs.readFileSync(path.join(diffBaseA, ".agent-kit-local", "modules", "fw-core", "module.md"), "utf8") === "# FW core seed\n", "--reset-defaults resets declared stack module");
check(fs.readFileSync(path.join(diffBaseA, ".agent-kit-local", "modules", "project-own", "module.md"), "utf8") === "# Project own module\n", "--reset-defaults preserves project-owned module");
check(fs.readFileSync(path.join(diffBaseA, ".agent-kit-local", "planning", "ROADMAP.md"), "utf8") === "# Keep me\n", "--reset-defaults preserves planning");
check(!fs.existsSync(path.join(diffBaseA, ".claude", "settings.local.json")), "--reset-defaults removes settings.local.json");

// 4. 32 KiB Codex budget warning, advisory drift warning (exit 0), and mid-run failure + repair
const bigTarget = path.join(tmp, "big-codex-target");
fs.mkdirSync(path.join(bigTarget, ".agent-kit-local", "context"), { recursive: true });
fs.writeFileSync(path.join(bigTarget, ".agent-kit-local", "context", "architecture.md"), `# Huge\n${"a".repeat(34000)}\n`);
const bigRun = spawnSync(process.execPath, [installMjsPath, "generic", bigTarget], {
  env: nodeAndGitEnv,
  encoding: "utf8",
});
check(bigRun.status === 0 && bigRun.stdout.includes("over the kit's 32 KiB (32768-byte) budget"), "install.mjs warns when Codex AGENTS.md exceeds 32 KiB");

const failTarget = path.join(tmp, "fail-repair-target");
fs.mkdirSync(failTarget);
let outBuf = "";
let errBuf = "";
const fakeOut = { write(s) { outBuf += s; } };
const fakeErr = { write(s) { errBuf += s; } };
const failReq = parseInstallArgs(["generic", failTarget], { srcDir: coreRoot, cwd: tmp });
const failRes = applyInstall(failReq, {
  srcDir: coreRoot,
  stdout: fakeOut,
  stderr: fakeErr,
  syncGenerateFn() { throw new Error("simulated sync boom"); },
});
check(failRes.exitCode === 1 && errBuf.includes("FAILED PART-WAY") && errBuf.includes("--force"), "mid-run sync failure prints loud recovery notice");
const repairRun = spawnSync(process.execPath, [installMjsPath, "generic", failTarget, "--force"], {
  env: nodeAndGitEnv,
  encoding: "utf8",
});
check(repairRun.status === 0 && fs.existsSync(path.join(failTarget, ".codex", "AGENTS.md")) && fs.existsSync(path.join(failTarget, ".synced-from")), "subsequent --force rerun repairs mid-run failure cleanly");

// ---- T6.2 & T6.3 (Slice 6): Thin POSIX wrapper parity (spaces, Unicode, relative cwd, non-zero exit, missing node) ----

if (process.platform !== "win32") {
  const wrapBase = path.join(tmp, "wrapper cwd");
  const relTarget = "my app café";
  fs.mkdirSync(path.join(wrapBase, relTarget), { recursive: true });
  const shRel = spawnSync(installShPath, ["generic", relTarget, "--check", "--force"], {
    cwd: wrapBase,
    encoding: "utf8",
  });
  const mjsRel = spawnSync(process.execPath, [installMjsPath, "generic", relTarget, "--check", "--force"], {
    cwd: wrapBase,
    encoding: "utf8",
  });
  check(
    shRel.status === 0 && shRel.status === mjsRel.status && shRel.stdout === mjsRel.stdout && shRel.stderr === mjsRel.stderr,
    "install.sh thin wrapper matches direct node install.mjs on relative cwd, spaces and Unicode",
  );
  // Non-zero exit passthrough parity
  const shBad = spawnSync(installShPath, ["no-such-stack", relTarget], { cwd: wrapBase, encoding: "utf8" });
  const mjsBad = spawnSync(process.execPath, [installMjsPath, "no-such-stack", relTarget], { cwd: wrapBase, encoding: "utf8" });
  check(
    shBad.status === EXIT_USAGE && shBad.status === mjsBad.status && shBad.stderr === mjsBad.stderr,
    "install.sh thin wrapper preserves non-zero exit status and stderr",
  );
  // Missing node on an isolated PATH (only bash + dirname) exits 2 and leaves target untouched
  const noNodeBin = path.join(tmp, "no-node-bin");
  fs.mkdirSync(noNodeBin, { recursive: true });
  const bashBin = ((spawnSync("which", ["bash"], { encoding: "utf8" }).stdout ?? "").split(/\r?\n/)[0] ?? "").trim();
  const dirnameBin = ((spawnSync("which", ["dirname"], { encoding: "utf8" }).stdout ?? "").split(/\r?\n/)[0] ?? "").trim();
  if (bashBin && dirnameBin) {
    fs.symlinkSync(bashBin, path.join(noNodeBin, "bash"));
    fs.symlinkSync(dirnameBin, path.join(noNodeBin, "dirname"));
    const noNodeRes = spawnSync(bashBin, [installShPath, "generic", relTarget], {
      cwd: wrapBase,
      env: makeEmptyPathEnv({ PATH: noNodeBin }),
      encoding: "utf8",
    });
    check(
      noNodeRes.status === EXIT_USAGE &&
        noNodeRes.stderr.includes("Node.js >=") &&
        noNodeRes.stderr.includes("nothing was touched") &&
        fs.readdirSync(path.join(wrapBase, relTarget)).length === 0,
      `install.sh fails cleanly when node is missing: exit=${noNodeRes.status} err=${noNodeRes.stderr}`,
    );
  }
}

// ---- T9.1: Legacy Make/Python upgrade & Make/Python-free install + project-local resync ----
{
  const upgTarget = path.join(tmp, "t9-legacy-upgrade");
  fs.mkdirSync(path.join(upgTarget, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(upgTarget, ".github"), { recursive: true });
  fs.mkdirSync(path.join(upgTarget, ".agents", "rules"), { recursive: true });
  fs.mkdirSync(path.join(upgTarget, ".agents", "agents"), { recursive: true });

  // Simulate an older project installed with legacy Make/Python files and legacy Make markers
  fs.writeFileSync(
    path.join(upgTarget, ".codex", "Makefile"),
    "TIER0_DOCS = ../.agent-kit/common/process/planning.md\nsync-codex-config:\n\t@true\n",
  );
  fs.writeFileSync(
    path.join(upgTarget, ".codex", "sync-codex-config.py"),
    "# >>> agent-kit generated\ndeveloper_instructions = ''\n",
  );
  fs.writeFileSync(
    path.join(upgTarget, ".codex", "config.toml"),
    "# >>> agent-kit generated: do not edit — make -C .codex sync-agents\n" +
      "developer_instructions = '''\nold\n'''\n" +
      "# <<< agent-kit generated\n" +
      'project_doc_max_bytes = 0\n\n[user_custom]\nkeep = true\n',
  );
  fs.writeFileSync(
    path.join(upgTarget, ".github", "copilot-instructions.md"),
    "# Project Instructions\n\nThis file is GENERATED by `make -C .codex sync-agents` — do not edit by hand.\n",
  );
  fs.writeFileSync(
    path.join(upgTarget, ".agents", "rules", "agent-kit-planning.md"),
    "---\ntrigger: always_on\ndescription: old\n---\n<!-- GENERATED by `make -C .codex sync-agents` from TIER0_DOCS — do not edit. -->\n",
  );
  fs.writeFileSync(
    path.join(upgTarget, ".agents", "rules", "agent-kit-stale-legacy.md"),
    "<!-- GENERATED by `make -C .codex sync-agents` from TIER0_DOCS — do not edit. -->\n",
  );
  fs.writeFileSync(
    path.join(upgTarget, ".agents", "agents", "backend-code-reviewer.md"),
    "---\nname: backend-code-reviewer\n---\n<!-- GENERATED by `make -C .codex sync-agents` from .claude/agents/backend-code-reviewer.md — do not edit. -->\n",
  );

  // Upgrade with Make & Python genuinely absent from PATH
  const upgRes = spawnSync(process.execPath, [installMjsPath, "generic", upgTarget], {
    env: nodeAndGitEnv,
    encoding: "utf8",
  });
  check(upgRes.status === 0, `T9.1 legacy upgrade failed: exit=${upgRes.status} err=${upgRes.stderr}`);
  check(!fs.existsSync(path.join(upgTarget, ".codex", "Makefile")), "T9.1 upgrade removes stale .codex/Makefile");
  check(!fs.existsSync(path.join(upgTarget, ".codex", "sync-codex-config.py")), "T9.1 upgrade removes stale .codex/sync-codex-config.py");
  check(
    !fs.existsSync(path.join(upgTarget, ".github", "copilot-instructions.md.pre-agent-kit")),
    "T9.1 upgrade recognizes legacy Make Copilot marker without creating spurious .pre-agent-kit backup",
  );
  check(
    !fs.existsSync(path.join(upgTarget, ".agents", "rules", "agent-kit-stale-legacy.md")),
    "T9.1 upgrade removes stale legacy-marked Antigravity rule",
  );
  check(
    !upgRes.stderr.includes("kept the project own"),
    `T9.1 upgrade migrates legacy-marked Antigravity rules/agents without false collision warnings: ${upgRes.stderr}`,
  );
  const upgToml = fs.readFileSync(path.join(upgTarget, ".codex", "config.toml"), "utf8");
  check(
    upgToml.includes("[user_custom]\nkeep = true") &&
      upgToml.startsWith(`${CODEX_BLOCK_OPEN_NODE}\n`) &&
      (upgToml.match(/# >>> agent-kit generated:/g) ?? []).length === 1,
    "T9.1 upgrade replaces legacy TOML marker with Node marker in place and preserves user table",
  );

  // Edit context and resync with Node-only PATH (no Git, Make, Python, or catalog)
  fs.appendFileSync(path.join(upgTarget, ".agent-kit-local", "context", "architecture.md"), "\nT9.1 resync edit\n");
  const resyncRes = spawnSync(
    process.execPath,
    [path.join(upgTarget, ".agent-kit", "sync", "sync.mjs")],
    { cwd: upgTarget, env: makeEmptyPathEnv(), encoding: "utf8" },
  );
  check(
    resyncRes.status === 0 &&
      fs.readFileSync(path.join(upgTarget, ".codex", "AGENTS.md"), "utf8").includes("T9.1 resync edit") &&
      fs.readFileSync(path.join(upgTarget, ".codex", "config.toml"), "utf8").includes("T9.1 resync edit"),
    `T9.1 project-local resync without Make/Python/Git failed: exit=${resyncRes.status} err=${resyncRes.stderr}`,
  );
}

// ---- Post-cutover hardening regression tests (6 independent-review findings) ----
{
  // Finding 1: symlinked parent directory (.codex -> external dir) is refused before cleanup/write
  if (process.platform !== "win32") {
    const extCodex = path.join(tmp, "external-codex-parent");
    fs.mkdirSync(path.join(extCodex, "skills", "custom"), { recursive: true });
    fs.writeFileSync(path.join(extCodex, "skills", "custom", "SKILL.md"), "# External skill\n");
    const symParentTarget = path.join(tmp, "sym-parent-target");
    fs.mkdirSync(symParentTarget, { recursive: true });
    fs.symlinkSync(extCodex, path.join(symParentTarget, ".codex"));

    const symRes = spawnSync(process.execPath, [installMjsPath, "generic", symParentTarget], {
      env: nodeAndGitEnv,
      encoding: "utf8",
    });
    check(
      symRes.status === EXIT_USAGE && symRes.stderr.includes("symlinked parent directory"),
      `symlinked parent dir refused: exit=${symRes.status} err=${symRes.stderr}`,
    );
    check(
      fs.existsSync(path.join(extCodex, "skills", "custom", "SKILL.md")) &&
        !fs.existsSync(path.join(extCodex, "skills", "backend")),
      "symlinked parent dir refusal left external directory completely untouched",
    );
  }

  // Finding 2: non-kit .codex/Makefile (file AND directory) preserved on install
  const userMkFileTarget = path.join(tmp, "user-makefile-file");
  fs.mkdirSync(path.join(userMkFileTarget, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(userMkFileTarget, ".codex", "Makefile"), "all:\n\techo custom\n");
  const mkFileRes = spawnSync(process.execPath, [installMjsPath, "generic", userMkFileTarget], {
    env: nodeAndGitEnv,
    encoding: "utf8",
  });
  check(
    mkFileRes.status === 0 &&
      fs.readFileSync(path.join(userMkFileTarget, ".codex", "Makefile"), "utf8") === "all:\n\techo custom\n",
    "fresh project's own .codex/Makefile file is preserved",
  );

  const userMkDirTarget = path.join(tmp, "user-makefile-dir");
  fs.mkdirSync(path.join(userMkDirTarget, ".codex", "Makefile"), { recursive: true });
  fs.writeFileSync(path.join(userMkDirTarget, ".codex", "Makefile", "keep.txt"), "precious\n");
  const mkDirRes = spawnSync(process.execPath, [installMjsPath, "generic", userMkDirTarget], {
    env: nodeAndGitEnv,
    encoding: "utf8",
  });
  check(
    mkDirRes.status === 0 &&
      fs.readFileSync(path.join(userMkDirTarget, ".codex", "Makefile", "keep.txt"), "utf8") === "precious\n",
    "directory named .codex/Makefile is preserved and never recursively deleted",
  );

  // Finding 3: malformed TOML fails in BOTH --check and real install BEFORE Step 1 wipe (personal skill survives)
  const badTomlTarget = path.join(tmp, "bad-toml-preflight");
  fs.mkdirSync(badTomlTarget, { recursive: true });
  check(
    spawnSync(process.execPath, [installMjsPath, "generic", badTomlTarget], { env: nodeAndGitEnv, encoding: "utf8" }).status === 0,
    "seed bad-toml-preflight target",
  );
  fs.mkdirSync(path.join(badTomlTarget, ".claude", "skills", "personal-x"), { recursive: true });
  fs.writeFileSync(path.join(badTomlTarget, ".claude", "skills", "personal-x", "SKILL.md"), "# Mine\n");
  fs.writeFileSync(path.join(badTomlTarget, ".claude", "skills", "personal-x", ".synced-from"), "skill: personal-x\n");
  fs.writeFileSync(path.join(badTomlTarget, ".codex", "config.toml"), 'model = "unclosed\n');

  const badCheck = spawnSync(process.execPath, [installMjsPath, "generic", badTomlTarget, "--check"], {
    env: nodeAndGitEnv,
    encoding: "utf8",
  });
  check(badCheck.status !== 0 && badCheck.stderr.includes("not valid TOML"), `--check refuses malformed TOML: exit=${badCheck.status}`);

  const badReal = spawnSync(process.execPath, [installMjsPath, "generic", badTomlTarget], {
    env: nodeAndGitEnv,
    encoding: "utf8",
  });
  check(badReal.status !== 0 && badReal.stderr.includes("not valid TOML"), `real install refuses malformed TOML before wipe: exit=${badReal.status}`);
  check(
    fs.existsSync(path.join(badTomlTarget, ".claude", "skills", "personal-x", "SKILL.md")),
    "malformed TOML refusal leaves existing personal skill untouched (no wipe before failure)",
  );

  // Finding 6: mixed LF/CRLF and no trailing newline outside generated block are preserved byte-for-byte
  const mixedDir = path.join(tmp, "toml-mixed-eol");
  fs.mkdirSync(mixedDir, { recursive: true });
  const mixedCfg = path.join(mixedDir, "config.toml");
  const mixedAgents = path.join(mixedDir, "AGENTS.md");
  fs.writeFileSync(mixedAgents, "# Body\n");
  const mixedUserContent = 'a = "crlf"\r\nb = "lf"\nc = "no-eof-nl"';
  fs.writeFileSync(mixedCfg, mixedUserContent);
  const mixedRes = syncCodexConfig(mixedDir, {
    configPath: mixedCfg,
    agentsPath: mixedAgents,
    checkTier0TripleQuote: false,
  });
  check(mixedRes.ok && mixedRes.written, "syncCodexConfig succeeds on mixed-EOL no-trailing-newline config.toml");
  const mixedAfter = fs.readFileSync(mixedCfg, "utf8");
  check(
    mixedAfter.endsWith(mixedUserContent),
    `syncCodexConfig preserved mixed LF/CRLF and missing final newline verbatim: ${JSON.stringify(mixedAfter.slice(-40))}`,
  );
  check(
    stripCodexConfigBlock(mixedCfg).toString("utf8") === mixedUserContent,
    "stripCodexConfigBlock round-trips mixed-EOL no-trailing-newline user content byte-identically",
  );
}

// The release: the changelog's top version heading, stamped; absent changelog, no line
{
  const relDir = path.join(tmp, "release");
  fs.mkdirSync(relDir);
  check(readRelease(relDir) === "", "no CHANGELOG.md reads as no release");
  fs.writeFileSync(path.join(relDir, "CHANGELOG.md"), "# Changelog\n\n## Unreleased\n\n## 2.1.0 — 2030-01-01\n\n## 2.0.0 — 2029-01-01\n");
  check(readRelease(relDir) === "2.1.0", "the newest numbered heading is the release, not Unreleased");
  const shipped = readRelease(path.dirname(installMjsPath));
  check(shipped !== "", "the kit's own CHANGELOG.md names a release");
  check(readSyncedFrom(diffBaseA).release === shipped, ".synced-from carries the release");
}

fs.rmSync(tmp, { recursive: true, force: true });
if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("sync: all checks passed");
