---
'@tanstack/intent': patch
---

Add project options for skills. A skill can ship an `options.json` file beside its `SKILL.md` that declares choices, each with a question, the allowed values, a default, and an optional reference file per choice. A project records its answers under `intent.options` in `package.json`, by hand or with the new `intent configure <package>#<skill> <option>=<choice>` command. `intent load` appends a `## Project options` section with the recorded choices and the defaults for the rest, followed by the reference text for the choices in effect only. `intent validate` checks the file, and a reference named in `options.json` no longer needs a link from `SKILL.md`. Skills without `options.json` load unchanged.
