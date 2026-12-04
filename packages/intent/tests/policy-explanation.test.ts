import { describe, expect, it } from 'vitest'
import { compileExcludePatterns } from '../src/core/excludes.js'
import { explainSourcePolicy } from '../src/core/policy-explanation.js'
import { parseSkillSources } from '../src/core/skill-sources.js'
import { applySourcePolicy } from '../src/core/source-policy.js'
import type { IntentSkillExplanation } from '../src/core/types.js'
import type { IntentPackage } from '../src/shared/types.js'

function pkg(
  name: string,
  skillNames: Array<string>,
  kind: IntentPackage['kind'] = 'npm',
): IntentPackage {
  return {
    name,
    version: '1.0.0',
    intent: { version: 1, repo: 'owner/repo', docs: '' },
    skills: skillNames.map((skillName) => ({
      name: skillName,
      path: `/pkg/skills/${skillName}/SKILL.md`,
      description: skillName,
    })),
    packageRoot: `/root/node_modules/${name}`,
    kind,
    source: 'local',
  }
}

function explain(
  packages: Array<IntentPackage>,
  skills: unknown,
  {
    exclude = [],
    revealBlocked = true,
  }: { exclude?: Array<string>; revealBlocked?: boolean } = {},
) {
  return explainSourcePolicy(packages, {
    config: parseSkillSources(skills),
    manifestPath: skills === undefined ? null : '/root/package.json',
    excludeMatchers: compileExcludePatterns(exclude),
    revealBlocked,
  })
}

function decisions(
  skills: Array<IntentSkillExplanation>,
): Array<[string, string, string | undefined]> {
  return skills.map((skill) => [
    `${skill.packageName}#${skill.skillName}`,
    skill.decision,
    skill.rule,
  ])
}

describe('explainSourcePolicy — available skills', () => {
  it('names the package entry that lists a package', () => {
    const result = explain(
      [pkg('@tanstack/query', ['fetching'])],
      ['@tanstack/query'],
    )

    expect(result.skills).toEqual([
      {
        packageName: '@tanstack/query',
        skillName: 'fetching',
        kind: 'npm',
        result: 'available',
        decision: 'package-listed',
        rule: '@tanstack/query',
      },
    ])
    expect(result.policy).toEqual({
      mode: 'explicit',
      manifestPath: '/root/package.json',
    })
  })

  it('names the pattern that matches a package', () => {
    const result = explain(
      [pkg('@tanstack/query', ['fetching'])],
      ['@tanstack/*'],
    )

    expect(decisions(result.skills)).toEqual([
      ['@tanstack/query#fetching', 'package-pattern-listed', '@tanstack/*'],
    ])
  })

  it('prefers an exact package entry over a pattern that also matches', () => {
    const result = explain(
      [pkg('@tanstack/query', ['fetching'])],
      ['@tanstack/*', '@tanstack/query'],
    )

    expect(decisions(result.skills)).toEqual([
      ['@tanstack/query#fetching', 'package-listed', '@tanstack/query'],
    ])
  })

  it('distinguishes an exact skill entry from a package entry', () => {
    const result = explain(
      [pkg('@tanstack/start', ['routing', 'server'])],
      ['@tanstack/start#routing'],
    )

    expect(decisions(result.skills)).toEqual([
      ['@tanstack/start#routing', 'skill-listed', '@tanstack/start#routing'],
      ['@tanstack/start#server', 'skill-not-listed', undefined],
    ])
    expect(result.skills.map((skill) => skill.result)).toEqual([
      'available',
      'blocked',
    ])
  })

  it('lets a package entry take precedence over an exact skill entry', () => {
    const result = explain(
      [pkg('@tanstack/query', ['fetching'])],
      ['@tanstack/query#fetching', '@tanstack/*'],
    )

    expect(decisions(result.skills)).toEqual([
      ['@tanstack/query#fetching', 'package-pattern-listed', '@tanstack/*'],
    ])
  })

  it('explains allow-all and the absent migration mode', () => {
    expect(decisions(explain([pkg('a', ['x'])], ['*']).skills)).toEqual([
      ['a#x', 'allow-all', '*'],
    ])

    const absent = explain([pkg('a', ['x'])], undefined)
    expect(decisions(absent.skills)).toEqual([
      ['a#x', 'allowlist-absent', undefined],
    ])
    expect(absent.policy).toEqual({ mode: 'absent', manifestPath: null })
  })
})

describe('explainSourcePolicy — blocked skills', () => {
  it('blocks every skill under an empty allowlist', () => {
    const result = explain([pkg('a', ['x', 'y'])], [])

    expect(decisions(result.skills)).toEqual([
      ['a#x', 'allowlist-empty', undefined],
      ['a#y', 'allowlist-empty', undefined],
    ])
    expect(result.blocked).toEqual([
      { decision: 'allowlist-empty', packageCount: 1, skillCount: 2 },
    ])
  })

  it('reports a package that no entry names as not listed', () => {
    const result = explain(
      [pkg('get-tsconfig', ['config'])],
      ['@tanstack/query'],
    )

    expect(decisions(result.skills)).toEqual([
      ['get-tsconfig#config', 'package-not-listed', undefined],
    ])
  })

  it.each([
    ['npm', 'workspace:foo'],
    ['workspace', 'foo'],
    ['npm', 'workspace:f*'],
    ['npm', 'workspace:foo#core'],
  ] as const)(
    'reports a %s package listed only as "%s" as a source-kind mismatch',
    (kind, entry) => {
      const result = explain([pkg('foo', ['core'], kind)], [entry])

      expect(decisions(result.skills)).toEqual([
        ['foo#core', 'source-kind-mismatch', entry],
      ])
    },
  )

  it('reports a skill left out by exact entries as not listed, not as a kind mismatch', () => {
    const result = explain(
      [pkg('foo', ['core', 'extra'])],
      ['foo#core', 'workspace:foo'],
    )

    expect(decisions(result.skills)).toEqual([
      ['foo#core', 'skill-listed', 'foo#core'],
      ['foo#extra', 'skill-not-listed', undefined],
    ])
  })

  it('reports exclusion as the controlling result for a package that is also not listed', () => {
    const result = explain(
      [pkg('@tanstack/devtools', ['panel'])],
      ['@tanstack/query'],
      { exclude: ['@tanstack/*devtools*'] },
    )

    expect(decisions(result.skills)).toEqual([
      ['@tanstack/devtools#panel', 'package-excluded', '@tanstack/*devtools*'],
    ])
  })

  it('treats a #* exclusion as a package exclusion', () => {
    const result = explain([pkg('a', ['x'])], ['a'], { exclude: ['a#*'] })

    expect(decisions(result.skills)).toEqual([
      ['a#x', 'package-excluded', 'a#*'],
    ])
  })

  it('reports skill exclusion before the allowlist decision', () => {
    const result = explain(
      [pkg('@tanstack/router', ['routing', 'experimental-search'])],
      ['@tanstack/router#routing'],
      { exclude: ['@tanstack/router#experimental-*'] },
    )

    expect(decisions(result.skills)).toEqual([
      ['@tanstack/router#routing', 'skill-listed', '@tanstack/router#routing'],
      [
        '@tanstack/router#experimental-search',
        'skill-excluded',
        '@tanstack/router#experimental-*',
      ],
    ])
  })

  it('reports a skill excluded by its short alias', () => {
    const result = explain(
      [pkg('@tanstack/router-core', ['router-core/auth'])],
      ['@tanstack/router-core'],
      { exclude: ['@tanstack/router-core#auth'] },
    )

    expect(decisions(result.skills)).toEqual([
      [
        '@tanstack/router-core#router-core/auth',
        'skill-excluded',
        '@tanstack/router-core#auth',
      ],
    ])
  })

  it('counts a hidden source as not listed unless revealed', () => {
    const packages = [
      pkg('get-tsconfig', ['config']),
      pkg('foo', ['core']),
      pkg('@acme/ui', ['button', 'dialog']),
    ]
    const skills = ['workspace:get-tsconfig', 'foo#gone', '@acme/ui#button']

    const redacted = explain(packages, skills, { revealBlocked: false })
    const revealed = explain(packages, skills)

    expect(redacted.blocked).toEqual([
      { decision: 'package-not-listed', packageCount: 2, skillCount: 2 },
      { decision: 'skill-not-listed', packageCount: 1, skillCount: 1 },
    ])
    expect(revealed.blocked).toEqual([
      { decision: 'skill-not-listed', packageCount: 2, skillCount: 2 },
      { decision: 'source-kind-mismatch', packageCount: 1, skillCount: 1 },
    ])
  })

  it('counts blocked skills without naming them unless revealed', () => {
    const packages = [
      pkg('@tanstack/query', ['fetching', 'experimental-cache']),
      pkg('get-tsconfig', ['config', 'paths']),
      pkg('@tanstack/devtools', ['panel']),
      pkg('other', ['one']),
    ]
    const options = {
      exclude: ['@tanstack/devtools', '*#experimental-*'],
      revealBlocked: false,
    }

    const result = explain(packages, ['@tanstack/*'], options)

    expect(decisions(result.skills)).toEqual([
      ['@tanstack/query#fetching', 'package-pattern-listed', '@tanstack/*'],
    ])
    expect(result.blocked).toEqual([
      { decision: 'package-excluded', packageCount: 1, skillCount: 1 },
      { decision: 'skill-excluded', packageCount: 1, skillCount: 1 },
      { decision: 'package-not-listed', packageCount: 2, skillCount: 3 },
    ])
    expect(JSON.stringify(result)).not.toMatch(
      /get-tsconfig|devtools|experimental-cache|"other"/,
    )
  })
})

describe('explainSourcePolicy — entries that were not discovered', () => {
  it('reports the entries that the policy notices report', () => {
    const packages = [
      pkg('@tanstack/query', ['fetching']),
      pkg('@tanstack/devtools', ['panel']),
    ]
    const skills = [
      '@tanstack/query#fetching',
      '@tanstack/query#removed',
      '@acme/*',
      'missing',
      'workspace:@tanstack/query',
      '@tanstack/devtools',
    ]

    const result = explain(packages, skills, {
      exclude: ['@tanstack/devtools'],
    })

    expect(result.notDiscovered).toEqual([
      {
        rule: '@tanstack/query#removed',
        kind: 'npm',
        packageName: '@tanstack/query',
        skillName: 'removed',
      },
      { rule: '@acme/*', kind: 'npm' },
      { rule: 'missing', kind: 'npm', packageName: 'missing' },
      {
        rule: 'workspace:@tanstack/query',
        kind: 'workspace',
        packageName: '@tanstack/query',
      },
    ])
    const { notices } = applySourcePolicy(
      { packages },
      {
        config: parseSkillSources(skills),
        excludeMatchers: compileExcludePatterns(['@tanstack/devtools']),
      },
    )
    expect(notices).toEqual(
      result.notDiscovered.map(
        ({ rule }) =>
          `"${rule}" is declared in intent.skills but was not discovered.`,
      ),
    )
  })
})

describe('explainSourcePolicy — agreement with applySourcePolicy', () => {
  const packages = [
    pkg('@tanstack/query', ['fetching', 'experimental-cache']),
    pkg('@tanstack/router-core', ['router-core/auth', 'routing']),
    pkg('@scope/internal', ['testing', 'build'], 'workspace'),
    pkg('get-tsconfig', ['config']),
    pkg('empty-skills', []),
  ]
  const configs: Array<unknown> = [
    undefined,
    [],
    ['*'],
    ['@tanstack/*'],
    ['@tanstack/query', 'workspace:@scope/*'],
    ['@tanstack/query#fetching', '@tanstack/router-core#routing'],
    ['@tanstack/query#missing'],
    ['workspace:get-tsconfig', '@scope/internal'],
    ['workspace:@scope/internal#testing', 'get-tsconfig'],
  ]
  const excludes: Array<Array<string>> = [
    [],
    ['*#experimental-*'],
    ['@tanstack/router-core#auth', 'get-tsconfig'],
    ['@scope/internal#*'],
  ]

  for (const skills of configs) {
    for (const exclude of excludes) {
      it(`makes available what list shows for ${JSON.stringify(skills)} excluding ${JSON.stringify(exclude)}`, () => {
        const config = parseSkillSources(skills)
        const excludeMatchers = compileExcludePatterns(exclude)
        const listed = applySourcePolicy(
          { packages },
          { config, excludeMatchers },
        ).packages.flatMap((entry) =>
          entry.skills.map((skill) => `${entry.name}#${skill.name}`),
        )

        const result = explainSourcePolicy(packages, {
          config,
          manifestPath: null,
          excludeMatchers,
          revealBlocked: true,
        })
        const available = result.skills
          .filter((skill) => skill.result === 'available')
          .map((skill) => `${skill.packageName}#${skill.skillName}`)
        const blockedCount = result.blocked.reduce(
          (sum, count) => sum + count.skillCount,
          0,
        )

        expect(available).toEqual(listed)
        expect(available.length + blockedCount).toBe(
          packages.reduce((sum, entry) => sum + entry.skills.length, 0),
        )
      })
    }
  }
})
