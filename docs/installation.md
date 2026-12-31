# Installation reference

[Start with the README](../README.md#your-first-task) for a first installation, the
[stack list](../README.md#stacks) and [command flags](../README.md#flags).
All paths below are relative to your project unless marked as kit paths.

[File changes](#what-each-install-touches) · [Seed refresh](#seeds-refresh-only-while-untouched) ·
[Instruction sources](#only-the-kits-instructions-load) · [Troubleshooting](#troubleshooting) ·
[Upgrade notes](#upgrade-notes)

## Troubleshooting

| Symptom | What to do |
|---|---|
| The installer says “nothing to do” but a file is stale | See [the skip checks](#when-install-skips-itself). Use `--force` to rebuild shared files or `node .agent-kit/sync/sync.mjs` from the project to refresh generated files. |
| The installer finished but instructions or agents are missing | Check the install report. Restore the [required tools](#required-tools) and rerun the install with `--force`. A matching version stamp can otherwise skip the repair. |
| Settings could not be merged | Keep a backup. Review the proposed entries printed by the installer and apply them manually or fix the file format and reinstall with `--force`. [Configuration details](#seeds-refresh-only-while-untouched) |
| Two instruction sets load | Check the [tool-specific limits](#only-the-kits-instructions-load), trust and the checkout directory name. |
| A stack convention is missing | Check `.agent-kit-local/structure.yml` against the [variants](../README.md#variant-families--one-stack-several-values-on-one-axis) your stack ships. Refresh the manifest with the structure extraction skill. |
| An install stopped after clearing directories | Correct the reported error and rerun with `--force` from the kit clone. Restore custom files from your own backup. |

### Required tools

Consumer installs and project-local regeneration require only **Node.js ≥ 22.0.0** and **Git ≥ 2.20.0**
— no Make, Python or `npm install` is needed. Run `./install.sh` on macOS or Linux (requires Bash),
or run `node install.mjs` directly on macOS, Linux and Windows (no `.cmd` wrapper). Platform parity
is verified on macOS arm64; native Windows and Linux hosts have not been tested on real machines yet.

- **Node.js (≥ 22.0.0)** runs `install.mjs`, project-local sync (`node .agent-kit/sync/sync.mjs`),
  JSON and TOML config merges, planning lint, UI checks, session transfer and the Antigravity
  permission hook. If Node is missing or below 22.0.0, the installer exits `2` before writing anything.
- **Git (≥ 2.20.0)** supplies the history for version stamps, skip checks and seed refresh. If `git`
  is missing or below 2.20.0, the installer exits `2` before writing anything. A downloaded non-Git
  archive still installs as `unversioned`, but cannot prove an existing kit seed is untouched.
- **Project-local sync (`node .agent-kit/sync/sync.mjs`)** requires only **Node.js ≥ 22.0.0** — no
  Git, Make, Python or catalog checkout.

### When install skips itself

The installer can skip when the chosen stack, kit version, stacks root and stack version match
`.synced-from`, both sources are clean and versioned, key files exist and no add-on residue remains.
The check looks for a small set of files, without comparing their contents. An edit or deletion
elsewhere can go unnoticed. Use `--force` to rebuild. A reset always runs.

An unversioned kit always runs. A versioned external stacks root still supplies a history for its own seeds.

A skill doc-list drift warning at the end of an install does not mean it failed: the check is advisory. The skills are kit-owned, so report the drift upstream rather than edit them;
`node .agent-kit/sync/sync.mjs` re-runs the lint.

## What each install touches

An install that runs **erases and rebuilds** shared files and regenerates tool instructions.
Preview with `--check` before using `--reset-defaults`, which also replaces edited seeds.

| Path | Every install | With `--reset-defaults` |
|---|---|---|
| `.agent-kit/` · `.claude/{skills,agents}` · `.codex/{skills,agents}` · `.user-kit/` | **wiped and rebuilt**: anything else placed there is erased (stale `.codex/Makefile` and `.codex/sync-codex-config.py` from older installs are also removed) | same |
| Skills and `.user-kit/` assets an add-on installer delivered ([the extension guide](private-overlay.md)) | **removed** | same |
| Generated: `.codex/AGENTS.md` · `.codex/agents/code-reviewer.md` · `.cursor/rules/agent-kit.mdc` · `.github/copilot-instructions.md` · `.agents/rules/agent-kit-*.md` · `.agents/agents/*.md` | **regenerated** via `node .agent-kit/sync/sync.mjs`. A same-named `.agents/rules/` or `.agents/agents/` file without the generated marker is yours: kept, with a warning. An agent naming a Claude tool with no Antigravity mapping is skipped, with a warning | same |
| Seeds: `.claude/CLAUDE.md` · `.codex/rules/default.rules` · `.cursor/permissions.json` | seeded if absent · **refreshed** if untouched · **kept** if edited | **replaced** |
| Seed: `.claude/settings.json` | as above, then `claudeMdExcludes` is merged in | **replaced**, then the key is re-added |
| Seed: `.vscode/settings.json` | as above, and the two `chat.*` keys are merged into an existing file | **replaced** |
| Seed: `.agents/skills.json` | as above, then the `.claude/skills` entry is added if absent | **replaced**, then the entry is re-added |
| Seed: `.agents/hooks.json` | kept if present, then the `agent-kit-permissions` group is regenerated, keeping your `enabled` | **replaced**, then the group is re-added |
| Seed: `.agents/agent-kit-permissions.json` | seeded if absent · **refreshed** if untouched · **kept** if edited | **replaced** |
| Seed: `.codex/config.toml` | as above for `project_doc_max_bytes = 0`, then `developer_instructions` is merged in between its markers; a value you set outside them is left alone and reported | **replaced**, then the block is re-added |
| Seeds: `.agent-kit-local/context/{architecture,build-commands}.md` | as above; on a stack switch an untouched seed of the previous stack is replaced | **replaced** |
| Seeds: `.agent-kit-local/modules/<name>/…`, for each name the stack declares | as above, file by file | **replaced**; a file you added there is kept |
| `.claude/settings.local.json` | kept | **deleted** |
| `.agent-kit-local/planning/` · `structure.yml` · `modules/INDEX.md` · `sessions/` · module dirs the stack does not declare · `.user-kit-local/` | never touched | never touched |
| `.synced-from` | rewritten (stack, kit release and commit, stacks root and its commit) | rewritten |
| Everything else in the project | never touched | never touched |

**Copilot backup.** Keep your own copy of `.github/copilot-instructions.md`. Before regenerating
that file, the sync generator copies it to `.github/copilot-instructions.md.pre-agent-kit` if it lacks
the kit's generated marker (both current Node markers and legacy Make markers are recognized). Replacing
it with another unmarked file can overwrite the previous backup on the next sync. Move instructions you
want to keep to `.github/instructions/*.instructions.md`.

### What to commit in your project

| Path | Commit? | Why |
|---|---|---|
| Seeds: `.claude/CLAUDE.md` · `.claude/settings.json` · `.codex/rules/` · `.codex/config.toml` · `.cursor/permissions.json` · `.vscode/settings.json` · `.agents/{skills.json,hooks.json,agent-kit-permissions.json}` | **Yes** | They are your project's defaults, and a teammate should get your permission edits. An untouched one still follows the kit on reinstall. ⚠ `settings.json`'s generated `claudeMdExcludes` is keyed to the checkout's folder name, so it flips between teammates whose folders differ ([limits](#only-the-kits-instructions-load)). |
| `.agent-kit-local/`: `context/`, `structure.yml`, `planning/`, module memory | **Yes**, after removing personal material | Review the reset exceptions below. |
| `.agent-kit-local/sessions/` | No | Temporary `/session-port` handoffs, deleted when loaded; the folder's own `.gitignore` keeps them out. |
| `.synced-from` | **Yes**, with the seeds | It is the baseline an install uses to prove a seed untouched. Without it every seed counts as edited and never refreshes. It holds your local kit path, so it changes on each install. |
| Shared trees: `.agent-kit/` · `.claude/{skills,agents}` · `.codex/{skills,agents}` | **Your call** | Committed: a teammate or CI gets the layer without running install, and the diff shows what a kit upgrade changed, at the cost of a large diff each time. Ignored: a smaller repo and quiet diffs, but everyone must run install before the agent has its skills. |
| Generated files: `.codex/AGENTS.md` · `.codex/agents/code-reviewer.md` · `.cursor/rules/agent-kit.mdc` · `.github/copilot-instructions.md` · `.agents/rules/agent-kit-*.md` · `.agents/agents/*.md` | **Your call** | Committed: a teammate can inspect or use the instructions without re-running `node .agent-kit/sync/sync.mjs`. The Antigravity rules also stay correct when a doc changes, because they only include it. Ignored: no diff on every install. |
| `.claude/settings.local.json` | No | Personal, and the kit does not use it. |

⚠ **`.agent-kit-local/` holds two natures.** `context/` and a declared module dir are seeds and are replaced
by `--reset-defaults`. `planning/`, `structure.yml`, `modules/INDEX.md` and every module you wrote are
yours and never touched, by that flag or any install. The split is by **name**, never by sweeping the
directory.

### Checking what a reset would cost

Nothing compares for you, and the right baseline is the kit version in `.synced-from`, not the current kit,
because a seed differs both when you edited it and when you are simply on an older kit. Read the stamp, then
diff each seed you care about against its pristine copy in git history, run from the project root. Read
`<source>`, `<version>`, `<stack_source>` and `<stack_version>` from the project's `.synced-from`; the two
sources are absolute paths:

```bash
cat .synced-from   # release, version (the exact commit), source (the kit checkout), stack, stack_source (the stacks root), stack_version

# a kit seed lives under common/ in the kit checkout, at `version`
git -C <source> show <version>:./common/.claude/settings.json | diff - .claude/settings.json

# a stack seed (context/, modules/<name>/) lives in the stacks root, at `stack_version`
git -C <stack_source> show <stack_version>:./<stack>/context/architecture.md \
  | diff - .agent-kit-local/context/architecture.md
```

A successful comparison with no differences means the seed is untouched. Two seeds
differ even when you changed nothing, because install merges a generated part into them and ignores it when
judging: `claudeMdExcludes` in `settings.json`, and the `agent-kit generated` block in `config.toml`. If
the comparison fails, check the paths and commit before assuming the seed is safe to replace.

## Seeds refresh only while untouched

*Existing* is not the same as *edited*, so a normal install decides per seed, by byte-equality:

| Your copy is… | Install does |
|---|---|
| absent | seeds it |
| byte-identical to what the kit shipped at the version in `.synced-from` | **refreshes it** to the current kit version |
| byte-identical to the *previous stack's* `context/` seed, on a stack switch | **replaces it** with the new stack's |
| different bytes or no baseline | **keeps it**, and on a stack switch says so, because `context/` is always-on |

For a kit seed, the installer reads the original bytes from the recorded kit commit.
For a stack seed, it uses the recorded stacks root and commit, falling back to the kit's
historical stack location for older stamps. It tries the current Git path prefix and then the path
without that prefix. If neither yields the original, it keeps the existing seed.

### Configuration and module exceptions

These rules describe an ordinary install. **`--reset-defaults` replaces edited seeds first**,
including settings files with comments. See the [reset column](#what-each-install-touches).

- **`.codex/config.toml`.** The installer compares the seed without its marked generated block.
  It updates `developer_instructions` inside the markers. If you define that key outside them,
  generation reports the conflict and preserves your value.
- **`.claude/CLAUDE.md`.** Untouched copies refresh. If a preserved file lacks the kit imports,
  the installer warns because Claude can miss the standing instructions.
- **`.vscode/settings.json`.** The installer adds `chat.useClaudeMdFile` and `chat.useAgentsMdFile`
  with value `false` only when absent. Explicit values, including `true`, survive. If the file
  contains comments, the installer warns and skips the merge.
- **`.claude/settings.json`.** The installer ignores `claudeMdExcludes` when comparing the seed
  and updates it even in edited settings. Your entries survive. A complete kit set for a previous
  folder name is replaced. If comments or trailing commas prevent a strict JSON merge, the installer
  leaves the file alone and prints the entries to add manually.
- **`.agents/skills.json`.** Antigravity's skills manifest. The kit's one entry, `.claude/skills`, is added to
  a kept file unless an entry already has that path, and your own entries stay. Refused like the two files
  above when the file has comments.
- **`.agents/hooks.json`.** Holds the kit's `agent-kit-permissions` hook group beside your own. That group is
  generated on every install, even into an edited file, keeping only your `enabled` value; every other group
  is yours. `.agents/agent-kit-permissions.json` is the grants file the hook reads, a plain seed.
- **`.agent-kit-local/modules/<name>/`.** A stack that ships module memory seeds exactly the names its
  `stack.yml` declares, never the directory: your own module memory and `modules/INDEX.md` sit beside
  them. A stack switch leaves the old stack's module dirs in place: nothing reads them once they are
  undeclared, and removing them is your call. None of the [bundled stacks](../README.md#stacks) ships any.

## Only the kit's instructions load

The installer leaves root `CLAUDE.md`, `AGENTS.md` and `.claude/rules/` on disk.
The kit tries to supply a single set of standing instructions where the tool allows it.
Check the install report for what still loads.

| Tool | Kit entrypoint | Lever | Still loads |
|---|---|---|---|
| Claude | `.claude/CLAUDE.md` | `claudeMdExcludes`: three globs anchored on the folder's name | none |
| Codex | `developer_instructions` from `.codex/config.toml` | a **trusted** project's `project_doc_max_bytes = 0` | untrusted: the root `AGENTS.md` |
| VS Code | `.github/copilot-instructions.md` | `chat.useClaudeMdFile` and `chat.useAgentsMdFile`, both `false` | `.claude/rules/` files that declare `paths` or a `description`: no setting stops it |
| Cursor | `.cursor/rules/agent-kit.mdc` | none: an acknowledged gap | root and nested `AGENTS.md` |
| Antigravity | `.agents/rules/agent-kit-*.md` | none: an acknowledged gap | root and nested `AGENTS.md` and `GEMINI.md`, `.agents/AGENTS.md`, the legacy `.agent/rules/`, and your own `.agents/rules/*.md` |

Install ends with a per-tool report naming only the foreign files that exist, and credits a tool with
skipping one only once its lever is confirmed in place. Limits:

- ⚠ The globs are anchored on the checkout's folder name: a project under another name matches nothing
  until reinstalled there, and a tracked `settings.json` flips its set between teammates whose folders differ.
- ⚠ The same globs also exclude a nested folder named like the project, and a project named like one of its
  ancestors or like the home folder also excludes those.
- ⚠ A folder named `.claude`, or one holding a glob character (`*?[]{}!()|"`), gets no set: install warns.
- ⚠ To exclude a nested module or an ancestor on purpose, write `**/<name>/.claude/rules/**/*` instead of
  `**/<name>/.claude/rules/**`. Claude matches the same files, but install will not recognize it as a kit
  set, so it is never auto-replaced.
- ⚠ A user-level Codex `developer_instructions` is overridden by the project's own. VS Code's `chat.*`
  keys are documented for its Local agent, and their effect on Copilot's own agent host is unverified.
- Out of scope: ancestor `CLAUDE.md` files above the repo, subdirectory `CLAUDE.md` and `AGENTS.md` (loaded
  on demand), and the personal `CLAUDE.local.md`.

## Upgrade notes

A reinstall delivers every kit change, but `structure.yml` is yours and install never writes it, so a change
to a declared value needs a second step from you.

- **Node-only installer and sync (`.codex/Makefile` and `.codex/sync-codex-config.py` retired).**
  Installation and regeneration now run on **Node.js ≥ 22** and **Git ≥ 2.20** with no Make or Python.
  Reinstalling removes stale `.codex/Makefile` and `.codex/sync-codex-config.py` files automatically and
  recognizes legacy Make markers in `.codex/config.toml`, `.github/copilot-instructions.md`,
  `.agents/rules/` and `.agents/agents/` without clobbering user content or creating spurious backups.
  To regenerate after editing context docs, run `node .agent-kit/sync/sync.mjs` instead of
  `make -C .codex sync-agents`. If you edited any permission seed, add the grant for
  `node .agent-kit/sync/sync.mjs` (in that seed's format) so agents can re-sync without prompting.
- **`frameworks.frontend: svelte5` → `svelte`.** `framework-svelte5.md` is now `framework-svelte.md`, in
  `.agent-kit/frontend/` and in any stack that shipped one. A clean break with no alias, so change two
  things together: edit `.agent-kit-local/structure.yml` **and** reinstall (or reinstall, then run
  `/structure-extract`, which re-derives the value from the files that shipped). ⚠ Either alone leaves the
  declared value matching no file, so the Svelte rules stop loading without an error.
- **`.synced-from` gains `stack_source:` and `stack_version:`.** A stamp from before them never matches the
  skip guard, so the first reinstall after this change always runs. No action: untouched seeds are still
  proven against the kit's history.
- **`/session-port` needs one new permission grant.** An untouched permission seed gets it on reinstall. A
  seed you edited keeps your copy, so add the kit's line for `node .agent-kit/sessions/sessions.mjs` to
  each one you edited, in that file's own form, or `/session-port` prompts on every run.

- **Antigravity: new `.agents/` files.** The first reinstall adds `.agents/skills.json`, `hooks.json`,
  `agent-kit-permissions.json` and the generated `rules/agent-kit-*.md` and `agents/*.md`. An existing `.agents/` of yours is
  kept: a rule or agent file you wrote under the same name is never overwritten, and your own hook groups and manifest
  entries stay. Antigravity never reads `CLAUDE.md`, so nothing else changes for a project that does not use it.
- **Antigravity: trust.** The App shows its Trust dialog for a workspace `hooks.json`, and
  loads it only once the folder is trusted; the CLI has its own prompt. Workspace agents (`.agents/agents/`) need a
  trusted folder too. Rules and skills load without trust, and an untrusted folder loses the permission hook
  and the agents.
- **Antigravity: version floor.** App 2.39.0 and CLI 1.5.25 or later. Before that, a hook that fails to run
  blocks every command instead of being ignored.
