import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'jsonc-parser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parse as parseYaml } from 'yaml'
import {
  buildIntentSkillGuidanceBlock,
  buildIntentSkillsBlock,
  resolveIntentSkillsBlockTargetPath,
  writeIntentSkillsBlock,
} from '../src/commands/install/guidance.js'
import {
  preparePackageSkillsUpdate,
  writePreparedPackageSkillsUpdate,
} from '../src/commands/install/package-json.js'
import { parseIntentInvocation } from '../src/hooks/policy.js'
import { scanResult } from './fixtures/permissions.js'
import type { IntentPackage, SkillEntry } from '../src/shared/types.js'

const tempDirs: Array<string> = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'intent-install-writer-'))
  tempDirs.push(root)
  return root
}

function skill(overrides: Partial<SkillEntry>): SkillEntry {
  return {
    name: 'core',
    path: 'node_modules/pkg/skills/core/SKILL.md',
    description: '',
    ...overrides,
  }
}

function pkg(overrides: Partial<IntentPackage>): IntentPackage {
  return {
    name: 'pkg',
    version: '1.0.0',
    intent: { version: 1, repo: 'test/pkg', docs: 'docs/' },
    skills: [],
    packageRoot: 'node_modules/pkg',
    kind: 'npm',
    source: 'local',
    ...overrides,
  }
}

const exampleBlock = `<!-- intent-skills:start -->
# TanStack Intent - before editing files, run the matching guidance command.
tanstackIntent:
  - id: "@tanstack/query#fetching"
    run: "pnpm exec intent load @tanstack/query#fetching"
    for: "Query data fetching"
<!-- intent-skills:end -->
`

describe('install writer block builder', () => {
  it('builds the default skill loading guidance block', () => {
    const generated = buildIntentSkillGuidanceBlock()

    expect(generated.mappingCount).toBe(0)
    expect(generated.block).toContain('## Skill Loading')
    expect(generated.block).toContain('npm exec --no -- intent list')
    expect(generated.block).toContain(
      'Before editing files for a substantial task:\n\n- Run ',
    )
    expect(generated.block).toContain('If a listed skill matches the task')
    expect(generated.block).toContain('before changing files')
    expect(generated.block).toContain('Monorepos:')
    expect(generated.block).toContain('Multiple matches:')
    expect(generated.block).not.toContain('install --map')
    expect(generated.block).not.toContain('--global')
  })

  it('builds package-manager-specific loading guidance', () => {
    const generated = buildIntentSkillGuidanceBlock('pnpm')

    expect(generated.block).toContain('pnpm exec intent list')
    expect(generated.block).toContain('pnpm exec intent load <package>#<skill>')
  })

  it('builds a deterministic compact block', () => {
    const result = scanResult([
      pkg({
        name: '@tanstack/router',
        skills: [
          skill({
            name: 'routing',
            path: 'node_modules/@tanstack/router/skills/routing/SKILL.md',
            description: 'Routing patterns',
          }),
        ],
      }),
      pkg({
        name: '@tanstack/query',
        skills: [
          skill({
            name: 'mutations',
            path: 'node_modules/@tanstack/query/skills/mutations/SKILL.md',
            description: 'Mutation patterns',
          }),
          skill({
            name: 'fetching',
            path: 'node_modules/@tanstack/query/skills/fetching/SKILL.md',
            description: 'Query data fetching patterns',
          }),
        ],
      }),
    ])

    const generated = buildIntentSkillsBlock(result)

    expect(generated.mappingCount).toBe(3)
    expect(generated.block).toBe(`<!-- intent-skills:start -->
# TanStack Intent - before editing files, run the matching guidance command.
tanstackIntent:
  - id: "@tanstack/query#fetching"
    run: "pnpm exec intent load @tanstack/query#fetching"
    for: "Query data fetching patterns"
  - id: "@tanstack/query#mutations"
    run: "pnpm exec intent load @tanstack/query#mutations"
    for: "Mutation patterns"
  - id: "@tanstack/router#routing"
    run: "pnpm exec intent load @tanstack/router#routing"
    for: "Routing patterns"
<!-- intent-skills:end -->
`)
  })

  it('orders packages the same way when the machine locale is Czech', () => {
    // Czech collation sorts "ch" after "h". A call without a locale stands
    // for a machine whose default locale is Czech.
    const localeCompare = vi
      .spyOn(String.prototype, 'localeCompare')
      .mockImplementation(function (this: string, that, locales, options) {
        const collator = new Intl.Collator(locales ?? 'cs', options)
        return collator.compare(this, that)
      })
    const result = scanResult([
      pkg({
        name: '@acme/hooks',
        skills: [skill({ name: 'core', description: 'Hooks' })],
      }),
      pkg({
        name: '@acme/chart',
        skills: [skill({ name: 'core', description: 'Charts' })],
      }),
    ])

    try {
      const generated = buildIntentSkillsBlock(result)

      expect(generated.block.indexOf('@acme/chart#core')).toBeLessThan(
        generated.block.indexOf('@acme/hooks#core'),
      )
    } finally {
      localeCompare.mockRestore()
    }
  })

  it('does not emit paths for unsafe skill paths', () => {
    const result = scanResult([
      pkg({
        name: '@tanstack/query',
        skills: [
          skill({
            name: 'global-fetching',
            path: '/home/sarah/.npm-global/lib/node_modules/@tanstack/query/skills/global-fetching/SKILL.md',
            description: 'Global skill',
          }),
          skill({
            name: 'pnpm-fetching',
            path: 'node_modules/.pnpm/@tanstack+query@1.0.0/node_modules/@tanstack/query/skills/pnpm-fetching/SKILL.md',
            description: 'Pnpm store skill',
          }),
        ],
      }),
    ])

    const generated = buildIntentSkillsBlock(result)

    expect(generated.mappingCount).toBe(2)
    expect(generated.block).toContain('id: "@tanstack/query#global-fetching"')
    expect(generated.block).toContain('id: "@tanstack/query#pnpm-fetching"')
    expect(generated.block).toContain(
      'run: "pnpm exec intent load @tanstack/query#global-fetching"',
    )
    expect(generated.block).not.toContain('/home/sarah')
    expect(generated.block).not.toContain('node_modules/.pnpm')
    expect(generated.block).not.toContain('load:')
  })

  it('maps actionable skills including slash-named sub-skills', () => {
    const result = scanResult([
      pkg({
        name: '@tanstack/query',
        skills: [
          skill({ name: 'core', description: 'Core skill' }),
          skill({ name: 'core/fetching', description: 'Sub-skill' }),
          skill({
            name: 'api',
            description: 'Reference material',
            type: 'reference',
          }),
          skill({
            name: 'publish',
            description: 'Maintainer task',
            type: 'meta',
          }),
          skill({
            name: 'release',
            description: 'Maintainer-only task',
            type: 'maintainer-only',
          }),
        ],
      }),
    ])

    const generated = buildIntentSkillsBlock(result)

    expect(generated.mappingCount).toBe(2)
    expect(generated.block).toContain('for: "Core skill"')
    expect(generated.block).toContain('id: "@tanstack/query#core"')
    expect(generated.block).toContain(
      'run: "pnpm exec intent load @tanstack/query#core"',
    )
    expect(generated.block).toContain('for: "Sub-skill"')
    expect(generated.block).toContain('id: "@tanstack/query#core/fetching"')
    expect(generated.block).toContain(
      'run: "pnpm exec intent load @tanstack/query#core/fetching"',
    )
    expect(generated.block).not.toContain('Reference material')
    expect(generated.block).not.toContain('Maintainer task')
    expect(generated.block).not.toContain('Maintainer-only task')
  })

  it('escapes generated when and use strings', () => {
    const result = scanResult([
      pkg({
        name: '@tanstack/query',
        skills: [
          skill({
            name: 'quotes',
            path: 'node_modules/@tanstack/query/skills/"quotes"/SKILL.md',
            description: 'Use "quoted" names',
          }),
        ],
      }),
    ])

    const generated = buildIntentSkillsBlock(result)

    expect(generated.block).toContain('for: "Use \\"quoted\\" names"')
    expect(generated.block).toContain('id: "@tanstack/query#quotes"')
  })

  it('collapses whitespace in skill descriptions including newlines', () => {
    const result = scanResult([
      pkg({
        name: '@tanstack/query',
        skills: [
          skill({
            name: 'fetching',
            path: 'node_modules/@tanstack/query/skills/fetching/SKILL.md',
            description: 'Line one\nLine two\ttabbed',
          }),
        ],
      }),
    ])

    const generated = buildIntentSkillsBlock(result)

    expect(generated.block).toContain('for: "Line one Line two tabbed"')
  })

  it('uses fallback when description for skills with empty descriptions', () => {
    const result = scanResult([
      pkg({
        name: '@tanstack/query',
        skills: [
          skill({
            name: 'fetching',
            path: 'node_modules/@tanstack/query/skills/fetching/SKILL.md',
            description: '',
          }),
        ],
      }),
    ])

    const generated = buildIntentSkillsBlock(result)

    expect(generated.block).toContain('for: "Use @tanstack/query fetching"')
  })

  it('cuts a long description to a fixed length', () => {
    const result = scanResult([
      pkg({
        name: '@tanstack/query',
        skills: [skill({ name: 'fetching', description: 'a'.repeat(30000) })],
      }),
    ])

    const generated = buildIntentSkillsBlock(result)

    expect(generated.block).toContain(`for: "${'a'.repeat(1021)}..."\n`)
  })

  it('writes for every mapping an id and a run command that loads that id', () => {
    const result = scanResult([
      pkg({
        name: '@tanstack/query',
        skills: [
          skill({ name: 'core', description: 'Core skill' }),
          skill({ name: 'core/fetching', description: '' }),
        ],
      }),
      pkg({
        name: 'plain',
        skills: [skill({ name: 'setup', description: 'Edit ./src files' })],
      }),
    ])

    const generated = buildIntentSkillsBlock(result)
    const yamlBody = generated.block.replace(/<!--[^>]*-->/g, '')
    const mappings = parseYaml(yamlBody).tanstackIntent as Array<
      Record<string, string>
    >

    expect(mappings.map((mapping) => mapping.id)).toEqual([
      '@tanstack/query#core',
      '@tanstack/query#core/fetching',
      'plain#setup',
    ])
    for (const mapping of mappings) {
      expect(Object.keys(mapping)).toEqual(['id', 'run', 'for'])
      expect(parseIntentInvocation(mapping.run)).toEqual({
        action: 'load',
        skillUse: mapping.id,
      })
      expect(mapping.for).not.toBe('')
    }
  })
})

describe('install writer file updates', () => {
  it('creates AGENTS.md when no managed block exists', () => {
    const root = tempRoot()

    const result = writeIntentSkillsBlock({
      block: exampleBlock,
      mappingCount: 1,
      root,
    })

    expect(result).toEqual({
      mappingCount: 1,
      status: 'created',
      targetPath: join(root, 'AGENTS.md'),
    })
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe(exampleBlock)
  })

  it('updates an existing managed block and preserves surrounding content', () => {
    const root = tempRoot()
    const agentsPath = join(root, 'AGENTS.md')
    writeFileSync(
      agentsPath,
      `Before
<!-- intent-skills:start -->
old
<!-- intent-skills:end -->
After
`,
    )

    const result = writeIntentSkillsBlock({
      block: exampleBlock,
      mappingCount: 1,
      root,
    })

    expect(result.status).toBe('updated')
    expect(readFileSync(agentsPath, 'utf8')).toBe(`Before
${exampleBlock.trimEnd()}
After
`)
  })

  it('prepends to an existing AGENTS.md without a managed block', () => {
    const root = tempRoot()
    const agentsPath = join(root, 'AGENTS.md')
    writeFileSync(agentsPath, 'Existing guidance\n')

    const result = writeIntentSkillsBlock({
      block: exampleBlock,
      mappingCount: 1,
      root,
    })

    expect(result.status).toBe('updated')
    expect(readFileSync(agentsPath, 'utf8')).toBe(
      `${exampleBlock}\nExisting guidance\n`,
    )
  })

  it('updates the existing managed config instead of creating AGENTS.md', () => {
    const root = tempRoot()
    const claudePath = join(root, 'CLAUDE.md')
    writeFileSync(
      claudePath,
      `Intro
<!-- intent-skills:start -->
old
<!-- intent-skills:end -->
`,
    )

    const result = writeIntentSkillsBlock({
      block: exampleBlock,
      mappingCount: 1,
      root,
    })

    expect(result).toEqual({
      mappingCount: 1,
      status: 'updated',
      targetPath: claudePath,
    })
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false)
  })

  it('resolves the existing managed config as the write target', () => {
    const root = tempRoot()
    const claudePath = join(root, 'CLAUDE.md')
    writeFileSync(claudePath, exampleBlock)

    expect(resolveIntentSkillsBlockTargetPath(root)).toBe(claudePath)
  })

  it('rejects malformed managed blocks before writing', () => {
    const root = tempRoot()
    const agentsPath = join(root, 'AGENTS.md')
    const malformedContent = `Intro
<!-- intent-skills:start -->
old
`
    writeFileSync(agentsPath, malformedContent)

    expect(() =>
      writeIntentSkillsBlock({
        block: exampleBlock,
        mappingCount: 1,
        root,
      }),
    ).toThrow(`Invalid intent-skills block in ${agentsPath}`)
    expect(readFileSync(agentsPath, 'utf8')).toBe(malformedContent)
  })

  it('preserves CRLF newline style when replacing a managed block', () => {
    const root = tempRoot()
    const agentsPath = join(root, 'AGENTS.md')
    writeFileSync(
      agentsPath,
      [
        'Before',
        '<!-- intent-skills:start -->',
        'old',
        '<!-- intent-skills:end -->',
        'After',
        '',
      ].join('\r\n'),
    )

    writeIntentSkillsBlock({
      block: exampleBlock,
      mappingCount: 1,
      root,
    })

    const content = readFileSync(agentsPath, 'utf8')
    const expected = [
      'Before',
      ...exampleBlock.trimEnd().split('\n'),
      'After',
      '',
    ].join('\r\n')

    expect(content).toContain('\r\n')
    expect(content.replace(/\r\n/g, '')).not.toContain('\n')
    expect(content).toBe(expected)
  })

  it('updates the real block when a sentence above it names both markers', () => {
    const root = tempRoot()
    const agentsPath = join(root, 'AGENTS.md')
    const sentence =
      'Intent keeps its mappings between `<!-- intent-skills:start -->` and `<!-- intent-skills:end -->`.'
    writeFileSync(
      agentsPath,
      `${sentence}

<!-- intent-skills:start -->
old
<!-- intent-skills:end -->
After
`,
    )

    writeIntentSkillsBlock({ block: exampleBlock, mappingCount: 1, root })

    expect(readFileSync(agentsPath, 'utf8')).toBe(`${sentence}

${exampleBlock.trimEnd()}
After
`)
  })

  it('inserts a new block after YAML front matter', () => {
    const root = tempRoot()
    const agentsPath = join(root, 'AGENTS.md')
    writeFileSync(agentsPath, '---\ntitle: Rules\n---\nExisting guidance\n')

    writeIntentSkillsBlock({ block: exampleBlock, mappingCount: 1, root })

    expect(readFileSync(agentsPath, 'utf8')).toBe(
      `---\ntitle: Rules\n---\n${exampleBlock}\nExisting guidance\n`,
    )
  })

  it('inserts a new block after a byte-order mark and finds it on the next run', () => {
    const root = tempRoot()
    const agentsPath = join(root, 'AGENTS.md')
    writeFileSync(agentsPath, '\uFEFFExisting guidance\n')

    writeIntentSkillsBlock({ block: exampleBlock, mappingCount: 1, root })
    const secondResult = writeIntentSkillsBlock({
      block: exampleBlock,
      mappingCount: 1,
      root,
    })

    expect(readFileSync(agentsPath, 'utf8')).toBe(
      `\uFEFF${exampleBlock}\nExisting guidance\n`,
    )
    expect(secondResult.status).toBe('unchanged')
  })

  it('writes nothing when the block to write has no markers', () => {
    const root = tempRoot()
    const agentsPath = join(root, 'AGENTS.md')
    writeFileSync(agentsPath, 'Existing guidance\n')

    expect(() =>
      writeIntentSkillsBlock({
        block: 'tanstackIntent: []\n',
        mappingCount: 1,
        root,
      }),
    ).toThrow('Missing intent-skills start marker.')
    expect(readFileSync(agentsPath, 'utf8')).toBe('Existing guidance\n')
  })

  it('writes a block whose description names a local path', () => {
    const root = tempRoot()
    const result = scanResult([
      pkg({
        name: '@tanstack/query',
        skills: [
          skill({
            name: 'widgets',
            description: 'Use when configuring widgets in ./src/widgets',
          }),
        ],
      }),
    ])
    const generated = buildIntentSkillsBlock(result)

    writeIntentSkillsBlock({ ...generated, root })

    const agentsPath = join(root, 'AGENTS.md')
    expect(readFileSync(agentsPath, 'utf8')).toContain(
      'for: "Use when configuring widgets in ./src/widgets"',
    )
  })
})

describe('package.json permission writer', () => {
  it('preserves JSONC formatting, exclusions, and unrelated fields', () => {
    const root = tempRoot()
    const targetPath = join(root, 'package.json')
    writeFileSync(
      targetPath,
      '{\r\n\t// retained\r\n\t"name": "app",\r\n\t"intent": {\r\n\t\t"exclude": ["@scope/private"]\r\n\t},\r\n\t"custom": { "kept": true }\r\n}\r\n',
    )

    const update = preparePackageSkillsUpdate(targetPath, [
      '@scope/npm#core',
      'workspace:@scope/local',
    ])
    const status = writePreparedPackageSkillsUpdate(update)
    const content = readFileSync(targetPath, 'utf8')

    expect(status).toBe('updated')
    expect(content).toContain('\r\n\t// retained\r\n')
    expect(content).toContain('\t\t"exclude": ["@scope/private"],\r\n')
    expect(content).toContain('\t"custom": { "kept": true }')
    expect(content).toContain(
      '\t\t"skills": [\r\n\t\t\t"@scope/npm#core",\r\n\t\t\t"workspace:@scope/local"\r\n\t\t]',
    )
    expect(content.replace(/\r\n/g, '')).not.toContain('\n')
  })

  it('keeps a single-line package.json on one line', () => {
    const root = tempRoot()
    const targetPath = join(root, 'package.json')
    writeFileSync(targetPath, '{"name":"app"}')

    const update = preparePackageSkillsUpdate(targetPath, ['*'])
    writePreparedPackageSkillsUpdate(update)
    const content = readFileSync(targetPath, 'utf8')

    expect(content).not.toContain('\n')
    expect(parse(content)).toEqual({ name: 'app', intent: { skills: ['*'] } })
  })

  it('reports a second identical update as unchanged', () => {
    const root = tempRoot()
    const targetPath = join(root, 'package.json')
    writeFileSync(targetPath, '{"intent":{"skills":[]}}')
    const firstUpdate = preparePackageSkillsUpdate(targetPath, ['*'])
    writePreparedPackageSkillsUpdate(firstUpdate)
    const firstContent = readFileSync(targetPath, 'utf8')

    const secondUpdate = preparePackageSkillsUpdate(targetPath, ['*'])
    const secondStatus = writePreparedPackageSkillsUpdate(secondUpdate)

    expect(secondStatus).toBe('unchanged')
    expect(readFileSync(targetPath, 'utf8')).toBe(firstContent)
  })

  it('updates the file a package.json link points to and keeps the link', () => {
    const root = tempRoot()
    const sharedDir = join(root, 'shared')
    const appDir = join(root, 'app')
    mkdirSync(sharedDir)
    mkdirSync(appDir)
    const realPath = join(sharedDir, 'package.json')
    const linkPath = join(appDir, 'package.json')
    writeFileSync(realPath, '{\n  "name": "app"\n}\n')
    symlinkSync(realPath, linkPath)

    const update = preparePackageSkillsUpdate(linkPath, ['@scope/npm'])
    writePreparedPackageSkillsUpdate(update)

    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true)
    expect(parse(readFileSync(realPath, 'utf8')).intent).toEqual({
      skills: ['@scope/npm'],
    })
    expect(readdirSync(appDir)).toEqual(['package.json'])
    expect(readdirSync(sharedDir)).toEqual(['package.json'])
  })

  it('atomically appends skill exclusions while preserving existing rules and JSONC', () => {
    const root = tempRoot()
    const targetPath = join(root, 'package.json')
    writeFileSync(
      targetPath,
      '{\n  // keep this\n  "name": "app",\n  "intent": { "exclude": ["@scope/private"], "custom": true }\n}\n',
    )
    const update = preparePackageSkillsUpdate(
      targetPath,
      ['@scope/*'],
      ['@scope/npm#core', '@scope/private'],
    )
    expect(readFileSync(targetPath, 'utf8')).not.toContain('"skills"')
    expect(writePreparedPackageSkillsUpdate(update)).toBe('updated')
    const content = readFileSync(targetPath, 'utf8')
    expect(content).toContain('// keep this')
    const intent = parse(content).intent
    expect(intent).toEqual({
      custom: true,
      skills: ['@scope/*'],
      exclude: ['@scope/private', '@scope/npm#core'],
    })
    expect(readdirSync(root)).toEqual(['package.json'])
  })

  it('rejects malformed exclusions instead of replacing them during review', () => {
    const root = tempRoot()
    const targetPath = join(root, 'package.json')
    const source = '{"intent":{"exclude":"@scope/private"}}'
    writeFileSync(targetPath, source)
    expect(() =>
      preparePackageSkillsUpdate(targetPath, ['*'], ['pkg#core']),
    ).toThrow('intent.exclude must contain an array of strings')
    expect(readFileSync(targetPath, 'utf8')).toBe(source)
  })

  it('rejects source-byte drift before replacement', () => {
    const root = tempRoot()
    const targetPath = join(root, 'package.json')
    const source = '{\n  "name": "app"\n}\n'
    const changed = '{\n  "name": "app",\n  "changed": true\n}\n'
    writeFileSync(targetPath, source)
    const update = preparePackageSkillsUpdate(targetPath, ['@scope/npm'])

    expect(() =>
      writePreparedPackageSkillsUpdate(update, {
        beforeReplace: () => writeFileSync(targetPath, changed),
      }),
    ).toThrow('package.json changed after permission review')
    expect(readFileSync(targetPath, 'utf8')).toBe(changed)
    expect(readdirSync(root)).toEqual(['package.json'])
  })

  it('rejects parse and validation failures without writing', () => {
    const root = tempRoot()
    const targetPath = join(root, 'package.json')
    const invalidJson = '{ "name": "app", '
    writeFileSync(targetPath, invalidJson)
    expect(() => preparePackageSkillsUpdate(targetPath, [])).toThrow(
      'invalid JSONC',
    )
    expect(readFileSync(targetPath, 'utf8')).toBe(invalidJson)

    const invalidIntent = '{\n  "name": "app",\n  "intent": []\n}\n'
    writeFileSync(targetPath, invalidIntent)
    expect(() => preparePackageSkillsUpdate(targetPath, [])).toThrow(
      'intent must contain an object',
    )
    expect(readFileSync(targetPath, 'utf8')).toBe(invalidIntent)
  })

  it('preserves the original file when atomic replacement fails', () => {
    const root = tempRoot()
    const targetPath = join(root, 'package.json')
    const source = '{\n  "name": "app"\n}\n'
    writeFileSync(targetPath, source)
    const update = preparePackageSkillsUpdate(targetPath, ['@scope/npm'])

    expect(() =>
      writePreparedPackageSkillsUpdate(update, {
        rename: () => {
          throw new Error('replacement failed')
        },
      }),
    ).toThrow('replacement failed')
    expect(readFileSync(targetPath, 'utf8')).toBe(source)
    expect(readdirSync(root)).toEqual(['package.json'])
  })
})
