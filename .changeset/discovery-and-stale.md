---
'@tanstack/intent': patch
---

`intent list` now warns when a skill's frontmatter is not valid YAML instead of listing it with an empty description, and `intent maintainer add --path` warns when a skill sits outside `skills/`, which npm consumers never discover. In a workspace, `load` from a member folder finds only what that package resolves, matching `list` there, and a workspace root `list` also shows the skills workspace packages ship themselves. `load` reports version conflicts when it sees more than one copy of a package, and workspace patterns such as `packages/lib-*` now match. With `.intent/review-state.json`, `intent maintainer stale` flags skills whose files changed since the recorded review; the unused `skills/sync-state.json` check is removed.
