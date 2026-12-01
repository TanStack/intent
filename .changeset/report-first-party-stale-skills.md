---
'@tanstack/intent': patch
---

Fix `intent stale` hiding a repository's own stale skills when `intent.skills` lists only dependencies, checking the enclosing package for a directory that does not exist, and missing the workflow update reminder for a version 5 workflow. `intent stale` and `intent review` now reject `--package-label` without `--github-review`, `intent stale` rejects `--json` with `--github-review`, `intent review --record` names a file that is not valid JSON, and `intent repair` reports on a directory outside the repository when it writes nothing.
