/**
 * This oracle owns the promise that `intent list` and `intent load` agree,
 * checked on what `listIntentSkills` returns and on each `loadIntentSkill`
 * call. It owns both entry points in `src/core/intent-core.ts`.
 *
 * ```ts
 * loadIntentSkill('a#core', { cwd }) // → loads when list shows a#core, with the same version and package root
 * loadIntentSkill('a#core', { cwd }) // → refuses when list does not show a#core
 * ```
 *
 * For every installed tree, workspace layout, project directory, and policy,
 * `load(use)` returns a skill exactly when the catalog shows that skill. A
 * permitted skill can "Appear in `list`" and "Resolve through `load`"
 * (docs/concepts/configuration.md). The check reads list's catalog and each
 * load's answer from the same project. Shared parts and limits are in
 * `list-load-model-oracle.ts`.
 */
import { oracleProperty } from '@tanstack/oracles'
import {
  checkAgreement,
  expectedCatalog,
  histories,
  plainDriver,
  reached,
} from './list-load-model-oracle.js'

oracleProperty({
  id: 'intent.list-load-agree',
  law: {
    statement:
      'For every installed tree, workspace layout, project directory, and policy, loadIntentSkill(use) returns a skill exactly when listIntentSkills shows that skill, with the same version and package root.',
    authority:
      'docs/concepts/configuration.md, intent.skills: a permitted skill can "Appear in `list`" and "Resolve through `load`". Decision by Sarah (GitHub LadyBluenotes), 2026-12-02: list and load must agree.',
    limits:
      'Short-name loads are checked only for the skill they return. Global scans and Yarn PnP are not generated.',
  },
  histories,
  model: (plan) => expectedCatalog(plan),
  reached,
  work: { ratio: 1 },
  driver: plainDriver,
  check: (_plan, trace) => checkAgreement(trace),
  calibrations: [
    {
      name: 'load refuses a listed skill',
      law: 'list-load-agree',
      history: { constructed: 'every skill permitted' },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'load a#core'
            ? {
                ...entry,
                value: {
                  error: {
                    name: 'IntentCoreError',
                    code: 'skill-not-found',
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
  ],
})
