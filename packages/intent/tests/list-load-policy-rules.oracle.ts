/**
 * This oracle owns the promise that `intent list` shows the skills the
 * `intent.skills` rules permit, checked on what `listIntentSkills` returns
 * for every package that no exclude names. It owns `listIntentSkills` and
 * the source policy in `src/core/source-policy.ts`, so a change that empties
 * or breaks the catalog is judged against the rules.
 *
 * ```ts
 * listIntentSkills({ cwd }).skills // → every skill when intent.skills is absent or ["*"], none when []
 * listIntentSkills({ cwd }).skills // → only a#core when intent.skills is ["a#core"]
 * listIntentSkills({ cwd }).skills // → no workspace package when intent.skills is ["w"]
 * ```
 *
 * A package entry permits all its skills, an exact entry permits one skill, a
 * `workspace:` prefix must match the source kind, `"*"` and an absent key
 * permit all, and `[]` permits none (docs/concepts/configuration.md). Which
 * copy of a package wins is not part of this law, so either copy's skills are
 * accepted. Shared parts and limits are in `list-load-model-oracle.ts`.
 */
import { oracleProperty } from '@tanstack/oracles'
import {
  checkCatalog,
  expectedCatalog,
  histories,
  plainDriver,
  reached,
} from './list-load-model-oracle.js'
import type { Listed } from './list-load-model-oracle.js'

oracleProperty({
  id: 'intent.policy-rules',
  law: {
    statement:
      'For every policy and every installed package that no exclude names, listIntentSkills shows exactly the skills the configuration rules permit.',
    authority:
      'docs/concepts/configuration.md, "Source entries", "Validation rules", and "Special forms"; docs/cli/intent-list.md, "Which skills appear". Decision by Sarah (GitHub LadyBluenotes), 2026-12-03: every workspace package is a source, linked into node_modules or not.',
    limits:
      'Either copy of b may supply its skills when two copies ship skills. Packages that an exclude names belong to the exact-exclude law.',
  },
  histories,
  model: (plan) => expectedCatalog(plan),
  reached,
  work: { ratio: 1 },
  driver: plainDriver,
  check: (plan, trace, expected) =>
    checkCatalog(plan, trace, expected, 'policy-rules'),
  calibrations: [
    {
      name: 'list drops a permitted skill',
      law: 'policy-rules',
      history: { constructed: 'every skill permitted' },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== 'list') return entry
          const list = entry.value as { skills: Array<Listed> }
          const skills = list.skills.filter((skill) => skill.use !== 'a#core')
          return { ...entry, value: { skills } }
        }),
    },
  ],
  owns: [
    'src/core/intent-core.ts#listIntentSkills',
    'src/core/source-policy.ts#applySourcePolicy',
    'src/core/source-policy.ts#compileSkillSourcePolicy',
  ],
})
