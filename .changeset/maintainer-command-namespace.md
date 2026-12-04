---
'@tanstack/intent': patch
---

Maintainer commands now live under `intent maintainer`: `intent maintainer meta`, `validate`, `repair`, and `stale` run the commands of the same name, and `intent maintainer review` accepts a directory, `--check`, `--github-review`, and `--package-label`. `intent --help` lists only `list`, `load`, `install`, `hooks`, `exclude`, `setup`, `setup-github-actions`, `edit-package-json`, and `maintainer`. The old top-level names `meta`, `validate`, `repair`, `stale`, and `review` still run, so existing scripts and CI workflows keep working.
