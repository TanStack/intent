import { builtinRules } from 'eslint/use-at-your-own-risk'
import type { ESLint } from 'eslint'

// Oxlint has no native `no-restricted-syntax`, so ESLint's core rule runs as a JS plugin.
const noRestrictedSyntax = builtinRules.get('no-restricted-syntax')

if (!noRestrictedSyntax) {
  throw new Error('ESLint core rule `no-restricted-syntax` was not found')
}

const plugin: ESLint.Plugin = {
  meta: { name: 'intent' },
  rules: {
    'no-restricted-syntax': noRestrictedSyntax,
  },
}

export default plugin
