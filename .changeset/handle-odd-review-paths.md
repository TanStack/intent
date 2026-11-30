---
'@tanstack/intent': patch
---

Fix `intent review` and `intent maintainer review` edge cases. `--base` and `--set-version` keep numeric-looking values such as `0123456` as typed, a tracked `AGENTS.md` link to `CLAUDE.md` no longer stops review, and a skill with thousands of source files no longer overflows the Git command line. Interactive review shows paths that contain `:`, prints a size for binary files, and asks for the reason and the evidence with separate messages. Review reports invalid skill frontmatter by its error, names the bad record in invalid review state, says when Git is missing or the repository has no commits, and matches a source such as `src/routes/[id].ts` as that file only.
