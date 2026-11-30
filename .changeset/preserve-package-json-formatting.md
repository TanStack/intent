---
'@tanstack/intent': patch
---

`intent exclude` and `intent install` now edit `package.json` in place: indentation, comments, and fields they do not change stay as they were, and a `package.json` that is a symbolic link stays a link. `intent exclude list` also shows the excludes inherited from a parent `package.json`. `intent install` checks the guidance file before it saves permissions, rejects `--global` and `--global-only` without `--map`, shows every rule before the save question, and writes the same order on every machine.
