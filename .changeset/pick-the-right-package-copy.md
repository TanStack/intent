---
'@tanstack/intent': patch
---

Fix which copy of a package `intent list` and `intent load` use: a local copy now always wins over a global one, a skill listed from a nested copy loads from that copy, and dependencies of global packages are listed as global. Version conflicts and `requires` order are reported when scanning from a workspace package, packages with no name or an unsupported `intent.version` are skipped with a warning, packages reached only through `optionalDependencies` are found, and package manager detection no longer reads lockfiles above the repository.
