/**
 * This oracle owns the promise that an exact exclude removes one named skill,
 * checked on what `listIntentSkills` returns for every package an exclude
 * names. It owns `listIntentSkills`, which reads the excludes, and the
 * exclude matcher in `src/core/excludes.ts`.
 *
 * ```ts
 * listIntentSkills({ cwd }).skills // → x is gone and a/x stays when intent.exclude is ["a#x"]
 * listIntentSkills({ cwd }).skills // → no skill of a when intent.exclude is ["a"] or ["a#*"]
 * ```
 *
 * `pkg#name` removes "One named skill" (docs/concepts/configuration.md): the
 * skill with that name, or, when none has it, the one skill whose short name
 * it is, as load reads a short name (docs/cli/intent-load.md). Shared parts and
 * limits are in `list-load-model-oracle.ts`.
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
  id: 'intent.exact-exclude',
  law: {
    statement:
      'For every package that an exclude names, listIntentSkills shows the permitted skills minus exactly the skills the excludes name: a package entry or #* removes the package, and pkg#name removes the skill with that name, or the one skill whose short name it is.',
    authority:
      'docs/concepts/configuration.md, "Exclusion patterns": `@scope/pkg#search-params` excludes "One named skill". docs/cli/intent-load.md: a short name selects the package-prefixed skill.',
    limits:
      'Exclude patterns with a wildcard inside a skill name are not generated.',
  },
  histories,
  model: (plan) => expectedCatalog(plan),
  reached,
  work: { ratio: 1 },
  driver: plainDriver,
  check: (plan, trace, expected) =>
    checkCatalog(plan, trace, expected, 'exact-exclude'),
  calibrations: [
    {
      name: 'list keeps an excluded skill',
      law: 'exact-exclude',
      history: { constructed: 'one skill excluded' },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== 'list') return entry
          const list = entry.value as { skills: Array<Listed> }
          const kept = {
            use: 'a#core',
            version: '1.0.0',
            packageRoot: 'node_modules/a',
          }
          return { ...entry, value: { skills: [...list.skills, kept] } }
        }),
    },
  ],
  owns: [
    'src/core/intent-core.ts#listIntentSkills',
    'src/core/excludes.ts#isSkillExcluded',
    'src/core/excludes.ts#isPackageExcluded',
    'src/core/excludes.ts#compileExcludePatterns',
  ],
})
