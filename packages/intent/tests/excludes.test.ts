import { describe, expect, it } from 'vitest'
import {
  compileExcludePatterns,
  isPackageExcluded,
  isSkillExcluded,
} from '../src/core/excludes.js'

describe('exclude matching — package level (backward compatible)', () => {
  it('excludes a whole package by exact name', () => {
    const matchers = compileExcludePatterns(['@scope/pkg'])
    expect(isPackageExcluded('@scope/pkg', matchers)).toBe(true)
    expect(isPackageExcluded('@scope/other', matchers)).toBe(false)
  })

  it('excludes a whole package via a package-segment glob', () => {
    const matchers = compileExcludePatterns(['@scope/*'])
    expect(isPackageExcluded('@scope/pkg', matchers)).toBe(true)
    expect(isPackageExcluded('@other/pkg', matchers)).toBe(false)
  })

  it('treats a whole-package exclusion as excluding all of its skills', () => {
    const matchers = compileExcludePatterns(['@scope/pkg'])
    expect(
      isSkillExcluded('@scope/pkg', 'anything', matchers, ['anything']),
    ).toBe(true)
  })

  it('rejects an overly long pattern', () => {
    expect(() => compileExcludePatterns(['@scope/'.padEnd(201, 'x')])).toThrow(
      'Intent exclude pattern is too long',
    )
  })
})

describe('exclude matching — wildcard semantics', () => {
  it('matches a line terminator with a wildcard', () => {
    const matchers = compileExcludePatterns(['a*'])
    expect(isPackageExcluded('a\nb', matchers)).toBe(true)
    expect(isPackageExcluded('a\u2028b', matchers)).toBe(true)
  })

  it('rejects a long name that satisfies every part of a many-star pattern except the last', () => {
    const matchers = compileExcludePatterns(['*a*a*a*a*a*a*b'])
    expect(isPackageExcluded('a'.repeat(100), matchers)).toBe(false)
  })

  it('matches the parts of a many-star pattern in order without overlap', () => {
    const matchers = compileExcludePatterns(['ab*bc*cd'])
    expect(isPackageExcluded('ab-bc-cd', matchers)).toBe(true)
    expect(isPackageExcluded('abbccd', matchers)).toBe(true)
    expect(isPackageExcluded('abcd', matchers)).toBe(false)
    expect(isPackageExcluded('ab-cd-bc', matchers)).toBe(false)
  })
})

describe('exclude matching — skill level', () => {
  it('excludes a single named skill without removing the package', () => {
    const matchers = compileExcludePatterns(['@scope/pkg#search-params'])
    const skills = ['search-params', 'routing']
    expect(isPackageExcluded('@scope/pkg', matchers)).toBe(false)
    expect(
      isSkillExcluded('@scope/pkg', 'search-params', matchers, skills),
    ).toBe(true)
    expect(isSkillExcluded('@scope/pkg', 'routing', matchers, skills)).toBe(
      false,
    )
  })

  it('excludes skills matching a skill-segment glob', () => {
    const matchers = compileExcludePatterns(['@scope/pkg#experimental-*'])
    const skills = ['experimental-router', 'stable-router']
    expect(
      isSkillExcluded('@scope/pkg', 'experimental-router', matchers, skills),
    ).toBe(true)
    expect(
      isSkillExcluded('@scope/pkg', 'stable-router', matchers, skills),
    ).toBe(false)
    expect(isPackageExcluded('@scope/pkg', matchers)).toBe(false)
  })

  it('does not match a skill-level pattern against a different package', () => {
    const matchers = compileExcludePatterns(['@scope/pkg#search-params'])
    expect(
      isSkillExcluded('@scope/other', 'search-params', matchers, [
        'search-params',
      ]),
    ).toBe(false)
  })

  it('excludes a prefixed skill named by its canonical name, and not a skill with its short name', () => {
    const matchers = compileExcludePatterns(['@tanstack/router#router/guards'])
    const skills = ['guards', 'router/guards']
    expect(
      isSkillExcluded('@tanstack/router', 'router/guards', matchers, skills),
    ).toBe(true)
    expect(
      isSkillExcluded('@tanstack/router', 'guards', matchers, skills),
    ).toBe(false)
  })

  it('excludes a prefixed skill named by its short alias when no skill has that name', () => {
    const matchers = compileExcludePatterns(['@tanstack/router#guards'])
    expect(
      isSkillExcluded('@tanstack/router', 'router/guards', matchers, [
        'router/guards',
      ]),
    ).toBe(true)
  })

  it('excludes only the skill with the exact name when another skill has it as a short alias', () => {
    const matchers = compileExcludePatterns(['@tanstack/router#guards'])
    const skills = ['guards', 'router/guards']
    expect(
      isSkillExcluded('@tanstack/router', 'guards', matchers, skills),
    ).toBe(true)
    expect(
      isSkillExcluded('@tanstack/router', 'router/guards', matchers, skills),
    ).toBe(false)
  })
})

describe('exclude matching — #* whole-package shortcut', () => {
  it('treats pkg#* as a whole-package exclusion', () => {
    const matchers = compileExcludePatterns(['@scope/pkg#*'])
    expect(isPackageExcluded('@scope/pkg', matchers)).toBe(true)
    expect(
      isSkillExcluded('@scope/pkg', 'anything', matchers, ['anything']),
    ).toBe(true)
  })

  it('treats *#* as excluding every package', () => {
    const matchers = compileExcludePatterns(['*#*'])
    expect(isPackageExcluded('@scope/pkg', matchers)).toBe(true)
    expect(isPackageExcluded('@other/thing', matchers)).toBe(true)
  })

  it('treats a multi-star skill segment (pkg#**) as the whole-package shortcut', () => {
    const matchers = compileExcludePatterns(['@scope/pkg#**'])
    expect(isPackageExcluded('@scope/pkg', matchers)).toBe(true)
    expect(
      isSkillExcluded('@scope/pkg', 'anything', matchers, ['anything']),
    ).toBe(true)
  })
})

describe('exclude matching — degenerate patterns are safe no-ops', () => {
  it('keeps the skill after the first # when the name has multiple #', () => {
    const matchers = compileExcludePatterns(['@scope/pkg#a#b'])
    expect(isSkillExcluded('@scope/pkg', 'a#b', matchers, ['a#b'])).toBe(true)
    expect(isSkillExcluded('@scope/pkg', 'a', matchers, ['a'])).toBe(false)
  })
})

describe('exclude matching — malformed patterns are rejected', () => {
  it('rejects an empty skill segment (pkg#)', () => {
    expect(() => compileExcludePatterns(['@scope/pkg#'])).toThrow(
      'Intent exclude pattern "@scope/pkg#" is invalid: skill name is empty.',
    )
  })

  it('rejects an empty package segment (#skill)', () => {
    expect(() => compileExcludePatterns(['#search-params'])).toThrow(
      'Intent exclude pattern "#search-params" is invalid: package name is empty.',
    )
  })

  it('rejects whitespace inside the skill segment', () => {
    expect(() => compileExcludePatterns(['@scope/pkg# core'])).toThrow(
      'Intent exclude pattern "@scope/pkg# core" is invalid: skill names cannot contain whitespace.',
    )
  })

  it('rejects a source-kind prefix, which excludes never use', () => {
    expect(() => compileExcludePatterns(['workspace:foo'])).toThrow(
      'Intent exclude pattern "workspace:foo" is invalid: package names cannot contain ":".',
    )
  })
})

describe('exclude matching — cross-package skill patterns', () => {
  it('excludes a skill name across every package with *#experimental-*', () => {
    const matchers = compileExcludePatterns(['*#experimental-*'])
    expect(
      isSkillExcluded('@scope/a', 'experimental-x', matchers, [
        'experimental-x',
      ]),
    ).toBe(true)
    expect(
      isSkillExcluded('@other/b', 'experimental-y', matchers, [
        'experimental-y',
      ]),
    ).toBe(true)
    expect(isSkillExcluded('@scope/a', 'stable', matchers, ['stable'])).toBe(
      false,
    )
    expect(isPackageExcluded('@scope/a', matchers)).toBe(false)
  })
})

describe('exclude matching — combined patterns', () => {
  it('applies the union of package-level and skill-level patterns', () => {
    const matchers = compileExcludePatterns([
      '@scope/gone',
      '@scope/kept#experimental-*',
    ])
    expect(isPackageExcluded('@scope/gone', matchers)).toBe(true)
    expect(isPackageExcluded('@scope/kept', matchers)).toBe(false)
    expect(
      isSkillExcluded('@scope/kept', 'experimental-x', matchers, [
        'experimental-x',
      ]),
    ).toBe(true)
    expect(isSkillExcluded('@scope/kept', 'stable', matchers, ['stable'])).toBe(
      false,
    )
  })
})
