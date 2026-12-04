---
'@tanstack/intent': patch
---

The hook edit gate now records an `intent list` or `intent load` command after it runs, from each agent's post-command hook, instead of when the agent proposes it. A command that never runs or that the user declines no longer unlocks edits, and for the `claude` and `copilot` agents neither does a command that fails. The `codex` agent gives hooks no exit code, so a failed command still counts there. When the session skill catalog cannot be built, edits stay allowed, and the agent is told that no skills were checked; the `claude` agent also shows the user a notice. Run `intent hooks install` again to add the post-command hook.
