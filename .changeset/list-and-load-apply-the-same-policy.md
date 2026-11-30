---
'@tanstack/intent': patch
---

`intent list` and `intent load` now apply `intent.skills` and `intent.exclude` the same way: an exact entry is matched against the skill name that `list` shows, also when a skill is loaded by its short alias, and both commands work from a subdirectory of the project. A malformed `intent.exclude`, an invalid exclude pattern such as `pkg#`, and a package name that holds a path are now refused.
