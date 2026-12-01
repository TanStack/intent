---
'@tanstack/intent': patch
---

Fix `intent maintainer` record keeping. Two packages that register the same skill name now each get their own `domain_map.yaml` entry, `add` writes skills as a block list, `sync` no longer adds redundant or empty `files` entries, and a failed write leaves no half-written skill. `setup --distribution repo` refuses a skill that `sync` would refuse, one defective skill no longer hides the rest of `status` and `check`, and the errors for a held lock, a retired name, a repeated flag, and a missing `skill_spec.md` say what to do.
