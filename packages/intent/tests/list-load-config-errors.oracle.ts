/**
 * This oracle owns the promise that a broken `intent.exclude` stops list and
 * load with an error that names the manifest, checked on what
 * `listIntentSkills` and each `loadIntentSkill` call throw. It owns
 * `getEffectiveExcludePatterns` in `src/core/excludes.ts`.
 *
 * ```ts
 * listIntentSkills({ cwd }) // → throws, naming <root>/package.json, when intent.exclude is "a" or ["a b"]
 * loadIntentSkill('a#core', { cwd }) // → throws, naming <root>/package.json
 * ```
 *
 * docs/concepts/trust-model.md, "Invalid policy files", says Intent stops
 * listing and loading on a bad policy file and "The error names the file";
 * docs/cli/intent-exclude.md refuses invalid `intent.exclude` structures. A
 * broken exclude must never read as no exclusions. A malformed use is refused
 * before the policy is read, so its own error stands. Shared parts are in
 * `list-load-model-oracle.ts`.
 */
import { oracleProperty } from '@tanstack/oracles'
import {
  brokenHistories,
  checkConfigErrors,
  reachedBroken,
  runBrokenProject,
} from './list-load-model-oracle.js'

oracleProperty({
  id: 'intent.config-errors',
  law: {
    statement:
      'For every project whose intent.exclude is not an array of valid patterns, listIntentSkills and loadIntentSkill throw an error that names the manifest file.',
    authority:
      'docs/concepts/trust-model.md, "Invalid policy files"; docs/cli/intent-exclude.md, "Behavior". Decision by Sarah (GitHub LadyBluenotes), 2026-12-03: approved this law.',
    limits:
      'Only the root manifest is broken. Unreadable files and invalid JSON are not generated.',
  },
  histories: brokenHistories,
  model: (plan) => plan.broken,
  reached: reachedBroken,
  work: { ratio: 1 },
  driver: runBrokenProject,
  check: (_plan, trace) => checkConfigErrors(trace),
  calibrations: [
    {
      name: 'list reads a broken exclude as none',
      law: 'config-errors',
      history: { constructed: 'a string' },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'list'
            ? {
                ...entry,
                value: {
                  skills: [],
                  packages: [],
                  notices: [],
                  hiddenNames: [],
                },
              }
            : entry,
        ),
    },
  ],
  owns: ['src/core/excludes.ts#getEffectiveExcludePatterns'],
})
