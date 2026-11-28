---
'@tanstack/intent': patch
---

`intent install --map` no longer fails after writing when a skill description names a path, keeps package text inside the managed block, and skips a skill it cannot map with a warning instead of failing. `intent edit-package-json` keeps the formatting of `package.json`, writes only when it adds an entry, and no longer creates a `files` allowlist on a package that had none.
