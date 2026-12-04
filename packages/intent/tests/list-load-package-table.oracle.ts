/**
 * This oracle owns the promise that the package table `intent list` prints
 * matches the skills it shows, checked on the `packages` and `skills` that
 * `listIntentSkills` returns. It owns `listIntentSkills` in
 * `src/core/intent-core.ts`.
 *
 * ```ts
 * listIntentSkills({ cwd }).packages // → one row per package, with the version, root, and count of the skills list shows
 * ```
 *
 * docs/cli/intent-list.md, "Default output", lists a summary with package and
 * skill counts and a package table with `PACKAGE`, `SOURCE`, `VERSION`, and
 * `SKILLS` columns. A row for a package whose skills are all excluded counts
 * none. Shared parts and limits are in `list-load-model-oracle.ts`.
 */
import { oracleProperty } from '@tanstack/oracles'
import {
  checkPackageTable,
  expectedCatalog,
  histories,
  plainDriver,
  reached,
} from './list-load-model-oracle.js'
import type { PackageRow } from './list-load-model-oracle.js'

oracleProperty({
  id: 'intent.package-table',
  law: {
    statement:
      'For every installed tree and policy, listIntentSkills returns one package row for each package whose skills it shows, with the same version and package root as those skills and a skill count equal to their number, and any other row counts no skills.',
    authority:
      'docs/cli/intent-list.md, "Default output". Decision by Sarah (GitHub LadyBluenotes), 2026-12-03: approved this law.',
    limits: 'The SOURCE column is not judged.',
  },
  histories,
  model: (plan) => expectedCatalog(plan),
  reached,
  work: { ratio: 1 },
  driver: plainDriver,
  check: (_plan, trace) => checkPackageTable(trace),
  calibrations: [
    {
      name: 'the table miscounts a package',
      law: 'package-table',
      history: { constructed: 'every skill permitted' },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== 'list') return entry
          const list = entry.value as { packages: Array<PackageRow> }
          const packages = list.packages.map((row) =>
            row.name === 'a' ? { ...row, skillCount: 99 } : row,
          )
          return { ...entry, value: { ...list, packages } }
        }),
    },
  ],
  owns: ['src/core/intent-core.ts#listIntentSkills'],
})
