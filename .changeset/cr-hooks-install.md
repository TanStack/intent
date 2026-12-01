---
'@tanstack/intent': patch
---

Fix the Codex hook command so a directory name with shell syntax no longer runs code or breaks the command, and so it works outside a git repository. The edit gate now lets an edit through when its session state file is read-only. Install keeps a private settings file private while it is written, skips a guidance path that is not a file, accepts comments and trailing commas in `package.json` when it reads the policy, and no longer tells you the same keywords were added on every run when `package.json` has a duplicate key. The yarn command now works on Yarn 2 and later (`yarn exec intent`), including the commands that `list`, `install --map`, the stale and review workflow bodies, and `maintainer setup` print, and the install prompt no longer saves a permission rule for a skill whose name changes when shown.
