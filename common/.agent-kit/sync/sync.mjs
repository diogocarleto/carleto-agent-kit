#!/usr/bin/env node
// Standalone project-local sync CLI: regenerates all harness instructions/agents and checks
// Claude/Codex skill doc-list parity without requiring Make, Python, or the catalog checkout.
//
// Usage:
//   node .agent-kit/sync/sync.mjs [sync-agents|sync-generate|validate-skills] [--root <dir>]

import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT_USAGE,
  PreflightError,
  assertPrerequisites,
  physicalDir,
} from "./runtime.mjs";
import {
  syncAddonSkills,
  syncAntigravityAgents,
  syncAntigravityRules,
  syncCodeReviewerAgent,
  syncCopilotInstructions,
  syncCursorRule,
  syncMainContext,
  validateSkills,
} from "./generate.mjs";
import { syncCodexConfig } from "./toml.mjs";

const USAGE = [
  "Usage: node .agent-kit/sync/sync.mjs [sync-agents|sync-generate|validate-skills] [--root <dir>]",
  "  sync-agents      regenerate all harness files, then run validate-skills (default)",
  "  sync-generate    regenerate all harness files without the skill doc-list lint",
  "  validate-skills  check Claude/Codex skill doc-list parity only",
].join("\n");

// Runs all 8 generation targets in exact Makefile dependency order.
export function runSyncGenerate(projectRoot, opts = {}) {
  const messages = [];
  const warnings = [];
  const collect = (r) => {
    if (r?.messages) messages.push(...r.messages);
    if (r?.warnings) warnings.push(...r.warnings);
  };

  collect(syncMainContext(projectRoot, opts));
  collect(syncAddonSkills(projectRoot));
  collect(syncCursorRule(projectRoot));
  collect(syncCopilotInstructions(projectRoot, opts));
  collect(syncAntigravityRules(projectRoot, opts));
  collect(syncAntigravityAgents(projectRoot));
  collect(syncCodeReviewerAgent(projectRoot));

  const tomlRes = syncCodexConfig(projectRoot, opts);
  collect(tomlRes);
  if (!tomlRes.ok) {
    const err = new Error(tomlRes.error || "Codex config.toml sync failed");
    err.code = tomlRes.code || 1;
    err.messages = messages;
    err.warnings = warnings;
    throw err;
  }

  return { ok: true, messages, warnings };
}

export function runSyncAgents(projectRoot, opts = {}) {
  const gen = runSyncGenerate(projectRoot, opts);
  const val = validateSkills(projectRoot, opts);
  return {
    ok: val.ok,
    messages: [...gen.messages, ...val.lines],
    warnings: gen.warnings,
    validation: val,
  };
}

function defaultProjectRoot() {
  // Lives at <projectRoot>/.agent-kit/sync/sync.mjs
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..");
}

function parseCliArgs(argv) {
  let command = "sync-agents";
  let commandSet = false;
  let root = null;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      help = true;
    } else if (a === "--root") {
      if (i + 1 >= argv.length || !argv[i + 1] || argv[i + 1].startsWith("--")) {
        throw new PreflightError("sync.mjs: --root needs a directory", EXIT_USAGE);
      }
      root = path.resolve(argv[++i]);
    } else if (a.startsWith("--")) {
      throw new PreflightError(`sync.mjs: unknown flag: ${a}`, EXIT_USAGE);
    } else if (!commandSet) {
      command = a;
      commandSet = true;
    } else {
      throw new PreflightError(`sync.mjs: unexpected arg: ${a}`, EXIT_USAGE);
    }
  }

  if (!help && !["sync-agents", "sync-generate", "validate-skills"].includes(command)) {
    throw new PreflightError(`sync.mjs: unknown command '${command}' (try --help)`, EXIT_USAGE);
  }
  return { command, root: root ?? defaultProjectRoot(), help };
}

function main(argv) {
  try {
    const { command, root, help } = parseCliArgs(argv);
    if (help) {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    assertPrerequisites({ requireGit: false, toolName: "sync.mjs" });

    if (command === "validate-skills") {
      const res = validateSkills(root);
      for (const line of res.lines) process.stdout.write(`${line}\n`);
      return res.ok ? 0 : 1;
    }

    const res = command === "sync-generate" ? runSyncGenerate(root) : runSyncAgents(root);
    for (const w of res.warnings) process.stderr.write(`${w}\n`);
    for (const m of res.messages) process.stdout.write(`${m}\n`);
    return res.ok ? 0 : 1;
  } catch (err) {
    if (err?.warnings) {
      for (const w of err.warnings) process.stderr.write(`${w}\n`);
    }
    if (err instanceof PreflightError) {
      process.stderr.write(`${err.message}\n`);
      return err.code;
    }
    process.stderr.write(`${err?.message ?? err}\n`);
    return typeof err?.code === "number" ? err.code : 1;
  }
}

const isMain = Boolean(
  process.argv[1] && physicalDir(process.argv[1]) === physicalDir(fileURLToPath(import.meta.url)),
);
if (isMain) {
  process.exit(main(process.argv.slice(2)));
}
