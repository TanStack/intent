---
'@tanstack/intent': patch
---

`intent load` now rewrites links around quoted and list-item code fences, escaped brackets and backticks, and multi-line reference definitions correctly. `intent validate` finds links and examples in the same places, and keeps its type-check cache separate per compiler and workspace.
