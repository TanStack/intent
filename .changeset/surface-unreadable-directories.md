---
'@tanstack/intent': patch
---

`intent list` now warns when it cannot read a `node_modules` directory or a skill directory instead of showing nothing, names the skill file in each "skipped" warning, and warns about a `SKILL.md` placed directly in `skills/`; `intent validate`, `intent repair`, and `intent stale` stop with the error for an unreadable skill directory instead of skipping it. A package without an `intent` field gets the same `owner/name` repo from every spelling of a GitHub `repository`, `--global` no longer lists packages from npm's global directory for a bun project or a Yarn without `yarn global`, and commands that write files reject `.GIT` and `NODE_MODULES` path parts.
