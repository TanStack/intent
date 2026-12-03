---
'@tanstack/intent': patch
---

`intent list` and `intent load` do less file system work: they skip the symlink check for plain package directories when they walk nested `node_modules` directories, and `intent load` no longer re-reads a whole package after a mistyped skill name.
