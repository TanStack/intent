import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { main } from '../src/cli.js'
import {
  listIntentSkills,
  loadIntentSkill,
  resolveIntentSkill,
} from '../src/core/index.js'
import { rewriteLoadedSkillMarkdownDestinations } from '../src/core/markdown.js'
import { nodeReadFs } from '../src/shared/fs-identity.js'
import { checkStaleness } from '../src/staleness/check.js'
import { describeSkillExamples } from '../src/validate/blocks.js'
import { permissionPrompts } from './fixtures/permissions.js'
import type * as NodeFs from 'node:fs'
import type * as NodePath from 'node:path'

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFs>()
  return {
    ...fs,
    existsSync: vi.fn(fs.existsSync),
    readFileSync: vi.fn(fs.readFileSync),
    readdirSync: vi.fn(fs.readdirSync),
    lstatSync: vi.fn(fs.lstatSync),
    realpathSync: Object.assign(vi.fn(fs.realpathSync), {
      native: fs.realpathSync.native,
    }),
  }
})

vi.mock('node:path', async (importOriginal) => {
  const path = await importOriginal<typeof NodePath>()
  return {
    ...path,
    relative: vi.fn(path.relative),
    resolve: vi.fn(path.resolve),
  }
})

let root: string
let previousCwd: string

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function writePackage(dir: string, name: string): void {
  write(
    join(dir, 'package.json'),
    JSON.stringify({
      name,
      version: '1.0.0',
      intent: { version: 1, repo: 'example/test', docs: 'docs/' },
    }),
  )
  write(
    join(dir, 'skills', 'core', 'SKILL.md'),
    '---\nname: core\ndescription: Core workflow\nmetadata:\n  library_version: "1.0.0"\n---\nGuide.\n',
  )
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'intent-repeated-work-')))
  previousCwd = process.cwd()
  process.chdir(root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.clearAllMocks()
})

afterEach(() => {
  process.chdir(previousCwd)
  rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('command work budgets', () => {
  it('resolves direct skills without reading unused frontmatter', () => {
    write(
      join(root, 'package.json'),
      JSON.stringify({ name: 'consumer', dependencies: { example: '1.0.0' } }),
    )
    writePackage(join(root, 'node_modules', 'example'), 'example')
    const metadataRead = vi.spyOn(nodeReadFs, 'readSync')

    expect(resolveIntentSkill('example#core', { cwd: root }).skillName).toBe(
      'core',
    )
    expect(
      vi
        .mocked(existsSync)
        .mock.calls.filter(
          ([path]) => path === join(root, 'node_modules', 'example'),
        ),
    ).toHaveLength(0)
    expect(loadIntentSkill('example#core', { cwd: root }).content).toContain(
      'Guide.',
    )
    expect(metadataRead).not.toHaveBeenCalled()
  })

  it('skips lstat on node_modules packages without a skills directory during list', () => {
    write(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'consumer',
        dependencies: { example: '1.0.0', plain: '1.0.0' },
      }),
    )
    writePackage(join(root, 'node_modules', 'example'), 'example')
    const plainDir = join(root, 'node_modules', 'plain')
    write(
      join(plainDir, 'package.json'),
      JSON.stringify({ name: 'plain', version: '1.0.0' }),
    )
    vi.clearAllMocks()

    expect(listIntentSkills({ cwd: root }).skills).toHaveLength(1)
    expect(
      vi.mocked(lstatSync).mock.calls.filter(([path]) => path === plainDir),
    ).toHaveLength(0)
  })

  it('reads each skill file once when a load misses the skill name', () => {
    write(
      join(root, 'package.json'),
      JSON.stringify({ name: 'consumer', dependencies: { example: '1.0.0' } }),
    )
    const packageDir = join(root, 'node_modules', 'example')
    writePackage(packageDir, 'example')
    vi.clearAllMocks()

    expect(() => resolveIntentSkill('example#nope', { cwd: root })).toThrow(
      'not found',
    )
    expect(
      vi
        .mocked(lstatSync)
        .mock.calls.filter(
          ([path]) => path === join(packageDir, 'skills', 'core', 'SKILL.md'),
        ),
    ).toHaveLength(1)
  })

  it('resolves a package-prefixed alias without listing the whole package', () => {
    write(
      join(root, 'package.json'),
      JSON.stringify({ name: 'consumer', dependencies: { example: '1.0.0' } }),
    )
    const packageDir = join(root, 'node_modules', 'example')
    writePackage(packageDir, 'example')
    write(
      join(packageDir, 'skills', 'example', 'example', 'core', 'SKILL.md'),
      '---\nname: example/core\ndescription: Prefixed\n---\nGuide.\n',
    )
    vi.clearAllMocks()

    expect(
      resolveIntentSkill('example#example/core', { cwd: root }).skillName,
    ).toBe('example/example/core')
    expect(
      vi
        .mocked(lstatSync)
        .mock.calls.filter(
          ([path]) => path === join(packageDir, 'skills', 'core', 'SKILL.md'),
        ),
    ).toHaveLength(0)
  })

  it('skips lstat on plain package directories in the nested node_modules walk', () => {
    write(join(root, 'package.json'), JSON.stringify({ name: 'consumer' }))
    const outerDir = join(root, 'node_modules', 'outer')
    write(
      join(outerDir, 'package.json'),
      JSON.stringify({ name: 'outer', version: '1.0.0' }),
    )
    writePackage(join(outerDir, 'node_modules', 'example'), 'example')
    vi.clearAllMocks()

    expect(listIntentSkills({ cwd: root }).skills).toHaveLength(1)
    expect(
      vi.mocked(lstatSync).mock.calls.filter(([path]) => path === outerDir),
    ).toHaveLength(0)
  })

  it('indexes each skill path once when matching many artifact entries by name', async () => {
    write(
      join(root, 'package.json'),
      JSON.stringify({ name: 'example', version: '1.0.0' }),
    )
    const names = Array.from({ length: 16 }, (_, index) => `skill-${index}`)
    for (const name of names) {
      write(
        join(root, 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Guide\n---\nGuide.\n`,
      )
    }
    write(
      join(root, '_artifacts', 'skill_tree.yaml'),
      JSON.stringify({ skills: names.map((name) => ({ slug: name })) }),
    )
    const report = await checkStaleness(root)
    expect(report.skills).toHaveLength(16)
    expect(report.signals).toEqual([])
    for (const name of names) {
      expect(
        vi
          .mocked(resolve)
          .mock.calls.filter(
            ([path]) => path === join(root, 'skills', name, 'SKILL.md'),
          ),
      ).toHaveLength(1)
    }
  })
  it.each(['packages/*', 'packages/**'])(
    'classifies a direct dependency without enumerating %s workspace members',
    (pattern) => {
      write(
        join(root, 'package.json'),
        JSON.stringify({
          name: 'consumer',
          dependencies: { example: '1.0.0' },
          intent: { skills: ['example'] },
        }),
      )
      write(join(root, 'pnpm-workspace.yaml'), `packages:\n  - ${pattern}\n`)
      const packageDirs = Array.from({ length: 120 }, (_, index) =>
        join(root, 'packages', `pkg-${index}`),
      )
      for (const dir of packageDirs) write(join(dir, 'package.json'), '{}')
      writePackage(join(root, 'node_modules', 'example'), 'example')

      expect(resolveIntentSkill('example#core', { cwd: root }).skillName).toBe(
        'core',
      )
      expect(
        vi
          .mocked(readdirSync)
          .mock.calls.filter(([path]) => path === join(root, 'packages')),
      ).toHaveLength(0)
      expect(
        vi
          .mocked(lstatSync)
          .mock.calls.filter(([path]) => packageDirs.includes(String(path))),
      ).toHaveLength(0)
    },
  )

  it('keeps symlinked members after a wildcard in workspace classification', () => {
    write(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'consumer',
        intent: { skills: ['workspace:example'] },
      }),
    )
    write(
      join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - groups/*/current\n',
    )
    const first = join(root, 'first')
    const second = join(root, 'second')
    writePackage(first, 'example')
    writePackage(second, 'example')
    const workspaceLink = join(root, 'groups', 'team', 'current')
    const dependencyLink = join(root, 'node_modules', 'example')
    mkdirSync(dirname(workspaceLink), { recursive: true })
    mkdirSync(dirname(dependencyLink), { recursive: true })
    symlinkSync(first, workspaceLink, 'dir')
    symlinkSync(first, dependencyLink, 'dir')
    expect(resolveIntentSkill('example#core', { cwd: root }).skillName).toBe(
      'core',
    )

    unlinkSync(workspaceLink)
    symlinkSync(second, workspaceLink, 'dir')
    expect(() => resolveIntentSkill('example#core', { cwd: root })).toThrow(
      'not listed',
    )
  })

  it.each([false, true])(
    'refreshes explicitly symlinked workspace identities between loads (siblings: %s)',
    (hasSibling) => {
      write(
        join(root, 'package.json'),
        JSON.stringify({
          name: 'consumer',
          intent: { skills: ['workspace:example'] },
        }),
      )
      write(
        join(root, 'pnpm-workspace.yaml'),
        'packages:\n  - linked-package\n',
      )
      if (hasSibling) {
        write(
          join(root, 'pnpm-workspace.yaml'),
          'packages:\n  - linked-package\n  - sibling-package\n',
        )
        writePackage(join(root, 'sibling-package'), 'sibling')
      }
      const first = join(root, 'first')
      const second = join(root, 'second')
      writePackage(first, 'example')
      writePackage(second, 'example')
      const workspaceLink = join(root, 'linked-package')
      const dependencyLink = join(root, 'node_modules', 'example')
      mkdirSync(dirname(dependencyLink), { recursive: true })
      symlinkSync(first, workspaceLink, 'dir')
      symlinkSync(first, dependencyLink, 'dir')
      expect(resolveIntentSkill('example#core', { cwd: root }).skillName).toBe(
        'core',
      )

      unlinkSync(workspaceLink)
      symlinkSync(second, workspaceLink, 'dir')
      // node_modules/example still points at first, which is no longer a
      // workspace package, so the workspace member itself answers.
      const fromMember = resolveIntentSkill('example#core', { cwd: root })
      expect(fromMember.packageRoot).toBe(workspaceLink)
      unlinkSync(dependencyLink)
      symlinkSync(second, dependencyLink, 'dir')
      expect(resolveIntentSkill('example#core', { cwd: root }).skillName).toBe(
        'core',
      )
      // The second load takes the full scan, because the copy the fast path
      // finds is not the workspace member, which reads root once more.
      expect(
        vi.mocked(readdirSync).mock.calls.filter(([path]) => path === root),
      ).toHaveLength(hasSibling ? 4 : 0)
    },
  )
  it('reuses repeated Markdown destinations only within a document', () => {
    const content = `${'[Guide](guide.md#one)\n'.repeat(10)}[Other](guide.md#two)`
    for (const name of ['first', 'second']) {
      const packageRoot = join(root, name)
      const skillDir = join(packageRoot, 'skills', 'core')
      const result = rewriteLoadedSkillMarkdownDestinations({
        content,
        cwd: root,
        packageRoot,
        skillFilePath: join(skillDir, 'SKILL.md'),
      })
      expect(result).toBe(
        `${`[Guide](${name}/skills/core/guide.md#one)\n`.repeat(10)}[Other](${name}/skills/core/guide.md#two)`,
      )
      expect(
        vi
          .mocked(resolve)
          .mock.calls.filter(
            ([from, to]) => from === skillDir && to === 'guide.md',
          ),
      ).toHaveLength(2)
    }
  })
  it.each(['list', 'load'])(
    'shares manifest reads during %s and refreshes policy on the next call',
    (command) => {
      const manifest = join(root, 'package.json')
      const project = {
        name: 'consumer',
        packageManager: 'npm@10.0.0',
        dependencies: { example: '1.0.0' },
      }
      write(manifest, JSON.stringify(project))
      writePackage(join(root, 'node_modules', 'example'), 'example')
      listIntentSkills({ cwd: root })
      vi.clearAllMocks()

      if (command === 'list')
        expect(listIntentSkills({ cwd: root }).skills).toHaveLength(1)
      else
        expect(
          resolveIntentSkill('example#core', { cwd: root }).skillName,
        ).toBe('core')
      expect(
        vi
          .mocked(readFileSync)
          .mock.calls.filter(([path]) => path === manifest),
      ).toHaveLength(1)

      write(manifest, JSON.stringify({ ...project, intent: { skills: [] } }))
      if (command === 'list')
        expect(listIntentSkills({ cwd: root }).skills).toHaveLength(0)
      else
        expect(() => resolveIntentSkill('example#core', { cwd: root })).toThrow(
          'not listed',
        )
    },
  )
  it.each([[], ['skills']])(
    'walks each validation directory once: %j',
    async (...args) => {
      writePackage(root, 'example')
      expect(await main(['validate', ...args])).toBe(0)
      for (const dir of [join(root, 'skills'), join(root, 'skills', 'core')]) {
        expect(
          vi.mocked(readdirSync).mock.calls.filter(([path]) => path === dir),
        ).toHaveLength(1)
      }
      expect(
        vi
          .mocked(readFileSync)
          .mock.calls.filter(([path]) => path === join(root, 'package.json')),
      ).toHaveLength(1)
      expect(
        vi
          .mocked(readFileSync)
          .mock.calls.filter(
            ([path]) => path === join(root, 'skills', 'core', 'SKILL.md'),
          ),
      ).toHaveLength(1)
    },
  )

  describe('example checks across a workspace', () => {
    const packages = ['alpha', 'beta']
    const manifests = () => [
      join(root, 'package.json'),
      ...packages.map((name) => join(root, 'packages', name, 'package.json')),
    ]

    beforeEach(() => {
      // Pin the fixture to this repository's TypeScript, whatever sits above
      // the temporary directory.
      mkdirSync(join(root, 'node_modules'))
      symlinkSync(
        dirname(
          createRequire(import.meta.url).resolve('typescript/package.json'),
        ),
        join(root, 'node_modules', 'typescript'),
        'junction',
      )
      write(join(root, 'package.json'), '{"name":"workspace","private":true}')
      write(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
      for (const name of packages) {
        write(
          join(root, 'packages', name, 'package.json'),
          JSON.stringify({ name: `@acme/${name}`, version: '1.0.0' }),
        )
        write(join(root, 'packages', name, 'src', 'index.ts'), 'export {}\n')
        write(
          join(root, 'packages', name, 'skills', 'core', 'SKILL.md'),
          `---\nname: core\ndescription: Core workflow\n---\n\`\`\`ts\nconst value = 1\n\`\`\`\n`,
        )
      }
      vi.clearAllMocks()
    })

    function readsOf(path: string): number {
      return vi
        .mocked(readFileSync)
        .mock.calls.filter(([read]) => read === path).length
    }

    it('reads the workspace configuration and each manifest once during validate', async () => {
      expect(await main(['validate'])).toBe(0)
      expect(readsOf(join(root, 'pnpm-workspace.yaml'))).toBe(1)
      for (const manifest of manifests()) expect(readsOf(manifest)).toBe(1)
    })

    it('reads the workspace configuration and each manifest once when describing examples', async () => {
      const files = packages.map((name) =>
        join('packages', name, 'skills', 'core', 'SKILL.md'),
      )
      expect((await describeSkillExamples(root, files)).size).toBe(2)
      expect(readsOf(join(root, 'pnpm-workspace.yaml'))).toBe(1)
      for (const manifest of manifests().slice(1))
        expect(readsOf(manifest)).toBe(1)
    })
  })

  it('reuses discovered manifests and skill files in the fallback stale path', async () => {
    write(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'consumer',
        private: true,
        dependencies: { example: '1.0.0' },
      }),
    )
    write(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    write(join(root, 'packages', 'app', 'package.json'), '{"name":"app"}')
    const packageDir = join(root, 'node_modules', 'example')
    writePackage(packageDir, 'example')

    expect(await main(['stale', '--json'])).toBe(0)
    const reports = JSON.parse(
      vi.mocked(console.log).mock.calls.at(-1)![0] as string,
    )
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({
      library: 'example',
      currentVersion: '1.0.0',
      signals: [],
    })
    expect(reports[0].skills).toHaveLength(1)
    expect(
      vi
        .mocked(readFileSync)
        .mock.calls.filter(([path]) => path === join(root, 'package.json')),
    ).toHaveLength(1)
    expect(
      vi
        .mocked(readFileSync)
        .mock.calls.filter(
          ([path]) => path === join(root, 'pnpm-workspace.yaml'),
        ),
    ).toHaveLength(1)
    expect(
      vi
        .mocked(readFileSync)
        .mock.calls.filter(
          ([path]) => path === join(packageDir, 'package.json'),
        ),
    ).toHaveLength(1)
    for (const dir of [
      join(packageDir, 'skills'),
      join(packageDir, 'skills', 'core'),
    ]) {
      expect(
        vi.mocked(readdirSync).mock.calls.filter(([path]) => path === dir),
      ).toHaveLength(1)
    }
  })

  it('reads workspace artifacts, manifests, and skill trees once per stale invocation', async () => {
    write(
      join(root, 'package.json'),
      JSON.stringify({ name: 'workspace', private: true }),
    )
    write(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    const packageDirs = ['one', 'two'].map((name) => {
      const dir = join(root, 'packages', name)
      writePackage(dir, name)
      return dir
    })
    const artifactPath = join(root, '_artifacts', 'skill_tree.yaml')
    write(
      artifactPath,
      JSON.stringify({
        skills: packageDirs.map((dir) => ({
          path: `${dir}/skills/core/SKILL.md`,
        })),
      }),
    )

    expect(await main(['stale', '--json'])).toBe(0)
    expect(
      vi
        .mocked(readFileSync)
        .mock.calls.filter(
          ([path]) => path === join(root, 'pnpm-workspace.yaml'),
        ),
    ).toHaveLength(1)
    expect(
      vi
        .mocked(readFileSync)
        .mock.calls.filter(([path]) => path === join(root, 'package.json')),
    ).toHaveLength(1)
    expect(
      vi
        .mocked(readdirSync)
        .mock.calls.filter(([path]) => path === join(root, 'packages')),
    ).toHaveLength(1)
    expect(
      vi
        .mocked(readFileSync)
        .mock.calls.filter(([path]) => path === artifactPath),
    ).toHaveLength(1)
    for (const dir of packageDirs) {
      expect(
        vi
          .mocked(readFileSync)
          .mock.calls.filter(([path]) => path === join(dir, 'package.json')),
      ).toHaveLength(1)
      expect(
        vi
          .mocked(readdirSync)
          .mock.calls.filter(([path]) => path === join(dir, 'skills')),
      ).toHaveLength(1)
      expect(
        vi
          .mocked(relative)
          .mock.calls.filter(([from, to]) => from === root && to === dir),
      ).toHaveLength(1)
    }
    const reports = JSON.parse(
      vi.mocked(console.log).mock.calls.at(-1)![0] as string,
    )
    expect(reports).toHaveLength(2)
    expect(
      reports.every(
        (report: { signals: Array<unknown> }) => report.signals.length === 0,
      ),
    ).toBe(true)
  })

  it('reads each existing skill frontmatter and shared directory once during maintainer setup', async () => {
    execFileSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q'], {
      cwd: root,
    })
    write(
      join(root, 'package.json'),
      JSON.stringify({ name: '@bench/library', version: '1.0.0' }),
    )
    write(
      join(root, '.github', 'workflows', 'check-skills.yml'),
      '# Existing repository workflow\n',
    )
    const names = ['alpha', 'beta', 'gamma']
    for (const name of names) {
      write(
        join(root, 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Use for ${name}.\nsources:\n  - package.json\n---\nGuidance.\n`,
      )
    }
    vi.clearAllMocks()
    const frontmatterRead = vi.spyOn(nodeReadFs, 'readSync')

    expect(await main(['maintainer', 'setup'])).toBe(0)
    expect(frontmatterRead).toHaveBeenCalledTimes(names.length)
    for (const name of names) {
      expect(
        vi
          .mocked(lstatSync)
          .mock.calls.filter(([path]) => path === join(root, 'skills', name)),
      ).toHaveLength(1)
      expect(
        vi
          .mocked(lstatSync)
          .mock.calls.filter(
            ([path]) => path === join(root, 'skills', name, 'SKILL.md'),
          ),
      ).toHaveLength(1)
    }
  })

  it('scans node_modules once during a first install', async () => {
    write(
      join(root, 'package.json'),
      JSON.stringify({ name: 'consumer', dependencies: { example: '1.0.0' } }),
    )
    writePackage(join(root, 'node_modules', 'example'), 'example')
    vi.clearAllMocks()

    expect(
      await main(['install'], {
        isTTY: true,
        permissionPrompts: permissionPrompts({ selection: ['example'] }),
      }),
    ).toBe(0)
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain(
      'Available: 1 skill from 1 package.',
    )
    expect(
      vi
        .mocked(readFileSync)
        .mock.calls.filter(
          ([path]) =>
            path === join(root, 'node_modules', 'example', 'package.json'),
        ),
    ).toHaveLength(1)
  })

  it('resolves the repository root once for each guidance plan and reads fewer files during an install', async () => {
    write(
      join(root, 'package.json'),
      JSON.stringify({ name: 'consumer', dependencies: { example: '1.0.0' } }),
    )
    write(join(root, 'AGENTS.md'), '# Agents\n')
    write(join(root, 'CLAUDE.md'), '# Claude\n')
    writePackage(join(root, 'node_modules', 'example'), 'example')
    vi.clearAllMocks()

    expect(
      await main(['install'], {
        isTTY: true,
        permissionPrompts: permissionPrompts({ selection: ['example'] }),
      }),
    ).toBe(0)
    // One plan before the prompts and one at the write.
    expect(
      vi.mocked(realpathSync).mock.calls.filter(([path]) => path === root),
    ).toHaveLength(2)
    expect(
      vi
        .mocked(readFileSync)
        .mock.calls.filter(([path]) => path === join(root, 'AGENTS.md')),
    ).toHaveLength(7)
  })
})
