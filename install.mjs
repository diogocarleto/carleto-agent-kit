#!/usr/bin/env node
// install.mjs — portable Node.js installer for carleto-agent-kit.
// Composes common/ + one selected stack into a target project with zero Make or Python required.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT_USAGE,
  PreflightError,
  assertOwnedParentBoundary,
  assertPrerequisites,
  gitCatFileExists,
  gitHasTrackedFiles,
  gitIsDirty,
  gitShortHead,
  gitShowBuffer,
  gitShowPrefix,
  physicalDir,
  safeRemoveOwned,
  writeFileAtomic,
} from "./common/.agent-kit/sync/runtime.mjs";
import {
  mergeClaudeMdExcludes,
  mergeJsonFile,
  stripClaudeMdExcludes,
} from "./common/.agent-kit/sync/json-merge.mjs";
import { preflightCodexConfig, stripCodexConfigBlock } from "./common/.agent-kit/sync/toml.mjs";
import { TIER0_DOCS, validateSkills } from "./common/.agent-kit/sync/generate.mjs";
import { runSyncGenerate } from "./common/.agent-kit/sync/sync.mjs";

export const INSTALL_USAGE = [
  "USAGE",
  "  node install.mjs <stack> <target>            CLEAN install — rebuild kit-owned files, sync harnesses, write .synced-from",
  "  node install.mjs <stack> <target> --check    dry run: print every action, write nothing",
  "  node install.mjs <stack> <target> --force    reinstall even if already on this stack at this kit version",
  "  node install.mjs <stack> <target> --reset-defaults",
  "                                               REPLACE every SEED file with the kit version and delete settings.local.json.",
  "  node install.mjs <stack> <target> --stacks <dir>",
  "                                               add an external stacks root (repeatable; duplicate names refused).",
  "  node install.mjs --list                      list available stacks (every --stacks root too)",
  "  node install.mjs --help                      this help",
].join("\n");

export const INSTALL_SENTINELS = [
  ".agent-kit/common/process/shell-hygiene.md",
  ".agent-kit/common/conventions",
  ".agent-kit/sync/runtime.mjs",
  ".agent-kit/sync/generate.mjs",
  ".agent-kit/sync/json-merge.mjs",
  ".agent-kit/sync/toml.mjs",
  ".agent-kit/sync/sync.mjs",
  ".claude/skills/backend/SKILL.md",
  ".codex/skills/backend/SKILL.md",
];

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isRegularFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// ---- stack catalog & stack.yml helpers ----

export function readStackDescription(root, stack) {
  const yml = path.join(root, stack, "stack.yml");
  if (!isRegularFile(yml)) return "";
  const raw = fs.readFileSync(yml, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const m = /^description:[ \t]*(.*)$/.exec(line);
    if (m) return m[1];
  }
  return "";
}

// Mirrors core/install.sh's stack_modules() and core/verify.sh's stack_yml_describes_its_tree.
export function readStackModules(stackRoot, stack) {
  const yml = path.join(stackRoot, stack, "stack.yml");
  if (!isRegularFile(yml)) return [];
  const lines = fs.readFileSync(yml, "utf8").split(/\r?\n/);
  const modules = [];
  let inBlock = false;
  for (const line of lines) {
    if (!inBlock) {
      if (/^modules:[ \t]*$/.test(line)) inBlock = true;
      continue;
    }
    if (/^[ \t]*#/.test(line) || /^[ \t]*$/.test(line)) continue;
    const m = /^[ \t]+-[ \t]*([^# \t]+)/.exec(line);
    if (m) {
      modules.push(m[1]);
      continue;
    }
    break;
  }
  return modules;
}

export function findStackRoots(stack, stackRoots) {
  const found = [];
  for (const r of stackRoots) {
    if (isRegularFile(path.join(r, stack, "stack.yml"))) {
      found.push(r);
    }
  }
  return found;
}

export function formatStackList(stackRoots, srcDir) {
  const ownStacks = path.join(srcDir, "stacks");
  if (!isDirectory(ownStacks)) {
    throw new PreflightError(`install.mjs: no stacks/ catalog at ${ownStacks}`, EXIT_USAGE);
  }
  const multi = stackRoots.length > 1;
  const lines = [];
  for (const r of stackRoots) {
    lines.push(multi ? `Available stacks in ${r}:` : "Available stacks:");
    let entries = [];
    try {
      entries = fs.readdirSync(r, { withFileTypes: true });
    } catch {}
    const names = [];
    for (const d of entries) {
      if (d.name.startsWith(".")) continue;
      if (!isDirectory(path.join(r, d.name))) continue;
      if (!isRegularFile(path.join(r, d.name, "stack.yml"))) continue;
      names.push(d.name);
    }
    names.sort(asciiCompare);
    for (const name of names) {
      const dup = findStackRoots(name, stackRoots).length > 1 ? " (duplicate — install refuses)" : "";
      const desc = readStackDescription(r, name);
      lines.push(`  ${name.padEnd(18)} ${desc}${dup}`);
    }
  }
  return lines.join("\n") + "\n";
}

// ---- argument parsing & preflight resolution ----

export function parseInstallArgs(argv, { srcDir, cwd = process.cwd() }) {
  if (argv.length === 0) {
    return { action: "usage-error", exitCode: EXIT_USAGE };
  }

  const stackRoots = [path.join(srcDir, "stacks")];
  const stackRootsPhys = [physicalDir(stackRoots[0]) ?? path.resolve(stackRoots[0])];
  const extraStackRoots = [];

  let stack = "";
  let targetArg = "";
  let check = false;
  let force = false;
  let resetDefaults = false;
  let wantList = false;
  let wantHelp = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      wantHelp = true;
    } else if (a === "--list") {
      wantList = true;
    } else if (a === "--check") {
      check = true;
    } else if (a === "--force") {
      force = true;
    } else if (a === "--reset-defaults") {
      resetDefaults = true;
    } else if (a === "--stacks") {
      if (i + 1 >= argv.length || !argv[i + 1] || argv[i + 1].startsWith("--")) {
        throw new PreflightError("install.mjs: --stacks needs a directory", EXIT_USAGE);
      }
      const rawDir = argv[++i];
      const absCandidate = path.resolve(cwd, rawDir);
      if (!isDirectory(absCandidate)) {
        throw new PreflightError(`install.mjs: --stacks: no such directory: ${rawDir}`, EXIT_USAGE);
      }
      const phys = physicalDir(absCandidate) ?? absCandidate;
      if (!stackRootsPhys.includes(phys)) {
        stackRoots.push(phys);
        stackRootsPhys.push(phys);
        extraStackRoots.push(phys);
      }
    } else if (a.startsWith("--")) {
      throw new PreflightError(`install.mjs: unknown flag: ${a}`, EXIT_USAGE);
    } else if (!stack) {
      stack = a;
    } else if (!targetArg) {
      targetArg = a;
    } else {
      throw new PreflightError(`install.mjs: unexpected arg: ${a}`, EXIT_USAGE);
    }
  }

  if (wantHelp) return { action: "help", exitCode: 0 };
  if (wantList) return { action: "list", exitCode: 0, stackRoots };

  if (!stack) throw new PreflightError("install.mjs: missing <stack> (try --list)", EXIT_USAGE);
  if (!targetArg) throw new PreflightError("install.mjs: missing <target> project path", EXIT_USAGE);

  const found = findStackRoots(stack, stackRoots);
  if (found.length === 0) {
    throw new PreflightError(`install.mjs: unknown stack '${stack}' (try --list)`, EXIT_USAGE);
  }
  for (const f of ["LICENSE", "NOTICE"]) {
    if (!isRegularFile(path.join(srcDir, f))) {
      throw new PreflightError(`install.mjs: kit is missing ${f} at ${srcDir} — nothing was touched`, EXIT_USAGE);
    }
  }
  if (found.length > 1) {
    const list = found.map((r) => `    ${r}`).join("\n");
    throw new PreflightError(
      `install.mjs: stack '${stack}' is in more than one stacks root — install refuses, nothing was written:\n${list}`,
      EXIT_USAGE,
    );
  }

  const resolvedTarget = path.resolve(cwd, targetArg);
  if (!isDirectory(resolvedTarget)) {
    throw new PreflightError("install.mjs: target path does not exist", EXIT_USAGE);
  }

  return {
    action: "install",
    stack,
    stackRoot: found[0],
    stackRoots,
    extraStackRoots,
    target: resolvedTarget,
    targetPhysical: physicalDir(resolvedTarget) ?? resolvedTarget,
    check,
    force,
    resetDefaults,
  };
}

// ---- provenance (.synced-from), skip guard & seed baseline resolution ----

// The newest release: CHANGELOG.md's top version heading, the only place it is written. "" when there is none.
export function readRelease(srcDir) {
  const file = path.join(srcDir, "CHANGELOG.md");
  if (!isRegularFile(file)) return "";
  return /^## (\d+\.\d+\.\d+)\b/m.exec(fs.readFileSync(file, "utf8"))?.[1] ?? "";
}

export function readSyncedFrom(targetDir) {
  const stampPath = path.join(targetDir, ".synced-from");
  if (!isRegularFile(stampPath)) {
    return { exists: false, stack: "", release: "", version: "", source: "", stackSource: "", stackVersion: "" };
  }
  const lines = fs.readFileSync(stampPath, "utf8").split(/\r?\n/);
  const get = (key) => {
    const re = new RegExp(`^${key}:[ \\t]*(.*)$`);
    for (const line of lines) {
      const m = re.exec(line);
      if (m) return m[1];
    }
    return "";
  };
  return {
    exists: true,
    stack: get("stack"),
    release: get("release"),
    version: get("version"),
    source: get("source"),
    stackSource: get("stack_source"),
    stackVersion: get("stack_version"),
  };
}

export function hasAddonResidue(targetDir) {
  if (isDirectory(path.join(targetDir, ".user-kit"))) return true;
  for (const harness of [".claude", ".codex"]) {
    const skillsDir = path.join(targetDir, harness, "skills");
    if (!isDirectory(skillsDir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(skillsDir, { withFileTypes: true });
    } catch {}
    for (const d of entries) {
      if (d.name.startsWith(".")) continue;
      if (isRegularFile(path.join(skillsDir, d.name, ".synced-from"))) return true;
    }
  }
  return false;
}

export function findMissingSentinels(targetDir, sentinels = INSTALL_SENTINELS) {
  const missing = [];
  for (const rel of sentinels) {
    if (!fs.existsSync(path.join(targetDir, ...rel.split("/")))) {
      missing.push(rel);
    }
  }
  return missing;
}

export function inspectInstallState(req, { srcDir, gitOpts = {} }) {
  const kitVersion = gitShortHead(srcDir, gitOpts);
  const stackSource = physicalDir(req.stackRoot) ?? path.resolve(req.stackRoot);
  const stackVersion = gitHasTrackedFiles(stackSource, gitOpts)
    ? gitShortHead(stackSource, gitOpts)
    : "unversioned";
  const prev = readSyncedFrom(req.target);
  const kitDirty = kitVersion !== "unversioned" && gitIsDirty(srcDir, gitOpts);
  const stackDirty = stackVersion !== "unversioned" && gitIsDirty(stackSource, gitOpts);

  const sameStamp =
    prev.exists &&
    prev.stack === req.stack &&
    prev.version === kitVersion &&
    prev.stackSource === stackSource &&
    prev.stackVersion === stackVersion;

  const addonResidue = hasAddonResidue(req.target);
  const missingSentinels = findMissingSentinels(req.target);

  const canEvaluateSkip =
    !req.force &&
    !req.resetDefaults &&
    !kitDirty &&
    !stackDirty &&
    kitVersion !== "unversioned" &&
    stackVersion !== "unversioned" &&
    prev.exists;

  const repairNeeded = canEvaluateSkip && sameStamp && missingSentinels.length > 0;
  const shouldSkip = canEvaluateSkip && sameStamp && !addonResidue && missingSentinels.length === 0;

  return {
    kitVersion,
    stackSource,
    stackVersion,
    kitDirty,
    stackDirty,
    prev,
    sameStamp,
    addonResidue,
    missingSentinels,
    repairNeeded,
    shouldSkip,
  };
}

// Locates the pristine seed bytes at the commit recorded in .synced-from, trying the current repo
// prefix first and then the unprefixed path (for stamps predating a layout move). Returns null when
// no baseline exists (safe direction: seed counts as edited).
export function resolveSeedBaseline(kind, rel, { srcDir, prev, gitOpts = {} }) {
  const normRel = rel.replace(/\\/g, "/");
  let repo;
  let ver;
  let relPath = normRel;

  if (kind === "stack" && prev.stackSource && isDirectory(prev.stackSource)) {
    repo = prev.stackSource;
    ver = prev.stackVersion;
  } else {
    repo = srcDir;
    ver = prev.version;
    if (kind === "stack") relPath = `stacks/${normRel}`;
  }

  if (!ver || ver === "unversioned") return null;
  const prefix = gitShowPrefix(repo, gitOpts);
  if (prefix === null) return null;

  const candidates = prefix ? [`${prefix}${relPath}`, relPath] : [relPath];
  for (const cand of candidates) {
    const spec = `${ver}:${cand}`;
    if (gitCatFileExists(repo, spec, gitOpts)) {
      const buf = gitShowBuffer(repo, spec, gitOpts);
      if (buf !== null) return { repo, ver, path: cand, buf };
    }
  }
  return null;
}

// Decides per seed file: "skip-missing-src" | "seed" | "reset" | "up-to-date" | "refresh" | "keep".
export function classifySeed({
  srcFile,
  destFile,
  rel = "",
  kind = "kit",
  resetDefaults = false,
  transformDest = null,
  srcDir,
  prev,
  gitOpts = {},
}) {
  if (!isRegularFile(srcFile)) return { action: "skip-missing-src", baseline: null };
  if (resetDefaults) return { action: "reset", baseline: null };
  if (!isRegularFile(destFile)) return { action: "seed", baseline: null };

  const srcBuf = fs.readFileSync(srcFile);
  const destBuf = transformDest ? transformDest(destFile) : fs.readFileSync(destFile);
  if (Buffer.compare(srcBuf, destBuf) === 0) {
    return { action: "up-to-date", baseline: null };
  }
  if (rel) {
    const baseline = resolveSeedBaseline(kind, rel, { srcDir, prev, gitOpts });
    if (baseline && Buffer.compare(baseline.buf, destBuf) === 0) {
      return { action: "refresh", baseline };
    }
  }
  return { action: "keep", baseline: null };
}

export function classifyCodexConfigSeed(opts) {
  return classifySeed({ ...opts, transformDest: stripCodexConfigBlock });
}

export function classifyClaudeSettingsSeed(opts) {
  return classifySeed({ ...opts, transformDest: stripClaudeMdExcludes });
}

// Stack-owned context/ seed decision, handling stack switches (replaces untouched old-stack seed;
// keeps and warns on edited old-stack seed).
export function classifyContextSeed({
  srcFile,
  destFile,
  basename,
  stack,
  stackRoots,
  resetDefaults = false,
  srcDir,
  prev,
  gitOpts = {},
}) {
  if (!isRegularFile(srcFile)) return { action: "skip-missing-src", baseline: null };
  if (isRegularFile(destFile) && !resetDefaults && prev.stack && prev.stack !== stack) {
    const srcBuf = fs.readFileSync(srcFile);
    const destBuf = fs.readFileSync(destFile);
    if (Buffer.compare(srcBuf, destBuf) === 0) {
      return { action: "up-to-date", baseline: null };
    }

    let oldSeedFile = "";
    const rootsToSearch = prev.stackSource ? [prev.stackSource, ...stackRoots] : stackRoots;
    for (const r of rootsToSearch) {
      const candidate = path.join(r, prev.stack, "context", basename);
      if (isRegularFile(candidate)) {
        oldSeedFile = candidate;
        break;
      }
    }
    if (oldSeedFile && Buffer.compare(destBuf, fs.readFileSync(oldSeedFile)) === 0) {
      return { action: "replace-prev-stack", baseline: null };
    }
    const baseline = resolveSeedBaseline("stack", `${prev.stack}/context/${basename}`, { srcDir, prev, gitOpts });
    if (baseline && Buffer.compare(baseline.buf, destBuf) === 0) {
      return { action: "replace-prev-stack", baseline };
    }
    return { action: "keep-prev-stack-edited", baseline: null };
  }
  return classifySeed({
    srcFile,
    destFile,
    rel: `${stack}/context/${basename}`,
    kind: "stack",
    resetDefaults,
    srcDir,
    prev,
    gitOpts,
  });
}

// ---- apply helpers & full install lifecycle (Phase 2) ----

const OWNED_TREES = [
  ".agent-kit",
  ".user-kit",
  ".claude/skills",
  ".claude/agents",
  ".codex/skills",
  ".codex/agents",
];
const LEGACY_CLEANUP_FILES = [
  [".codex/Makefile", "makefile"],
  [".codex/sync-codex-config.py", "sync-py"],
];
const BOUNDARY_CHECK_PATHS = [
  ...OWNED_TREES,
  ".codex/Makefile",
  ".codex/sync-codex-config.py",
  ".claude/CLAUDE.md",
  ".claude/settings.json",
  ".codex/rules/default.rules",
  ".codex/config.toml",
  ".codex/AGENTS.md",
  ".cursor/permissions.json",
  ".cursor/rules/agent-kit.mdc",
  ".vscode/settings.json",
  ".github/copilot-instructions.md",
  ".agents/skills.json",
  ".agents/hooks.json",
  ".agents/agent-kit-permissions.json",
  ".agents/rules/agent-kit-planning.md",
  ".agents/agents/backend-code-reviewer.md",
  ".agent-kit-local/context/architecture.md",
];
const CLAUDE_BAD_FOLDER_CHARS = /[*?[\]{}!()|"]/;
const CODEX_BODY_BUDGET = 32768;

// Returns true only when filePath is a regular file (never a directory or symlink) carrying
// the retired kit artifact's own signature, so unrelated user files or directories are never removed.
function isLegacyKitFile(filePath, kind) {
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch {
    return false;
  }
  if (!lst.isFile()) return false;
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return false;
  }
  if (kind === "makefile") {
    return text.includes("TIER0_DOCS") && (text.includes("sync-codex-config") || (text.includes("sync-agents") && text.includes(".agent-kit")));
  }
  if (kind === "sync-py") {
    return text.includes("# >>> agent-kit generated") && text.includes("developer_instructions");
  }
  return false;
}

function preflightInstallMutations(req, state, srcDir, commonDir, gitOpts) {
  // 1. Ensure no parent directory along any owned/written path is a symlink escaping the target root.
  for (const rel of BOUNDARY_CHECK_PATHS) {
    assertOwnedParentBoundary(req.targetPhysical, rel, { toolName: "install.mjs" });
  }

  // 2. Validate predictable Codex sync inputs (malformed .codex/config.toml or ''' in Tier-0 docs)
  //    before Step 1 wipes kit-owned trees.
  const tier0Entries = [];
  for (const rel of TIER0_DOCS) {
    if (rel.startsWith(".agent-kit-local/context/")) {
      const basename = path.basename(rel);
      const srcFile = path.join(req.stackRoot, req.stack, "context", basename);
      const destFile = path.join(req.target, ".agent-kit-local", "context", basename);
      const cls = classifyContextSeed({
        srcFile,
        destFile,
        basename,
        stack: req.stack,
        stackRoots: req.stackRoots,
        resetDefaults: req.resetDefaults,
        srcDir,
        prev: state.prev,
        gitOpts,
      });
      const willUseDest = cls.action === "keep" || cls.action === "keep-prev-stack-edited" || cls.action === "up-to-date";
      tier0Entries.push({ rel, abs: willUseDest ? destFile : srcFile });
    } else if (rel.startsWith(".agent-kit/")) {
      tier0Entries.push({ rel, abs: path.join(commonDir, ...rel.split("/")) });
    }
  }

  const configPath = path.join(req.target, ".codex", "config.toml");
  const pre = preflightCodexConfig({
    configPath,
    tier0Entries,
    checkConfig: !req.resetDefaults,
  });
  if (!pre.ok) {
    throw new PreflightError(pre.error, 1);
  }
}

function copyFilePreservingMode(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const st = fs.statSync(src);
  fs.copyFileSync(src, dest);
  if (process.platform !== "win32") {
    fs.chmodSync(dest, st.mode & 0o777);
  }
}

// Atomic, symlink- and mode-preserving seed write (used for every seed file so existing custom
// permissions and dotfiles symlinks survive refreshes and resets).
function copySeedAtomic(src, dest) {
  const defaultMode = fs.statSync(src).mode & 0o777;
  writeFileAtomic(dest, fs.readFileSync(src), { defaultMode, prefix: ".seed-" });
}

function filesEqualSafe(a, b) {
  try {
    return Buffer.compare(fs.readFileSync(a), fs.readFileSync(b)) === 0;
  } catch {
    return false;
  }
}

function overlayDir(srcDir, destDir, { check = false, note }) {
  if (!isDirectory(srcDir)) return;
  if (check) {
    note(`[check] overlay "${srcDir}" → "${destDir}"`);
    return;
  }
  const walk = (curSrc, curDest) => {
    fs.mkdirSync(curDest, { recursive: true });
    for (const ent of fs.readdirSync(curSrc, { withFileTypes: true })) {
      if (ent.name === ".DS_Store") continue;
      const s = path.join(curSrc, ent.name);
      const d = path.join(curDest, ent.name);
      const st = fs.statSync(s);
      if (st.isDirectory()) {
        walk(s, d);
      } else if (st.isFile()) {
        copyFilePreservingMode(s, d);
      }
    }
  };
  walk(srcDir, destDir);
}

function listFilesRecursive(dirAbs, base = "") {
  const out = [];
  if (!isDirectory(dirAbs)) return out;
  for (const ent of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    if (ent.name === ".DS_Store") continue;
    const full = path.join(dirAbs, ent.name);
    const rel = base ? `${base}/${ent.name}` : ent.name;
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      out.push(...listFilesRecursive(full, rel));
    } else if (st.isFile()) {
      out.push({ abs: full, rel });
    }
  }
  return out.sort((a, b) => asciiCompare(a.rel, b.rel));
}

function relFromTarget(target, abs) {
  return path.relative(target, abs).replace(/\\/g, "/");
}

function formatUtcTimestamp(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function applySeedFile({
  srcFile,
  destFile,
  rel = "",
  kind = "kit",
  req,
  state,
  srcDir,
  gitOpts,
  note,
  classifier = classifySeed,
}) {
  const res = classifier({
    srcFile,
    destFile,
    rel,
    kind,
    resetDefaults: req.resetDefaults,
    srcDir,
    prev: state.prev,
    gitOpts,
  });
  const display = relFromTarget(req.target, destFile);
  if (res.action === "skip-missing-src") return res;
  if (res.action === "up-to-date") {
    note(`up to date: ${display}`);
    return res;
  }
  if (res.action === "refresh") {
    if (!req.check) copySeedAtomic(srcFile, destFile);
    else note(`[check] cp "${srcFile}" "${destFile}"`);
    if (kind === "stack") {
      note(`refreshed untouched seed: ${display} (stack ${res.baseline.ver} → ${state.stackVersion})`);
    } else {
      note(`refreshed untouched seed: ${display} (kit ${state.prev.version} → ${state.kitVersion})`);
    }
    return res;
  }
  if (res.action === "keep") {
    note(`keep (project-owned): ${display}`);
    return res;
  }
  // "seed" or "reset"
  if (!req.check) {
    copySeedAtomic(srcFile, destFile);
  } else {
    note(`[check] cp "${srcFile}" "${destFile}"`);
  }
  note(res.action === "reset" ? `reset to kit default: ${display}` : `seeded: ${display}`);
  return res;
}

function warnClaudeMdWithoutImports(req, commonDir, seedAction, note) {
  if (req.check && (req.resetDefaults || seedAction === "refresh" || seedAction === "seed")) return;
  const dest = path.join(req.target, ".claude", "CLAUDE.md");
  const src = path.join(commonDir, ".claude", "CLAUDE.md");
  if (!isRegularFile(dest) || !isRegularFile(src)) return;
  let srcBuf;
  let destBuf;
  try {
    srcBuf = fs.readFileSync(src);
    destBuf = fs.readFileSync(dest);
  } catch {
    return;
  }
  if (Buffer.compare(srcBuf, destBuf) === 0) return;

  const destText = destBuf.toString("utf8");
  const imports = srcBuf
    .toString("utf8")
    .split(/\r?\n/)
    .filter((l) => l.startsWith("@"));
  const missing = imports.filter((imp) => !destText.includes(imp));
  if (missing.length === 0) return;

  note(`⚠ .claude/CLAUDE.md is project-owned and is missing ${missing.length} of the kit's Tier-0 imports.`);
  note("   Codex, Cursor and VS Code get all of them inlined; Claude loads only what it names here.");
  note("   Add the missing lines:");
  for (const imp of missing) note(`       ${imp}`);
}

function applyClaudeSettings(req, state, srcDir, commonDir, gitOpts, note, stderr) {
  const seed = path.join(commonDir, ".claude", "settings.json");
  const dest = path.join(req.target, ".claude", "settings.json");
  const rel = "common/.claude/settings.json";
  let refreshFromSeed = false;

  const cls = classifyClaudeSettingsSeed({
    srcFile: seed,
    destFile: dest,
    rel,
    kind: "kit",
    resetDefaults: req.resetDefaults,
    srcDir,
    prev: state.prev,
    gitOpts,
  });

  if (cls.action === "up-to-date") {
    note("up to date: .claude/settings.json");
  } else if (cls.action === "refresh") {
    // Refreshed in one atomic write below while carrying the project's claudeMdExcludes over.
    refreshFromSeed = true;
  } else if (cls.action === "keep") {
    note("keep (project-owned): .claude/settings.json");
  } else if (cls.action === "seed" || cls.action === "reset") {
    if (!req.check) copySeedAtomic(seed, dest);
    else note(`[check] cp "${seed}" "${dest}"`);
    note(cls.action === "reset" ? "reset to kit default: .claude/settings.json" : "seeded: .claude/settings.json");
  }

  const folderName = path.basename(req.targetPhysical);
  let skipReason = "";
  let globs = [];
  if (folderName === ".claude") {
    skipReason = "the folder is named .claude, so its glob would also exclude the kit's own .claude/CLAUDE.md";
  } else if (CLAUDE_BAD_FOLDER_CHARS.test(folderName)) {
    skipReason = `the folder name '${folderName}' holds a glob metacharacter (*?[]{}!()|"), which Claude cannot match literally`;
  } else {
    globs = [`**/${folderName}/CLAUDE.md`, `**/${folderName}/AGENTS.md`, `**/${folderName}/.claude/rules/**`];
  }

  const mode = req.check ? "probe" : "merge";
  const baseSeed = refreshFromSeed ? seed : "";
  const fileToMerge = req.check && (!isRegularFile(dest) || req.resetDefaults) ? seed : dest;
  if (!isRegularFile(fileToMerge)) return { inPlace: false };

  let res = { code: 3, replaced: "", error: "" };
  if (!skipReason || baseSeed) {
    res = mergeClaudeMdExcludes(fileToMerge, { mode, seedPath: baseSeed, globs });
    if (res.error) stderr.write(`${res.error}\n`);
  }

  let why = "";
  if (res.code === 4) why = ".claude/settings.json is not a strict-JSON object (a comment, a trailing comma, NaN …)";
  else if (res.code === 7) why = "the rebuilt text failed its own check (ERROR above)";
  else if (res.code === 8) why = "its claudeMdExcludes is not an array of strings";
  else if (res.code !== 0 && res.code !== 3) why = ".claude/settings.json could not be written";

  let failed = false;
  if (baseSeed) {
    if (res.code === 0) {
      if (mode === "probe") {
        note(`[check] would refresh untouched seed: .claude/settings.json (kit ${state.prev.version} → ${state.kitVersion})`);
      } else {
        note(`refreshed untouched seed: .claude/settings.json (kit ${state.prev.version} → ${state.kitVersion})`);
      }
    } else {
      note(`⚠ claude: .claude/settings.json not refreshed to the kit ${state.kitVersion} seed — ${why}; the file,`);
      note("   claudeMdExcludes included, is left exactly as it was.");
      failed = true;
    }
  }

  const inPlace = !skipReason && !failed && (res.code === 0 || res.code === 3);
  if (skipReason) {
    note(`⚠ claude: claudeMdExcludes not written — ${skipReason}.`);
    note("   Claude still loads this project's root CLAUDE.md, AGENTS.md and .claude/rules/.");
    return { inPlace };
  }
  if (failed) return { inPlace };

  const list = `["${globs[0]}", "${globs[1]}", "${globs[2]}"]`;
  const repSuffix = res.replaced ? `, replacing ${res.replaced}` : "";
  if (res.code === 0) {
    if (mode === "probe") {
      note(`[check] would merge claudeMdExcludes into .claude/settings.json${repSuffix}`);
    } else {
      note(`claude: merged claudeMdExcludes into .claude/settings.json (root CLAUDE.md, AGENTS.md, .claude/rules/)${repSuffix}`);
    }
  } else if (res.code === 3) {
    note("claude: claudeMdExcludes already in .claude/settings.json — left as is");
  } else {
    let rawText = "";
    try {
      rawText = isRegularFile(fileToMerge) ? fs.readFileSync(fileToMerge, "utf8") : "";
    } catch {}
    if (res.code === 8 || rawText.includes('"claudeMdExcludes"')) {
      note(`⚠ claude: claudeMdExcludes could not be checked or updated — ${why}; the file is left exactly as it was.`);
      note("   Make the existing claudeMdExcludes in .claude/settings.json an array of strings that includes:");
      note(`     ${list}`);
    } else {
      note(`⚠ claude: claudeMdExcludes not written — ${why}; the file is left exactly as it was.`);
      note("   Claude still loads this project's root CLAUDE.md, AGENTS.md and .claude/rules/. Add by hand:");
      note(`     "claudeMdExcludes": ${list}`);
    }
  }
  return { inPlace };
}

function applyVscodeChatKeys(req, commonDir, seedAction, note) {
  const status = {
    claudeMdOk: true,
    claudeMdFailed: false,
    claudeMdValue: "",
    agentsMdOk: true,
    agentsMdFailed: false,
    agentsMdValue: "",
  };
  if (req.check && (req.resetDefaults || seedAction === "refresh" || seedAction === "seed")) return status;
  const dest = path.join(req.target, ".vscode", "settings.json");
  const seed = path.join(commonDir, ".vscode", "settings.json");
  if (!isRegularFile(dest)) return status;
  if (isRegularFile(seed) && filesEqualSafe(seed, dest)) return status;

  const mode = req.check ? "probe" : "merge";
  const res = mergeJsonFile(dest, {
    mode,
    op: "keys",
    args: ["chat.useClaudeMdFile", "chat.useAgentsMdFile"],
  });
  if (res.code === 0 || res.code === 3) {
    for (const line of res.lines) {
      if (line.startsWith("merged ")) {
        const key = line.slice("merged ".length);
        if (mode === "probe") note(`[check] would merge "${key}": false into .vscode/settings.json`);
        else note(`vscode: merged "${key}": false into .vscode/settings.json`);
      } else if (line.startsWith("kept ")) {
        const rest = line.slice("kept ".length);
        const sp = rest.indexOf(" ");
        const key = rest.slice(0, sp);
        const val = rest.slice(sp + 1);
        note(`vscode: ${key} already set — left as is`);
        if (val !== "false") {
          if (key === "chat.useClaudeMdFile") {
            status.claudeMdOk = false;
            status.claudeMdValue = val;
          } else if (key === "chat.useAgentsMdFile") {
            status.agentsMdOk = false;
            status.agentsMdValue = val;
          }
        }
      }
    }
  } else {
    if (res.code === 4) {
      note("⚠ vscode: could not merge — .vscode/settings.json is not a readable JSON object");
    } else {
      note("⚠ vscode: could not merge — .vscode/settings.json could not be written");
    }
    note("   (a comment, a trailing comma or any JSONC syntax puts it in the first case; the file");
    note("    is left exactly as it was rather than rewritten, which would eat those comments.)");
    note("   VS Code Copilot will ALSO load .claude/CLAUDE.md with its @imports unresolved — a");
    note("   pointer list with no content — and this project's root AGENTS.md. Add by hand:");
    note('     "chat.useClaudeMdFile": false');
    note('     "chat.useAgentsMdFile": false');
    status.claudeMdOk = false;
    status.claudeMdFailed = true;
    status.agentsMdOk = false;
    status.agentsMdFailed = true;
  }
  return status;
}

function applyAgentsSkillsEntry(req, commonDir, seedAction, note) {
  if (req.check && (req.resetDefaults || seedAction === "refresh" || seedAction === "seed")) return;
  const dest = path.join(req.target, ".agents", "skills.json");
  const seed = path.join(commonDir, ".agents", "skills.json");
  const entry = { path: ".claude/skills" };
  if (!isRegularFile(dest)) return;
  if (isRegularFile(seed) && filesEqualSafe(seed, dest)) return;

  const mode = req.check ? "probe" : "merge";
  const res = mergeJsonFile(dest, { mode, op: "add-item", args: ["entries", entry] });
  if (res.code === 0) {
    if (mode === "probe") note("[check] would add the .claude/skills entry to .agents/skills.json");
    else note("antigravity: added the .claude/skills entry to .agents/skills.json");
  } else if (res.code === 3) {
    note("antigravity: .agents/skills.json already lists .claude/skills — left as is");
  } else {
    if (res.code === 4) {
      note("⚠ antigravity: could not merge — .agents/skills.json is not a readable JSON object with an entries array");
    } else {
      note("⚠ antigravity: could not merge — .agents/skills.json could not be written");
    }
    note("   (a comment, a trailing comma or any JSONC syntax puts it in the first case; the file");
    note("    is left exactly as it was rather than rewritten, which would eat those comments.)");
    note('   Antigravity will not see the kit\'s skills. Add this item to "entries" by hand:');
    note('     {"path": ".claude/skills"}');
  }
}

function applyAgentsHooks(req, commonDir, note) {
  const seed = path.join(commonDir, ".agents", "hooks.json");
  const dest = path.join(req.target, ".agents", "hooks.json");
  if (!isRegularFile(seed)) return;

  if (isRegularFile(dest) && !req.resetDefaults) {
    note("keep (project-owned, its group is regenerated): .agents/hooks.json");
  } else {
    if (!req.check) copySeedAtomic(seed, dest);
    else note(`[check] cp "${seed}" "${dest}"`);
    note(req.resetDefaults ? "reset to kit default: .agents/hooks.json" : "seeded: .agents/hooks.json");
    if (req.check) return;
  }

  if (!isRegularFile(dest)) return;
  if (filesEqualSafe(seed, dest)) return;

  const seedGroup = JSON.parse(fs.readFileSync(seed, "utf8"))["agent-kit-permissions"];
  const mode = req.check ? "probe" : "merge";
  const res = mergeJsonFile(dest, { mode, op: "regen-key", args: ["agent-kit-permissions", seedGroup] });
  if (res.code === 0) {
    if (mode === "probe") note("[check] would regenerate the agent-kit-permissions group in .agents/hooks.json");
    else note("antigravity: regenerated the agent-kit-permissions group in .agents/hooks.json");
  } else if (res.code === 3) {
    note("antigravity: the agent-kit-permissions group in .agents/hooks.json is current — left as is");
  } else {
    if (res.code === 4) {
      note("⚠ antigravity: could not merge — .agents/hooks.json is not a readable JSON object");
    } else {
      note("⚠ antigravity: could not merge — .agents/hooks.json could not be written");
    }
    note("   (a comment, a trailing comma or any JSONC syntax puts it in the first case; the file");
    note("    is left exactly as it was rather than rewritten, which would eat those comments.)");
    note('   Antigravity will not auto-approve the kit\'s granted commands. Copy the "agent-kit-permissions"');
    note("   group from the kit's common/.agents/hooks.json into the top level of .agents/hooks.json by hand.");
  }
}

function applyContextSeed(req, state, srcDir, basename, gitOpts, note) {
  const srcFile = path.join(req.stackRoot, req.stack, "context", basename);
  const destFile = path.join(req.target, ".agent-kit-local", "context", basename);
  const display = `.agent-kit-local/context/${basename}`;
  const res = classifyContextSeed({
    srcFile,
    destFile,
    basename,
    stack: req.stack,
    stackRoots: req.stackRoots,
    resetDefaults: req.resetDefaults,
    srcDir,
    prev: state.prev,
    gitOpts,
  });
  if (res.action === "skip-missing-src") return;
  if (res.action === "up-to-date") {
    note(`up to date: ${display}`);
  } else if (res.action === "replace-prev-stack") {
    if (!req.check) copySeedAtomic(srcFile, destFile);
    else note(`[check] cp "${srcFile}" "${destFile}"`);
    note(`replaced untouched '${state.prev.stack}' seed: ${display}`);
  } else if (res.action === "keep-prev-stack-edited") {
    note(`keep (project-owned): ${display}`);
    note(`   ⚠ seeded by stack '${state.prev.stack}', edited since — it is always-on Tier-0 on every harness.`);
    note(`     Review it for stale '${state.prev.stack}' content the switch to '${req.stack}' just orphaned.`);
  } else if (res.action === "refresh") {
    if (!req.check) copySeedAtomic(srcFile, destFile);
    else note(`[check] cp "${srcFile}" "${destFile}"`);
    note(`refreshed untouched seed: ${display} (stack ${res.baseline.ver} → ${state.stackVersion})`);
  } else if (res.action === "keep") {
    note(`keep (project-owned): ${display}`);
  } else {
    if (!req.check) copySeedAtomic(srcFile, destFile);
    else note(`[check] cp "${srcFile}" "${destFile}"`);
    note(res.action === "reset" ? `reset to kit default: ${display}` : `seeded: ${display}`);
  }
}

function applyStackModules(req, state, srcDir, gitOpts, note) {
  const mods = readStackModules(req.stackRoot, req.stack);
  for (const mod of mods) {
    const modSrc = path.join(req.stackRoot, req.stack, "modules", mod);
    if (!isDirectory(modSrc)) {
      note(`⚠ stack '${req.stack}' declares module '${mod}' but ships no ${req.stack}/modules/${mod}/ in ${req.stackRoot} — nothing seeded`);
      continue;
    }
    for (const file of listFilesRecursive(modSrc)) {
      const destFile = path.join(req.target, ".agent-kit-local", "modules", mod, ...file.rel.split("/"));
      applySeedFile({
        srcFile: file.abs,
        destFile,
        rel: `${req.stack}/modules/${mod}/${file.rel}`,
        kind: "stack",
        req,
        state,
        srcDir,
        gitOpts,
        note,
      });
    }
  }
}

function codexLeverInPlace(req, commonDir) {
  const dest = path.join(req.target, ".codex", "config.toml");
  const seed = path.join(commonDir, ".codex", "config.toml");
  if (!isRegularFile(dest) || req.resetDefaults) return true;
  if (!isRegularFile(seed)) return false;
  return Buffer.compare(fs.readFileSync(seed), stripCodexConfigBlock(dest)) === 0;
}

function reportForeignInstructions(req, commonDir, { claudeExcludesInPlace, vscode }, note) {
  const hasClaude = isRegularFile(path.join(req.target, "CLAUDE.md"));
  const hasAgents = isRegularFile(path.join(req.target, "AGENTS.md"));
  const hasGemini = isRegularFile(path.join(req.target, "GEMINI.md"));
  const hasRules = isDirectory(path.join(req.target, ".claude", "rules"));

  const agyParts = [];
  if (hasAgents) agyParts.push("AGENTS.md");
  if (hasGemini) agyParts.push("GEMINI.md");
  if (isRegularFile(path.join(req.target, ".agents", "AGENTS.md"))) agyParts.push(".agents/AGENTS.md");
  if (isRegularFile(path.join(req.target, ".agents", "GEMINI.md"))) agyParts.push(".agents/GEMINI.md");
  if (isDirectory(path.join(req.target, ".agent", "rules"))) agyParts.push(".agent/rules/");
  const agRulesDir = path.join(req.target, ".agents", "rules");
  if (isDirectory(agRulesDir)) {
    for (const ent of fs.readdirSync(agRulesDir, { withFileTypes: true })) {
      if (ent.name.startsWith(".") || !ent.name.endsWith(".md")) continue;
      const full = path.join(agRulesDir, ent.name);
      if (!isRegularFile(full)) continue;
      if (ent.name.startsWith("agent-kit-") && /^<!-- GENERATED by/m.test(fs.readFileSync(full, "utf8"))) continue;
      agyParts.push(".agents/rules/*.md");
      break;
    }
  }

  if (!hasClaude && !hasAgents && !hasRules && agyParts.length === 0) {
    note("foreign instruction files: none (no root CLAUDE.md, AGENTS.md, GEMINI.md or .claude/rules/)");
    return;
  }

  const claudeNames = [];
  if (hasClaude) claudeNames.push("CLAUDE.md");
  if (hasAgents) claudeNames.push("AGENTS.md");
  if (hasRules) claudeNames.push(".claude/rules/");

  if (req.check) note("[check] foreign instruction files after this install — kept on disk, never edited:");
  else note("foreign instruction files — kept on disk, never edited:");

  if (claudeNames.length > 0) {
    const joined = claudeNames.join(", ");
    if (claudeExcludesInPlace) note(`  claude: skips ${joined} (claudeMdExcludes)`);
    else note(`  ⚠ claude: still loads ${joined} — claudeMdExcludes is not in place (see above)`);
  }

  if (hasAgents) {
    if (codexLeverInPlace(req, commonDir)) {
      note("  codex: skips AGENTS.md once the project is trusted (project_doc_max_bytes = 0)");
    } else {
      note("  ⚠ codex: .codex/config.toml is project-owned — Codex skips AGENTS.md only if it sets project_doc_max_bytes = 0");
    }
  }

  const okNames = [];
  const okKeys = [];
  if (hasClaude && vscode.claudeMdOk) {
    okNames.push("CLAUDE.md");
    okKeys.push("chat.useClaudeMdFile");
  }
  if (hasAgents && vscode.agentsMdOk) {
    okNames.push("AGENTS.md");
    okKeys.push("chat.useAgentsMdFile");
  }
  if (okNames.length > 0) {
    note(`  vscode: skips ${okNames.join(", ")} (${okKeys.join(" / ")}: false)`);
  }
  if (hasClaude && !vscode.claudeMdOk) {
    if (vscode.claudeMdFailed) {
      note("  ⚠ vscode: still loads CLAUDE.md — chat.useClaudeMdFile could not be merged (see above)");
    } else {
      note(`  ⚠ vscode: still loads CLAUDE.md — chat.useClaudeMdFile is ${vscode.claudeMdValue} in .vscode/settings.json`);
    }
  }
  if (hasAgents && !vscode.agentsMdOk) {
    if (vscode.agentsMdFailed) {
      note("  ⚠ vscode: still loads AGENTS.md — chat.useAgentsMdFile could not be merged (see above)");
    } else {
      note(`  ⚠ vscode: still loads AGENTS.md — chat.useAgentsMdFile is ${vscode.agentsMdValue} in .vscode/settings.json`);
    }
  }
  if (hasRules) {
    note("  ⚠ vscode: can still apply .claude/rules/ files that declare paths or a description — no VS Code setting stops it");
  }
  if (hasAgents) {
    note("  ⚠ cursor: still loads AGENTS.md — Cursor has no setting to turn it off");
  }
  if (agyParts.length > 0) {
    note(`  ⚠ antigravity: still loads ${agyParts.join(", ")} — Antigravity has no setting to turn it off`);
  }
}

export function applyInstall(
  req,
  {
    srcDir,
    gitOpts = {},
    stdout = process.stdout,
    stderr = process.stderr,
    now = () => new Date(),
    syncGenerateFn = runSyncGenerate,
  } = {},
) {
  const out = (line) => stdout.write(`${line}\n`);
  const note = (line) => stdout.write(`  ${line}\n`);
  const commonDir = path.join(srcDir, "common");

  const state = inspectInstallState(req, { srcDir, gitOpts });
  if (state.repairNeeded) {
    note(`⚠ stamp says up to date, but kit-owned files are missing — ${state.missingSentinels.join(" ")}`);
    note("   reinstalling to repair (a previous run may have been interrupted, or they were deleted).");
  } else if (state.shouldSkip) {
    out(`✓ ${req.target} already on the latest '${req.stack}' (kit ${state.kitVersion}, stacks ${state.stackSource} @ ${state.stackVersion}) — nothing to do.`);
    out("  re-run with --force to reinstall anyway.");
    return { exitCode: 0, skipped: true, state };
  }

  out(`Installing stack '${req.stack}' → ${req.target}${req.check ? " (dry run)" : ""}`);
  if (req.resetDefaults) {
    const resetMods = readStackModules(req.stackRoot, req.stack);
    out("⚠  --reset-defaults: every SEED file is REPLACED with the kit version.");
    out("   Local edits to them are overwritten — no comparison, no merge, no drift check.");
    out("");
    out("   REPLACES  .claude/CLAUDE.md  .claude/settings.json  .codex/rules/default.rules");
    out("             .codex/config.toml  .cursor/permissions.json  .vscode/settings.json  .agents/skills.json");
    out("             .agents/hooks.json  .agents/agent-kit-permissions.json");
    out("             .agent-kit-local/context/{architecture,build-commands}.md");
    if (resetMods.length > 0) {
      out(`             .agent-kit-local/modules/ — ONLY these, shipped by stack '${req.stack}':`);
      out(`                 ${resetMods.join(" ")}`);
    }
    out("   DELETES   .claude/settings.local.json");
    out("   KEEPS     .agent-kit-local/planning/  structure.yml  modules/INDEX.md");
    if (resetMods.length > 0) {
      out("             every module dir NOT named above  ·  .user-kit-local/");
    } else {
      out("             ALL of .agent-kit-local/modules/ — this stack ships none  ·  .user-kit-local/");
    }
    out("             — and every other file in the project");
    out("");
    out("   ⚠ .agent-kit-local/ holds BOTH natures, and modules/ can hold both too:");
    out("     context/, and any module dir the stack ships, are kit seeds and ARE replaced.");
    out("     planning/, structure.yml, modules/INDEX.md and every module memory YOU wrote are");
    out("     NEVER touched — not by this flag, not by any install. A seed is identified by NAME,");
    out("     never by sweeping the directory, which is what makes that promise hold.");
    out('   Want a drift check first? See README → "Checking what a reset would cost" — it is never automatic.');
  }

  // 0. Preflight: validate ownership boundaries and predictable Codex sync inputs before any wipe
  preflightInstallMutations(req, state, srcDir, commonDir, gitOpts);

  let cleanDone = false;
  let installDone = false;
  try {
    // 1. CLEAN kit-owned trees (symlink-safe, bounded within target root)
    for (const owned of OWNED_TREES) {
      const full = path.join(req.target, ...owned.split("/"));
      if (req.check) {
        note(`[check] rm -rf "${full}"`);
      } else {
        cleanDone = true;
        safeRemoveOwned(full, { withinRoot: req.target, toolName: "install.mjs" });
      }
    }
    for (const [legacyRel, kind] of LEGACY_CLEANUP_FILES) {
      const full = path.join(req.target, ...legacyRel.split("/"));
      if (isLegacyKitFile(full, kind)) {
        if (req.check) {
          note(`[check] rm -f "${full}"`);
        } else {
          cleanDone = true;
          fs.unlinkSync(full);
          note(`removed legacy ${legacyRel}`);
        }
      }
    }
    note("cleaned kit-owned trees (.agent-kit, .user-kit, .claude/{skills,agents}, .codex/{skills,agents})");

    // 2. Overlay common/ + LICENSE/NOTICE
    overlayDir(path.join(commonDir, ".agent-kit"), path.join(req.target, ".agent-kit"), { check: req.check, note });
    overlayDir(path.join(commonDir, ".claude", "skills"), path.join(req.target, ".claude", "skills"), { check: req.check, note });
    overlayDir(path.join(commonDir, ".claude", "agents"), path.join(req.target, ".claude", "agents"), { check: req.check, note });
    overlayDir(path.join(commonDir, ".codex", "skills"), path.join(req.target, ".codex", "skills"), { check: req.check, note });
    overlayDir(path.join(commonDir, ".codex", "agents"), path.join(req.target, ".codex", "agents"), { check: req.check, note });
    note("overlaid common/ (.agent-kit, .claude/{skills,agents}, .codex/{skills,agents})");

    for (const lic of ["LICENSE", "NOTICE"]) {
      const s = path.join(srcDir, lic);
      const d = path.join(req.target, ".agent-kit", lic);
      if (req.check) note(`[check] cp "${s}" "${d}"`);
      else copyFilePreservingMode(s, d);
    }
    note("added LICENSE and NOTICE to .agent-kit/");

    // 3. Flatten selected stack's conventions
    overlayDir(
      path.join(req.stackRoot, req.stack, "conventions"),
      path.join(req.target, ".agent-kit", "common", "conventions"),
      { check: req.check, note },
    );
    note(`installed conventions for stack '${req.stack}'`);

    // 4. Seeds + generated/merged config keys
    const claudeMdSeedRes = applySeedFile({
      srcFile: path.join(commonDir, ".claude", "CLAUDE.md"),
      destFile: path.join(req.target, ".claude", "CLAUDE.md"),
      rel: "common/.claude/CLAUDE.md",
      req, state, srcDir, gitOpts, note,
    });
    warnClaudeMdWithoutImports(req, commonDir, claudeMdSeedRes.action, note);

    const claudeResult = applyClaudeSettings(req, state, srcDir, commonDir, gitOpts, note, stderr);

    applySeedFile({
      srcFile: path.join(commonDir, ".codex", "rules", "default.rules"),
      destFile: path.join(req.target, ".codex", "rules", "default.rules"),
      rel: "common/.codex/rules/default.rules",
      req, state, srcDir, gitOpts, note,
    });
    applySeedFile({
      srcFile: path.join(commonDir, ".cursor", "permissions.json"),
      destFile: path.join(req.target, ".cursor", "permissions.json"),
      rel: "common/.cursor/permissions.json",
      req, state, srcDir, gitOpts, note,
    });
    const vscodeSeedRes = applySeedFile({
      srcFile: path.join(commonDir, ".vscode", "settings.json"),
      destFile: path.join(req.target, ".vscode", "settings.json"),
      rel: "common/.vscode/settings.json",
      req, state, srcDir, gitOpts, note,
    });
    const vscodeStatus = applyVscodeChatKeys(req, commonDir, vscodeSeedRes.action, note);

    const skillsSeedRes = applySeedFile({
      srcFile: path.join(commonDir, ".agents", "skills.json"),
      destFile: path.join(req.target, ".agents", "skills.json"),
      rel: "common/.agents/skills.json",
      req, state, srcDir, gitOpts, note,
    });
    applyAgentsSkillsEntry(req, commonDir, skillsSeedRes.action, note);

    applySeedFile({
      srcFile: path.join(commonDir, ".agents", "agent-kit-permissions.json"),
      destFile: path.join(req.target, ".agents", "agent-kit-permissions.json"),
      rel: "common/.agents/agent-kit-permissions.json",
      req, state, srcDir, gitOpts, note,
    });
    applyAgentsHooks(req, commonDir, note);

    applySeedFile({
      srcFile: path.join(commonDir, ".codex", "config.toml"),
      destFile: path.join(req.target, ".codex", "config.toml"),
      rel: "common/.codex/config.toml",
      req, state, srcDir, gitOpts, note,
      classifier: classifyCodexConfigSeed,
    });

    applyContextSeed(req, state, srcDir, "architecture.md", gitOpts, note);
    applyContextSeed(req, state, srcDir, "build-commands.md", gitOpts, note);
    applyStackModules(req, state, srcDir, gitOpts, note);

    // 4b. --reset-defaults removes .claude/settings.local.json
    const localSettings = path.join(req.target, ".claude", "settings.local.json");
    if (req.resetDefaults && isRegularFile(localSettings)) {
      if (req.check) note(`[check] rm -f "${localSettings}"`);
      else fs.unlinkSync(localSettings);
      note("removed .claude/settings.local.json (--reset-defaults)");
    }

    // 5. Regenerate all 8 harness surfaces via Node sync (fatal) + advisory skill parity lint
    if (req.check) {
      note("[check] would run sync-generate");
      note("[check] validate-skills (advisory)");
    } else {
      const gen = syncGenerateFn(req.target);
      for (const w of gen.warnings ?? []) stderr.write(`${w}\n`);
      for (const m of gen.messages ?? []) out(m);

      const agentsMd = path.join(req.target, ".codex", "AGENTS.md");
      if (isRegularFile(agentsMd)) {
        const size = fs.statSync(agentsMd).size;
        if (size > CODEX_BODY_BUDGET) {
          note(`⚠ Codex developer_instructions is ${size} bytes — over the kit's 32 KiB (${CODEX_BODY_BUDGET}-byte) budget.`);
          note("   Trim this stack's .agent-kit-local/context/ or process docs; .codex/AGENTS.md holds the exact body.");
        }
      }

      const val = validateSkills(req.target);
      for (const line of val.lines) out(line);
      if (!val.ok) {
        note("⚠ Claude/Codex skill doc-list drift (above). The install COMPLETED — every surface is built.");
        note("   Fix the skill pair, then re-run: node .agent-kit/sync/sync.mjs");
      }
    }

    // 5b. Per-tool foreign instruction report
    reportForeignInstructions(
      req,
      commonDir,
      { claudeExcludesInPlace: claudeResult.inPlace, vscode: vscodeStatus },
      note,
    );

    // 6. Provenance stamp (.synced-from)
    const release = readRelease(srcDir);
    const stampContent =
      `stack: ${req.stack}\n` +
      (release ? `release: ${release}\n` : "") +
      `version: ${state.kitVersion}\n` +
      `source: ${srcDir}\n` +
      `installed: ${formatUtcTimestamp(now())}\n` +
      `stack_source: ${state.stackSource}\n` +
      `stack_version: ${state.stackVersion}\n`;
    if (release && release !== state.prev.release) {
      note(`kit release ${state.prev.release ? `${state.prev.release} → ` : ""}${release} — what changed: ${path.join(srcDir, "CHANGELOG.md")}`);
    }
    const stampPath = path.join(req.target, ".synced-from");
    if (req.check) {
      note(`[check] write "${stampPath}"`);
      out("Done (dry run — nothing written).");
    } else {
      writeFileAtomic(stampPath, stampContent, { defaultMode: 0o644, prefix: ".synced-from-" });
      installDone = true;
      out("Done.");
    }
    return { exitCode: 0, skipped: false, state };
  } catch (err) {
    if (err?.warnings) {
      for (const w of err.warnings) stderr.write(`${w}\n`);
    }
    if (err?.message) stderr.write(`${err.message}\n`);
    if (cleanDone && !installDone) {
      const extraFlags = req.extraStackRoots.map((r) => ` --stacks ${JSON.stringify(r)}`).join("");
      stderr.write("\n");
      stderr.write(`install.mjs: FAILED PART-WAY — ${req.target} has been cleaned but not rebuilt.\n`);
      stderr.write("  Its .agent-kit/ (conventions, process docs) and skills are GONE until you re-run:\n");
      stderr.write(`    node install.mjs ${req.stack} ${req.target}${extraFlags} --force\n`);
      stderr.write("  Project-owned trees (.agent-kit-local/, .user-kit-local/) were never touched.\n");
    }
    return { exitCode: typeof err?.code === "number" ? err.code : 1, skipped: false, state, error: err };
  }
}

// ---- direct CLI ----

function main(argv) {
  const srcDir = path.dirname(fileURLToPath(import.meta.url));
  try {
    assertPrerequisites({ requireGit: false, toolName: "install.mjs" });
    const req = parseInstallArgs(argv, { srcDir });
    if (req.action === "usage-error") {
      process.stdout.write(`${INSTALL_USAGE}\n`);
      return req.exitCode;
    }
    if (req.action === "help") {
      process.stdout.write(`${INSTALL_USAGE}\n`);
      return 0;
    }
    if (req.action === "list") {
      process.stdout.write(formatStackList(req.stackRoots, srcDir));
      return 0;
    }
    assertPrerequisites({ requireGit: true, toolName: "install.mjs" });
    return applyInstall(req, { srcDir }).exitCode;
  } catch (err) {
    if (err instanceof PreflightError) {
      process.stderr.write(`${err.message}\n`);
      return err.code;
    }
    process.stderr.write(`${err?.message ?? err}\n`);
    return 1;
  }
}

const isMain = Boolean(
  process.argv[1] && physicalDir(process.argv[1]) === physicalDir(fileURLToPath(import.meta.url)),
);
if (isMain) {
  process.exit(main(process.argv.slice(2)));
}
