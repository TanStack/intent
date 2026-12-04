---
'@tanstack/intent': patch
---

Add project options for skills. A skill can ship an `options.json` file beside its `SKILL.md` that declares choices, each with a question, the allowed values, and a default. An option can also name the package that implies a choice, a reference file per choice, and a condition on an earlier option. `intent load` appends a `## Project options` section that names each choice in effect and its source: recorded under `intent.options` in `package.json`, detected from the project's dependencies, or the skill's default. It then appends the reference text for the choices in effect only. The new `intent configure <package>#<skill>` command lists every option with its question and choices, and `intent configure <package>#<skill> <option>=<choice>` records a choice. `intent validate` checks the file, and a reference named in `options.json` no longer needs a link from `SKILL.md`. Skills without `options.json` load unchanged.
