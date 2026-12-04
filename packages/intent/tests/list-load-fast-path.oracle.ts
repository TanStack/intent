/**
 * This oracle owns the promise that load's fast path never changes an answer,
 * checked on each `loadIntentSkill` call against the same call with the fast
 * path removed. It owns `resolveSkillUseFastPath` in
 * `src/core/load-resolution.ts`.
 *
 * ```ts
 * loadIntentSkill(use, { cwd }) // → the same skill, version, package root, and path, or the same refusal code, as the full scan
 * ```
 *
 * The second copy of the core below has a fast path that never answers, so
 * every load in it takes the full scan. Refusal messages belong to the
 * documented-errors law. Shared parts and limits are in
 * `list-load-model-oracle.ts`.
 */
import { oracleProperty } from '@tanstack/oracles'
import { vi } from 'vitest'
import {
  checkFastPath,
  expectedCatalog,
  histories,
  reached,
  runProject,
} from './list-load-model-oracle.js'

vi.resetModules()
vi.doMock('../src/core/load-resolution.js', () => ({
  resolveSkillUseFastPath: () => null,
}))
const fullScanCore = await import('../src/core/intent-core.js')
vi.doUnmock('../src/core/load-resolution.js')

oracleProperty({
  id: 'intent.fast-path',
  law: {
    statement:
      'For every installed tree, workspace layout, project directory, policy, and use, loadIntentSkill returns the same skill, version, package root, and path, or the same refusal code, whether its fast path answers or the full scan does.',
    authority:
      'Decision by Sarah (GitHub LadyBluenotes), 2026-12-02: the fast path is an optimization and must not change an answer.',
    limits: 'Refusal messages are compared by the documented-errors law.',
  },
  histories,
  model: (plan) => expectedCatalog(plan),
  reached,
  work: { ratio: 1 },
  driver: (plan, observe) =>
    runProject(plan, observe, { fullScanLoad: fullScanCore.loadIntentSkill }),
  check: (_plan, trace) => checkFastPath(trace),
  calibrations: [
    {
      name: 'the full scan answers differently',
      law: 'fast-path',
      history: { constructed: 'every skill permitted' },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'full-scan a#core'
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
  owns: ['src/core/load-resolution.ts#resolveSkillUseFastPath'],
})
