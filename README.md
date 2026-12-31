# carleto-agent-kit

Give **Claude Code, Codex CLI, Cursor, VS Code Copilot and Antigravity** the same project conventions
and workflow. Install once per project, then switch tools without rewriting your build instructions,
plans or review criteria. You choose the model in your tool.

[First task](#your-first-task) · [Choose a stack](#stacks) · [Compare tools](#one-source-five-harnesses) ·
[Install and update](#install) · [File ownership](#what-each-install-touches) · [Contribute](CONTRIBUTING.md)

## Before you install

Use **Node.js ≥ 22** and **Git ≥ 2.20** — no Make or Python is required to install or sync. On macOS
and Linux, run `./install.sh` (a thin POSIX wrapper) or `node install.mjs` directly. On Windows, run
`node install.mjs` directly (no `.cmd` wrapper; native Windows and Linux hosts have not been verified
on real machines yet).

- **Save existing work.** Even a first install rebuilds the project's `.agent-kit/`, `.user-kit/` and
  both the Claude and Codex skill and agent directories. Generated files such as
  `.github/copilot-instructions.md` can replace existing content. Review [what changes](#what-each-install-touches)
  before proceeding. Avoid `--reset-defaults` unless you intend to replace edited configuration and
  context files and delete `.claude/settings.local.json`.
- **Review command permissions before trusting a project.** The supplied permission rules can allow
  commands such as `npm`, `git commit`, `git tag` and `git restore` without a prompt. Enforcement depends
  on the tool and sandbox. The kit can also change [which project instructions load](#only-the-kits-instructions-load).
- **Keep secrets out of handoffs.** The optional `/session-port` skill carries selected session text
  without redacting secrets. Review what you transfer before sharing it with another tool or model.

## Your first task

Suppose you already have a Git checkout of an HTTP service called `demo`. From its parent directory,
clone the kit beside it. The target directory must exist. Use `generic` for shared practices alone,
or replace it in both commands with a [stack](#stacks) that matches your framework.

```bash
git clone https://github.com/diogocarleto/carleto-agent-kit
cd carleto-agent-kit
./install.sh --list
./install.sh generic ../demo --check
```

Read the preview. If the paths and proposed changes look right, install and inspect the result.

```bash
./install.sh generic ../demo
cd ../demo
git status --short
```

1. Read the install report for skipped steps and trust requirements. Edit
   `.agent-kit-local/context/architecture.md` and `.agent-kit-local/context/build-commands.md`
   with the service layout and the test command you actually use. Run `node .agent-kit/sync/sync.mjs`
   from the service root to refresh generated instructions.
2. Open a new session in the **service**. Use the first two entries in your row below, one at a
   time, in the tool’s chat input. The first creates `.agent-kit-local/structure.yml`. Append the
   request below to the second entry before sending it.

| Tool | Discover structure | Plan | Execute after approval |
|---|---|---|---|
| Claude Code | `/structure-extract` | `/feature-plan` | `/feature-execute service-status` |
| Codex CLI | `$structure-extract` | `$feature-plan` | `$feature-execute service-status` |
| Cursor | `/structure-extract` | `/feature-plan` | `/feature-execute service-status` |
| VS Code Copilot (Local sessions) | `/structure-extract` | `/feature-plan` | `/feature-execute service-status` |
| Antigravity | `/structure-extract` | `/feature-plan` | `/feature-execute service-status` |

> Use the slug `service-status`. Add `GET /status` returning HTTP 200 and `{"status":"ok"}`.
> Include a test that checks the status code and body.

Review the proposed scope and tests. Confirm the draft so the skill writes
`.agent-kit-local/planning/features/service-status.md` and updates the roadmap. When you approve
the plan and it passes the Ready gate, set its status to **Ready** and move its roadmap entry
to **Ready**. Only then use the last column. Execution can edit files, run tests, commit and tag
checkpoints. Inspect the diff and test results, then run the service and check `GET /status`
against the expected response.

If the skill is missing, check the [tool's skill location](#one-source-five-harnesses) and the
install report. In Codex, use `/skills` to check discovery. In VS Code, check which agent is active.

## Glossary

| Term | Means |
|---|---|
| **Harness** | An agent tool the kit installs into: Claude Code, Codex CLI, Cursor (now the Grok Build app), VS Code Copilot, Antigravity. |
| **Stack** | One directory under `stacks/` of convention docs for a tech stack, declared by its `stack.yml`. An install is `common/` plus exactly one stack. |
| **Stacks root** | A directory holding stacks as `<dir>/<stack>/stack.yml`. The kit's `stacks/` is one; `--stacks <dir>` adds yours. |
| **Seed** | A file the kit copies into your project once and you may then edit: permissions, the Claude entrypoint, `context/`. Refreshed only while untouched. |
| **Companion** | An optional doc bundle nested under a stack's layer (`backend/messaging/`), loaded by its own skill beside the layer. |
| **Variant** | One file per value on one axis, `<concern>-<value>.md` (`persistence-postgres.md`); only the declared one is read. |
| **Tier 0** | The always-on context: the process docs and your `context/` pair. See [Load tiers](#load-tiers). |
| **Add-on** | Skills or assets of your own, layered on top of an install by an [installer you write](docs/private-overlay.md). |

## What differs

### One source, five harnesses

The installer combines `common/` with one stack in your project. It copies the conventions once and
ships two sets of skill instructions that refer to them. Each set adapts the workflow to a tool.
The arrows show which installed directories the tools can read.

```mermaid
flowchart LR
  A[".claude/skills/"] --> C["Claude Code"]
  B[".codex/skills/"] --> D["Codex CLI"]
  A --> E["Cursor"]
  B --> E
  A -->|"Local sessions"| F["VS Code Copilot"]
  A -->|"via .agents/skills.json"| G["Antigravity"]
```

Cursor may list a skill twice because it reads both directories. VS Code's Local sessions discover
Claude skills. Other agent hosts can use different locations. Codex needs project trust to load the
generated project configuration.

| Harness | Skills | Always-on instructions | Code reviewers |
|---|---|---|---|
| Claude Code | `.claude/skills/` | `.claude/CLAUDE.md`, which `@import`s the standing docs | `.claude/agents/` |
| Codex CLI | `.codex/skills/` | generated, as `developer_instructions` in `.codex/config.toml` | generated `.codex/agents/code-reviewer.md`, plus `test-runner.md` |
| Cursor | discovers `.claude/skills/` and `.codex/skills/` | generated `.cursor/rules/agent-kit.mdc` | none: Cursor discovers skills, not subagents |
| VS Code Copilot | Local sessions discover `.claude/skills/` | generated `.github/copilot-instructions.md` | reads `.claude/agents/` |
| Antigravity | `.agents/skills.json`, which points at `.claude/skills/` | generated `.agents/rules/agent-kit-*.md`, one per standing doc, each an include of the live doc | generated `.agents/agents/*.md`: the Claude agents under an Antigravity header |

**Local models.** With a model loaded in LM Studio and its local server running, start Codex
in the project with `codex --oss --local-provider lmstudio -m <model-id>`, substituting the model ID.
The local model can lead the workflow. Alternatively, explicitly request a local peer through
`/peer-dispatch` (`$peer-dispatch` in Codex). Choose by capability and context size.
Changing the model behind the same harness requires no new skill directory.

### Your edits to seeds survive reinstalls

The kit seeds permissions, entrypoints and project context. A normal reinstall refreshes untouched
seeds and preserves edits, while still updating [managed settings](docs/installation.md#seeds-refresh-only-while-untouched)
inside certain files. Your plans stay in `.agent-kit-local/planning/`.

### Stacks

A stack is one directory of convention docs for a tech stack. An install is the neutral `common/` plus
exactly one stack, so every project is shaped the same and only the convention *contents* differ.

| Stack | For |
|-------|-----|
| **`generic`** | Any project: the shared layer with **no** framework conventions. Your project grows its own stack from here: to contribute it to the kit, see [Adding a stack](CONTRIBUTING.md#adding-a-stack); to keep it in a repo of your own, see [the extension guide](docs/private-overlay.md). |
| **`jakarta-ee`** | Plain Jakarta EE 11, Java 21: JAX-RS, CDI, Bean Validation, Jakarta Concurrency, MapStruct, Maven. Persistence is a per-database variant (MongoDB, PostgreSQL, SQL Server). Backend conventions only. The runtime (WildFly, Open Liberty, Payara, TomEE) is undecided, and the docs say so inline: grep `RUNTIME GAP`. |
| **`quarkus`** | Quarkus 3.40, Java 21: Quarkus REST, CDI (ArC), Panache repositories, Bean Validation, MapStruct, Maven. Persistence is a per-database variant (MongoDB, PostgreSQL, SQL Server). Backend conventions only. |
| **`spring-boot`** | Spring Boot 4 on Spring Framework 7, Java 21: Spring MVC, Spring Data, Spring Security, Bean Validation, MapStruct, Maven. Persistence is a per-database variant (PostgreSQL, SQL Server, MongoDB). Backend conventions only. |

Skills never name a convention file. They **glob** a directory and read what is in it, which is why a stack
only fills files and adding or renaming a doc needs no change to any skill, agent or script. A stack is
declared by its `stack.yml`; install reads its `description` and `modules:`, and `./install.sh --list`
shows the description.

A backend-only stack ships no `conventions/frontend/`, yet `/frontend` still applies the framework-neutral
frontend standard that every stack gets.

#### Variant families — one stack, several values on one axis

Where consumers of a stack differ on **one** axis (the database, the frontend framework), the stack ships
one file per value, `<concern>-<value>.md`, instead of forking the whole stack: `persistence-postgres.md`,
`persistence-mongodb.md`. You declare the value in `.agent-kit-local/structure.yml` and **the declared value
is the filename suffix**: no mapping table. Skills then read the matching variant and ignore the others.

| Family | Declared by | Lives in | Read by |
|---|---|---|---|
| `persistence-<db>.md` | `frameworks.database` | the stack's `conventions/backend/`, and the engine's neutral standard in `.agent-kit/persistence/` | `/backend` · `/fullstack` · `/scaffold` |
| `framework-<name>.md` | `frameworks.frontend` | the stack's `conventions/frontend/` when it ships one, and the framework's neutral standard in `.agent-kit/frontend/` (react, angular, svelte) | `/frontend` · `/fullstack` · `/ui-design` |

Selection happens when the skill reads: install ships every variant, so declaring or changing a value needs
no reinstall. A neutral standard (`.agent-kit/persistence/`, `.agent-kit/frontend/`) and the stack's own doc are resolved
independently, and **the stack's wins** where they differ. Three traps:

- ⚠ **Undeclared is where every project starts**: install never writes `structure.yml`. The skills then read
  *every* variant of the family and say so, rather than guess a default. Invoke `/structure-extract` in your
  harness to write the file.
- ⚠ **Declared, no matching file**: nothing fails; the skill says no standard ships for that value and
  carries on. A mistyped value looks exactly like this.
- ⚠ **Renaming a value is a clean break, with no alias file.** Each rename is recorded in
  [Upgrade notes](#upgrade-notes).

### A process layer, and reviewers

Beyond conventions, every install carries the working process, as skills and standing docs:

- **Planning.** `/brainstorm` tests an idea; `/feature-plan` writes a plan with slices, phases and a test
  plan to `.agent-kit-local/planning/`; `/feature-execute` walks it phase by phase: dispatch, review, fix,
  test, checkpoint.
- **Dispatch.** Each task is classified as inline or dispatched, then given the cheapest model tier that fits
  (Claude, Codex and Antigravity equivalents), at the effort the plan stamps. `/peer-dispatch` is the opt-in
  way to hand a file-disjoint sub-task to Codex or to a local LM Studio model.
- **Shell hygiene.** A short pre-flight for shell commands, so routine ones match the seeded permission
  allowlist instead of prompting.
- **Terminology.** Keep English technical terms in English when you write another language.
- **Reviewers.** Backend, frontend and fullstack code reviewers, plus a test runner that picks the narrowest
  useful scope. They judge a diff against your stack's conventions, the neutral standards and the declared
  variants.
- **Memory.** `/module-extract` writes on-demand notes on how a module works, stamped against the source
  commit; `/modules` loads them.
- **Session port.** `/session-port` lists this project's recent Claude Code, Codex, Cursor, VS Code Copilot and Antigravity
  sessions, summarizes one, and carries what you pick into the current conversation or into a one-time
  handoff another tool loads with `/session-port load`.
- **UI toolkit.** `/ui-design`, `/ui-extract` and `/ui-detect` shape, audit and polish web and mobile UI,
  and flag the tells of generated design. See [Acknowledgements](#acknowledgements).

The skills, by what they load:

| Skills | Load |
|---|---|
| `/backend` `/frontend` `/fullstack` | the layer's neutral standard, then the stack's conventions for it |
| `/mobile` | the stack's mobile conventions, when it ships them |
| `/messaging` `/dcr` `/migrate` | neutral invariants always, plus the stack's companion docs when it ships them |
| `/scaffold` | the stack's recipes, so it has nothing to generate on a stack without them. None of the four stacks above ships any |
| `/feature-plan` `/feature-execute` `/brainstorm` `/peer-dispatch` | the process docs |
| `/modules` `/module-extract` `/structure-extract` | project memory and the structure manifest |
| `/session-port` | nothing: it runs `.agent-kit/sessions/sessions.mjs` over the tools' own session files |
| `/ui-design` `/ui-extract` `/ui-detect` | the UI toolkit |

## Install

Run these examples from the kit clone. Relative targets resolve from your current directory.
See [before you install](#before-you-install) for prerequisites and [troubleshooting](docs/installation.md#troubleshooting)
for missing tools or stale instructions.

```bash
./install.sh --list
./install.sh spring-boot ../my-service --check  # preview an existing project
./install.sh spring-boot ../my-service          # install or update from this clone
./install.sh spring-boot ~/work/my-service      # an absolute target also works

# Direct Node (macOS, Linux and Windows — no Bash, Make or Python required):
node install.mjs spring-boot ../my-service
```

To update, pull the kit, or check out a [release](CHANGELOG.md) (`git checkout v1.0.0`), and repeat the install
command. `release:` in your project's `.synced-from` is the one you have. To hear about new ones, choose *Watch →
Custom → Releases* on GitHub.
To switch stacks, preview and then run the same command with the new stack name. Review any
preserved project context for references to the old stack. For initial setup, follow the
[first task](#your-first-task).

### Flags

| Flag | When to use it |
|---|---|
| `--check` | Preview actions without writing. |
| `--force` | Rebuild even if versions match. Normal seed protections still apply. |
| `--reset-defaults` | Replace all seeds, including edited settings and context, and delete `.claude/settings.local.json`. [Check for edits first](#checking-what-a-reset-would-cost). |
| `--stacks <dir>` | Add a [stacks directory](docs/private-overlay.md) of your own. Repeatable. Duplicate stack names are refused before writes. |
| `--list` · `--help` | Show available stacks or command usage. |

### When install skips itself

A matching version stamp and a few file checks can skip a reinstall even if you edited a shared
file. Use `--force` to restore it. [Full skip conditions](docs/installation.md#when-install-skips-itself)

### Upgrade notes

An update can require changes to your project manifest or edited permission rules.
Review the [upgrade checklist](docs/installation.md#upgrade-notes) before switching versions.

## How it works

### What a project gets

```
your-project/
  .agent-kit/          kit-owned: process docs, conventions, sync/, UI toolkit, templates, LICENSE, NOTICE
  .agent-kit-local/    yours: context/ (seeded), structure.yml, planning/, module memory, sessions/
  .claude/             skills/ agents/ (kit-owned) · CLAUDE.md settings.json (seeds)
  .codex/              skills/ agents/ (kit-owned) · rules/ config.toml (seeds) · AGENTS.md (generated)
  .cursor/             permissions.json (seed) · rules/agent-kit.mdc (generated)
  .vscode/             settings.json (seed)
  .github/             copilot-instructions.md (generated)
  .agents/             skills.json hooks.json agent-kit-permissions.json (seeds) · rules/agent-kit-*.md agents/*.md (generated)
  .synced-from         which stack, kit release and commit this install came from
```

### The three delivery natures

| Kind | Examples | What to edit |
|---|---|---|
| **Shared** | Process docs, skills and stack conventions | Change them in the kit or your stack. Installs overwrite project copies. |
| **Seed** | Settings, permissions and project context | Edit in your project. Reinstalls refresh untouched seeds and merge selected settings. |
| **Generated** | Codex instructions, Cursor rules, Copilot instructions and Antigravity agents | Edit the source and run `node .agent-kit/sync/sync.mjs` in your project. |

### Seeds refresh only while untouched

The installer compares seeds against their recorded versions in Git. It preserves edited files
while updating certain managed keys. See [seed refresh and exceptions](docs/installation.md#seeds-refresh-only-while-untouched).

### What each install touches

A rebuild replaces shared files and generated instructions, including existing skills in kit-owned
directories. Plans and `.agent-kit-local/structure.yml` survive even a reset. Check the
[path-by-path comparison and Copilot backup](docs/installation.md#what-each-install-touches).

#### What to commit in your project

Share reviewed project context, seeds and `.synced-from` with your team. Check the stamp for local
paths before publishing. Keep session handoffs out of Git.
[Options for shared and generated files](docs/installation.md#what-to-commit-in-your-project)

#### Checking what a reset would cost

Preview with `--check --reset-defaults`. The preview lists actions but does not show lost edits.
[Compare your seeds against their recorded versions](docs/installation.md#checking-what-a-reset-would-cost).

### Only the kit's instructions load

This is the goal where the tool supports it. Codex requires project trust. Cursor and Antigravity
can also load your existing instructions. Read the install report and check the
[tool-specific limits](docs/installation.md#only-the-kits-instructions-load).

### Load tiers

Nothing loads eagerly except a short standing chain, and conventions load only when a skill asks for them:

| Tier | What | When |
|---|---|---|
| 0 | the process docs and your `context/` pair | always, on all five harnesses |
| 1 | convention layers and their companions | on skill invoke, by glob |
| 2 | the UI toolkit | chosen by task, never globbed |
| 3 | module memory, planning templates, model prices | only when something references them |

The full map, per harness, ships in every install as
[`.agent-kit/README.md`](common/.agent-kit/README.md).

## Acknowledgements

The UI toolkit is inspired by [impeccable](https://github.com/pbakaus/impeccable) (pbakaus, Apache-2.0), and
through it by [ehmo/platform-design-skills](https://github.com/ehmo/platform-design-skills) (MIT). It is
inspiration only: no code or text was copied. Details are in [NOTICE](NOTICE).

## License

[MIT](LICENSE). Every install carries `LICENSE` and `NOTICE` in `.agent-kit/`.
