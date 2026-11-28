---
'@tanstack/intent': patch
---

Fix output over 64 KB being cut when `intent` writes to a pipe, and keep the failing exit code of `intent edit-package-json`. `intent help` now prints the command list, an unknown command is named on stderr, and `intent list` and `intent meta` print correct counts, aligned descriptions, the refused `<package>#<skill>`, and a runnable `intent meta <name>` hint.
