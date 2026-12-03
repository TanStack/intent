---
'@tanstack/intent': patch
---

`intent validate --fix` and `--set-version` reuse the first run's type-check work instead of repeating it, `intent validate` looks up each package's library entry once, and `intent repair` starts one TypeScript 7 compiler process for all skill files instead of one per file.
