// Portable Node.js + Git runtime primitives shared by the kit installer and project-local sync.
// Node standard library only; syntax stays parseable on older Node lines so the version gate runs
// instead of failing with a SyntaxError before diagnostics can print.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MIN_NODE = [22, 0, 0];
export const MIN_NODE_STR = "22.0.0";
export const MIN_GIT = [2, 20, 0];
export const MIN_GIT_STR = "2.20.0";
export const EXIT_USAGE = 2;

export class PreflightError extends Error {
  constructor(message, code = EXIT_USAGE) {
    super(message);
    this.name = "PreflightError";
    this.code = code;
  }
}

// ---- version checks & guidance ----

export function parseSemver(text) {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text ?? ""));
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

export function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

export function osInstallHint(tool, platform = process.platform) {
  if (tool === "node") {
    if (platform === "darwin") return "Install or upgrade Node.js (e.g. `brew install node` or https://nodejs.org/).";
    if (platform === "win32") return "Install or upgrade Node.js (e.g. `winget install OpenJS.NodeJS.LTS` or https://nodejs.org/).";
    return "Install or upgrade Node.js via your package manager or https://nodejs.org/.";
  }
  if (platform === "darwin") return "Install or upgrade Git (e.g. `xcode-select --install` or `brew install git`).";
  if (platform === "win32") return "Install or upgrade Git (e.g. `winget install Git.Git` or https://git-scm.com/).";
  return "Install or upgrade Git via your package manager (e.g. `apt install git` or `dnf install git`).";
}

export function checkNodeVersion({
  version = process.versions.node,
  min = MIN_NODE,
  platform = process.platform,
} = {}) {
  const required = min.join(".");
  const parsed = parseSemver(version);
  if (!parsed) {
    return {
      ok: false,
      found: String(version ?? ""),
      required,
      message: `unreadable Node.js version (${JSON.stringify(String(version ?? ""))}); Node.js >= ${required} is required. ${osInstallHint("node", platform)}`,
    };
  }
  if (compareSemver(parsed, min) < 0) {
    return {
      ok: false,
      found: parsed.join("."),
      required,
      message: `Node.js >= ${required} is required (found ${parsed.join(".")}). ${osInstallHint("node", platform)}`,
    };
  }
  return { ok: true, found: parsed.join("."), required, message: "" };
}

export function checkGitVersion({
  gitBin = "git",
  min = MIN_GIT,
  env = process.env,
  platform = process.platform,
} = {}) {
  const required = min.join(".");
  const res = spawnSync(gitBin, ["--version"], {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (res.error) {
    const missing = res.error.code === "ENOENT";
    return {
      ok: false,
      missing,
      found: null,
      required,
      message: missing
        ? `git is not installed or not on PATH; Git >= ${required} is required. ${osInstallHint("git", platform)}`
        : `failed to run git (${res.error.message}); Git >= ${required} is required. ${osInstallHint("git", platform)}`,
    };
  }
  if (res.status !== 0) {
    const detail = res.signal ? `killed by ${res.signal}` : `exited ${res.status}`;
    return {
      ok: false,
      missing: false,
      found: null,
      required,
      message: `git --version ${detail}; Git >= ${required} is required. ${osInstallHint("git", platform)}`,
    };
  }
  const parsed = parseSemver(res.stdout);
  if (!parsed) {
    return {
      ok: false,
      missing: false,
      found: (res.stdout ?? "").trim(),
      required,
      message: `unreadable git --version output (${JSON.stringify((res.stdout ?? "").trim())}); Git >= ${required} is required. ${osInstallHint("git", platform)}`,
    };
  }
  if (compareSemver(parsed, min) < 0) {
    return {
      ok: false,
      missing: false,
      found: parsed.join("."),
      required,
      message: `Git >= ${required} is required (found ${parsed.join(".")}). ${osInstallHint("git", platform)}`,
    };
  }
  return { ok: true, missing: false, found: parsed.join("."), required, message: "" };
}

export function assertPrerequisites({
  requireGit = true,
  toolName = "install.mjs",
  nodeVersion = process.versions.node,
  minNode = MIN_NODE,
  gitBin = "git",
  minGit = MIN_GIT,
  env = process.env,
  platform = process.platform,
} = {}) {
  const nodeCheck = checkNodeVersion({ version: nodeVersion, min: minNode, platform });
  if (!nodeCheck.ok) {
    throw new PreflightError(`${toolName}: ${nodeCheck.message} — nothing was touched`, EXIT_USAGE);
  }
  let gitCheck = null;
  if (requireGit) {
    gitCheck = checkGitVersion({ gitBin, min: minGit, env, platform });
    if (!gitCheck.ok) {
      throw new PreflightError(`${toolName}: ${gitCheck.message} — nothing was touched`, EXIT_USAGE);
    }
  }
  return { node: nodeCheck, git: gitCheck };
}

// ---- arg-safe git execution ----

export function execGit(cwd, args, { gitBin = "git", env = process.env, encoding = "utf8" } = {}) {
  return spawnSync(gitBin, ["-C", cwd, ...args], {
    encoding,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function gitShortHead(dir, opts) {
  const r = execGit(dir, ["rev-parse", "--short", "HEAD"], opts);
  if (r.error || r.status !== 0) return "unversioned";
  const sha = (r.stdout ?? "").trim();
  return sha || "unversioned";
}

export function gitHasTrackedFiles(dir, opts) {
  const r = execGit(dir, ["ls-files", "--", "."], opts);
  if (r.error || r.status !== 0) return false;
  return (r.stdout ?? "").trim().length > 0;
}

export function gitIsDirty(dir, opts) {
  const r = execGit(dir, ["status", "--porcelain", "--", "."], opts);
  if (r.error || r.status !== 0) return false;
  return (r.stdout ?? "").trim().length > 0;
}

export function gitShowPrefix(dir, opts) {
  const r = execGit(dir, ["rev-parse", "--show-prefix"], opts);
  if (r.error || r.status !== 0) return null;
  return (r.stdout ?? "").replace(/\r?\n$/, "");
}

export function gitCatFileExists(repo, spec, opts) {
  const r = execGit(repo, ["cat-file", "-e", spec], opts);
  return !r.error && r.status === 0;
}

export function gitShowBuffer(repo, spec, opts) {
  const r = execGit(repo, ["show", spec], { ...opts, encoding: null });
  if (r.error || r.status !== 0) return null;
  return Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout ?? "");
}

// ---- symlink-safe, BOM/CRLF/mode-preserving fs helpers ----

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

export function readTextMeta(filePath) {
  const buf = fs.readFileSync(filePath);
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const raw = (bom ? buf.subarray(3) : buf).toString("utf8");
  const nl = raw.includes("\r\n") ? "\r\n" : "\n";
  return { buf, bom, raw, nl };
}

export function encodeTextMeta(text, { bom = false } = {}) {
  const body = Buffer.from(text, "utf8");
  return bom ? Buffer.concat([UTF8_BOM, body]) : body;
}

// Resolves physical path (including on-disk case/Unicode form on macOS/Windows) or null when absent.
export function physicalDir(dirPath) {
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(dirPath)
      : fs.realpathSync(dirPath);
  } catch {
    return null;
  }
}

// Resolves a symlink chain (including broken chains) to its final destination path without replacing
// any intermediate link. Throws ELOOP on cycles past 40 hops.
function resolveWriteTarget(filePath) {
  let cur = path.resolve(filePath);
  for (let hops = 0; hops < 40; hops++) {
    let lst;
    try {
      lst = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === "ENOENT") return { real: cur, perm: null };
      throw err;
    }
    if (!lst.isSymbolicLink()) {
      return { real: physicalDir(cur) ?? cur, perm: lst.mode & 0o777 };
    }
    const linkTarget = fs.readlinkSync(cur);
    const parentReal = physicalDir(path.dirname(cur)) ?? path.dirname(cur);
    cur = path.resolve(parentReal, linkTarget);
  }
  const err = new Error(`Too many levels of symbolic links: ${filePath}`);
  err.code = "ELOOP";
  throw err;
}

// Atomic replace beside the resolved real target: preserves symlinks, original file mode, and leaves
// the existing file untouched if any write step fails.
export function writeFileAtomic(filePath, content, { defaultMode = 0o644, prefix = ".agent-kit-" } = {}) {
  const resolved = resolveWriteTarget(filePath);
  const real = resolved.real;
  const perm = resolved.perm ?? defaultMode;

  const dir = path.dirname(real);
  fs.mkdirSync(dir, { recursive: true });
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  const token = crypto.randomBytes(6).toString("hex");
  const tmp = path.join(dir, `${prefix}${process.pid}-${token}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, data);
    fs.closeSync(fd);
    fd = null;
    if (process.platform !== "win32") {
      fs.chmodSync(tmp, perm);
    }
    fs.renameSync(tmp, real);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

// Verifies that no intermediate parent directory between rootDir and relPath is a symlink
// escaping rootDir's physical path (or a broken symlink). Leaf paths are intentionally not
// rejected here: leaf owned-dir symlinks are unlinked without traversal by safeRemoveOwned,
// and leaf seed-file symlinks are preserved in place by writeFileAtomic.
export function assertOwnedParentBoundary(rootDir, relPath, { toolName = "install.mjs" } = {}) {
  const rootPhysical = physicalDir(rootDir);
  if (!rootPhysical) {
    throw new PreflightError(`${toolName}: target root does not exist: ${rootDir} — nothing was touched`, EXIT_USAGE);
  }
  const parts = String(relPath ?? "")
    .split(/[\\/]+/)
    .filter(Boolean);
  let cur = rootPhysical;
  const walked = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (seg === "." || seg === "..") {
      throw new PreflightError(`${toolName}: unsafe relative path '${relPath}' — nothing was touched`, EXIT_USAGE);
    }
    walked.push(seg);
    cur = path.join(cur, seg);
    let lst;
    try {
      lst = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === "ENOENT") return;
      throw err;
    }
    if (lst.isSymbolicLink()) {
      const resolved = physicalDir(cur);
      const inside =
        Boolean(resolved) && (resolved === rootPhysical || resolved.startsWith(`${rootPhysical}${path.sep}`));
      if (!inside) {
        throw new PreflightError(
          `${toolName}: refusing to traverse symlinked parent directory '${walked.join("/")}' outside target (${rootDir}) — nothing was touched`,
          EXIT_USAGE,
        );
      }
    }
  }
}

// Strips trailing separators so POSIX lstat unlinks a symlinked owned dir instead of traversing it.
// When withinRoot is provided, refuses to traverse any symlinked parent directory escaping withinRoot.
export function safeRemoveOwned(targetPath, { withinRoot = null, toolName = "install.mjs" } = {}) {
  if (!targetPath || typeof targetPath !== "string") {
    throw new Error("safeRemoveOwned: empty target path");
  }
  const cleaned = path.resolve(targetPath);
  if (cleaned === path.parse(cleaned).root) {
    throw new Error(`safeRemoveOwned: refusing to remove filesystem root (${cleaned})`);
  }
  if (withinRoot) {
    const rootPhysical = physicalDir(withinRoot);
    if (!rootPhysical) {
      throw new PreflightError(`${toolName}: target root does not exist: ${withinRoot} — nothing was touched`, EXIT_USAGE);
    }
    const rel = path.relative(path.resolve(withinRoot), cleaned);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new PreflightError(`${toolName}: path '${targetPath}' escapes target root '${withinRoot}' — nothing was touched`, EXIT_USAGE);
    }
    assertOwnedParentBoundary(rootPhysical, rel, { toolName });
    fs.rmSync(path.join(rootPhysical, rel), { recursive: true, force: true });
    return;
  }
  fs.rmSync(cleaned, { recursive: true, force: true });
}

// ---- direct CLI probe (for testing version/git gates across Node versions) ----

const isMain = Boolean(
  process.argv[1] && physicalDir(process.argv[1]) === physicalDir(fileURLToPath(import.meta.url)),
);
if (isMain && process.argv.includes("--check-prereqs")) {
  const requireGit = !process.argv.includes("--no-git");
  try {
    const res = assertPrerequisites({ requireGit, toolName: "runtime.mjs" });
    const gitPart = res.git ? ` git=${res.git.found}` : "";
    process.stdout.write(`ok node=${res.node.found}${gitPart}\n`);
  } catch (err) {
    if (err instanceof PreflightError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(err.code);
    }
    throw err;
  }
}
