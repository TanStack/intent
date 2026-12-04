import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  compileExcludePatterns,
  compileWildcardPattern,
} from '../src/core/excludes.js'
import { parseSkillSources } from '../src/core/skill-sources.js'
import {
  EMPTY_NOTE,
  MIGRATION_NOTICE,
  applySourcePolicy,
  readSkillSourcesConfig,
  readSkillSourcesDeclaration,
} from '../src/core/source-policy.js'
import { ALLOW_ALL_NOTICE } from '../src/shared/cli-output.js'
import type * as Excludes from '../src/core/excludes.js'
import type { IntentPackage, SkillEntry } from '../src/shared/types.js'

vi.mock('../src/core/excludes.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Excludes>()
  return {
    ...actual,
    compileWildcardPattern: vi.fn(actual.compileWildcardPattern),
  }
})

const realTmpdir = realpathSync(tmpdir())

function skill(name: string): SkillEntry {
  return { name, path: `/pkg/skills/${name}/SKILL.md`, description: name }
}

function pkg(
  name: string,
  skillNames: Array<string>,
  kind: IntentPackage['kind'] = 'npm',
): IntentPackage {
  return {
    name,
    version: '1.0.0',
    intent: { version: 1, repo: 'owner/repo', docs: '' },
    skills: skillNames.map(skill),
    packageRoot: `/root/node_modules/${name}`,
    kind,
    source: 'local',
  }
}

function config(value: unknown) {
  return parseSkillSources(value)
}

function names(packages: Array<IntentPackage>): Array<string> {
  return packages.map((p) => p.name)
}

describe('applySourcePolicy — allowlist matrix', () => {
  it('includes a listed and discovered package', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/a', ['x'])] },
      { config: config(['@scope/a']), excludeMatchers: [] },
    )
    expect(names(result.packages)).toEqual(['@scope/a'])
    expect(result.notices).toEqual([])
  })

  it('includes every package matched by an npm allowlist glob', () => {
    const result = applySourcePolicy(
      {
        packages: [
          pkg('@tanstack/query', ['query']),
          pkg('@tanstack/router', ['router']),
          pkg('@other/package', ['other']),
        ],
      },
      { config: config(['@tanstack/*']), excludeMatchers: [] },
    )
    expect(names(result.packages)).toEqual([
      '@tanstack/query',
      '@tanstack/router',
    ])
    expect(result.notices).toEqual([
      '1 discovered package ships skills but is not listed in intent.skills: @other/package. Add to opt in.',
    ])
  })

  it('keeps workspace allowlist globs kind-specific', () => {
    const result = applySourcePolicy(
      {
        packages: [
          pkg('@scope/workspace', ['workspace'], 'workspace'),
          pkg('@scope/npm', ['npm']),
        ],
      },
      { config: config(['workspace:@scope/*']), excludeMatchers: [] },
    )
    expect(names(result.packages)).toEqual(['@scope/workspace'])
    expect(result.notices).toEqual([
      '1 discovered package ships skills but is not listed in intent.skills: @scope/npm. Add to opt in.',
    ])
  })

  it('warns when an allowlist glob matches no discovered package', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@other/package', ['other'])] },
      { config: config(['@tanstack/*']), excludeMatchers: [] },
    )
    expect(result.notices).toEqual([
      '1 discovered package ships skills but is not listed in intent.skills: @other/package. Add to opt in.',
      '"@tanstack/*" is declared in intent.skills but was not discovered.',
    ])
  })

  it('compiles each allowlist glob once per policy application', () => {
    const compile = vi.mocked(compileWildcardPattern)
    compile.mockClear()

    applySourcePolicy(
      {
        packages: [
          pkg('@scope/one', ['one']),
          pkg('@scope/two', ['two']),
          pkg('@other/three', ['three']),
        ],
      },
      {
        config: config(['@scope/*', '@other/*']),
        excludeMatchers: [],
      },
    )

    expect(compile).toHaveBeenCalledTimes(2)
  })

  it('drops an unlisted discovered package and warns', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/a', ['x']), pkg('@scope/b', ['y'])] },
      { config: config(['@scope/a']), excludeMatchers: [] },
    )
    expect(names(result.packages)).toEqual(['@scope/a'])
    expect(result.notices).toEqual([
      '1 discovered package ships skills but is not listed in intent.skills: @scope/b. Add to opt in.',
    ])
  })

  it('collapses several unlisted packages into one sorted summary warning', () => {
    const result = applySourcePolicy(
      {
        packages: [
          pkg('@scope/a', ['x']),
          pkg('@scope/c', ['y']),
          pkg('@scope/b', ['z']),
        ],
      },
      { config: config(['@scope/a']), excludeMatchers: [] },
    )
    expect(result.notices).toEqual([
      '2 discovered packages ship skills but are not listed in intent.skills: @scope/b, @scope/c. Add to opt in.',
    ])
  })

  it('does not sort unlisted package names for an agent audience', () => {
    const compare = vi.spyOn(String.prototype, 'localeCompare')
    const result = applySourcePolicy(
      {
        packages: [
          pkg('@scope/a', ['x']),
          pkg('@scope/c', ['y']),
          pkg('@scope/b', ['z']),
        ],
      },
      { audience: 'agent', config: config(['@scope/a']), excludeMatchers: [] },
    )
    expect(result.notices[0]).toContain('2 discovered skill sources')
    expect(compare).not.toHaveBeenCalled()
    compare.mockRestore()
  })

  it('warns when a listed source was not discovered', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/a', ['x'])] },
      { config: config(['@scope/a', '@scope/missing']), excludeMatchers: [] },
    )
    expect(names(result.packages)).toEqual(['@scope/a'])
    expect(result.notices).toEqual([
      '"@scope/missing" is declared in intent.skills but was not discovered.',
    ])
  })

  it('does not authorize an npm-discovered foo via workspace:foo', () => {
    const result = applySourcePolicy(
      { packages: [pkg('foo', ['x'])] },
      { config: config(['workspace:foo']), excludeMatchers: [] },
    )
    expect(names(result.packages)).toEqual([])
    expect(result.notices).toEqual([
      '1 discovered package ships skills but is not listed in intent.skills: foo. Add to opt in.',
      '"workspace:foo" is declared in intent.skills but was not discovered.',
    ])
  })

  it('authorizes a workspace-discovered foo via workspace:foo', () => {
    const result = applySourcePolicy(
      { packages: [pkg('foo', ['x'], 'workspace')] },
      { config: config(['workspace:foo']), excludeMatchers: [] },
    )
    expect(names(result.packages)).toEqual(['foo'])
    expect(result.notices).toEqual([])
  })

  it('does not trust a discovered dependency just because its dependent is listed', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/listed', ['x']), pkg('@scope/dep', ['y'])] },
      { config: config(['@scope/listed']), excludeMatchers: [] },
    )
    expect(names(result.packages)).toEqual(['@scope/listed'])
    expect(result.notices).toEqual([
      '1 discovered package ships skills but is not listed in intent.skills: @scope/dep. Add to opt in.',
    ])
  })

  it('emits unlisted warnings before not-discovered warnings deterministically', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/unlisted', ['x'])] },
      {
        config: config(['@scope/missing']),
        excludeMatchers: [],
      },
    )
    expect(result.notices).toEqual([
      '1 discovered package ships skills but is not listed in intent.skills: @scope/unlisted. Add to opt in.',
      '"@scope/missing" is declared in intent.skills but was not discovered.',
    ])
  })

  it('does not mutate the input scan packages', () => {
    const input = pkg('@scope/a', ['keep', 'drop'])
    applySourcePolicy(
      { packages: [input] },
      {
        config: config(['@scope/a']),
        excludeMatchers: compileExcludePatterns(['@scope/a#drop']),
      },
    )
    expect(input.skills.map((s) => s.name)).toEqual(['keep', 'drop'])
  })

  it('permits only the named skill for an exact selector', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@tanstack/query', ['fetching', 'mutations'])] },
      {
        config: config(['@tanstack/query#fetching']),
        excludeMatchers: [],
      },
    )

    expect(result.packages[0]?.skills.map((entry) => entry.name)).toEqual([
      'fetching',
    ])
    expect(result.hiddenSourceCount).toBe(0)
    expect(result.notices).toEqual([])
  })

  it('reports an exact selector whose package has no skill with that name', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@tanstack/query', ['fetching'])] },
      {
        config: config(['@tanstack/query#fetching', '@tanstack/query#removed']),
        excludeMatchers: [],
      },
    )

    expect(result.packages[0]?.skills.map((entry) => entry.name)).toEqual([
      'fetching',
    ])
    expect(result.notices).toEqual([
      '"@tanstack/query#removed" is declared in intent.skills but was not discovered.',
    ])
  })

  it('hides a package whose only entry is an exact selector that matches none of its skills', () => {
    const result = applySourcePolicy(
      { packages: [pkg('foo', ['core'])] },
      { config: config(['foo#gone']), excludeMatchers: [] },
    )

    expect(names(result.packages)).toEqual([])
    expect(result.hiddenSources).toEqual([{ name: 'foo', skillCount: 1 }])
    expect(result.hiddenSourceCount).toBe(1)
    expect(result.notices).toEqual([
      '1 discovered package ships skills but is not listed in intent.skills: foo. Add to opt in.',
      '"foo#gone" is declared in intent.skills but was not discovered.',
    ])
  })

  it('reports an exact selector for an undiscovered package once', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/a', ['x'])] },
      {
        config: config(['@scope/a', '@scope/missing#removed']),
        excludeMatchers: [],
      },
    )

    expect(result.notices).toEqual([
      '"@scope/missing#removed" is declared in intent.skills but was not discovered.',
    ])
  })

  it('does not report a package selector for a package without skills', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/a', [])] },
      { config: config(['@scope/a']), excludeMatchers: [] },
    )

    expect(result.notices).toEqual([])
  })

  it('lets a package selector take precedence over exact selectors', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@tanstack/query', ['fetching', 'mutations'])] },
      {
        config: config(['@tanstack/query#fetching', '@tanstack/query']),
        excludeMatchers: [],
      },
    )

    expect(result.packages[0]?.skills.map((entry) => entry.name)).toEqual([
      'fetching',
      'mutations',
    ])
  })

  it('keeps exact workspace selectors kind-specific', () => {
    const result = applySourcePolicy(
      {
        packages: [
          pkg('@scope/pkg', ['routing'], 'npm'),
          pkg('@scope/pkg', ['routing'], 'workspace'),
        ],
      },
      {
        config: config(['workspace:@scope/pkg#routing']),
        excludeMatchers: [],
      },
    )

    expect(result.packages).toHaveLength(1)
    expect(result.packages[0]?.kind).toBe('workspace')
  })
})

describe('applySourcePolicy — permit-all and empty modes', () => {
  it('unqualified exclude hides both an npm and a workspace package of the same name (kind-agnostic, deliberate)', () => {
    const result = applySourcePolicy(
      {
        packages: [pkg('foo', ['x'], 'npm'), pkg('foo', ['y'], 'workspace')],
      },
      {
        config: config(['*']),
        excludeMatchers: compileExcludePatterns(['foo']),
      },
    )
    expect(names(result.packages)).toEqual([])
  })

  it('permits every discovered source under allow-all with a loud notice', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/a', ['x']), pkg('@scope/b', ['y'])] },
      { config: config(['*']), excludeMatchers: [] },
    )
    expect(names(result.packages)).toEqual(['@scope/a', '@scope/b'])
    expect(result.notices).toEqual([ALLOW_ALL_NOTICE])
  })

  it('permits every discovered source under absent config with a migration warning', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/a', ['x'])] },
      { config: config(undefined), excludeMatchers: [] },
    )
    expect(names(result.packages)).toEqual(['@scope/a'])
    expect(result.notices).toEqual([MIGRATION_NOTICE])
  })

  it('permits nothing under empty config with a quiet info note', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/a', ['x'])] },
      { config: config([]), excludeMatchers: [] },
    )
    expect(names(result.packages)).toEqual([])
    expect(result.notices).toEqual([EMPTY_NOTE])
  })

  it('stays quiet under empty config even with several discovered packages', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/a', ['x']), pkg('@scope/b', ['y'])] },
      { config: config([]), excludeMatchers: [] },
    )
    expect(result.notices).toEqual([EMPTY_NOTE])
  })
})

describe('applySourcePolicy — exclude interaction', () => {
  it('subtracts an excluded package on top of allow-all', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/a', ['x']), pkg('@scope/bad', ['y'])] },
      {
        config: config(['*']),
        excludeMatchers: compileExcludePatterns(['@scope/bad']),
      },
    )
    expect(names(result.packages)).toEqual(['@scope/a'])
  })

  it('subtracts an excluded package on top of absent (migration) mode', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/a', ['x']), pkg('@scope/bad', ['y'])] },
      {
        config: config(undefined),
        excludeMatchers: compileExcludePatterns(['@scope/bad']),
      },
    )
    expect(names(result.packages)).toEqual(['@scope/a'])
    expect(result.notices).toEqual([MIGRATION_NOTICE])
  })

  it('treats an unlisted+excluded package as excluded with no unlisted warning', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/a', ['x']), pkg('@scope/bad', ['y'])] },
      {
        config: config(['@scope/a']),
        excludeMatchers: compileExcludePatterns(['@scope/bad']),
      },
    )
    expect(names(result.packages)).toEqual(['@scope/a'])
    expect(result.notices).toEqual([])
  })

  it('does not report a listed+excluded package as undiscovered', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/bad', ['y'])] },
      {
        config: config(['@scope/bad']),
        excludeMatchers: compileExcludePatterns(['@scope/bad']),
      },
    )
    expect(names(result.packages)).toEqual([])
    expect(result.notices).toEqual([])
  })

  it('removes skill-level excluded skills while keeping the package', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/a', ['keep', 'drop'])] },
      {
        config: config(['@scope/a']),
        excludeMatchers: compileExcludePatterns(['@scope/a#drop']),
      },
    )
    expect(result.packages).toHaveLength(1)
    expect(result.packages[0]?.skills.map((s) => s.name)).toEqual(['keep'])
  })

  it('applies skill excludes after exact selector permission', () => {
    const result = applySourcePolicy(
      { packages: [pkg('@scope/a', ['keep', 'drop'])] },
      {
        config: config(['@scope/a#keep', '@scope/a#drop']),
        excludeMatchers: compileExcludePatterns(['@scope/a#drop']),
      },
    )

    expect(result.packages[0]?.skills.map((entry) => entry.name)).toEqual([
      'keep',
    ])
    expect(result.notices).toEqual([])
  })
})

describe('applySourcePolicy — warning dedup', () => {
  it('emits each warning only once within a single call', () => {
    const result = applySourcePolicy(
      {
        packages: [
          pkg('@scope/a', ['x']),
          pkg('@scope/b', ['y']),
          pkg('@scope/c', ['z']),
        ],
      },
      { config: config(['@scope/a']), excludeMatchers: [] },
    )
    const counts = result.notices.reduce<Record<string, number>>(
      (acc, notice) => {
        acc[notice] = (acc[notice] ?? 0) + 1
        return acc
      },
      {},
    )
    expect(Object.values(counts).every((count) => count === 1)).toBe(true)
  })
})

describe('readSkillSourcesConfig', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(realTmpdir, 'intent-policy-config-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function writeJson(filePath: string, data: unknown): void {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, JSON.stringify(data, null, 2))
  }

  it('returns absent when no package.json declares intent.skills', () => {
    writeJson(join(root, 'package.json'), { name: 'app', private: true })
    expect(readSkillSourcesConfig(root)).toEqual({ mode: 'absent' })
  })

  it('returns empty when intent.skills is an empty array', () => {
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      intent: { skills: [] },
    })
    expect(readSkillSourcesConfig(root)).toEqual({ mode: 'empty' })
  })

  it('parses an explicit allowlist', () => {
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      intent: { skills: ['@scope/a', 'workspace:b'] },
    })
    expect(readSkillSourcesConfig(root)).toEqual({
      mode: 'explicit',
      sources: [
        { raw: '@scope/a', id: '@scope/a', kind: 'npm' },
        { raw: 'workspace:b', id: 'b', kind: 'workspace' },
      ],
    })
  })

  it('prefers the nearest package.json that declares the key over the workspace root', () => {
    const appDir = join(root, 'packages', 'app')
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/*\n',
    )
    writeJson(join(root, 'package.json'), {
      name: 'monorepo',
      private: true,
      intent: { skills: ['@scope/root'] },
    })
    writeJson(join(appDir, 'package.json'), {
      name: '@scope/app',
      intent: { skills: ['@scope/app-local'] },
    })

    expect(readSkillSourcesConfig(appDir)).toEqual({
      mode: 'explicit',
      sources: [
        { raw: '@scope/app-local', id: '@scope/app-local', kind: 'npm' },
      ],
    })
  })

  it('ignores a null intent.skills so it cannot shadow a stricter parent', () => {
    const appDir = join(root, 'packages', 'app')
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/*\n',
    )
    writeJson(join(root, 'package.json'), {
      name: 'monorepo',
      private: true,
      intent: { skills: ['@scope/root'] },
    })
    writeJson(join(appDir, 'package.json'), {
      name: '@scope/app',
      intent: { skills: null },
    })

    expect(readSkillSourcesConfig(appDir)).toEqual({
      mode: 'explicit',
      sources: [{ raw: '@scope/root', id: '@scope/root', kind: 'npm' }],
    })
  })

  it('names the manifest that holds the inherited declaration', () => {
    const appDir = join(root, 'packages', 'app')
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/*\n',
    )
    writeJson(join(root, 'package.json'), {
      name: 'monorepo',
      private: true,
      intent: { skills: [] },
    })
    writeJson(join(appDir, 'package.json'), {
      name: '@scope/app',
      intent: { skills: null, exclude: ['x'] },
    })

    expect(readSkillSourcesDeclaration(appDir)).toEqual({
      config: { mode: 'empty' },
      manifestPath: join(root, 'package.json'),
    })
  })

  it('names no manifest when no package.json declares intent.skills', () => {
    writeJson(join(root, 'package.json'), { name: 'app', private: true })

    expect(readSkillSourcesDeclaration(root)).toEqual({
      config: { mode: 'absent' },
      manifestPath: null,
    })
  })
})
