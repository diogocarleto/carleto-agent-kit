// Antigravity's PreToolUse hook for run_command: the kit's one permission policy as Antigravity expresses it,
// the way Codex's rules and Claude's settings.json express it. Grants come from .agents/agent-kit-permissions.json.
// It auto-approves a command only when every segment starts, word for word, with a granted prefix.
// Conservative on purpose: any shell construct whose meaning a prefix match cannot see (substitution,
// expansion, redirection, a newline, a background &) gets the normal prompt. Never denies.
// Output is always one JSON object with an explicit "decision": older Antigravity denies on output without one.
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const out = (decision) => process.stdout.write(JSON.stringify({ decision }) + "\n");

try {
  const call = JSON.parse(fs.readFileSync(0, "utf8")).toolCall ?? {};
  let ok = false;
  if (call.name === "run_command") {
    const cmd = call.args?.CommandLine;
    const file = fileURLToPath(new URL("../../.agents/agent-kit-permissions.json", import.meta.url));
    const grants = JSON.parse(fs.readFileSync(file, "utf8")).permissions.allow
      .map((g) => /^command\((.*)\)$/.exec(g)?.[1])
      .filter(Boolean)
      .map((g) => g.trim().split(/\s+/));
    const opaque = typeof cmd !== "string" || /[\n$`(){}<>]/.test(cmd) || /(^|[^&])&($|[^&])/.test(cmd);
    ok = !opaque && cmd.split(/&&|\|\||;|\|/).every((seg) => {
      const w = seg.trim().split(/\s+/);
      return seg.trim() !== "" && grants.some((g) => g.length <= w.length && g.every((x, i) => x === w[i]));
    });
  }
  out(ok ? "auto_approve" : "allow");
} catch {
  out("allow");
}
