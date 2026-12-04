import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createReview, recordReview } from '../src/review/review.js'
import { readIntentArtifacts } from '../src/staleness/artifact-coverage.js'
import { checkStaleness } from '../src/staleness/index.js'

let tmpDir: string

function writeSkill(
  dir: string,
  name: string,
  fm: Record<string, unknown>,
  body = '# Skill\n',
): void {
  const skillDir = join(dir, 'skills', ...name.split('/'))
  mkdirSync(skillDir, { recursive: true })

  const fmStr = Object.entries(fm)
    .map(([k, v]) => {
      if (Array.isArray(v)) {
        return `${k}:\n${v.map((i) => `  - ${i}`).join('\n')}`
      }
      return `${k}: ${v}`
    })
    .join('\n')

  writeFileSync(join(skillDir, 'SKILL.md'), `---\n${fmStr}\n---\n${body}`)
}

function writeArtifact(
  rootDir: string,
  fileName: string,
  content: string,
): void {
  const artifactsDir = join(rootDir, '_artifacts')
  mkdirSync(artifactsDir, { recursive: true })
  writeFileSync(join(artifactsDir, fileName), content)
}

function requireFirstSkill(report: Awaited<ReturnType<typeof checkStaleness>>) {
  const skill = report.skills[0]
  if (!skill) throw new Error('Expected at least one skill in staleness report')
  return skill
}

const originalFetch = globalThis.fetch

function mockFetchVersion(version: string): void {
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ version }),
  })
}

function mockFetchNotOk(): void {
  globalThis.fetch = vi.fn().mockResolvedValue({ ok: false })
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'intent-stale-test-'))
})

afterEach(() => {
  globalThis.fetch = originalFetch
  rmSync(tmpDir, { recursive: true, force: true })
})

describe('checkStaleness', () => {
  it('returns empty skills when no skills directory exists', async () => {
    const report = await checkStaleness(tmpDir, '@example/lib')
    expect(report.library).toBe('@example/lib')
    expect(report.skills).toHaveLength(0)
    expect(report.currentVersion).toBeNull()
    expect(report.skillVersion).toBeNull()
    expect(report.versionDrift).toBeNull()
    expect(report.signals).toEqual([])
  })

  it('uses package.json name when no package name is provided', async () => {
    writeFileSync(
      join(tmpDir, 'package.json'),
      JSON.stringify({ name: '@example/from-package-json' }),
    )

    const report = await checkStaleness(tmpDir)
    expect(report.library).toBe('@example/from-package-json')
  })

  it('detects skills from SKILL.md files', async () => {
    writeSkill(tmpDir, 'basics', {
      name: 'basics',
      description: 'Core concepts',
    })
    writeSkill(tmpDir, 'advanced', {
      name: 'advanced',
      description: 'Advanced usage',
    })

    mockFetchNotOk()

    const report = await checkStaleness(tmpDir, '@example/lib')
    expect(report.skills).toHaveLength(2)
    expect(report.skills.map((s) => s.name).sort()).toEqual([
      'advanced',
      'basics',
    ])
  })

  it('detects major version drift', async () => {
    writeSkill(tmpDir, 'core', {
      name: 'core',
      description: 'Core',
      library_version: '1.2.3',
    })

    mockFetchVersion('2.0.0')

    const report = await checkStaleness(tmpDir, '@example/lib')
    expect(report.skillVersion).toBe('1.2.3')
    expect(report.currentVersion).toBe('2.0.0')
    expect(report.versionDrift).toBe('major')
    const skill = requireFirstSkill(report)
    expect(skill.needsReview).toBe(true)
    expect(skill.reasons[0]).toContain('version drift')
  })

  it('detects minor version drift', async () => {
    writeSkill(tmpDir, 'core', {
      name: 'core',
      description: 'Core',
      library_version: '1.2.3',
    })

    mockFetchVersion('1.4.0')

    const report = await checkStaleness(tmpDir, '@example/lib')
    expect(report.versionDrift).toBe('minor')
  })

  it('detects patch version drift', async () => {
    writeSkill(tmpDir, 'core', {
      name: 'core',
      description: 'Core',
      library_version: '1.2.3',
    })

    mockFetchVersion('1.2.5')

    const report = await checkStaleness(tmpDir, '@example/lib')
    expect(report.versionDrift).toBe('patch')
  })

  it('reads library_version from metadata (new shape)', async () => {
    const skillDir = join(tmpDir, 'skills', 'core')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: core',
        'description: Core',
        'metadata:',
        '  library_version: 1.2.3',
        '---',
        '# Skill',
        '',
      ].join('\n'),
    )

    mockFetchVersion('2.0.0')

    const report = await checkStaleness(tmpDir, '@example/lib')
    expect(report.skillVersion).toBe('1.2.3')
    expect(report.versionDrift).toBe('major')
  })

  it.each([
    ['1.0.0', '2.0.0', 'major'],
    ['1.0.0', '1.1.0', 'minor'],
    ['1.0.0', '1.0.1', 'patch'],
    ['1.0.0-beta.1', '1.0.0', 'patch'],
    ['1.0.0-rc.1', '1.0.1', 'patch'],
    ['5.0.0-alpha.1', '5.0.3', 'patch'],
    ['1.0.0-beta.1', '1.1.0', 'minor'],
    ['0.0.0-rc.1', '0.1.0', 'minor'],
    ['2.0.0-rc.1', '3.0.0', 'major'],
    ['1.0.0+build.1', '1.0.0+build.2', null],
    ['2.0.0', '1.0.0', null],
  ] as const)(
    'classifies semver drift from %s to %s as %s',
    async (skillVersion, currentVersion, drift) => {
      writeSkill(tmpDir, 'core', {
        name: 'core',
        description: 'Core',
        library_version: skillVersion,
      })

      mockFetchVersion(currentVersion)

      const report = await checkStaleness(tmpDir, '@example/lib')
      expect(report.versionDrift).toBe(drift)
      expect(requireFirstSkill(report).needsReview).toBe(drift !== null)
    },
  )

  it('reports no drift when versions match', async () => {
    writeSkill(tmpDir, 'core', {
      name: 'core',
      description: 'Core',
      library_version: '1.2.3',
    })

    mockFetchVersion('1.2.3')

    const report = await checkStaleness(tmpDir, '@example/lib')
    expect(report.versionDrift).toBeNull()
    expect(requireFirstSkill(report).needsReview).toBe(false)
  })

  it('returns null versions when the registry fetch rejects', async () => {
    writeSkill(tmpDir, 'core', {
      name: 'core',
      description: 'Core',
      library_version: '1.0.0',
    })

    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error'))

    const report = await checkStaleness(tmpDir, '@example/lib')
    expect(report.currentVersion).toBeNull()
    expect(report.versionDrift).toBeNull()
  })

  it('handles nested skill directories', async () => {
    writeSkill(tmpDir, 'react/hooks', {
      name: 'react/hooks',
      description: 'React hooks',
      library_version: '1.0.0',
    })

    mockFetchVersion('2.0.0')

    const report = await checkStaleness(tmpDir, '@example/lib')
    expect(report.skills).toHaveLength(1)
    const skill = requireFirstSkill(report)
    expect(skill.name).toBe('react/hooks')
    expect(skill.needsReview).toBe(true)
  })

  it('uses directory name when frontmatter has no name', async () => {
    writeSkill(tmpDir, 'my-skill', {
      description: 'A skill with no name field',
    })

    mockFetchNotOk()

    const report = await checkStaleness(tmpDir, '@example/lib')
    expect(requireFirstSkill(report).name).toBe('my-skill')
  })

  it('uses skillVersion from first skill that has library_version', async () => {
    writeSkill(tmpDir, 'a', { name: 'a', description: 'No version' })
    writeSkill(tmpDir, 'b', {
      name: 'b',
      description: 'Has version',
      library_version: '3.5.0',
    })

    mockFetchVersion('4.0.0')

    const report = await checkStaleness(tmpDir, '@example/lib')
    expect(report.skillVersion).toBe('3.5.0')
    expect(report.versionDrift).toBe('major')
  })

  it('treats a SKILL.md without frontmatter as one unversioned skill', async () => {
    const skillDir = join(tmpDir, 'skills', 'broken')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), 'no frontmatter here')

    mockFetchNotOk()

    const report = await checkStaleness(tmpDir, '@example/lib')
    expect(report.skills).toHaveLength(1)
    expect(requireFirstSkill(report).needsReview).toBe(false)
  })

  it('reads version from local package.json when npm fetch fails', async () => {
    writeFileSync(
      join(tmpDir, 'package.json'),
      JSON.stringify({ name: '@private/lib', version: '2.5.0' }),
    )

    writeSkill(tmpDir, 'core', {
      name: 'core',
      description: 'Core',
      library_version: '2.0.0',
    })

    mockFetchNotOk()

    const report = await checkStaleness(tmpDir, '@private/lib')
    expect(report.currentVersion).toBe('2.5.0')
    expect(report.versionDrift).toBe('minor')
    const skill = requireFirstSkill(report)
    expect(skill.needsReview).toBe(true)
    expect(skill.reasons[0]).toContain('version drift')
  })

  it('prefers local package.json over npm registry', async () => {
    writeFileSync(
      join(tmpDir, 'package.json'),
      JSON.stringify({ name: '@example/lib', version: '3.0.0' }),
    )

    writeSkill(tmpDir, 'core', {
      name: 'core',
      description: 'Core',
      library_version: '2.0.0',
    })

    mockFetchVersion('2.5.0')

    const report = await checkStaleness(tmpDir, '@example/lib')
    expect(report.currentVersion).toBe('3.0.0')
    expect(report.versionDrift).toBe('major')
  })

  it('does not flag matching artifact skill metadata', async () => {
    writeSkill(tmpDir, 'core', {
      name: 'core',
      description: 'Core',
      library_version: '1.2.3',
      sources: ['docs/core.md'],
    })
    writeArtifact(
      tmpDir,
      'skill_tree.yaml',
      `
library:
  name: '@example/lib'
  version: '1.2.3'
skills:
  - name: 'Core'
    slug: 'core'
    path: 'skills/core/SKILL.md'
    package: '@example/lib'
    sources:
      - 'docs/core.md'
`,
    )
    mockFetchNotOk()

    const report = await checkStaleness(tmpDir, '@example/lib')

    expect(report.signals).toEqual([])
  })

  it('flags artifact skills whose generated SKILL.md is missing', async () => {
    writeArtifact(
      tmpDir,
      'skill_tree.yaml',
      `
library:
  name: '@example/lib'
  version: '1.2.3'
skills:
  - name: 'Missing'
    slug: 'missing'
    path: 'skills/missing/SKILL.md'
    package: '@example/lib'
`,
    )
    mockFetchNotOk()

    const report = await checkStaleness(tmpDir, '@example/lib')

    expect(report.signals).toEqual([
      expect.objectContaining({
        type: 'artifact-skill-missing',
        subject: 'missing',
        needsReview: true,
      }),
    ])
  })

  it('flags artifact sources that differ from SKILL.md frontmatter', async () => {
    writeSkill(tmpDir, 'core', {
      name: 'core',
      description: 'Core',
      sources: ['docs/current.md'],
    })
    writeArtifact(
      tmpDir,
      'skill_tree.yaml',
      `
library:
  name: '@example/lib'
skills:
  - name: 'Core'
    slug: 'core'
    path: 'skills/core/SKILL.md'
    package: '@example/lib'
    sources:
      - 'docs/artifact.md'
`,
    )
    mockFetchNotOk()

    const report = await checkStaleness(tmpDir, '@example/lib')

    expect(report.signals).toEqual([
      expect.objectContaining({
        type: 'artifact-source-drift',
        skill: 'core',
        needsReview: true,
      }),
    ])
  })

  it('flags artifact library version drift against matching SKILL.md frontmatter', async () => {
    writeSkill(tmpDir, 'core', {
      name: 'core',
      description: 'Core',
      library_version: '1.0.0',
    })
    writeArtifact(
      tmpDir,
      'skill_tree.yaml',
      `
library:
  name: '@example/lib'
  version: '1.2.0'
skills:
  - name: 'Core'
    slug: 'core'
    path: 'skills/core/SKILL.md'
    package: '@example/lib'
`,
    )
    mockFetchNotOk()

    const report = await checkStaleness(tmpDir, '@example/lib')

    expect(report.signals).toEqual([
      expect.objectContaining({
        type: 'artifact-library-version-drift',
        skill: 'core',
        needsReview: true,
      }),
    ])
  })

  it('does not flag artifact library version drift when the skill matches its independently versioned package', async () => {
    const tablePackageDir = join(tmpDir, 'packages', 'table')
    const utilsPackageDir = join(tmpDir, 'packages', 'utils')
    mkdirSync(tablePackageDir, { recursive: true })
    mkdirSync(utilsPackageDir, { recursive: true })
    writeFileSync(
      join(tablePackageDir, 'package.json'),
      JSON.stringify({ name: '@example/table', version: '9.2.5' }),
    )
    writeFileSync(
      join(utilsPackageDir, 'package.json'),
      JSON.stringify({ name: '@example/utils', version: '9.1.2' }),
    )
    writeSkill(tablePackageDir, 'core', {
      name: 'core',
      description: 'Core',
      library_version: '9.2.5',
    })
    writeSkill(utilsPackageDir, 'ranking', {
      name: 'ranking',
      description: 'Ranking',
      library_version: '9.1.2',
    })
    const artifact = `
library:
  name: '@example/table'
  version: '9.2.5'
skills:
  - name: 'Core'
    slug: 'core'
    path: 'packages/table/skills/core/SKILL.md'
    package: 'packages/table'
  - name: 'Ranking'
    slug: 'ranking'
    path: 'packages/utils/skills/ranking/SKILL.md'
    package: 'packages/utils'
`
    writeArtifact(tmpDir, 'skill_tree.yaml', artifact)
    writeArtifact(tmpDir, 'domain_map.yaml', artifact)
    mockFetchNotOk()

    const tableReport = await checkStaleness(
      tablePackageDir,
      '@example/table',
      tmpDir,
    )
    const utilsReport = await checkStaleness(
      utilsPackageDir,
      '@example/utils',
      tmpDir,
    )

    expect(tableReport.signals).toEqual([])
    expect(utilsReport.currentVersion).toBe('9.1.2')
    expect(utilsReport.signals).toEqual([])
  })

  it('flags artifact library version drift when the skill differs from its package and the artifact', async () => {
    writeFileSync(
      join(tmpDir, 'package.json'),
      JSON.stringify({ name: '@example/lib', version: '1.1.0' }),
    )
    writeSkill(tmpDir, 'core', {
      name: 'core',
      description: 'Core',
      library_version: '1.0.0',
    })
    writeArtifact(
      tmpDir,
      'skill_tree.yaml',
      `
library:
  name: '@example/lib'
  version: '1.2.0'
skills:
  - name: 'Core'
    slug: 'core'
    path: 'skills/core/SKILL.md'
    package: '@example/lib'
`,
    )
    mockFetchNotOk()

    const report = await checkStaleness(tmpDir, '@example/lib')

    expect(report.signals).toEqual([
      expect.objectContaining({
        type: 'artifact-library-version-drift',
        skill: 'core',
        needsReview: true,
      }),
    ])
  })

  it('flags artifact parse warnings as review signals', async () => {
    writeArtifact(tmpDir, 'skill_tree.yaml', 'skills:\n  - name: [broken\n')
    mockFetchNotOk()

    const report = await checkStaleness(tmpDir, '@example/lib')

    expect(report.signals).toEqual([
      expect.objectContaining({
        type: 'artifact-parse-warning',
        needsReview: true,
      }),
    ])
  })

  it('uses the workspace artifact root for package-scoped artifact paths', async () => {
    const packageDir = join(tmpDir, 'packages', 'router')
    writeSkill(packageDir, 'routing', {
      name: 'routing',
      description: 'Routing',
      library_version: '1.0.0',
    })
    writeArtifact(
      tmpDir,
      'skill_tree.yaml',
      `
library:
  name: '@tanstack/router'
  version: '1.0.0'
skills:
  - name: 'Routing'
    slug: 'routing'
    path: 'packages/router/skills/routing/SKILL.md'
    package: 'packages/router'
`,
    )
    mockFetchNotOk()

    const report = await checkStaleness(packageDir, '@tanstack/router', tmpDir)

    expect(report.signals).toEqual([])
  })

  it('reads library_version from a SKILL.md saved with a byte-order mark', async () => {
    const skillDir = join(tmpDir, 'skills', 'core')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '﻿---\nname: core\nlibrary_version: 1.0.0\n---\n# Skill\n',
    )
    mockFetchVersion('9.0.0')

    const report = await checkStaleness(tmpDir, '@example/lib')

    expect(report.skillVersion).toBe('1.0.0')
    expect(report.versionDrift).toBe('major')
  })

  it('ignores non-string frontmatter sources instead of crashing on artifact comparison', async () => {
    writeSkill(tmpDir, 'core', {
      name: 'core',
      description: 'Core',
      sources: [1, 2],
    })
    writeArtifact(
      tmpDir,
      'skill_tree.yaml',
      `
skills:
  - name: 'Core'
    slug: 'core'
    path: 'skills/core/SKILL.md'
    sources:
      - 'docs/core.md'
`,
    )
    mockFetchNotOk()

    const report = await checkStaleness(tmpDir, '@example/lib')

    expect(report.signals).toEqual([
      expect.objectContaining({ type: 'artifact-source-drift', skill: 'core' }),
    ])
  })

  it('flags a versioned skill when the current version cannot be determined', async () => {
    writeSkill(tmpDir, 'core', {
      name: 'core',
      description: 'Core',
      library_version: '1.0.0',
    })
    mockFetchNotOk()

    const report = await checkStaleness(tmpDir, '@example/lib')

    const skill = requireFirstSkill(report)
    expect(skill.needsReview).toBe(true)
    expect(skill.reasons.join(' ')).toContain('could not be determined')
  })

  it('flags a library_version that YAML reads as a number', async () => {
    writeSkill(tmpDir, 'core', {
      name: 'core',
      description: 'Core',
      library_version: '1.0',
    })
    mockFetchVersion('3.0.0')

    const report = await checkStaleness(tmpDir, '@example/lib')

    const skill = requireFirstSkill(report)
    expect(skill.needsReview).toBe(true)
    expect(skill.reasons.join(' ')).toContain('quote')
  })

  it('reports the largest drift across all versioned skills', async () => {
    writeSkill(tmpDir, 'a', {
      name: 'a',
      description: 'Near',
      library_version: '3.9.0',
    })
    writeSkill(tmpDir, 'b', {
      name: 'b',
      description: 'Far',
      library_version: '1.0.0',
    })
    mockFetchVersion('3.9.5')

    const report = await checkStaleness(tmpDir, '@example/lib')

    expect(report.versionDrift).toBe('major')
    expect(report.skillVersion).toBe('1.0.0')
  })

  describe('with review state', () => {
    let repo: string

    function git(...args: Array<string>): void {
      execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
        cwd: repo,
        stdio: 'ignore',
      })
    }

    function writeRepoFile(path: string, content: string): void {
      mkdirSync(dirname(join(repo, path)), { recursive: true })
      writeFileSync(join(repo, path), content)
    }

    function writeRepoSkill(name: string, source: string): void {
      writeRepoFile(
        `skills/${name}/SKILL.md`,
        `---\nname: ${name}\ndescription: ${name}\nlibrary_version: 1.0.0\nsources:\n  - ${source}\n---\n# ${name}\n`,
      )
    }

    function recordReviewOutcomes(): void {
      const report = createReview(repo)
      for (const item of report.items) {
        item.outcome = 'no-change'
        item.reason = 'Compared the source with the skill.'
        item.evidence = ['src/api.ts']
      }
      recordReview(repo, report)
    }

    beforeEach(() => {
      repo = join(tmpDir, 'repo')
      mkdirSync(repo)
      git('init', '-q')
      git('config', 'core.excludesFile', join(repo, '.no-global-excludes'))
      git('config', 'user.name', 'Fixture')
      git('config', 'user.email', 'fixture@example.invalid')
      writeRepoFile(
        'package.json',
        '{"name":"@example/lib","version":"1.0.0"}\n',
      )
      writeRepoFile('src/api.ts', 'export const fetchUser = 1\n')
      writeRepoSkill('core', 'src/api.ts')
      git('add', '.')
      git('commit', '-qm', 'fixture')
    })

    it('flags a source renamed at the same version once review was recorded', async () => {
      recordReviewOutcomes()

      const upToDate = await checkStaleness(repo)
      expect(upToDate.skills).toEqual([
        { name: 'core', reasons: [], needsReview: false },
      ])

      writeRepoFile('src/api.ts', 'export const loadUser = 1\n')

      const report = await checkStaleness(repo)
      expect(report.versionDrift).toBeNull()
      expect(report.skills).toEqual([
        {
          name: 'core',
          reasons: ['changed since last review (src/api.ts)'],
          needsReview: true,
        },
      ])
    })

    it('flags a skill that has no recorded review', async () => {
      recordReviewOutcomes()
      writeRepoFile('src/other.ts', 'export const other = 1\n')
      writeRepoSkill('added', 'src/other.ts')

      const report = await checkStaleness(repo)

      expect(report.skills).toEqual([
        {
          name: 'added',
          reasons: ['no review is recorded for this skill'],
          needsReview: true,
        },
        { name: 'core', reasons: [], needsReview: false },
      ])
    })

    it('names review state that cannot be checked', async () => {
      writeRepoFile('.intent/review-state.json', '{not json')

      const report = await checkStaleness(repo)

      expect(report.signals).toEqual([
        expect.objectContaining({
          type: 'review-state-unreadable',
          needsReview: true,
          reasons: [expect.stringContaining('Invalid review state')],
        }),
      ])
    })

    it('does not flag a source change when no review state exists', async () => {
      writeRepoFile('src/api.ts', 'export const loadUser = 1\n')

      const report = await checkStaleness(repo)

      expect(report.skills).toEqual([
        { name: 'core', reasons: [], needsReview: false },
      ])
    })
  })

  it('reads artifacts from skills/_artifacts in a standalone package', async () => {
    writeSkill(tmpDir, 'core', {
      name: 'core',
      description: 'Core',
      sources: ['docs/current.md'],
    })
    const artifactsDir = join(tmpDir, 'skills', '_artifacts')
    mkdirSync(artifactsDir, { recursive: true })
    writeFileSync(
      join(artifactsDir, 'skill_tree.yaml'),
      `
skills:
  - name: 'Core'
    slug: 'core'
    path: 'skills/core/SKILL.md'
    sources:
      - 'docs/other.md'
`,
    )
    mockFetchNotOk()

    const report = await checkStaleness(tmpDir, '@example/lib')

    expect(report.signals).toEqual([
      expect.objectContaining({ type: 'artifact-source-drift', skill: 'core' }),
    ])
  })

  it('checks a tree-declared skill that lives outside skills/', async () => {
    const guideDir = join(tmpDir, 'guides', 'guide')
    mkdirSync(guideDir, { recursive: true })
    writeFileSync(
      join(guideDir, 'SKILL.md'),
      '---\nname: guide\nlibrary_version: 1.0.0\n---\n# Guide\n',
    )
    writeArtifact(
      tmpDir,
      'skill_tree.yaml',
      `
skills:
  - name: 'Guide'
    slug: 'guide'
    path: 'guides/guide/SKILL.md'
`,
    )
    mockFetchVersion('2.0.0')

    const report = await checkStaleness(tmpDir, '@example/lib')

    expect(report.signals).toEqual([])
    expect(report.versionDrift).toBe('major')
    expect(requireFirstSkill(report).name).toBe('guides/guide')
  })

  it('flags a tree skill whose SKILL.md is a directory as missing', async () => {
    mkdirSync(join(tmpDir, 'guides', 'guide', 'SKILL.md'), { recursive: true })
    writeArtifact(
      tmpDir,
      'skill_tree.yaml',
      `
skills:
  - name: 'Guide'
    slug: 'guide'
    path: 'guides/guide/SKILL.md'
`,
    )
    mockFetchNotOk()

    const report = await checkStaleness(tmpDir, '@example/lib')

    expect(report.signals).toEqual([
      expect.objectContaining({ type: 'artifact-skill-missing' }),
    ])
  })

  it('reports an artifact parse warning once with a path relative to the artifact root', async () => {
    const packageNames = ['alpha', 'beta', 'gamma']
    for (const name of packageNames) {
      writeSkill(join(tmpDir, 'packages', name), 'core', {
        name: 'core',
        description: 'Core',
      })
    }
    writeArtifact(tmpDir, 'skill_tree.yaml', 'skills:\n  - name: [broken\n')
    mockFetchNotOk()
    const artifacts = readIntentArtifacts(tmpDir)

    const reports = await Promise.all(
      packageNames.map((name) =>
        checkStaleness(join(tmpDir, 'packages', name), name, tmpDir, {
          artifacts,
        }),
      ),
    )

    const warnings = reports
      .flatMap((report) => report.signals)
      .filter((signal) => signal.type === 'artifact-parse-warning')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.subject).toBe('_artifacts/skill_tree.yaml')
    expect(JSON.stringify(warnings)).not.toContain(tmpDir)
  })

  it.each([
    ['1.0', '1.0.0'],
    ['v1.2.0', '1.2.0'],
  ])(
    'does not flag artifact version %s against SKILL.md version %s',
    async (artifactVersion, skillVersion) => {
      writeSkill(tmpDir, 'core', {
        name: 'core',
        description: 'Core',
        library_version: skillVersion,
      })
      writeArtifact(
        tmpDir,
        'skill_tree.yaml',
        `
library:
  name: '@example/lib'
  version: '${artifactVersion}'
skills:
  - name: 'Core'
    slug: 'core'
    path: 'skills/core/SKILL.md'
`,
      )
      mockFetchVersion('2.0.0')

      const report = await checkStaleness(tmpDir, '@example/lib')

      expect(report.signals).toEqual([])
    },
  )
})
