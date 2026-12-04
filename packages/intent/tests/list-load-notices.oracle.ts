/**
 * This oracle owns the promise that `intent list` prints the policy notices
 * the docs list, checked on the `notices` and `hiddenSources` that
 * `listIntentSkills` returns for a human session. It owns
 * `applySourcePolicy` in `src/core/source-policy.ts`.
 *
 * ```ts
 * listIntentSkills({ cwd }).notices // → one notice when intent.skills is absent, null, [], or ["*"]
 * listIntentSkills({ cwd }).notices // → one notice naming every hidden package, and one per entry not discovered
 * ```
 *
 * docs/concepts/configuration.md, "Special forms" and "Discovery notices":
 * absent gives a deprecation notice, `[]` an info notice, `"*"` an
 * acknowledged-risk notice. Under an explicit allowlist, the omitted packages
 * are named in one notice, an excluded package gets no unlisted notice, and a
 * configured package or exact skill that was not discovered gets a notice.
 * The check counts notices and looks for each name; it does not judge wording.
 * Shared parts and limits are in `list-load-model-oracle.ts`.
 */
import { oracleProperty } from '@tanstack/oracles'
import {
  checkNotices,
  expectedCatalog,
  histories,
  plainDriver,
  reached,
} from './list-load-model-oracle.js'

oracleProperty({
  id: 'intent.list-notices',
  law: {
    statement:
      'For every installed tree and policy, listIntentSkills returns one notice for an absent, null, empty, or "*" allowlist; under an explicit allowlist, one notice naming every hidden package that no exclude removes, and one notice for each entry that names no discovered package or skill.',
    authority:
      'docs/concepts/configuration.md, "Special forms" and "Discovery notices"; docs/cli/intent-list.md, "Which skills appear" and "Hidden sources". Decision by Sarah (GitHub LadyBluenotes), 2026-12-03: approved this law.',
    limits:
      'Only the human audience is generated. Notice wording is not judged, only the count and the names each notice carries.',
  },
  histories,
  model: (plan) => expectedCatalog(plan),
  reached,
  work: { ratio: 1 },
  driver: plainDriver,
  check: (plan, trace, expected) => checkNotices(plan, trace, expected),
  calibrations: [
    {
      name: 'list prints no notices',
      law: 'list-notices',
      history: { constructed: 'every skill permitted' },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== 'list') return entry
          const list = entry.value as Record<string, unknown>
          return { ...entry, value: { ...list, notices: [] } }
        }),
    },
  ],
  owns: ['src/core/source-policy.ts#applySourcePolicy'],
})
