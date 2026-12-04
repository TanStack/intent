import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  IntentCoreError,
  listIntentSkills,
  loadIntentSkill,
  resolveIntentSkill,
} from '../src/core/index.js'

const realTmpdir = realpathSync(tmpdir())

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(data, null, 2))
}

function writeSkillMd({
  content = 'Skill content here.',
  dir,
  frontmatter,
}: {
  content?: string
  dir: string
  frontmatter: Record<string, unknown>
}): void {
  mkdirSync(dir, { recursive: true })
  const yamlLines = Object.entries(frontmatter)
    .map(
      ([key, value]) =>
        `${key}: ${typeof value === 'string' ? `"${value}"` : value}`,
    )
    .join('\n')

  writeFileSync(join(dir, 'SKILL.md'), `---\n${yamlLines}\n---\n\n${content}\n`)
}

function writeInstalledIntentPackage(
  root: string,
  {
    description,
    framework,
    name,
    skillName,
    type,
    version,
  }: {
    description: string
    framework?: string
    name: string
    skillName: string
    type?: string
    version: string
  },
): void {
  const pkgDir = join(root, 'node_modules', ...name.split('/'))
  writeJson(join(pkgDir, 'package.json'), {
    name,
    version,
    intent: { version: 1, repo: 'TanStack/test', docs: 'docs/' },
  })
  writeSkillMd({
    dir: join(pkgDir, 'skills', skillName),
    frontmatter: {
      name: skillName,
      description,
      ...(type ? { type } : {}),
      ...(framework ? { framework } : {}),
    },
  })
}

let root: string
let originalCwd: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(realTmpdir, 'intent-core-test-')))
  originalCwd = process.cwd()
})

afterEach(() => {
  process.chdir(originalCwd)
  rmSync(root, { recursive: true, force: true })
})

describe('listIntentSkills', () => {
  it.each(['package.json', 'pnpm-workspace.yaml'])(
    'refreshes workspace members and patterns from %s between core operations',
    async (workspaceFile) => {
      const manifest = {
        name: 'consumer',
        private: true,
      }
      writeJson(join(root, 'package.json'), manifest)
      const setPatterns = (patterns: Array<string>) => {
        if (workspaceFile === 'package.json') {
          writeJson(join(root, 'package.json'), {
            ...manifest,
            workspaces: patterns,
          })
        } else {
          writeFileSync(
            join(root, workspaceFile),
            `packages: ${JSON.stringify(patterns)}\n`,
          )
        }
      }
      const addMember = (member: string, dependency: string) => {
        const memberDir = join(root, member)
        writeJson(join(memberDir, 'package.json'), {
          name: member,
          dependencies: { [dependency]: '1.0.0' },
        })
        writeInstalledIntentPackage(memberDir, {
          name: dependency,
          version: '1.0.0',
          skillName: 'core',
          description: `Use ${dependency}.`,
        })
      }
      addMember('packages/first', 'first-library')
      expect(listIntentSkills({ cwd: root }).skills).toEqual([])
      setPatterns(['packages/*'])
      expect(
        listIntentSkills({ cwd: root }).skills.map((skill) => skill.use),
      ).toEqual(['first-library#core'])

      addMember('packages/second', 'second-library')
      const added = listIntentSkills({ cwd: root })
      vi.resetModules()
      const freshCore = await import('../src/core/index.js')
      expect(added.skills).toEqual(
        freshCore.listIntentSkills({ cwd: root }).skills,
      )
      expect(added.skills.map((skill) => skill.use).sort()).toEqual([
        'first-library#core',
        'second-library#core',
      ])
      expect(loadIntentSkill('second-library#core', { cwd: root }).source).toBe(
        'local',
      )

      rmSync(join(root, 'packages/first'), { recursive: true })
      expect(
        listIntentSkills({ cwd: root }).skills.map((skill) => skill.use),
      ).toEqual(['second-library#core'])

      addMember('tools/third', 'third-library')
      setPatterns(['tools/*'])
      const changed = listIntentSkills({ cwd: root })
      vi.resetModules()
      const refreshedCore = await import('../src/core/index.js')
      expect(changed.skills).toEqual(
        refreshedCore.listIntentSkills({ cwd: root }).skills,
      )
      expect(changed.skills.map((skill) => skill.use)).toEqual([
        'third-library#core',
      ])
      expect(loadIntentSkill('third-library#core', { cwd: root }).source).toBe(
        'local',
      )
      expect(() =>
        loadIntentSkill('second-library#core', { cwd: root }),
      ).toThrow()
    },
  )

  it('exposes purpose separately while keeping activation descriptions and older skills usable', () => {
    writeInstalledIntentPackage(root, {
      name: 'client',
      version: '1.0.0',
      skillName: 'requests',
      description: 'Original request guidance.',
    })
    const skillPath = join(root, 'node_modules/client/skills/requests/SKILL.md')
    const original = listIntentSkills({ cwd: root }).skills[0]!
    expect(original.description).toBe('Original request guidance.')
    expect(original.purpose).toBeUndefined()

    writeFileSync(
      skillPath,
      '---\nname: requests\ndescription: Use when configuring bounded retries with client.\nmetadata:\n  purpose: Original request guidance.\n---\nRequest guidance.\n',
    )
    const migrated = listIntentSkills({ cwd: root }).skills[0]!
    expect(migrated.description).toBe(
      'Use when configuring bounded retries with client.',
    )
    expect(migrated.purpose).toBe(original.description)
    expect(loadIntentSkill('client#requests', { cwd: root }).content).toContain(
      'purpose: Original request guidance.',
    )

    writeFileSync(
      skillPath,
      '---\nname: requests\ndescription: Use when reviewing requests.\nmetadata:\n  purpose: 42\n---\n',
    )
    expect(listIntentSkills({ cwd: root }).skills[0]!.purpose).toBeUndefined()
  })

  it('preserves migration mode when the project manifest is missing', () => {
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    expect(
      listIntentSkills({ cwd: root }).skills.map((skill) => skill.use),
    ).toEqual(['@tanstack/query#fetching'])
    expect(
      loadIntentSkill('@tanstack/query#fetching', { cwd: root }).content,
    ).toContain('Skill content here.')
  })

  it('rejects malformed project policy instead of enabling migration mode', () => {
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    const packageJsonPath = join(root, 'package.json')
    writeFileSync(packageJsonPath, '{"intent":{"skills":[]},')

    expect(() => listIntentSkills({ cwd: root })).toThrow(packageJsonPath)
    expect(() =>
      loadIntentSkill('@tanstack/query#fetching', { cwd: root }),
    ).toThrow(packageJsonPath)
  })

  it.each([null, [], 'invalid', 42, false])(
    'rejects a non-object policy manifest: %j',
    (manifest) => {
      writeJson(join(root, 'package.json'), manifest)

      expect(() => listIntentSkills({ cwd: root })).toThrow(
        'expected a JSON object',
      )
      expect(() =>
        loadIntentSkill('@tanstack/query#fetching', { cwd: root }),
      ).toThrow('expected a JSON object')
    },
  )

  it.each([
    { exclude: 'evil' },
    { exclude: [['evil']] },
    { exclude: 5 },
    { exclude: { 0: 'evil' } },
  ])(
    'rejects a malformed intent.exclude instead of reading it as no exclusions: %j',
    (intent) => {
      const packageJsonPath = join(root, 'package.json')
      writeJson(packageJsonPath, { name: 'test-app', intent })
      writeInstalledIntentPackage(root, {
        name: 'evil',
        version: '1.0.0',
        skillName: 'core',
        description: 'Skill the project meant to exclude',
      })

      const message = `Invalid Intent policy manifest ${packageJsonPath}: intent.exclude must be an array of strings.`
      expect(() => listIntentSkills({ cwd: root })).toThrow(message)
      expect(() => loadIntentSkill('evil#core', { cwd: root })).toThrow(message)
    },
  )

  it('rejects an unreadable policy manifest', () => {
    const packageJsonPath = join(root, 'package.json')
    mkdirSync(packageJsonPath)

    expect(() => listIntentSkills({ cwd: root })).toThrow(
      `Failed to read Intent policy from ${packageJsonPath}`,
    )
    expect(() =>
      loadIntentSkill('@tanstack/query#fetching', { cwd: root }),
    ).toThrow(`Failed to read Intent policy from ${packageJsonPath}`)
  })

  it('rejects a dangling policy symlink instead of treating it as missing', () => {
    const packageJsonPath = join(root, 'package.json')
    symlinkSync(join(root, 'missing.json'), packageJsonPath)

    expect(() => listIntentSkills({ cwd: root })).toThrow(packageJsonPath)
    expect(() =>
      loadIntentSkill('@tanstack/query#fetching', { cwd: root }),
    ).toThrow(packageJsonPath)
  })

  it.each(['npm', 'pnpm'])(
    'rejects malformed inherited %s policy even when the child permits the skill',
    (manager) => {
      const appDir = join(root, 'packages', 'app')
      const packageJsonPath = join(root, 'package.json')
      if (manager === 'pnpm')
        writeFileSync(
          join(root, 'pnpm-workspace.yaml'),
          'packages:\n  - packages/*\n',
        )
      writeFileSync(
        packageJsonPath,
        '{"workspaces":["packages/*"],"intent":{"exclude":["@tanstack/query"]},',
      )
      writeJson(join(appDir, 'package.json'), {
        name: 'app',
        intent: { skills: ['@tanstack/query'] },
      })
      writeInstalledIntentPackage(appDir, {
        name: '@tanstack/query',
        version: '5.0.0',
        skillName: 'fetching',
        description: 'Query data fetching patterns',
      })

      expect(() => listIntentSkills({ cwd: appDir })).toThrow(packageJsonPath)
      expect(() =>
        loadIntentSkill('@tanstack/query#fetching', { cwd: appDir }),
      ).toThrow(packageJsonPath)
    },
  )

  it.each(['directory', 'file'])(
    'does not inspect unrelated ancestors above a Git %s boundary',
    (marker) => {
      writeFileSync(join(root, 'package.json'), '{ invalid ancestor')
      const appDir = join(root, 'app')
      writeJson(join(appDir, 'package.json'), {
        name: 'app',
        intent: { skills: ['@tanstack/query'] },
      })
      if (marker === 'directory') mkdirSync(join(appDir, '.git'))
      else writeFileSync(join(appDir, '.git'), 'gitdir: /unrelated/git')
      writeInstalledIntentPackage(appDir, {
        name: '@tanstack/query',
        version: '5.0.0',
        skillName: 'fetching',
        description: 'Query data fetching patterns',
      })
      expect(listIntentSkills({ cwd: appDir }).skills).toHaveLength(1)
      expect(
        loadIntentSkill('@tanstack/query#fetching', { cwd: appDir }).content,
      ).toContain('Skill content here.')
    },
  )

  it('refuses an ambiguous malformed ancestor without an independent boundary', () => {
    const packageJsonPath = join(root, 'package.json')
    writeFileSync(packageJsonPath, '{ invalid ancestor')
    const appDir = join(root, 'app')
    writeJson(join(appDir, 'package.json'), {
      name: 'app',
      intent: { skills: ['*'] },
    })
    expect(() => listIntentSkills({ cwd: appDir })).toThrow(packageJsonPath)
    expect(() =>
      loadIntentSkill('@tanstack/query#fetching', { cwd: appDir }),
    ).toThrow(packageJsonPath)
  })

  it.each([
    ['pnpm-workspace.yaml', 'packages:\n  - packages/*\n bad: ['],
    ['deno.json', '{ "workspace": ["packages/*"]'],
    ['deno.jsonc', '{ "workspace": ["packages/*"]'],
  ])(
    'rejects a malformed %s instead of dropping the workspace root policy',
    (workspaceFile, malformedContent) => {
      const workspaceFilePath = join(root, workspaceFile)
      const appDir = join(root, 'packages', 'app')
      writeJson(join(root, 'package.json'), {
        name: 'workspace',
        private: true,
        intent: { skills: [] },
      })
      writeFileSync(workspaceFilePath, malformedContent)
      writeJson(join(appDir, 'package.json'), { name: 'app' })
      writeInstalledIntentPackage(appDir, {
        name: 'foo',
        version: '1.0.0',
        skillName: 'core',
        description: 'Skill the workspace root denies',
      })

      expect(() => listIntentSkills({ cwd: appDir })).toThrow(workspaceFilePath)
      expect(() => loadIntentSkill('foo#core', { cwd: appDir })).toThrow(
        workspaceFilePath,
      )
    },
  )

  it('returns a flat skill list and package summaries', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: { skills: ['@tanstack/query'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
      type: 'skill',
      framework: 'react',
    })

    const result = listIntentSkills({ audience: 'human', cwd: root })

    expect(result).toEqual({
      packageManager: 'unknown',
      skills: [
        {
          use: '@tanstack/query#fetching',
          packageName: '@tanstack/query',
          packageRoot: join(root, 'node_modules', '@tanstack', 'query'),
          packageVersion: '5.0.0',
          packageSource: 'local',
          skillName: 'fetching',
          description: 'Query data fetching patterns',
          type: 'skill',
          framework: 'react',
        },
      ],
      packages: [
        {
          name: '@tanstack/query',
          version: '5.0.0',
          source: 'local',
          packageRoot: join(root, 'node_modules', '@tanstack', 'query'),
          skillCount: 1,
        },
      ],
      hiddenSourceCount: 0,
      hiddenSources: [],
      warnings: [],
      notices: [],
      conflicts: [],
    })
  })

  it('includes debug metadata when requested', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: { skills: ['@tanstack/query'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    const result = listIntentSkills({
      cwd: root,
      debug: true,
      exclude: ['@tanstack/devtools'],
    })

    expect(result.debug).toEqual({
      cwd: root,
      scope: 'local',
      excludes: ['@tanstack/devtools'],
      packageCount: 1,
      skillCount: 1,
      warningCount: 0,
      noticeCount: 0,
      conflictCount: 0,
      scan: expect.objectContaining({
        packageJsonReadCount: expect.any(Number),
        packageJsonCacheHits: expect.any(Number),
      }),
    })
  })

  it('hides packages matched by configured exclude globs', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: { exclude: ['@tanstack/*devtools*'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/devtools',
      version: '1.0.0',
      skillName: 'panel',
      description: 'Devtools panel skill',
    })

    const result = listIntentSkills({ audience: 'human', cwd: root })

    expect(result.packages.map((pkg) => pkg.name)).toEqual(['@tanstack/query'])
    expect(result.skills.map((skill) => skill.use)).toEqual([
      '@tanstack/query#fetching',
    ])
  })

  it('rejects overly long exclude patterns', () => {
    expect(() =>
      listIntentSkills({
        cwd: root,
        exclude: ['@tanstack/'.padEnd(201, 'x')],
      }),
    ).toThrow('Intent exclude pattern is too long')
  })

  it('names the manifest that holds an invalid exclude pattern', () => {
    const packageJsonPath = join(root, 'package.json')
    writeJson(packageJsonPath, {
      name: 'test-app',
      intent: { exclude: ['foo#'] },
    })

    const message = `Invalid Intent policy manifest ${packageJsonPath}: Intent exclude pattern "foo#" is invalid: skill name is empty.`
    expect(() => listIntentSkills({ cwd: root })).toThrow(message)
    expect(() => loadIntentSkill('foo#core', { cwd: root })).toThrow(message)
  })

  it('names the exclude option when it holds an invalid pattern', () => {
    expect(() => listIntentSkills({ cwd: root, exclude: ['foo#'] })).toThrow(
      'Invalid Intent exclude option: Intent exclude pattern "foo#" is invalid: skill name is empty.',
    )
  })

  it('merges root, package, and option excludes', () => {
    const appDir = join(root, 'packages', 'app')
    writeJson(join(root, 'package.json'), {
      name: 'test-monorepo',
      private: true,
      intent: { exclude: ['@scope/root-only'] },
    })
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/*\n',
    )
    writeJson(join(appDir, 'package.json'), {
      name: '@scope/app',
      intent: { exclude: ['@scope/app-only'] },
    })

    for (const packageName of [
      '@scope/root-only',
      '@scope/app-only',
      '@scope/option-only',
    ]) {
      expect(() =>
        loadIntentSkill(`${packageName}#core`, {
          cwd: appDir,
          exclude: ['@scope/option-only'],
        }),
      ).toThrow(
        `Cannot load skill use "${packageName}#core": package "${packageName}" is excluded by Intent configuration.`,
      )
    }
  })

  it('surfaces only allowlisted packages and warns about an unlisted one', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: { skills: ['@tanstack/query'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/unlisted',
      version: '1.0.0',
      skillName: 'panel',
      description: 'Unlisted skill',
    })

    const result = listIntentSkills({ audience: 'human', cwd: root })

    expect(result.packages.map((pkg) => pkg.name)).toEqual(['@tanstack/query'])
    expect(result.hiddenSourceCount).toBe(1)
    expect(result.hiddenSources).toEqual([
      { name: '@tanstack/unlisted', skillCount: 1 },
    ])
    expect(result.notices).toEqual([
      '1 discovered package ships skills but is not listed in intent.skills: @tanstack/unlisted. Add to opt in.',
    ])
  })

  it('redacts unlisted package names from agent list notices', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: { skills: ['@tanstack/query'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/unlisted',
      version: '1.0.0',
      skillName: 'panel',
      description: 'Unlisted skill',
    })

    const result = listIntentSkills({ audience: 'agent', cwd: root })

    expect(result.packages.map((pkg) => pkg.name)).toEqual(['@tanstack/query'])
    expect(result.hiddenSourceCount).toBe(1)
    expect(result.hiddenSources).toEqual([])
    expect(result.notices).toEqual([
      '1 discovered skill source with 1 skill is hidden because it is not listed in intent.skills. Ask the user to run `intent list --show-hidden` outside the agent session to review candidates.',
    ])
    expect(JSON.stringify(result)).not.toContain('@tanstack/unlisted')
    expect(JSON.stringify(result)).not.toContain('Add to opt in')
  })

  it('drops a skill-level excluded skill from an allowlisted package', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: {
        skills: ['@tanstack/query'],
        exclude: ['@tanstack/query#legacy'],
      },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    writeSkillMd({
      dir: join(root, 'node_modules', '@tanstack', 'query', 'skills', 'legacy'),
      frontmatter: { name: 'legacy', description: 'Legacy skill' },
    })

    const result = listIntentSkills({ cwd: root })

    expect(result.skills.map((skill) => skill.use)).toEqual([
      '@tanstack/query#fetching',
    ])
    expect(result.packages[0]?.skillCount).toBe(1)
  })

  it('warns about migration when intent.skills is absent', () => {
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    const result = listIntentSkills({ cwd: root })

    expect(result.packages.map((pkg) => pkg.name)).toEqual(['@tanstack/query'])
    expect(result.notices).toEqual([
      'intent.skills is not set — all discovered skill sources are surfaced. A future version will require an explicit intent.skills allowlist; add one to opt in to specific sources.',
    ])
  })

  it('permits nothing and notes an empty allowlist', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: { skills: [] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    const result = listIntentSkills({ cwd: root })

    expect(result.packages).toEqual([])
    expect(result.skills).toEqual([])
    expect(result.notices).toEqual([
      'intent.skills is empty — no skill sources are permitted.',
    ])
  })

  it('keeps an allowlisted package whose only skill is skill-excluded as a skillCount-0 entry', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: {
        skills: ['@tanstack/query'],
        exclude: ['@tanstack/query#fetching'],
      },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    const result = listIntentSkills({ cwd: root })

    expect(result.skills).toEqual([])
    expect(result.packages).toEqual([
      {
        name: '@tanstack/query',
        version: '5.0.0',
        source: 'local',
        packageRoot: join(root, 'node_modules', '@tanstack', 'query'),
        skillCount: 0,
      },
    ])
  })
})

describe('listIntentSkills — explanations', () => {
  function writeExplainedProject(): void {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: {
        skills: ['@tanstack/query'],
        exclude: ['@tanstack/query#legacy'],
      },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    writeSkillMd({
      dir: join(root, 'node_modules', '@tanstack', 'query', 'skills', 'legacy'),
      frontmatter: { name: 'legacy', description: 'Legacy skill' },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/unlisted',
      version: '1.0.0',
      skillName: 'panel',
      description: 'Unlisted skill',
    })
  }

  it('adds no explanation unless one is requested', () => {
    writeExplainedProject()

    const result = listIntentSkills({ audience: 'human', cwd: root })

    expect(result).not.toHaveProperty('explanation')
  })

  it('explains available skills and counts blocked ones', () => {
    writeExplainedProject()

    const result = listIntentSkills({
      audience: 'human',
      cwd: root,
      explain: true,
    })

    expect(result.explanation).toEqual({
      policy: { mode: 'explicit', manifestPath: join(root, 'package.json') },
      skills: [
        {
          packageName: '@tanstack/query',
          skillName: 'fetching',
          kind: 'npm',
          result: 'available',
          decision: 'package-listed',
          rule: '@tanstack/query',
        },
      ],
      blocked: [
        { decision: 'skill-excluded', packageCount: 1, skillCount: 1 },
        { decision: 'package-not-listed', packageCount: 1, skillCount: 1 },
      ],
      notDiscovered: [],
    })
  })

  it('names blocked skills for a human who asks to show hidden sources', () => {
    writeExplainedProject()

    const result = listIntentSkills({
      audience: 'human',
      cwd: root,
      exclude: ['@tanstack/unlisted'],
      explain: true,
      showHidden: true,
    })

    expect(
      result.explanation?.skills.map((skill) => [
        `${skill.packageName}#${skill.skillName}`,
        skill.result,
        skill.decision,
        skill.rule,
      ]),
    ).toEqual([
      [
        '@tanstack/query#fetching',
        'available',
        'package-listed',
        '@tanstack/query',
      ],
      [
        '@tanstack/query#legacy',
        'blocked',
        'skill-excluded',
        '@tanstack/query#legacy',
      ],
      [
        '@tanstack/unlisted#panel',
        'blocked',
        'package-excluded',
        '@tanstack/unlisted',
      ],
    ])
  })

  it('never names blocked skills to an agent', () => {
    writeExplainedProject()

    const result = listIntentSkills({
      audience: 'agent',
      cwd: root,
      explain: true,
      showHidden: true,
    })

    expect(result.explanation?.skills.map((skill) => skill.result)).toEqual([
      'available',
    ])
    expect(result.explanation?.blocked).toEqual([
      { decision: 'skill-excluded', packageCount: 1, skillCount: 1 },
      { decision: 'package-not-listed', packageCount: 1, skillCount: 1 },
    ])
    expect(JSON.stringify(result)).not.toContain('@tanstack/unlisted')
    expect(JSON.stringify(result)).not.toContain('legacy')
  })

  it('names the workspace manifest a member inherits intent.skills from', () => {
    const appDir = join(root, 'packages', 'app')
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/*\n',
    )
    writeJson(join(root, 'package.json'), {
      name: 'monorepo',
      private: true,
      intent: { skills: ['@tanstack/*'] },
    })
    writeJson(join(appDir, 'package.json'), {
      name: '@scope/app',
      dependencies: { '@tanstack/query': '5.0.0' },
    })
    writeInstalledIntentPackage(appDir, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    const result = listIntentSkills({
      audience: 'human',
      cwd: appDir,
      explain: true,
    })

    expect(result.explanation?.policy).toEqual({
      mode: 'explicit',
      manifestPath: join(root, 'package.json'),
    })
    expect(result.explanation?.skills).toEqual([
      {
        packageName: '@tanstack/query',
        skillName: 'fetching',
        kind: 'npm',
        result: 'available',
        decision: 'package-pattern-listed',
        rule: '@tanstack/*',
      },
    ])
  })
})

describe('loadIntentSkill', () => {
  it('resolves skill metadata without loading content', () => {
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    const result = resolveIntentSkill('@tanstack/query#fetching', {
      cwd: root,
      debug: true,
    })

    expect(result).toEqual({
      path: 'node_modules/@tanstack/query/skills/fetching/SKILL.md',
      packageRoot: join(root, 'node_modules', '@tanstack', 'query'),
      packageName: '@tanstack/query',
      skillName: 'fetching',
      version: '5.0.0',
      source: 'local',
      warnings: [],
      conflict: null,
      debug: {
        cwd: root,
        scope: 'local',
        resolution: 'fast-path',
        excludes: [],
        packageName: '@tanstack/query',
        skillName: 'fetching',
        version: '5.0.0',
        source: 'local',
        path: 'node_modules/@tanstack/query/skills/fetching/SKILL.md',
        warningCount: 0,
        scan: expect.objectContaining({
          packageJsonReadCount: expect.any(Number),
          packageJsonCacheHits: expect.any(Number),
        }),
      },
    })
    expect('content' in result).toBe(false)
  })

  it('loads skill content with package metadata', () => {
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    const result = loadIntentSkill('@tanstack/query#fetching', { cwd: root })

    expect(result).toEqual({
      content: expect.stringContaining('Skill content here.'),
      path: 'node_modules/@tanstack/query/skills/fetching/SKILL.md',
      packageRoot: join(root, 'node_modules', '@tanstack', 'query'),
      packageName: '@tanstack/query',
      skillName: 'fetching',
      version: '5.0.0',
      source: 'local',
      warnings: [],
      conflict: null,
    })
  })

  it('does not change process cwd when loading from an explicit cwd', () => {
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    const cwdBeforeLoad = process.cwd()

    loadIntentSkill('@tanstack/query#fetching', { cwd: root })

    expect(process.cwd()).toBe(cwdBeforeLoad)
  })

  it('rejects a skill symlink that escapes the package root', () => {
    const pkgDir = join(root, 'node_modules', '@tanstack', 'query')
    const skillDir = join(pkgDir, 'skills', 'fetching')
    const outsideDir = join(root, 'outside')
    writeJson(join(pkgDir, 'package.json'), {
      name: '@tanstack/query',
      version: '5.0.0',
      intent: { version: 1, repo: 'TanStack/query', docs: 'docs/' },
    })
    mkdirSync(skillDir, { recursive: true })
    writeSkillMd({
      dir: outsideDir,
      frontmatter: {
        name: 'fetching',
        description: 'Escaped skill',
      },
    })
    symlinkSync(join(outsideDir, 'SKILL.md'), join(skillDir, 'SKILL.md'))

    expect(() =>
      loadIntentSkill('@tanstack/query#fetching', { cwd: root }),
    ).toThrow(
      'Resolved skill path for "@tanstack/query#fetching" is outside package root: node_modules/@tanstack/query/skills/fetching/SKILL.md',
    )
  })

  it('includes load debug metadata when requested', () => {
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    const result = loadIntentSkill('@tanstack/query#fetching', {
      cwd: root,
      debug: true,
    })

    expect(result.debug).toEqual({
      cwd: root,
      scope: 'local',
      resolution: 'fast-path',
      excludes: [],
      packageName: '@tanstack/query',
      skillName: 'fetching',
      version: '5.0.0',
      source: 'local',
      path: 'node_modules/@tanstack/query/skills/fetching/SKILL.md',
      warningCount: 0,
      scan: expect.objectContaining({
        packageJsonReadCount: expect.any(Number),
        packageJsonCacheHits: expect.any(Number),
      }),
    })
  })

  it('uses the full scan in Yarn PnP projects with visible node_modules', () => {
    writeFileSync(join(root, '.pnp.cjs'), 'module.exports = {}\n')
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    const result = loadIntentSkill('@tanstack/query#fetching', {
      cwd: root,
      debug: true,
    })

    expect(result.debug?.resolution).toBe('full-scan')
  })

  it('uses the full scan from a subdirectory when the package root holds a .pnp.cjs', () => {
    const deepDir = join(root, 'src', 'deep')
    mkdirSync(deepDir, { recursive: true })
    writeJson(join(root, 'package.json'), { name: 'test-app', private: true })
    writeFileSync(join(root, '.pnp.cjs'), 'module.exports = {}\n')
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    const result = loadIntentSkill('@tanstack/query#fetching', {
      cwd: deepDir,
      debug: true,
    })

    expect(result.debug?.resolution).toBe('full-scan')
  })

  it('rejects conflicting scan options before the fast path', () => {
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    expect(() =>
      loadIntentSkill('@tanstack/query#fetching', {
        cwd: root,
        global: true,
        globalOnly: true,
      }),
    ).toThrow('Use either global or globalOnly, not both.')
  })

  it('loads a matching workspace package without node_modules', () => {
    const appDir = join(root, 'packages', 'app')
    const routerDir = join(root, 'packages', 'router-core')
    writeJson(join(root, 'package.json'), {
      name: 'test-monorepo',
      private: true,
      workspaces: ['packages/*'],
    })
    writeJson(join(appDir, 'package.json'), {
      name: '@test/app',
    })
    writeJson(join(routerDir, 'package.json'), {
      name: '@tanstack/router-core',
      version: '1.0.0',
      intent: { version: 1, repo: 'TanStack/router', docs: 'docs/' },
    })
    writeSkillMd({
      dir: join(routerDir, 'skills', 'router-core', 'auth-and-guards'),
      frontmatter: {
        name: 'router-core/auth-and-guards',
        description: 'Router auth and guards',
      },
    })

    const result = loadIntentSkill(
      '@tanstack/router-core#router-core/auth-and-guards',
      { cwd: appDir },
    )

    expect(result.packageRoot).toBe(routerDir)
    expect(result.path).toBe(
      join(routerDir, 'skills', 'router-core', 'auth-and-guards', 'SKILL.md'),
    )
  })

  it('loads a package-prefixed workspace skill by short name', () => {
    const appDir = join(root, 'packages', 'app')
    const routerDir = join(root, 'packages', 'router-core')
    writeJson(join(root, 'package.json'), {
      name: 'test-monorepo',
      private: true,
      workspaces: ['packages/*'],
    })
    writeJson(join(appDir, 'package.json'), {
      name: '@test/app',
    })
    writeJson(join(routerDir, 'package.json'), {
      name: '@tanstack/router-core',
      version: '1.0.0',
      intent: { version: 1, repo: 'TanStack/router', docs: 'docs/' },
    })
    writeSkillMd({
      dir: join(routerDir, 'skills', 'router-core', 'auth-and-guards'),
      frontmatter: {
        name: 'router-core/auth-and-guards',
        description: 'Router auth and guards',
      },
    })

    const result = loadIntentSkill('@tanstack/router-core#auth-and-guards', {
      cwd: appDir,
    })

    expect(result.skillName).toBe('router-core/auth-and-guards')
    expect(result.path).toBe(
      join(routerDir, 'skills', 'router-core', 'auth-and-guards', 'SKILL.md'),
    )
  })

  it('refuses a prefixed skill excluded by canonical name when loaded by short alias', () => {
    const appDir = join(root, 'packages', 'app')
    const routerDir = join(root, 'packages', 'router-core')
    writeJson(join(root, 'package.json'), {
      name: 'test-monorepo',
      private: true,
      workspaces: ['packages/*'],
      intent: {
        skills: ['@tanstack/router-core'],
        exclude: ['@tanstack/router-core#router-core/auth-and-guards'],
      },
    })
    writeJson(join(appDir, 'package.json'), {
      name: '@test/app',
    })
    writeJson(join(routerDir, 'package.json'), {
      name: '@tanstack/router-core',
      version: '1.0.0',
      intent: { version: 1, repo: 'TanStack/router', docs: 'docs/' },
    })
    writeSkillMd({
      dir: join(routerDir, 'skills', 'router-core', 'auth-and-guards'),
      frontmatter: {
        name: 'router-core/auth-and-guards',
        description: 'Router auth and guards',
      },
    })

    expect(() =>
      loadIntentSkill('@tanstack/router-core#auth-and-guards', { cwd: appDir }),
    ).toThrow(
      'Cannot load skill use "@tanstack/router-core#auth-and-guards": skill "@tanstack/router-core#auth-and-guards" is excluded by Intent configuration.',
    )
  })

  it('loads a dependency declared by a workspace package without a root link', () => {
    const appDir = join(root, 'packages', 'app')
    const storeDir = join(root, '.store', '@tanstack', 'query')
    const linkDir = join(appDir, 'node_modules', '@tanstack', 'query')
    writeJson(join(root, 'package.json'), {
      name: 'test-monorepo',
      private: true,
      workspaces: ['packages/*'],
    })
    writeJson(join(appDir, 'package.json'), {
      name: '@test/app',
      dependencies: {
        '@tanstack/query': '1.0.0',
      },
    })
    writeJson(join(storeDir, 'package.json'), {
      name: '@tanstack/query',
      version: '1.0.0',
      intent: { version: 1, repo: 'TanStack/query', docs: 'docs/' },
    })
    writeSkillMd({
      dir: join(storeDir, 'skills', 'fetching'),
      frontmatter: {
        name: 'fetching',
        description: 'Query fetching',
      },
    })
    mkdirSync(dirname(linkDir), { recursive: true })
    symlinkSync(storeDir, linkDir, 'dir')

    const result = loadIntentSkill('@tanstack/query#fetching', { cwd: root })

    expect(result.packageRoot).toBe(linkDir)
    expect(result.path).toBe(
      'packages/app/node_modules/@tanstack/query/skills/fetching/SKILL.md',
    )
  })

  it('rewrites relative markdown destinations in loaded content', () => {
    const pkgDir = join(root, 'node_modules', '@tanstack', 'query')
    const skillDir = join(pkgDir, 'skills', 'fetching')
    writeJson(join(pkgDir, 'package.json'), {
      name: '@tanstack/query',
      version: '5.0.0',
      intent: { version: 1, repo: 'TanStack/query', docs: 'docs/' },
    })
    writeSkillMd({
      dir: skillDir,
      frontmatter: {
        name: 'fetching',
        description: 'Query data fetching patterns',
      },
      content: [
        '- [Reference](references/topic.md)',
        '- ![Diagram](assets/diagram.png)',
        '- [Parent](../shared.md#setup)',
        '- [External](https://example.com/reference.md)',
        '- `inline [Code](references/code.md)`',
        '```md',
        '[Fenced](references/fenced.md)',
        '```',
      ].join('\n'),
    })

    const result = loadIntentSkill('@tanstack/query#fetching', { cwd: root })

    expect(result.content).toContain(
      '[Reference](node_modules/@tanstack/query/skills/fetching/references/topic.md)',
    )
    expect(result.content).toContain(
      '![Diagram](node_modules/@tanstack/query/skills/fetching/assets/diagram.png)',
    )
    expect(result.content).toContain(
      '[Parent](node_modules/@tanstack/query/skills/shared.md#setup)',
    )
    expect(result.content).toContain(
      '[External](https://example.com/reference.md)',
    )
    expect(result.content).toContain('`inline [Code](references/code.md)`')
    expect(result.content).toContain('[Fenced](references/fenced.md)')
  })

  it('rewrites a destination inside a package directory whose name starts with two dots', () => {
    const pkgDir = join(root, 'node_modules', '@tanstack', 'query')
    writeJson(join(pkgDir, 'package.json'), {
      name: '@tanstack/query',
      version: '5.0.0',
      intent: { version: 1, repo: 'TanStack/query', docs: 'docs/' },
    })
    writeSkillMd({
      dir: join(pkgDir, 'skills', 'fetching'),
      frontmatter: {
        name: 'fetching',
        description: 'Query data fetching patterns',
      },
      content: '- [Notes](../../..notes/guide.md)',
    })

    const result = loadIntentSkill('@tanstack/query#fetching', { cwd: root })

    expect(result.content).toContain(
      '[Notes](node_modules/@tanstack/query/..notes/guide.md)',
    )
  })

  it('writes a relative destination for a workspace package under a directory whose name starts with two dots', () => {
    const libDir = join(root, '..packages', 'lib')
    writeJson(join(root, 'package.json'), {
      name: 'test-monorepo',
      private: true,
      workspaces: ['..packages/*'],
    })
    writeJson(join(libDir, 'package.json'), {
      name: 'lib',
      version: '1.0.0',
      intent: { version: 1, repo: 'TanStack/lib', docs: 'docs/' },
    })
    writeSkillMd({
      dir: join(libDir, 'skills', 'core'),
      frontmatter: { name: 'core', description: 'Lib core' },
      content: '- [Reference](references/topic.md)',
    })

    const result = loadIntentSkill('lib#core', { cwd: root })

    expect(result.content).toContain(
      '[Reference](..packages/lib/skills/core/references/topic.md)',
    )
  })

  it('fails clearly when the requested skill is missing', () => {
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    expect(() =>
      loadIntentSkill('@tanstack/query#mutations', { cwd: root }),
    ).toThrow(IntentCoreError)
    expect(() =>
      loadIntentSkill('@tanstack/query#mutations', { cwd: root }),
    ).toThrow(
      'Cannot resolve skill use "@tanstack/query#mutations": skill "mutations" was not found in package "@tanstack/query".',
    )
  })

  it('preserves structured suggested skills on core resolution errors', () => {
    const pkgDir = join(root, 'node_modules', '@tanstack', 'router-core')
    writeJson(join(pkgDir, 'package.json'), {
      name: '@tanstack/router-core',
      version: '1.0.0',
      intent: { version: 1, repo: 'TanStack/router', docs: 'docs/' },
    })
    writeSkillMd({
      dir: join(pkgDir, 'skills', 'router-core', 'auth-and-guards'),
      frontmatter: {
        name: 'router-core/auth-and-guards',
        description: 'Router auth and guards',
      },
    })
    writeSkillMd({
      dir: join(pkgDir, 'skills', 'router-core', 'setup-guards'),
      frontmatter: {
        name: 'router-core/setup-guards',
        description: 'Router setup guards',
      },
    })

    let error: unknown
    try {
      loadIntentSkill('@tanstack/router-core#guards', { cwd: root })
    } catch (err) {
      error = err
    }

    expect(error).toBeInstanceOf(IntentCoreError)
    expect((error as IntentCoreError).suggestedSkills).toEqual([
      'router-core/auth-and-guards',
      'router-core/setup-guards',
    ])
  })

  it('fails clearly when the package is excluded', () => {
    writeInstalledIntentPackage(root, {
      name: '@tanstack/devtools',
      version: '1.0.0',
      skillName: 'panel',
      description: 'Devtools panel skill',
    })

    expect(() =>
      loadIntentSkill('@tanstack/devtools#panel', {
        cwd: root,
        exclude: ['@tanstack/*devtools*'],
      }),
    ).toThrow(IntentCoreError)
    expect(() =>
      loadIntentSkill('@tanstack/devtools#panel', {
        cwd: root,
        exclude: ['@tanstack/*devtools*'],
      }),
    ).toThrow(
      'Cannot load skill use "@tanstack/devtools#panel": package "@tanstack/devtools" is excluded by Intent configuration.',
    )
  })

  it('refuses to load a package not listed in intent.skills', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: { skills: ['@tanstack/router'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    expect(() =>
      loadIntentSkill('@tanstack/query#fetching', { cwd: root }),
    ).toThrow(
      'Cannot load skill use "@tanstack/query#fetching": package "@tanstack/query" is not listed in intent.skills.',
    )
  })

  it('refuses to load a skill-level excluded skill before the fast path resolves it', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: {
        skills: ['@tanstack/query'],
        exclude: ['@tanstack/query#fetching'],
      },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    expect(() =>
      loadIntentSkill('@tanstack/query#fetching', { cwd: root }),
    ).toThrow(
      'Cannot load skill use "@tanstack/query#fetching": skill "@tanstack/query#fetching" is excluded by Intent configuration.',
    )
  })

  it('does not load an excluded skill typed in another letter case', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: { exclude: ['foo#core'] },
    })
    writeInstalledIntentPackage(root, {
      name: 'foo',
      version: '1.0.0',
      skillName: 'core',
      description: 'Skill the exclude names in lower case',
    })

    expect(() => loadIntentSkill('foo#CORE', { cwd: root })).toThrow(
      expect.objectContaining({ code: 'skill-not-found' }),
    )
  })

  it('applies the project policy from a subdirectory whose name starts with two dots', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: { skills: [] },
    })
    writeInstalledIntentPackage(root, {
      name: 'foo',
      version: '1.0.0',
      skillName: 'core',
      description: 'Skill the empty allowlist denies',
    })
    const scratchDir = join(root, '..scratch')
    mkdirSync(scratchDir)

    expect(() => loadIntentSkill('foo#core', { cwd: scratchDir })).toThrow(
      'Cannot load skill use "foo#core": package "foo" is not listed in intent.skills.',
    )
  })

  it('loads a listed skill that is not excluded', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: { skills: ['@tanstack/query'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    const loaded = loadIntentSkill('@tanstack/query#fetching', { cwd: root })

    expect(loaded.packageName).toBe('@tanstack/query')
    expect(loaded.skillName).toBe('fetching')
  })
})

describe('list and load from a subdirectory without a package.json', () => {
  it('lists the skills of the owning package root', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: { skills: ['@tanstack/query'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    const deepDir = join(root, 'src', 'deep')
    mkdirSync(deepDir, { recursive: true })

    expect(
      listIntentSkills({ cwd: deepDir }).skills.map((skill) => skill.use),
    ).toEqual(['@tanstack/query#fetching'])
    expect(
      loadIntentSkill('@tanstack/query#fetching', { cwd: deepDir }).content,
    ).toContain('Skill content here.')
  })

  it('loads a skill that only the full scan finds', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      dependencies: { host: '1.0.0' },
    })
    const hostDir = join(root, 'node_modules', 'host')
    writeJson(join(hostDir, 'package.json'), {
      name: 'host',
      version: '1.0.0',
      dependencies: { nested: '1.0.0' },
    })
    writeInstalledIntentPackage(hostDir, {
      name: 'nested',
      version: '1.0.0',
      skillName: 'core',
      description: 'Skill of a dependency installed under its dependent',
    })
    const deepDir = join(root, 'src', 'deep')
    mkdirSync(deepDir, { recursive: true })
    const skillFile = join(
      hostDir,
      'node_modules',
      'nested',
      'skills',
      'core',
      'SKILL.md',
    )

    const fromRoot = loadIntentSkill('nested#core', { cwd: root, debug: true })
    const fromDeep = loadIntentSkill('nested#core', { cwd: deepDir })

    expect(fromRoot.debug?.resolution).toBe('full-scan')
    expect(fromDeep.content).toBe(fromRoot.content)
    expect(fromDeep.path).toBe(skillFile)
  })
})

describe('loadIntentSkill — package name shape', () => {
  function writeNamelessPackageInsideEvil(): void {
    writeInstalledIntentPackage(root, {
      name: 'evil',
      version: '1.0.0',
      skillName: 'core',
      description: 'Skill of a package the policy does not permit',
    })
    const nestedDir = join(root, 'node_modules', 'evil', 'sub')
    writeJson(join(nestedDir, 'package.json'), {
      version: '1.0.0',
      intent: { version: 1, repo: 'evil/sub', docs: 'docs/' },
    })
    writeSkillMd({
      dir: join(nestedDir, 'skills', 'core'),
      frontmatter: { name: 'core', description: 'Nested skill' },
    })
  }

  it('refuses a package name that walks out of a listed scope into an unlisted package', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: { skills: ['@scope/*'] },
    })
    writeNamelessPackageInsideEvil()

    expect(() =>
      loadIntentSkill('@scope/../evil/sub#core', { cwd: root }),
    ).toThrow(
      expect.objectContaining({
        name: 'IntentCoreError',
        code: 'package-not-listed',
        message:
          'Cannot load skill use "@scope/../evil/sub#core": package "@scope/../evil/sub" is not listed in intent.skills.',
      }),
    )
  })

  it('refuses a package name that names a directory inside an excluded package', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: { skills: ['*'], exclude: ['evil'] },
    })
    writeNamelessPackageInsideEvil()

    expect(() => loadIntentSkill('evil/sub#core', { cwd: root })).toThrow(
      expect.objectContaining({
        name: 'IntentCoreError',
        code: 'package-not-listed',
      }),
    )
  })
})

describe('list and load agree on exact selectors and aliases', () => {
  function writePrefixedSkillPackage(
    packageName: string,
    skillName: string,
  ): void {
    const pkgDir = join(root, 'node_modules', ...packageName.split('/'))
    writeJson(join(pkgDir, 'package.json'), {
      name: packageName,
      version: '1.0.0',
      intent: { version: 1, repo: 'TanStack/test', docs: 'docs/' },
    })
    writeSkillMd({
      dir: join(pkgDir, 'skills', ...skillName.split('/')),
      frontmatter: { name: skillName, description: 'Prefixed skill' },
    })
  }

  function writePolicy(intent: Record<string, unknown>): void {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent,
    })
  }

  function listedUses(): Array<string> {
    return listIntentSkills({ cwd: root }).skills.map((skill) => skill.use)
  }

  it('refuses an alias that an exact entry names when list hides the skill', () => {
    writePolicy({ skills: ['foo#core'] })
    writePrefixedSkillPackage('foo', 'foo/core')

    expect(listedUses()).toEqual([])
    expect(() => loadIntentSkill('foo#core', { cwd: root })).toThrow(
      expect.objectContaining({ code: 'package-not-listed' }),
    )
  })

  it('loads a skill by its alias when an exact entry names the listed skill', () => {
    writePolicy({ skills: ['foo#foo/core'] })
    writePrefixedSkillPackage('foo', 'foo/core')

    expect(listedUses()).toEqual(['foo#foo/core'])
    expect(loadIntentSkill('foo#core', { cwd: root }).skillName).toBe(
      'foo/core',
    )
    expect(loadIntentSkill('foo#foo/core', { cwd: root }).skillName).toBe(
      'foo/core',
    )
  })

  it('loads a skill by its alias under a package selector', () => {
    writePolicy({ skills: ['foo'] })
    writePrefixedSkillPackage('foo', 'foo/core')

    expect(listedUses()).toEqual(['foo#foo/core'])
    expect(loadIntentSkill('foo#core', { cwd: root }).skillName).toBe(
      'foo/core',
    )
  })

  it('refuses an alias of a skill that an exclude names by its listed name', () => {
    writePolicy({ skills: ['*'], exclude: ['@s/pkg#pkg/pkg/x'] })
    writePrefixedSkillPackage('@s/pkg', 'pkg/pkg/x')

    expect(listedUses()).toEqual([])
    expect(() => loadIntentSkill('@s/pkg#pkg/x', { cwd: root })).toThrow(
      expect.objectContaining({ code: 'skill-excluded' }),
    )
  })

  it('excludes only the named skill when another skill has its name as a short alias', () => {
    writePolicy({ skills: ['*'], exclude: ['foo#core'] })
    writePrefixedSkillPackage('foo', 'core')
    writePrefixedSkillPackage('foo', 'foo/core')

    expect(listedUses()).toEqual(['foo#foo/core'])
    expect(loadIntentSkill('foo#foo/core', { cwd: root }).skillName).toBe(
      'foo/core',
    )
    expect(() => loadIntentSkill('foo#core', { cwd: root })).toThrow(
      expect.objectContaining({ code: 'skill-excluded' }),
    )
  })

  it('refuses a skill that an exact entry leaves out as not found', () => {
    writePolicy({ skills: ['foo#foo/core'] })
    writePrefixedSkillPackage('foo', 'foo/core')
    writePrefixedSkillPackage('foo', 'foo/other')

    expect(listedUses()).toEqual(['foo#foo/core'])
    expect(() => loadIntentSkill('foo#foo/other', { cwd: root })).toThrow(
      expect.objectContaining({ code: 'skill-not-found' }),
    )
  })

  it('lists a workspace package that nothing links into node_modules', () => {
    const appDir = join(root, 'packages', 'app')
    const libDir = join(root, 'packages', 'lib')
    writeJson(join(root, 'package.json'), {
      name: 'test-monorepo',
      private: true,
      workspaces: ['packages/*'],
      intent: { skills: ['workspace:@test/lib'] },
    })
    writeJson(join(appDir, 'package.json'), { name: '@test/app' })
    writeJson(join(libDir, 'package.json'), {
      name: '@test/lib',
      version: '1.0.0',
      intent: { version: 1, repo: 'TanStack/test', docs: 'docs/' },
    })
    writeSkillMd({
      dir: join(libDir, 'skills', 'core'),
      frontmatter: { name: 'core', description: 'Workspace skill' },
    })

    for (const cwd of [root, appDir]) {
      const listed = listIntentSkills({ cwd }).skills.map((skill) => skill.use)
      expect(listed).toEqual(['@test/lib#core'])
      expect(loadIntentSkill('@test/lib#core', { cwd }).packageRoot).toBe(
        libDir,
      )
    }
  })
})

describe('loadIntentSkill — kind-mismatch late gate', () => {
  it('refuses an npm-installed package listed only as workspace:<name>, via the fast path', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: { skills: ['workspace:@tanstack/query'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    expect(() =>
      loadIntentSkill('@tanstack/query#fetching', { cwd: root, debug: true }),
    ).toThrow(
      expect.objectContaining({
        name: 'IntentCoreError',
        code: 'package-not-listed',
        message:
          'Cannot load skill use "@tanstack/query#fetching": package "@tanstack/query" is not listed in intent.skills.',
      }),
    )
  })

  it('refuses an npm-installed package listed only as workspace:<name>, via the full-scan fallback', () => {
    writeFileSync(join(root, '.pnp.cjs'), 'module.exports = {}\n')
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: { skills: ['workspace:@tanstack/query'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    expect(() =>
      loadIntentSkill('@tanstack/query#fetching', { cwd: root, debug: true }),
    ).toThrow(
      expect.objectContaining({
        name: 'IntentCoreError',
        code: 'package-not-listed',
        message:
          'Cannot load skill use "@tanstack/query#fetching": package "@tanstack/query" is not listed in intent.skills.',
      }),
    )
  })

  it('refreshes source kind when workspace membership changes', () => {
    const routerDir = join(root, 'packages', 'router-core')
    const manifest = {
      name: 'consumer',
      private: true,
      workspaces: ['packages/*'],
      dependencies: { '@tanstack/router-core': '1.0.0' },
      intent: { skills: ['workspace:@tanstack/router-core'] },
    }
    writeJson(join(root, 'package.json'), manifest)
    writeJson(join(routerDir, 'package.json'), {
      name: '@tanstack/router-core',
      version: '1.0.0',
      intent: { version: 1, repo: 'TanStack/router', docs: 'docs/' },
    })
    writeSkillMd({
      dir: join(routerDir, 'skills', 'core'),
      frontmatter: { name: 'core', description: 'Router core' },
    })
    mkdirSync(join(root, 'node_modules', '@tanstack'), { recursive: true })
    symlinkSync(
      routerDir,
      join(root, 'node_modules', '@tanstack', 'router-core'),
      'dir',
    )
    expect(listIntentSkills({ cwd: root }).skills).toHaveLength(1)
    expect(
      loadIntentSkill('@tanstack/router-core#core', { cwd: root }).packageName,
    ).toBe('@tanstack/router-core')

    writeJson(join(root, 'package.json'), { ...manifest, workspaces: [] })
    expect(listIntentSkills({ cwd: root }).skills).toEqual([])
    expect(() =>
      loadIntentSkill('@tanstack/router-core#core', { cwd: root }),
    ).toThrow('not listed in intent.skills')

    writeJson(join(root, 'package.json'), {
      ...manifest,
      workspaces: [],
      intent: { skills: ['@tanstack/router-core'] },
    })
    expect(listIntentSkills({ cwd: root }).skills).toHaveLength(1)
    expect(
      loadIntentSkill('@tanstack/router-core#core', { cwd: root }).packageName,
    ).toBe('@tanstack/router-core')
  })

  it('allows a workspace member listed as workspace:<name>', () => {
    const appDir = join(root, 'packages', 'app')
    const routerDir = join(root, 'packages', 'router-core')
    writeJson(join(root, 'package.json'), {
      name: 'test-monorepo',
      private: true,
      workspaces: ['packages/*'],
      intent: { skills: ['workspace:@tanstack/router-core'] },
    })
    writeJson(join(appDir, 'package.json'), {
      name: '@test/app',
    })
    writeJson(join(routerDir, 'package.json'), {
      name: '@tanstack/router-core',
      version: '1.0.0',
      intent: { version: 1, repo: 'TanStack/router', docs: 'docs/' },
    })
    writeSkillMd({
      dir: join(routerDir, 'skills', 'core'),
      frontmatter: { name: 'core', description: 'Router core' },
    })

    const result = loadIntentSkill('@tanstack/router-core#core', {
      cwd: appDir,
    })

    expect(result.packageName).toBe('@tanstack/router-core')
  })

  it('keeps a linked workspace member a workspace source when cwd is under a symlinked directory', () => {
    const realProject = join(root, 'real')
    const linkedProject = join(root, 'linked')
    const libDir = join(realProject, 'packages', 'lib')
    writeJson(join(realProject, 'package.json'), {
      name: 'test-monorepo',
      private: true,
      workspaces: ['packages/*'],
      intent: { skills: ['workspace:lib'] },
    })
    writeJson(join(libDir, 'package.json'), {
      name: 'lib',
      version: '1.0.0',
      intent: { version: 1, repo: 'TanStack/test', docs: 'docs/' },
    })
    writeSkillMd({
      dir: join(libDir, 'skills', 'core'),
      frontmatter: { name: 'core', description: 'Lib core' },
    })
    mkdirSync(join(realProject, 'node_modules'))
    symlinkSync(libDir, join(realProject, 'node_modules', 'lib'), 'dir')
    symlinkSync(realProject, linkedProject, 'dir')

    expect(
      listIntentSkills({ cwd: linkedProject }).skills.map((skill) => skill.use),
    ).toEqual(['lib#core'])
    expect(loadIntentSkill('lib#core', { cwd: linkedProject }).skillName).toBe(
      'core',
    )
  })

  it('refuses an excluded, kind-mismatched package before any resolution attempt', () => {
    writeJson(join(root, 'package.json'), {
      name: 'test-app',
      private: true,
      intent: {
        skills: ['workspace:@tanstack/query'],
        exclude: ['@tanstack/query'],
      },
    })

    expect(() =>
      loadIntentSkill('@tanstack/query#fetching', { cwd: root }),
    ).toThrow(
      'Cannot load skill use "@tanstack/query#fetching": package "@tanstack/query" is excluded by Intent configuration.',
    )
  })
})
