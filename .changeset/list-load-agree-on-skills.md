---
'@tanstack/intent': patch
---

`intent list` now shows workspace packages that are not linked into `node_modules`, which `intent load` already loaded. An exact exclude such as `pkg#x` removes only the skill named `x`, not also `pkg/x`. When an exact `intent.skills` entry leaves out a skill of the same package, loading that skill refuses with "skill not found" on every load path.
