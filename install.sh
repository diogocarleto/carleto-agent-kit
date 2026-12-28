#!/usr/bin/env bash
#
# install.sh — thin POSIX wrapper over install.mjs (direct `node install.mjs` works on macOS, Linux and Windows).
#
# Preserves caller cwd, exact argv, and exit status. All install, seed, merge and sync logic lives in
# install.mjs + common/.agent-kit/sync/ with zero Make or Python required.
#
set -euo pipefail

SRC="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "install.sh: Node.js >= 22.0.0 is required (node not found on PATH) — nothing was touched" >&2
  echo "  Install Node.js via your package manager (e.g. brew install node) or https://nodejs.org/" >&2
  exit 2
fi

exec node "$SRC/install.mjs" "$@"
