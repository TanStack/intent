/**
 * This oracle owns the promise that list and load fail only in documented
 * ways, checked on what `listIntentSkills` and each `loadIntentSkill` call
 * return or throw. It owns both entry points in `src/core/intent-core.ts` and
 * load's policy gate in `src/core/source-policy.ts`.
 *
 * ```ts
 * loadIntentSkill('a', { cwd }) // → throws 'Invalid skill use "a": expected <package>#<skill>.'
 * loadIntentSkill('missing#core', { cwd }) // → throws a documented not-found or not-listed error
 * ```
 *
 * Every error load throws is an IntentCoreError whose message starts with one
 * that docs/cli/intent-load.md, "Common errors", lists for its code. Shared
 * parts and limits are in `list-load-model-oracle.ts`.
 */
import { oracleProperty } from '@tanstack/oracles'
import {
  checkDocumentedErrors,
  expectedCatalog,
  histories,
  plainDriver,
  reached,
} from './list-load-model-oracle.js'

oracleProperty({
  id: 'intent.documented-errors',
  law: {
    statement:
      'For every valid policy, listIntentSkills returns, and loadIntentSkill returns a skill or throws an IntentCoreError whose message is one the docs list for its code.',
    authority: 'docs/cli/intent-load.md, "Common errors".',
    limits:
      'A message may add text after the documented sentence, such as available packages or a suggestion.',
  },
  histories,
  model: (plan) => expectedCatalog(plan),
  reached,
  work: { ratio: 1 },
  driver: plainDriver,
  check: (_plan, trace) => checkDocumentedErrors(trace),
  calibrations: [
    {
      name: 'load fails with an undocumented message',
      law: 'documented-errors',
      history: { constructed: 'every skill permitted' },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'load a'
            ? {
                ...entry,
                value: {
                  error: {
                    name: 'IntentCoreError',
                    code: 'invalid-skill-use',
                    message: 'corrupted',
                  },
                },
              }
            : entry,
        ),
    },
  ],
  owns: [
    'src/core/intent-core.ts#listIntentSkills',
    'src/core/intent-core.ts#loadIntentSkill',
    'src/core/source-policy.ts#checkLoadAllowed',
    'src/core/source-policy.ts#checkResolvedLoadAllowed',
  ],
})
