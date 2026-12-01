---
'@tanstack/intent': patch
---

Fix `intent validate` rejecting a `SKILL.md` of exactly 500 lines, skipping link checks when no library name is known, passing a `name` or `description` that is not a string, and reporting a Markdown rule at the top of a reference file as frontmatter. Packaging warnings now name their `package.json` and accept `./skills` and `skills/**/*` in `files`, type checks no longer depend on the current directory or on Git being available, and `--github-summary` says when validation was skipped. `intent repair --write`, `validate --fix`, and `validate --set-version` keep YAML comments and long lines as written.
