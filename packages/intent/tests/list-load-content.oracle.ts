/**
 * This oracle owns the promise that `intent load` returns the text of the
 * SKILL.md it found, checked on the `content` of each `loadIntentSkill`
 * result. It owns `loadIntentSkill` in `src/core/intent-core.ts`.
 *
 * ```ts
 * loadIntentSkill('a#core', { cwd }).content // → the text of node_modules/a/skills/core/SKILL.md
 * ```
 *
 * docs/cli/intent-load.md says load "Prints raw `SKILL.md` content by
 * default". When two copies of a package ship the skill, either copy's file is
 * an allowed answer; the agreement law decides which copy. Limits: the skill
 * files have no links, so link rewriting is not judged here. Shared parts are
 * in `list-load-model-oracle.ts`.
 */
import { oracleProperty } from '@tanstack/oracles'
import {
  checkContent,
  expectedCatalog,
  histories,
  plainDriver,
  reached,
} from './list-load-model-oracle.js'

oracleProperty({
  id: 'intent.load-content',
  law: {
    statement:
      'For every installed tree, policy, and use that loads, loadIntentSkill returns the text of the SKILL.md file of the skill it names, from a copy of the package that ships that skill.',
    authority:
      'docs/cli/intent-load.md, "Output": "Prints raw `SKILL.md` content by default". Decision by Sarah (GitHub LadyBluenotes), 2026-12-03: approved this law.',
    limits:
      'Skill files with links are not generated, so link rewriting is not judged.',
  },
  histories,
  model: (plan) => expectedCatalog(plan),
  reached,
  work: { ratio: 1 },
  driver: plainDriver,
  check: (plan, trace) => checkContent(plan, trace),
  calibrations: [
    {
      name: 'load returns other text',
      law: 'load-content',
      history: { constructed: 'every skill permitted' },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== 'load a#core') return entry
          const outcome = entry.value as { loaded: Record<string, unknown> }
          const loaded = { ...outcome.loaded, content: 'corrupted' }
          return { ...entry, value: { loaded } }
        }),
    },
  ],
  owns: ['src/core/intent-core.ts#loadIntentSkill'],
})
