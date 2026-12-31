# Changelog

What changed for a project that uses the kit, newest first. A **major** version needs a step from you, listed in the
[upgrade notes](docs/installation.md#upgrade-notes); a **minor** adds something; a **patch** fixes or refreshes.

## 1.0.0 — 2026-12-31

The first numbered release. If you installed the kit before it, read the
[upgrade notes](docs/installation.md#upgrade-notes) once.

- **Install and sync run on Node.js ≥ 22 and Git ≥ 2.20 alone**, on macOS, Linux and Windows (Linux and Windows not
  yet verified on real machines). Make and Python are no longer needed.
- **Five tools from one source:** Claude Code, Codex CLI, Cursor, VS Code Copilot and Antigravity.
- **Four stacks:** `generic`, `jakarta-ee`, `quarkus` and `spring-boot`.
- **Model prices** re-verified on 2026-12-30, with the older models that session logs still name.
- **`/peer-dispatch` passes `--effort` to Codex**, which deprecated `-c model_reasoning_effort`.
- **`.synced-from` gains `release:`**, the kit release a project was installed from.
