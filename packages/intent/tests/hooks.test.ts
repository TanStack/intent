import { describe, expect, it } from 'vitest'
import {
  EDIT_TOOLS_BY_AGENT,
  GATE_DENY_REASON,
  parseIntentInvocation,
} from '../src/hooks/policy.js'

describe('intent hook policy', () => {
  it('parses intent load and list invocations across runners', () => {
    expect(
      parseIntentInvocation(
        'npx @tanstack/intent@latest load @tanstack/router#routing',
      ),
    ).toEqual({ action: 'load', skillUse: '@tanstack/router#routing' })
    expect(parseIntentInvocation('intent list')).toEqual({ action: 'list' })
    expect(
      parseIntentInvocation('cd packages/app && intent load @tanstack/x#y'),
    ).toEqual({ action: 'load', skillUse: '@tanstack/x#y' })
    expect(
      parseIntentInvocation('npm test || intent load @tanstack/x#y'),
    ).toEqual({ action: 'load', skillUse: '@tanstack/x#y' })
  })

  it('parses the project bin shim the session catalog suggests', () => {
    expect(
      parseIntentInvocation('node_modules/.bin/intent load @tanstack/x#y'),
    ).toEqual({ action: 'load', skillUse: '@tanstack/x#y' })
    expect(parseIntentInvocation('./node_modules/.bin/intent list')).toEqual({
      action: 'list',
    })
    expect(
      parseIntentInvocation(
        'cd packages/app && ../../node_modules/.bin/intent load @tanstack/x#y',
      ),
    ).toEqual({ action: 'load', skillUse: '@tanstack/x#y' })
    expect(
      parseIntentInvocation('node_modules\\.bin\\intent load @tanstack/x#y'),
    ).toEqual({ action: 'load', skillUse: '@tanstack/x#y' })
    expect(
      parseIntentInvocation('my-intent load @tanstack/x#y'),
    ).toBeUndefined()
  })

  it('ignores non-intent commands and incomplete load commands', () => {
    expect(parseIntentInvocation('npm run build')).toBeUndefined()
    expect(
      parseIntentInvocation('echo intent load @tanstack/router#routing'),
    ).toBeUndefined()
    expect(
      parseIntentInvocation('# intent load @tanstack/router#routing'),
    ).toBeUndefined()
    expect(parseIntentInvocation('intent load')).toBeUndefined()
    expect(parseIntentInvocation(undefined)).toBeUndefined()
  })

  it('parses a command on a later line or after an environment assignment', () => {
    expect(
      parseIntentInvocation('cd packages/a\npnpm exec intent list'),
    ).toEqual({ action: 'list' })
    expect(
      parseIntentInvocation('INTENT_AUDIENCE=agent pnpm exec intent list'),
    ).toEqual({ action: 'list' })
    expect(parseIntentInvocation('A=1 B=2 intent load @tanstack/x#y')).toEqual({
      action: 'load',
      skillUse: '@tanstack/x#y',
    })
  })

  it('takes list and load only as whole words', () => {
    expect(parseIntentInvocation('pnpm exec intent listen')).toBeUndefined()
    expect(parseIntentInvocation('intent list-all')).toBeUndefined()
    expect(parseIntentInvocation('intent loader @tanstack/x#y')).toBeUndefined()
    expect(
      parseIntentInvocation('(cd packages/a && pnpm exec intent list)'),
    ).toEqual({ action: 'list' })
  })

  it('never takes an option for the skill of a load', () => {
    expect(parseIntentInvocation('intent load --help')).toBeUndefined()
    expect(parseIntentInvocation('intent load --json @tanstack/x#y')).toEqual({
      action: 'load',
      skillUse: '@tanstack/x#y',
    })
  })

  it('parses the Yarn runner that passes every argument to intent', () => {
    expect(
      parseIntentInvocation('yarn --silent exec -- intent list --json'),
    ).toEqual({ action: 'list' })
    expect(
      parseIntentInvocation('yarn --silent exec -- intent load @tanstack/x#y'),
    ).toEqual({ action: 'load', skillUse: '@tanstack/x#y' })
    expect(parseIntentInvocation('yarn exec intent list')).toEqual({
      action: 'list',
    })
  })

  it('lists the edit tools gated per agent', () => {
    expect(EDIT_TOOLS_BY_AGENT.copilot.has('Write')).toBe(true)
    expect(EDIT_TOOLS_BY_AGENT.claude.has('Edit')).toBe(true)
    expect(EDIT_TOOLS_BY_AGENT.codex.has('apply_patch')).toBe(true)
  })

  it('keeps the deny reason free of parseable intent commands', () => {
    expect(parseIntentInvocation(GATE_DENY_REASON)).toBeUndefined()
    expect(/intent\s+(list|load)/i.test(GATE_DENY_REASON)).toBe(false)
  })
})
