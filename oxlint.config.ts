import { tanstackConfig } from '@tanstack/oxlint-config'
import { defineConfig } from 'oxlint'

export default defineConfig({
  extends: [tanstackConfig],
  jsPlugins: ['./scripts/oxlint-plugin.ts'],
  env: tanstackConfig.env,
  ignorePatterns: [
    'evals/intent-discovery/fixtures/**/*.tsx',
    ...tanstackConfig.ignorePatterns,
  ],
  rules: {
    'no-case-declarations': 'off',
    'no-shadow': 'off',
  },
  overrides: [
    {
      files: ['packages/intent/src/**/*.ts'],
      excludeFiles: [
        'packages/intent/src/index.ts',
        'packages/intent/src/core/source-policy.ts',
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                group: ['**/scanner.js', './scanner.js', '../scanner.js'],
                importNames: ['scanForIntents'],
                message:
                  'Import scanForPolicedIntents from core/source-policy.js; the raw scanForIntents must not be used by internal consumers.',
              },
            ],
          },
        ],
      },
    },
    {
      files: [
        'packages/intent/src/discovery/scanner.ts',
        'packages/intent/src/lockfile.ts',
        'packages/intent/src/manifest.ts',
        'packages/intent/src/mcp/**/*.ts',
      ],
      rules: {
        'intent/no-restricted-syntax': [
          'error',
          {
            selector: "ImportExpression[source.type!='Literal']",
            message:
              'Static-discovery invariant: no dynamic import() of a computed path in discovery code.',
          },
          {
            selector:
              "CallExpression[callee.name=/[rR]equire/][callee.name!='createRequire'][arguments.0.type!='Literal']",
            message:
              'Static-discovery invariant: no require() of a computed path in discovery code.',
          },
          {
            selector:
              "CallExpression[callee.property.name='resolve'][callee.object.callee.name='createRequire']",
            message:
              'Static-discovery invariant: createRequire().resolve is limited to package.json targets (disable inline for that case).',
          },
        ],
      },
    },
  ],
})
