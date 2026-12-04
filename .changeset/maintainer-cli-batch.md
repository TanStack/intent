---
'@tanstack/intent': patch
---

`intent maintainer stale --check` exits 1 when any skill needs review. `intent maintainer validate --patch` prints the reviewable repair patch that `repair --patch` printed, so `repair` and `setup-github-actions` leave the help output; both still run. Generated hints, maintainer guidance, and GitHub review bodies now print `intent maintainer meta generate-skill` and `intent maintainer review --json`.
