---
'@tanstack/intent': patch
---

Maintainer status and check now report every authoring problem when a selected distribution skill is not ready, instead of only that one. Remove keeps a prerequisite whose dependent SKILL.md cannot be parsed, repeated flags on `maintainer review` are named, adding a second package for a shared slug updates a legacy domain map row, and the maintainer lock survives a release during the owner read. Stale checks no longer treat a directory named SKILL.md as a skill or fail on an unreadable artifacts directory, interactive review handles items with thousands of changed files, and review pull request bodies use the detected package manager.
