---
'@tanstack/intent': patch
---

`intent list` and `intent load` do less file system work: they skip the symlink check for plain package directories when they walk nested `node_modules` directories, `intent load` no longer re-reads a whole package after a mistyped skill name, and a large file with no frontmatter is no longer read in full. `intent list` for an agent no longer sorts the hidden package names it does not print.
