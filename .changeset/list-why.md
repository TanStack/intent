---
'@tanstack/intent': minor
---

Add `intent list --why` to explain why each skill is available or blocked. Each listed skill names the `intent.skills` entry, pattern, or policy form that permits it, and a `Skill policy:` section names the `package.json` whose `intent.skills` applies, counts blocked skills by reason, and lists entries that were not discovered. With `--show-hidden` outside an agent session, it also names each blocked skill and the exclusion, missing entry, or source-kind mismatch that blocks it. Agent sessions receive counts only. `intent list --json --why` adds the same data as an `explanation` field with stable decision categories, and `listIntentSkills` returns it with `explain: true`. Output without `--why` does not change.
