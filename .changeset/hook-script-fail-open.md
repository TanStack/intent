---
'@tanstack/intent': patch
---

The hook script that `intent hooks install` writes no longer blocks every edit when it cannot write its state, delivers a session catalog over 64 KB whole, and says on stderr why a catalog or a check failed. A session stays unlocked when it changes directory, `intent list` is recognized on a later line or after an environment assignment, and `intent listen` or `intent load --help` no longer count as a check. State is kept in one directory per user and deleted after 7 days. Run `intent hooks install` again to rewrite the installed script.
