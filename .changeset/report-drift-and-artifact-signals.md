---
'@tanstack/intent': patch
---

`intent stale` now labels prerelease version drift correctly, reads a SKILL.md saved with a byte-order mark, and no longer reports "All skills up-to-date" when the current version is unknown or a `library_version` is not a quoted string. It also reads artifacts from `skills/_artifacts`, checks skills that a skill tree declares outside `skills/`, reports a broken `sync-state.json`, and shows artifact warnings once with relative paths. Review pull request text shows file paths in code spans as written and uses the repository's package manager in the agent commands.
