#!/usr/bin/env node
// install.mjs — portable Node.js installer for carleto-agent-kit.
// Composes common/ + one selected stack into a target project with zero Make or Python required.
//
// Slice 5 Phase 1: read-only argument parsing, stack root resolution, provenance/skip guard,
// seed baseline resolution and classification. Phase 2 adds target mutation and apply lifecycle.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT_USAGE,
  PreflightError,
  assertPrerequisites,
  gitCatFileExists,
  gitHasTrackedFiles,
  gitIsDirty,
  gitShortHead,
  gitShowBuffer,
  gitShowPrefix,
  physicalDir,
} from "./common/.agent-kit/sync/runtime.mjs";
import { stripClaudeMdExcludes } from "./common/.agent-kit/sync/json-merge.mjs";
import { stripCodexConfigBlock } from "./common/.agent-kit/sync/toml.mjs";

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
  ".claude/skills/backend/SKILL.md",
  ".codex/skills/backend/SKILL.md",
  ".codex/Makefile",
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

export function readSyncedFrom(targetDir) {
  const stampPath = path.join(targetDir, ".synced-from");
  if (!isRegularFile(stampPath)) {
    return { exists: false, stack: "", version: "", source: "", stackSource: "", stackVersion: "" };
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

// ---- direct CLI (Phase 1 read-only commands: --help, --list) ----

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
    throw new PreflightError(
      "install.mjs: apply lifecycle is not wired yet (Slice 5 Phase 2); use core/install.sh",
      EXIT_USAGE,
    );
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
