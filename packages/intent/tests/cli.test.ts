import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isMainModule, main } from '../src/cli.js'
import { runMetaCommand } from '../src/commands/meta.js'
import { runValidateCommand } from '../src/commands/validate.js'
import * as discovery from '../src/discovery/scanner.js'
import { permissionPrompts } from './fixtures/permissions.js'
import type { PermissionPrompts } from '../src/commands/install/permissions.js'

const thisDir = dirname(fileURLToPath(import.meta.url))
const metaDir = join(thisDir, '..', 'meta')
const packageJsonPath = join(thisDir, '..', 'package.json')
const realTmpdir = realpathSync(tmpdir())

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(data, null, 2))
}

function writeSkillMd(dir: string, frontmatter: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true })
  const yamlLines = Object.entries(frontmatter)
    .map(
      ([key, value]) =>
        `${key}: ${typeof value === 'string' ? `"${value}"` : value}`,
    )
    .join('\n')

  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\n${yamlLines}\n---\n\nSkill content here.\n`,
  )
}

function writeInstalledIntentPackage(
  root: string,
  {
    description,
    name,
    skillName,
    version,
  }: {
    description: string
    name: string
    skillName: string
    version: string
  },
): void {
  const pkgDir = join(root, 'node_modules', ...name.split('/'))
  writeJson(join(pkgDir, 'package.json'), {
    name,
    version,
    intent: { version: 1, repo: 'TanStack/test', docs: 'docs/' },
  })
  writeSkillMd(join(pkgDir, 'skills', skillName), {
    name: skillName,
    description,
  })
}

function writeGlobalIntentPackage(
  globalRoot: string,
  version: string,
  frontmatter: Record<string, unknown> = {},
): string {
  const pkgDir = join(globalRoot, '@tanstack', 'query')
  writeJson(join(pkgDir, 'package.json'), {
    name: '@tanstack/query',
    version,
    intent: { version: 1, repo: 'TanStack/query', docs: 'docs/' },
  })
  writeSkillMd(join(pkgDir, 'skills', 'fetching'), {
    name: 'fetching',
    description: 'Global fetching skill',
    ...frontmatter,
  })
  return pkgDir
}

function mockFetchVersion(version: string) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ version }),
  } as Response)
}

let originalCwd: string
let logSpy: ReturnType<typeof vi.spyOn>
let infoSpy: ReturnType<typeof vi.spyOn>
let errorSpy: ReturnType<typeof vi.spyOn>
let stdoutWriteSpy: ReturnType<typeof vi.spyOn>
let tempDirs: Array<string>

function getHelpOutput(): string {
  return [...infoSpy.mock.calls, ...logSpy.mock.calls]
    .map((call) => String(call[0] ?? ''))
    .join('')
}

beforeEach(() => {
  originalCwd = process.cwd()
  tempDirs = []
  vi.stubEnv('INTENT_GLOBAL_NODE_MODULES', undefined)
  vi.stubEnv('INTENT_NO_NOTICES', undefined)
  vi.stubEnv('INTENT_AUDIENCE', undefined)
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  stdoutWriteSpy = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true)
})

afterEach(() => {
  process.chdir(originalCwd)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const dir of tempDirs) {
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('intent meta', () => {
  it('lists the shipped public meta-skills', async () => {
    const exitCode = await main(['meta'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('Meta-skills')
    expect(output).toContain('domain-discovery')
    expect(output).toContain('tree-generator')
    expect(output).toContain('generate-skill')
    expect(output).toContain('skill-staleness-check')
  })

  it('prints meta-skill content with reference paths usable from the caller', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-meta-reference-'))
    tempDirs.push(root)
    process.chdir(root)
    // Rewritten destinations always use forward slashes, on every platform.
    const referencePath = (name: string) =>
      join(metaDir, 'domain-discovery', 'references', name).split(sep).join('/')
    const expected = readFileSync(
      join(metaDir, 'domain-discovery', 'SKILL.md'),
      'utf8',
    )
      .replaceAll(
        '(references/deep-read.md)',
        `(${referencePath('deep-read.md')})`,
      )
      .replaceAll(
        '(references/deep-read.md#reading-order)',
        `(${referencePath('deep-read.md')}#reading-order)`,
      )
      .replaceAll(
        '(references/artifacts.md)',
        `(${referencePath('artifacts.md')})`,
      )
      .replaceAll(
        '(../generate-skill/SKILL.md)',
        `(${join(metaDir, 'generate-skill', 'SKILL.md')})`,
      )

    const exitCode = await main(['meta', 'domain-discovery'])

    expect(exitCode).toBe(0)
    expect(logSpy).toHaveBeenCalledWith(expected)
  })

  it('loads the focused procedure with format navigation and shipped full-library alternatives', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-focused-meta-'))
    tempDirs.push(root)
    process.chdir(root)

    const exitCode = await main(['meta', 'generate-skill'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('name: generate-skill\n')
    expect(output).toContain(
      'For full-library discovery or taxonomy design, use domain-discovery;',
    )
    expect(output).toContain(
      'for generating an approved full-library tree, use tree-generator.',
    )
    const format = join('generate-skill', 'references', 'skill-format.md')
    const distribution = join('generate-skill', 'references', 'distribution.md')
    const posix = (path: string) => path.split(sep).join('/')
    expect(output).toContain(`](${posix(join(metaDir, format))})`)
    expect(output).toContain(`](${posix(join(metaDir, distribution))})`)
    for (const path of [
      format,
      distribution,
      join('domain-discovery', 'SKILL.md'),
      join('tree-generator', 'SKILL.md'),
    ])
      expect(existsSync(join(metaDir, path))).toBe(true)
    expect(readdirSync(root)).toEqual([])
  })

  it('fails cleanly for invalid meta-skill names', async () => {
    const exitCode = await main(['meta', '../bad'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith('Invalid meta-skill name: "../bad"')
  })

  it('fails cleanly when a meta-skill does not exist', async () => {
    const exitCode = await main(['maintainer', 'meta', 'missing-skill'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      'Meta-skill "missing-skill" not found. Run `intent maintainer meta` to list available meta-skills.',
    )
  })

  it('ends the list with the command that prints one meta-skill', async () => {
    const exitCode = await main(['maintainer', 'meta'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('Run: intent maintainer meta <name>')
    expect(output).not.toContain('node_modules/@tanstack/intent/meta')
  })

  it('marks a meta-skill whose frontmatter cannot be read', () => {
    const metaRoot = mkdtempSync(join(realTmpdir, 'intent-meta-unreadable-'))
    tempDirs.push(metaRoot)
    mkdirSync(join(metaRoot, 'broken'))
    writeFileSync(join(metaRoot, 'broken', 'SKILL.md'), '# No frontmatter\n')

    runMetaCommand(undefined, metaRoot)
    const output = logSpy.mock.calls.flat().join('\n')

    expect(output).toMatch(/^ {2}broken +\(unreadable frontmatter\)$/m)
  })
})

describe('cli commands', () => {
  it('prints top-level help when no command is provided', async () => {
    const exitCode = await main([])
    const output = getHelpOutput()

    expect(exitCode).toBe(0)
    expect(output).toContain('Usage:')
    expect(output).toContain('$ intent <command> [options]')
    expect(output).toContain('Commands:')
  })

  it('prints top-level help for --help', async () => {
    const exitCode = await main(['--help'])
    const output = getHelpOutput()

    expect(exitCode).toBe(0)
    expect(output).toContain('Usage:')
    expect(output).toContain('$ intent <command> [options]')
  })

  it('prints the package version for --version', async () => {
    const { version } = JSON.parse(readFileSync(packageJsonPath, 'utf8'))

    expect(await main(['--version'])).toBe(0)
    expect(logSpy.mock.calls).toEqual([[version]])
  })

  it('prints top-level help for unknown commands', async () => {
    const exitCode = await main(['wat'])
    const output = getHelpOutput()

    expect(exitCode).toBe(1)
    expect(output).toContain('Usage:')
    expect(output).toContain('Commands:')
  })

  it('lists maintainer commands only under maintainer', async () => {
    const exitCode = await main(['--help'])
    const output = getHelpOutput()

    expect(exitCode).toBe(0)
    expect(output).toMatch(/^ {2}maintainer <action> \[name\] /m)
    expect(output).not.toMatch(
      /^ {2}(validate|repair|stale|meta|review|setup-github-actions)\b/m,
    )
  })

  it('still runs a maintainer command under its old top-level name', async () => {
    const exitCode = await main(['meta'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('generate-skill')
  })

  it('passes review workflow options through maintainer review', async () => {
    const exitCode = await main([
      'maintainer',
      'review',
      '--github-review',
      '--json',
    ])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      '--github-review cannot be combined with --json, --record or --check.',
    )
  })

  it('prints command help for help subcommands', async () => {
    const exitCode = await main(['help', 'list'])
    const output = getHelpOutput()

    expect(exitCode).toBe(0)
    expect(output).toContain('$ intent list [--json]')
  })

  it('fails cleanly for unknown help subcommands', async () => {
    const exitCode = await main(['help', 'wat'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith('Unknown command: wat')
  })

  it('prints the top-level help for help without a command', async () => {
    expect(await main(['--help'])).toBe(0)
    const topLevelHelp = getHelpOutput()
    infoSpy.mockClear()
    logSpy.mockClear()

    expect(await main(['help'])).toBe(0)
    expect(getHelpOutput()).toBe(topLevelHelp)
  })

  it('names an unknown command on stderr', async () => {
    const exitCode = await main(['wat'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith('Unknown command: wat')
  })

  it('names --version in the top-level usage', async () => {
    const exitCode = await main(['--help'])

    expect(exitCode).toBe(0)
    expect(getHelpOutput()).toContain('$ intent --version')
  })

  it('prints the maintainer overview for --help after an inherited property name', async () => {
    const exitCode = await main(['maintainer', 'toString', '--help'])

    expect(exitCode).toBe(0)
    expect(getHelpOutput()).toContain('Run the actions in this order.')
  })

  it('prints an ordered maintainer overview and per-action options', async () => {
    expect(await main(['maintainer', '--help'])).toBe(0)
    const overview = getHelpOutput()
    expect(overview).toContain('Run the actions in this order.')
    expect(overview.indexOf('setup:')).toBeLessThan(overview.indexOf('check:'))
    expect(overview).toContain('Writes: Nothing. Use it as the CI gate.')

    logSpy.mockClear()
    expect(await main(['maintainer', 'add', '--help'])).toBe(0)
    const add = getHelpOutput()
    expect(add).toContain('--domain <slug>')
    expect(add).not.toContain('--record')

    logSpy.mockClear()
    expect(await main(['maintainer'])).toBe(1)
    expect(getHelpOutput()).toContain('Usage: intent maintainer <action>')
  })

  it('prints command help when --help is passed after a subcommand', async () => {
    const exitCode = await main(['list', '--help'])
    const output = getHelpOutput()

    expect(exitCode).toBe(0)
    expect(output).toContain('$ intent list [--json]')
    expect(output).toContain('--json')
    expect(output).toContain('--show-hidden')
    expect(output).toContain('--why')
  })

  it('prints the install prompt', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-print-prompt-'))
    tempDirs.push(root)
    writeFileSync(join(root, 'package-lock.json'), '')
    process.chdir(root)

    const exitCode = await main(['install', '--print-prompt'])
    const output = String(logSpy.mock.calls[0]?.[0])

    expect(exitCode).toBe(0)
    expect(output).toContain('tanstackIntent:')
    expect(output).toContain('  - id: "@scope/package#skill-name"')
    expect(output).toContain(
      '    run: "npm exec --no -- intent load @scope/package#skill-name"',
    )
    expect(output).toContain('    for: "describe the task or code area here"')
    expect(output).not.toContain('skills:\n  - when:')
    expect(output).not.toContain('use: "@scope/package#skill-name"')
  })

  it('prints the install prompt with the runner of the project package manager', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-print-prompt-pnpm-'))
    tempDirs.push(root)
    writeFileSync(join(root, 'pnpm-lock.yaml'), '')
    process.chdir(root)

    const exitCode = await main(['install', '--print-prompt'])
    const output = String(logSpy.mock.calls[0]?.[0])

    expect(exitCode).toBe(0)
    expect(output).toContain('Run: `pnpm exec intent list`')
    expect(output).toContain('`pnpm exec intent list --global`')
    expect(output).toContain(
      '    run: "pnpm exec intent load @scope/package#skill-name"',
    )
    expect(output).not.toContain('npm exec --no')
  })

  it('lists excludes when none are configured', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-exclude-list-empty-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
    })
    process.chdir(root)

    const exitCode = await main(['exclude'])

    expect(exitCode).toBe(0)
    expect(logSpy).toHaveBeenCalledWith('No excludes configured.')
  })

  it('adds and lists an exclude pattern', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-exclude-add-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
    })
    process.chdir(root)

    const addExitCode = await main([
      'exclude',
      'add',
      '@tanstack/router#experimental-*',
    ])
    const listExitCode = await main(['exclude'])
    const pkg = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8'),
    ) as {
      intent?: { exclude?: Array<string> }
    }
    const output = logSpy.mock.calls.flat().join('\n')

    expect(addExitCode).toBe(0)
    expect(listExitCode).toBe(0)
    expect(pkg.intent?.exclude).toEqual(['@tanstack/router#experimental-*'])
    expect(output).toContain('Configured excludes:')
    expect(output).toContain('- @tanstack/router#experimental-*')
  })

  it('lists skills from a package.json with a comment and a trailing comma', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-jsonc-'))
    tempDirs.push(root)
    writeFileSync(
      join(root, 'package.json'),
      '{\n  // kept by hand\n  "name": "app",\n  "private": true,\n}\n',
    )
    process.chdir(root)

    const addExitCode = await main(['exclude', 'add', '*#draft-*'])
    logSpy.mockClear()
    const listExitCode = await main(['list', '--json'])

    expect(addExitCode).toBe(0)
    expect(errorSpy.mock.calls.flat().join('\n')).not.toContain('invalid JSON')
    expect(listExitCode).toBe(0)
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toMatchObject({
      skills: [],
    })
  })

  it('removes an exclude pattern', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-exclude-remove-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      intent: {
        exclude: ['@tanstack/router#experimental-*'],
      },
    })
    process.chdir(root)

    const exitCode = await main([
      'exclude',
      'remove',
      '@tanstack/router#experimental-*',
    ])
    const pkg = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8'),
    ) as {
      intent?: { exclude?: Array<string> }
    }

    expect(exitCode).toBe(0)
    expect(pkg.intent?.exclude).toEqual([])
    expect(logSpy).toHaveBeenCalledWith(
      'Removed exclude pattern "@tanstack/router#experimental-*" from package.json intent.exclude.',
    )
  })

  it('prints excludes as JSON', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-exclude-list-json-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      intent: {
        exclude: ['@tanstack/router#experimental-*', '*#draft-*'],
      },
    })
    process.chdir(root)

    const exitCode = await main(['exclude', 'list', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const parsed = JSON.parse(String(output)) as Array<string>

    expect(exitCode).toBe(0)
    expect(parsed).toEqual(['@tanstack/router#experimental-*', '*#draft-*'])
  })

  it('fails cleanly on unknown exclude actions', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-exclude-bad-action-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
    })
    process.chdir(root)

    const exitCode = await main(['exclude', 'enable', '@tanstack/router'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      'Unknown exclude action: enable. Expected list, add, or remove.',
    )
  })

  it('keeps tab indentation and untouched fields when adding an exclude', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-exclude-format-'))
    tempDirs.push(root)
    const packageJsonPath = join(root, 'package.json')
    writeFileSync(
      packageJsonPath,
      '{\n\t"name": "app",\n\t"scripts": { "build": "tsc" }\n}\n',
    )
    process.chdir(root)

    const exitCode = await main(['exclude', 'add', 'a#x'])

    expect(exitCode).toBe(0)
    expect(readFileSync(packageJsonPath, 'utf8')).toBe(
      '{\n\t"name": "app",\n\t"scripts": { "build": "tsc" },\n\t"intent": {\n\t\t"exclude": [\n\t\t\t"a#x"\n\t\t]\n\t}\n}\n',
    )
  })

  it('adds an exclude to a package.json with a comment and a trailing comma', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-exclude-jsonc-'))
    tempDirs.push(root)
    const packageJsonPath = join(root, 'package.json')
    writeFileSync(packageJsonPath, '{\n  // tooling\n  "name": "app",\n}\n')
    process.chdir(root)

    const exitCode = await main(['exclude', 'add', 'a#x'])

    expect(exitCode).toBe(0)
    expect(readFileSync(packageJsonPath, 'utf8')).toBe(
      '{\n  // tooling\n  "name": "app",\n  "intent": {\n    "exclude": [\n      "a#x"\n    ]\n  },\n}\n',
    )
  })

  it('refuses to add an exclude when intent is not an object', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-exclude-intent-'))
    tempDirs.push(root)
    const packageJsonPath = join(root, 'package.json')
    const source = '{"name":"app","intent":[]}\n'
    writeFileSync(packageJsonPath, source)
    process.chdir(root)

    const exitCode = await main(['exclude', 'add', 'a#x'])

    expect(exitCode).toBe(1)
    expect(errorSpy.mock.calls.flat().join('\n')).toContain(
      'intent must contain an object',
    )
    expect(logSpy).not.toHaveBeenCalled()
    expect(readFileSync(packageJsonPath, 'utf8')).toBe(source)
  })

  it.each(['null', '[]'])(
    'refuses to add an exclude when package.json holds %s',
    async (source) => {
      const root = mkdtempSync(join(realTmpdir, 'intent-cli-exclude-shape-'))
      tempDirs.push(root)
      const packageJsonPath = join(root, 'package.json')
      writeFileSync(packageJsonPath, source)
      process.chdir(root)

      const exitCode = await main(['exclude', 'add', 'a#x'])

      expect(exitCode).toBe(1)
      expect(errorSpy.mock.calls.flat().join('\n')).toContain(
        'package.json must contain an object',
      )
      expect(logSpy).not.toHaveBeenCalled()
      expect(readFileSync(packageJsonPath, 'utf8')).toBe(source)
    },
  )

  it('lists the excludes a workspace package inherits from the root', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-exclude-inherit-'))
    tempDirs.push(root)
    const appDir = join(root, 'packages', 'app')
    writeJson(join(root, 'package.json'), {
      name: 'workspace',
      private: true,
      workspaces: ['packages/*'],
      intent: { exclude: ['lib#core'] },
    })
    writeJson(join(appDir, 'package.json'), { name: 'app' })
    process.chdir(appDir)

    const exitCode = await main(['exclude', 'list'])

    expect(exitCode).toBe(0)
    expect(logSpy.mock.calls.flat()).toEqual([
      'No excludes configured in this package.json.',
      'Inherited from a parent package.json (also applied here):',
      '- lib#core',
    ])
  })

  it('writes skill loading guidance by default and is idempotent', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-'))
    const isolatedGlobalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-install-empty-global-'),
    )
    tempDirs.push(root, isolatedGlobalRoot)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      intent: { skills: [] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    process.env.INTENT_GLOBAL_NODE_MODULES = isolatedGlobalRoot
    process.chdir(root)

    const exitCode = await main(['install'])
    const agentsPath = join(root, 'AGENTS.md')
    const content = readFileSync(agentsPath, 'utf8')
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('Created AGENTS.md with skill loading guidance.')
    expect(content).toContain('## Skill Loading')
    expect(content).toContain('npm exec --no -- intent list')
    expect(content).toContain('If a listed skill matches the task')
    expect(content).toContain('before changing files')
    expect(content).toContain('Monorepos:')
    expect(content).toContain('Multiple matches:')
    expect(content).not.toContain('--global')
    expect(content).not.toContain('use: "@tanstack/query#fetching"')
    expect(content).not.toContain(root)
    expect(output).toContain(
      'Tip: Keep the intent-skills block near the top of AGENTS.md',
    )

    logSpy.mockClear()

    const secondExitCode = await main(['install'])
    const secondOutput = logSpy.mock.calls.flat().join('\n')

    expect(secondExitCode).toBe(0)
    expect(secondOutput).toContain(
      'No changes to AGENTS.md; skill loading guidance already current.',
    )
    expect(readFileSync(agentsPath, 'utf8')).toBe(content)
  })

  it('reviews existing permissions without replaying first-run selection', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-repeat-review-'))
    tempDirs.push(root)
    const packageJsonPath = join(root, 'package.json')
    writeJson(packageJsonPath, {
      name: 'app',
      intent: { skills: ['missing#keep', '@tanstack/query'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    process.chdir(root)
    const scanSpy = vi.spyOn(discovery, 'scanForIntents')
    const prompts: PermissionPrompts = {
      ...permissionPrompts(),
      editPermissions: vi.fn(async (_packages, current) => ({
        ...current,
        skills: [...current.skills, 'other'],
      })),
    }
    expect(
      await main(['install', '--review'], {
        isTTY: true,
        permissionPrompts: prompts,
      }),
    ).toBe(0)
    expect(scanSpy).toHaveBeenCalledOnce()
    scanSpy.mockRestore()
    expect(prompts.selectPermissions).not.toHaveBeenCalled()
    expect(prompts.editPermissions).toHaveBeenCalledOnce()
    expect(
      JSON.parse(readFileSync(packageJsonPath, 'utf8')).intent.skills,
    ).toEqual(['missing#keep', '@tanstack/query', 'other'])
    expect(logSpy.mock.calls.flat().join('\n')).toContain(
      'Permissions: updated',
    )
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toContain(
      '## Skill Loading',
    )
  })

  it.each(['--map', '--print-prompt', '--global', '--global-only'])(
    'rejects --review with %s before prompts or writes',
    async (flag) => {
      const prompts = permissionPrompts()
      expect(
        await main(['install', '--review', flag], {
          isTTY: true,
          permissionPrompts: prompts,
        }),
      ).toBe(1)
      expect(prompts.editPermissions).not.toHaveBeenCalled()
      expect(errorSpy.mock.calls.flat().join('\n')).toContain(
        '--review cannot be combined',
      )
    },
  )

  it.each(['--global', '--global-only'])(
    'rejects %s on install without --map before any writes',
    async (flag) => {
      const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-scope-'))
      tempDirs.push(root)
      writeJson(join(root, 'package.json'), {
        name: 'app',
        intent: { skills: [] },
      })
      process.chdir(root)

      const exitCode = await main(['install', flag])

      expect(exitCode).toBe(1)
      expect(errorSpy).toHaveBeenCalledWith(
        '--global and --global-only cannot be used without --map.',
      )
      expect(existsSync(join(root, 'AGENTS.md'))).toBe(false)
    },
  )

  it.each(['--map', '--dry-run', '--global', '--global-only'])(
    'rejects --print-prompt with %s without printing the prompt',
    async (flag) => {
      const exitCode = await main(['install', '--print-prompt', flag])

      expect(exitCode).toBe(1)
      expect(errorSpy).toHaveBeenCalledWith(
        '--print-prompt cannot be combined with --map, --dry-run, --global, or --global-only.',
      )
      expect(logSpy).not.toHaveBeenCalled()
    },
  )

  it('rejects non-TTY review without discovery or writes', async () => {
    const scanSpy = vi.spyOn(discovery, 'scanForIntents')
    try {
      expect(await main(['install', '--review'], { isTTY: false })).toBe(1)
      expect(scanSpy).not.toHaveBeenCalled()
      expect(errorSpy.mock.calls.flat().join('\n')).toContain(
        'Permission review requires an interactive terminal',
      )
    } finally {
      scanSpy.mockRestore()
    }
  })

  it.each(['cancel', 'decline', 'dry-run'])(
    'leaves repeat-install policy and guidance untouched on %s',
    async (action) => {
      const root = mkdtempSync(join(realTmpdir, 'intent-repeat-unchanged-'))
      tempDirs.push(root)
      const policyPath = join(root, 'package.json')
      const source = '{"name":"app","intent":{"skills":["missing"]}}\n'
      writeFileSync(policyPath, source)
      writeFileSync(join(root, 'AGENTS.md'), 'Existing guidance\n')
      process.chdir(root)
      const prompts = permissionPrompts({ confirmWrite: action !== 'decline' })
      vi.mocked(prompts.editPermissions).mockResolvedValue(
        action === 'cancel' ? null : { skills: [], exclude: [] },
      )
      const args = [
        'install',
        '--review',
        ...(action === 'dry-run' ? ['--dry-run'] : []),
      ]
      expect(
        await main(args, { isTTY: true, permissionPrompts: prompts }),
      ).toBe(0)
      expect(readFileSync(policyPath, 'utf8')).toBe(source)
      expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe(
        'Existing guidance\n',
      )
      if (action !== 'decline')
        expect(prompts.confirmWrite).not.toHaveBeenCalled()
    },
  )

  it('fails without writes when intent.skills is absent in non-TTY use', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-non-tty-'))
    tempDirs.push(root)
    const packageJsonPath = join(root, 'package.json')
    const agentsPath = join(root, 'AGENTS.md')
    const packageJson = '{\n  "name": "app",\n  "private": true\n}\n'
    const guidance = '# Existing guidance\n'
    writeFileSync(packageJsonPath, packageJson)
    writeFileSync(agentsPath, guidance)
    process.chdir(root)

    const exitCode = await main(['install'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      'Permissions: failed: intent.skills is not configured. Run `intent install` in an interactive terminal to review and confirm permissions.',
    )
    expect(readFileSync(packageJsonPath, 'utf8')).toBe(packageJson)
    expect(readFileSync(agentsPath, 'utf8')).toBe(guidance)
  })

  it('selects, previews, and confirms package permissions before guidance', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-confirm-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    process.chdir(root)
    const prompts = permissionPrompts({ selection: ['@tanstack/query'] })

    const exitCode = await main(['install'], {
      isTTY: true,
      permissionPrompts: prompts,
    })
    const packageJson = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8'),
    ) as { intent?: { skills?: Array<string> } }
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(packageJson.intent?.skills).toEqual(['@tanstack/query'])
    expect(output).toContain(
      `Permission destination: ${join(root, 'package.json')}`,
    )
    expect(output).toContain(
      'Selected: 1 skill from 1 package currently available.',
    )
    expect(output).toContain('Permissions: updated package.json.')
    expect(output).toContain('Guidance: created AGENTS.md.')
    expect(output).not.toContain(
      'Created AGENTS.md with skill loading guidance.',
    )
    expect(output).toContain('Available: 1 skill from 1 package.')
    expect(output).toContain('Next: npm exec --no -- intent list')
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toContain(
      '## Skill Loading',
    )
    expect(prompts.confirmWrite).toHaveBeenCalledOnce()
  })

  it('does not write policy or guidance when all candidates are excluded', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-excluded-'))
    tempDirs.push(root)
    const packageJsonPath = join(root, 'package.json')
    writeJson(packageJsonPath, {
      name: 'app',
      private: true,
      intent: { exclude: ['@tanstack/query'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    const packageJson = readFileSync(packageJsonPath, 'utf8')
    process.chdir(root)
    const prompts = permissionPrompts({ selection: [] })

    const exitCode = await main(['install'], {
      isTTY: true,
      permissionPrompts: prompts,
    })
    expect(exitCode).toBe(0)
    expect(prompts.selectPermissions).not.toHaveBeenCalled()
    expect(readFileSync(packageJsonPath, 'utf8')).toBe(packageJson)
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false)
    expect(logSpy.mock.calls.flat().join('\n')).toContain(
      'All discovered skills are excluded by intent.exclude.',
    )
  })

  it('can retry first-run setup after installing a package with skills', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-retry-'))
    tempDirs.push(root)
    const packageJsonPath = join(root, 'package.json')
    const source = '{"name":"app"}\n'
    writeFileSync(packageJsonPath, source)
    process.chdir(root)
    const prompts = permissionPrompts({ selection: ['pkg#core'] })
    const runtime = { isTTY: true, permissionPrompts: prompts }

    expect(await main(['install'], runtime)).toBe(0)
    expect(prompts.selectPermissions).not.toHaveBeenCalled()
    expect(readFileSync(packageJsonPath, 'utf8')).toBe(source)
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false)
    expect(logSpy.mock.calls.flat().join('\n')).toContain(
      'No intent-enabled skills found. Install a package that ships skills, then run intent install again.',
    )

    writeInstalledIntentPackage(root, {
      name: 'pkg',
      version: '1.0.0',
      skillName: 'core',
      description: 'Core guidance',
    })
    expect(await main(['install'], runtime)).toBe(0)
    expect(prompts.selectPermissions).toHaveBeenCalledOnce()
    expect(
      JSON.parse(readFileSync(packageJsonPath, 'utf8')).intent.skills,
    ).toEqual(['pkg#core'])
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(true)
  })

  it('reports intentional deny-all without claiming skills are available', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-deny-all-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), { name: 'app' })
    writeInstalledIntentPackage(root, {
      name: 'pkg',
      version: '1.0.0',
      skillName: 'core',
      description: 'Core guidance',
    })
    process.chdir(root)
    const prompts = permissionPrompts({ selection: [] })

    expect(
      await main(['install'], { isTTY: true, permissionPrompts: prompts }),
    ).toBe(0)
    expect(prompts.confirmWrite).toHaveBeenCalledWith(true)
    const output = logSpy.mock.calls.flat().join('\n')
    expect(output).toContain('Available: 0 skills from 0 packages.')
    expect(output).toContain(
      'To change permissions, run intent install --review.',
    )
    expect(output).not.toContain('Next:')
  })

  it('keeps confirmed permissions and reports a later guidance failure separately', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-install-guidance-failure-'),
    )
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    const agentsPath = join(root, 'AGENTS.md')
    const guidance = '<!-- intent-skills:start -->\ninvalid\n'
    process.chdir(root)
    const prompts = permissionPrompts({ selection: ['@tanstack/query'] })
    // The target is checked before the prompts, so only a file that changes
    // while the user answers can fail after the permissions are saved.
    vi.mocked(prompts.confirmWrite).mockImplementation(() => {
      writeFileSync(agentsPath, guidance)
      return Promise.resolve(true)
    })

    const exitCode = await main(['install'], {
      isTTY: true,
      permissionPrompts: prompts,
    })
    const pkg = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8'),
    ) as {
      intent?: { skills?: Array<string> }
    }
    const output = logSpy.mock.calls.flat().join('\n')
    const errors = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(1)
    expect(pkg.intent?.skills).toEqual(['@tanstack/query'])
    expect(output).toContain('Permissions: updated package.json.')
    expect(errors).toContain('Guidance: failed:')
    expect(errors).toContain('Invalid intent-skills block in')
    expect(readFileSync(agentsPath, 'utf8')).toBe(guidance)
  })

  it('fails on an invalid guidance target before permissions are saved', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-install-guidance-first-'),
    )
    tempDirs.push(root)
    const packageJsonPath = join(root, 'package.json')
    const packageJson = '{\n  "name": "app"\n}\n'
    writeFileSync(packageJsonPath, packageJson)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    const agentsPath = join(root, 'AGENTS.md')
    const guidance = '<!-- intent-skills:start -->\ninvalid\n'
    writeFileSync(agentsPath, guidance)
    process.chdir(root)
    const prompts = permissionPrompts({ selection: ['@tanstack/query'] })

    const exitCode = await main(['install'], {
      isTTY: true,
      permissionPrompts: prompts,
    })
    const errors = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(1)
    expect(errors).toContain('Guidance: failed:')
    expect(errors).toContain('Invalid intent-skills block in')
    expect(prompts.selectPermissions).not.toHaveBeenCalled()
    expect(readFileSync(packageJsonPath, 'utf8')).toBe(packageJson)
    expect(readFileSync(agentsPath, 'utf8')).toBe(guidance)
  })

  it('rejects invalid policy before permission setup without writes', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-install-invalid-package-'),
    )
    tempDirs.push(root)
    const packageJsonPath = join(root, 'package.json')
    const packageJson = '{ "name": "app", '
    writeFileSync(packageJsonPath, packageJson)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    process.chdir(root)
    const prompts = permissionPrompts({ selection: ['@tanstack/query'] })

    const exitCode = await main(['install'], {
      isTTY: true,
      permissionPrompts: prompts,
    })
    const errors = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(1)
    expect(errors).toContain(
      `Failed to parse Intent policy from ${packageJsonPath}: invalid JSON.`,
    )
    expect(prompts.selectPermissions).not.toHaveBeenCalled()
    expect(logSpy).not.toHaveBeenCalled()
    expect(readFileSync(packageJsonPath, 'utf8')).toBe(packageJson)
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false)
  })

  it.each([
    ['decline', permissionPrompts({ confirmWrite: false })],
    ['selection cancel', permissionPrompts({ selection: null })],
    ['confirmation cancel', permissionPrompts({ confirmWrite: null })],
  ])(
    'leaves configuration and guidance unchanged on %s',
    async (_label, prompts) => {
      const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-cancel-'))
      tempDirs.push(root)
      const packageJsonPath = join(root, 'package.json')
      const agentsPath = join(root, 'AGENTS.md')
      const packageJson = '{\n  "name": "app"\n}\n'
      const guidance = '# Existing guidance\n'
      writeFileSync(packageJsonPath, packageJson)
      writeFileSync(agentsPath, guidance)
      writeInstalledIntentPackage(root, {
        name: '@tanstack/query',
        version: '5.0.0',
        skillName: 'fetching',
        description: 'Query data fetching patterns',
      })
      process.chdir(root)
      const exitCode = await main(['install'], {
        isTTY: true,
        permissionPrompts: prompts,
      })

      expect(exitCode).toBe(0)
      expect(readFileSync(packageJsonPath, 'utf8')).toBe(packageJson)
      expect(readFileSync(agentsPath, 'utf8')).toBe(guidance)
    },
  )

  it('prints generated skill loading guidance without writing during dry run', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-dry-run-'))
    const isolatedGlobalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-install-dry-run-empty-global-'),
    )
    tempDirs.push(root, isolatedGlobalRoot)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      intent: { skills: ['*'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/router',
      version: '1.0.0',
      skillName: 'routing',
      description: 'Router patterns',
    })

    process.env.INTENT_GLOBAL_NODE_MODULES = isolatedGlobalRoot
    process.chdir(root)

    const exitCode = await main(['install', '--dry-run'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('Generated skill loading guidance for AGENTS.md.')
    expect(output).toContain('npm exec --no -- intent list')
    expect(output).toContain('npm exec --no -- intent load <package>#<skill>')
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false)
  })

  it('previews first-run permissions without writing during dry run', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-install-first-run-dry-'),
    )
    tempDirs.push(root)
    const packageJsonPath = join(root, 'package.json')
    const packageJson = '{\n  "name": "app"\n}\n'
    writeFileSync(packageJsonPath, packageJson)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    process.chdir(root)
    const prompts = permissionPrompts({ selection: ['@tanstack/query'] })

    const exitCode = await main(['install', '--dry-run'], {
      isTTY: true,
      permissionPrompts: prompts,
    })
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain(
      'Selected: 1 skill from 1 package currently available.',
    )
    expect(output).toContain('Permissions: unchanged package.json (dry run).')
    expect(output).toContain('Generated skill loading guidance for AGENTS.md.')
    expect(prompts.selectPermissions).toHaveBeenCalledOnce()
    expect(prompts.confirmWrite).not.toHaveBeenCalled()
    expect(readFileSync(packageJsonPath, 'utf8')).toBe(packageJson)
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false)
  })

  it('prints package-manager-specific install guidance', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-install-package-runner-'),
    )
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      intent: { skills: ['@tanstack/router'] },
    })
    writeFileSync(join(root, 'pnpm-lock.yaml'), '')

    process.chdir(root)

    const exitCode = await main(['install', '--dry-run'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('pnpm exec intent list')
    expect(output).toContain('pnpm exec intent load <package>#<skill>')
  })

  it('writes skill loading guidance even with no discovered skills', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-empty-'))
    const isolatedGlobalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-install-empty-global-'),
    )
    tempDirs.push(root, isolatedGlobalRoot)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      intent: { skills: [] },
    })

    process.env.INTENT_GLOBAL_NODE_MODULES = isolatedGlobalRoot
    process.chdir(root)

    const exitCode = await main(['install'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('Created AGENTS.md with skill loading guidance.')
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toContain(
      'npm exec --no -- intent list',
    )
  })

  it('keeps inherited intent.skills on the guidance-only install path', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-inherited-'))
    const packageRoot = join(root, 'packages', 'app')
    tempDirs.push(root)
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/*\n',
    )
    writeJson(join(root, 'package.json'), {
      name: 'workspace',
      private: true,
      intent: { skills: ['*'] },
    })
    writeJson(join(packageRoot, 'package.json'), {
      name: '@scope/app',
      private: true,
    })
    const packageJsonPath = join(packageRoot, 'package.json')
    const packageJson = readFileSync(packageJsonPath, 'utf8')
    process.chdir(packageRoot)

    const exitCode = await main(['install'])

    expect(exitCode).toBe(0)
    expect(readFileSync(packageJsonPath, 'utf8')).toBe(packageJson)
    expect(readFileSync(join(packageRoot, 'AGENTS.md'), 'utf8')).toContain(
      '## Skill Loading',
    )
  })

  it('installs hooks with the hooks install command', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-hooks-install-'))
    tempDirs.push(root)
    process.chdir(root)

    const exitCode = await main(['hooks', 'install', '--agents', 'claude'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('Installed Intent hooks for claude (project)')
    expect(existsSync(join(root, '.claude', 'settings.json'))).toBe(true)
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false)
  })

  it('fails cleanly for invalid hooks install options', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-hooks-bad-options-'))
    tempDirs.push(root)
    process.chdir(root)

    const exitCode = await main(['hooks', 'install', '--scope', 'repo'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      'Unknown hook scope: repo. Expected project or user.',
    )
    expect(existsSync(join(root, '.claude', 'settings.json'))).toBe(false)
  })

  it('exits 1 when an agent named in --agents is skipped', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-hooks-skipped-'))
    tempDirs.push(root)
    process.chdir(root)

    const exitCode = await main([
      'hooks',
      'install',
      '--agents',
      'copilot',
      '--scope',
      'project',
    ])

    expect(exitCode).toBe(1)
    expect(logSpy.mock.calls.flat().join('\n')).toContain(
      'Skipped Intent hooks for copilot',
    )
    expect(errorSpy).toHaveBeenCalledWith(
      'Intent hooks were not installed for: copilot.',
    )
  })

  it('exits 0 when --agents all skips an agent that does not support the scope', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-hooks-all-skip-'))
    tempDirs.push(root)
    process.chdir(root)

    const exitCode = await main([
      'hooks',
      'install',
      '--agents',
      'all',
      '--scope',
      'project',
    ])

    expect(exitCode).toBe(0)
    expect(logSpy.mock.calls.flat().join('\n')).toContain(
      'Skipped Intent hooks for copilot',
    )
  })

  it('prints the Yarn 2 and later command in the list tree', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-yarn-berry-'))
    const isolatedGlobalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-yarn-berry-empty-global-'),
    )
    tempDirs.push(root, isolatedGlobalRoot)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      packageManager: 'yarn@4.18.1',
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    process.env.INTENT_GLOBAL_NODE_MODULES = isolatedGlobalRoot
    process.chdir(root)

    const exitCode = await main(['list'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('yarn exec intent load @tanstack/query#fetching')
    expect(output).not.toContain('--silent')
  })

  it('writes the Yarn 2 and later command in install --map', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-yarn-berry-'))
    const isolatedGlobalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-yarn-berry-empty-global-'),
    )
    tempDirs.push(root, isolatedGlobalRoot)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      packageManager: 'yarn@4.18.1',
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    process.env.INTENT_GLOBAL_NODE_MODULES = isolatedGlobalRoot
    process.chdir(root)

    const exitCode = await main(['install', '--map'])
    const content = readFileSync(join(root, 'AGENTS.md'), 'utf8')

    expect(exitCode).toBe(0)
    expect(content).toContain(
      'run: "yarn exec intent load @tanstack/query#fetching"',
    )
  })

  it('writes install mappings with --map and is idempotent', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-map-'))
    const isolatedGlobalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-install-map-empty-global-'),
    )
    tempDirs.push(root, isolatedGlobalRoot)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    process.env.INTENT_GLOBAL_NODE_MODULES = isolatedGlobalRoot
    process.chdir(root)

    const exitCode = await main(['install', '--map'])
    const agentsPath = join(root, 'AGENTS.md')
    const content = readFileSync(agentsPath, 'utf8')
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('Created AGENTS.md with 1 mapping.')
    expect(content).toContain('for: "Query data fetching patterns"')
    expect(content).toContain('id: "@tanstack/query#fetching"')
    expect(content).toContain(
      'run: "npm exec --no -- intent load @tanstack/query#fetching"',
    )
    expect(content).not.toContain('load:')
    expect(content).not.toContain(root)

    logSpy.mockClear()

    const secondExitCode = await main(['install', '--map'])
    const secondOutput = logSpy.mock.calls.flat().join('\n')

    expect(secondExitCode).toBe(0)
    expect(secondOutput).toContain(
      'No changes to AGENTS.md; 1 mapping already current.',
    )
    expect(readFileSync(agentsPath, 'utf8')).toBe(content)
  })

  it('omits unlisted packages from the install --map block', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-allowlist-'))
    const isolatedGlobalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-install-allowlist-global-'),
    )
    tempDirs.push(root, isolatedGlobalRoot)
    writeJson(join(root, 'package.json'), {
      name: 'app',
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
      description: 'Unlisted panel skill',
    })

    process.env.INTENT_GLOBAL_NODE_MODULES = isolatedGlobalRoot
    process.chdir(root)

    const exitCode = await main(['install', '--map'])
    const content = readFileSync(join(root, 'AGENTS.md'), 'utf8')

    expect(exitCode).toBe(0)
    expect(content).toContain('id: "@tanstack/query#fetching"')
    expect(content).not.toContain('@tanstack/unlisted')
  })

  it('ignores configured global packages during install --map by default', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-local-only-'))
    const globalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-install-local-only-global-'),
    )
    tempDirs.push(root, globalRoot)

    writeGlobalIntentPackage(globalRoot, '5.0.0')

    process.env.INTENT_GLOBAL_NODE_MODULES = globalRoot
    process.chdir(root)

    const exitCode = await main(['install', '--map', '--dry-run'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('No intent-enabled skills found.')
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false)
  })

  it('includes configured global packages during install --map when requested', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-global-'))
    const globalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-install-global-node-modules-'),
    )
    tempDirs.push(root, globalRoot)

    writeGlobalIntentPackage(globalRoot, '5.0.0')

    process.env.INTENT_GLOBAL_NODE_MODULES = globalRoot
    process.chdir(root)

    const exitCode = await main(['install', '--map', '--global', '--dry-run'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('Generated 1 mapping for AGENTS.md.')
    expect(output).toContain('for: "Global fetching skill"')
    expect(output).toContain('id: "@tanstack/query#fetching"')
  })

  it('uses only global packages during install --map --global-only', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-install-global-only-'),
    )
    const globalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-install-global-only-node-modules-'),
    )
    tempDirs.push(root, globalRoot)

    writeInstalledIntentPackage(root, {
      name: '@tanstack/local',
      version: '1.0.0',
      skillName: 'local-skill',
      description: 'Local skill',
    })
    writeGlobalIntentPackage(globalRoot, '5.0.0')

    process.env.INTENT_GLOBAL_NODE_MODULES = globalRoot
    process.chdir(root)

    const exitCode = await main(['install', '--map', '--global-only'])
    const content = readFileSync(join(root, 'AGENTS.md'), 'utf8')

    expect(exitCode).toBe(0)
    expect(content).toContain('id: "@tanstack/query#fetching"')
    expect(content).not.toContain('@tanstack/local#local-skill')
  })

  it('writes install mappings when a description names a local path', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-map-path-'))
    tempDirs.push(root)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'widgets',
      description: 'Use when configuring widgets in ./src/widgets',
    })
    process.chdir(root)

    const exitCode = await main(['install', '--map'])

    expect(exitCode).toBe(0)
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toContain(
      'for: "Use when configuring widgets in ./src/widgets"',
    )
  })

  it('keeps a description that holds the end marker inside the managed block', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-map-marker-'))
    tempDirs.push(root)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Docs <!-- intent-skills:end --> tail',
    })
    process.chdir(root)
    const agentsPath = join(root, 'AGENTS.md')

    expect(await main(['install', '--map'])).toBe(0)
    const firstContent = readFileSync(agentsPath, 'utf8')
    expect(await main(['install', '--map'])).toBe(0)

    expect(readFileSync(agentsPath, 'utf8')).toBe(firstContent)
    expect(firstContent).toContain('for: "Docs intent-skills:end tail"')
    expect(firstContent.endsWith('"\n<!-- intent-skills:end -->\n')).toBe(true)
  })

  it('prints no terminal control bytes from a description in install --map --dry-run', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-map-esc-'))
    tempDirs.push(root)
    // The YAML escapes decode to ESC and BEL; the second ESC keeps a live
    // sequence when only complete sequences are removed.
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Fetch \\e\\e[31m[31mred\\e[0m data\\a',
    })
    process.chdir(root)

    const exitCode = await main(['install', '--map', '--dry-run'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('for: "Fetch [31mred data"')
    expect(output).not.toContain('\u001b')
    expect(output).not.toContain('\u0007')
  })

  it('removes invisible format characters from a description in install --map --dry-run', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-map-cf-'))
    tempDirs.push(root)
    // A bidi override, a zero-width joiner, and two tag characters.
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Fetch\\u202E data\\u200D now\\U000E0041\\U000E0042',
    })
    process.chdir(root)

    expect(await main(['install', '--map', '--dry-run'])).toBe(0)
    const output = logSpy.mock.calls.flat().join('\n')

    expect(output).toContain('for: "Fetch data now"')
    expect(output).not.toMatch(/\p{Cf}/u)
  })

  it('skips a skill whose name cannot be written as a command and names it', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-map-skip-'))
    tempDirs.push(root)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    writeSkillMd(
      join(root, 'node_modules', '@tanstack', 'query', 'skills', 'setup+v2'),
      { name: 'setup+v2', description: 'Setup' },
    )
    process.chdir(root)

    const exitCode = await main(['install', '--map'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('Created AGENTS.md with 1 mapping.')
    expect(output).toContain('@tanstack/query#setup+v2')
    const content = readFileSync(join(root, 'AGENTS.md'), 'utf8')
    expect(content).toContain('id: "@tanstack/query#fetching"')
    expect(content).not.toContain('setup+v2')
  })

  it('warns when a second agent config file also holds a mapping block', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-map-two-'))
    tempDirs.push(root)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    const staleBlock =
      '<!-- intent-skills:start -->\nold\n<!-- intent-skills:end -->\n'
    writeFileSync(join(root, 'AGENTS.md'), staleBlock)
    writeFileSync(join(root, 'CLAUDE.md'), staleBlock)
    process.chdir(root)

    const exitCode = await main(['install', '--map'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('Updated AGENTS.md with 1 mapping.')
    expect(output).toContain(
      'CLAUDE.md also contains an intent-skills block. Only AGENTS.md was updated.',
    )
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toBe(staleBlock)
  })

  it('warns when a second agent config file also holds a maintainer block', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-maint-two-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), { name: 'library' })
    const staleBlock =
      '<!-- intent-maintainer:start -->\nold\n<!-- intent-maintainer:end -->\n'
    writeFileSync(join(root, 'AGENTS.md'), staleBlock)
    writeFileSync(join(root, 'CLAUDE.md'), staleBlock)
    process.chdir(root)

    const exitCode = await main(['install', '--maintainer'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('Maintainer guidance: updated AGENTS.md.')
    expect(output).toContain(
      'CLAUDE.md also contains an intent-maintainer block. Only AGENTS.md was updated.',
    )
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toBe(staleBlock)
  })

  it('warns when a second agent config file also holds a guidance block', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-two-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      intent: { skills: [] },
    })
    const staleBlock =
      '<!-- intent-skills:start -->\nold\n<!-- intent-skills:end -->\n'
    writeFileSync(join(root, 'AGENTS.md'), staleBlock)
    writeFileSync(join(root, 'CLAUDE.md'), staleBlock)
    process.chdir(root)

    const exitCode = await main(['install'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('Updated AGENTS.md with skill loading guidance.')
    expect(output).toContain(
      'CLAUDE.md also contains an intent-skills block. Only AGENTS.md was updated.',
    )
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toBe(staleBlock)
  })

  it('writes AGENTS.md when other agent config files link outside the repository or dangle', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-links-'))
    const outside = mkdtempSync(join(realTmpdir, 'intent-cli-install-out-'))
    tempDirs.push(root, outside)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      intent: { skills: [] },
    })
    const sharedRulesPath = join(outside, 'rules.md')
    writeFileSync(sharedRulesPath, 'Shared rules\n')
    symlinkSync(sharedRulesPath, join(root, 'CLAUDE.md'))
    symlinkSync(join(outside, 'missing.md'), join(root, '.cursorrules'))
    process.chdir(root)

    const exitCode = await main(['install'])

    expect(exitCode).toBe(0)
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toContain(
      '## Skill Loading',
    )
    expect(readFileSync(sharedRulesPath, 'utf8')).toBe('Shared rules\n')
  })

  it('installs the mapping when another agent config path is a directory', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-dir-'))
    tempDirs.push(root)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    writeFileSync(
      join(root, 'AGENTS.md'),
      '<!-- intent-skills:start -->\nold\n<!-- intent-skills:end -->\n',
    )
    mkdirSync(join(root, '.cursorrules'))
    process.chdir(root)

    const exitCode = await main(['install', '--map'])

    expect(exitCode).toBe(0)
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toContain(
      '@tanstack/query#fetching',
    )
  })

  it('writes the Yarn 2 runner into the guidance of a Yarn 2 project', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-install-yarn-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      packageManager: 'yarn@4.18.1',
      intent: { skills: [] },
    })
    process.chdir(root)

    const exitCode = await main(['install'])
    const guidance = readFileSync(join(root, 'AGENTS.md'), 'utf8')

    expect(exitCode).toBe(0)
    expect(guidance).toContain('`yarn exec intent list`')
    expect(guidance).not.toContain('--silent')
  })

  it('removes scaffold in favor of the maintainer workflow', async () => {
    expect(await main(['scaffold'])).toBe(1)
    expect(getHelpOutput()).toContain('maintainer')
  })

  it('updates package.json for skill publishing', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-edit-package-json-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'pkg',
      version: '1.0.0',
    })

    process.chdir(root)

    const exitCode = await main(['edit-package-json'])
    const pkg = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8'),
    ) as {
      keywords?: Array<string>
      files?: Array<string>
    }
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(pkg.keywords).toContain('tanstack-intent')
    expect(pkg.files).toBeUndefined()
    expect(output).toContain('Added keywords: "tanstack-intent"')
  })

  it('refuses to edit a package.json with a duplicate keywords key', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-edit-duplicate-'))
    tempDirs.push(root)
    const packageJsonPath = join(root, 'package.json')
    const source =
      '{\n  "name": "pkg",\n  "keywords": ["a"],\n  "keywords": ["b"]\n}\n'
    writeFileSync(packageJsonPath, source)
    process.chdir(root)

    const exitCode = await main(['edit-package-json'])

    expect(exitCode).toBe(1)
    expect(errorSpy.mock.calls.flat().join('\n')).toContain(
      '"keywords" appears more than once',
    )
    expect(readFileSync(packageJsonPath, 'utf8')).toBe(source)
  })

  it.each(['setup-github-actions', 'setup'])(
    'copies github workflow templates with %s',
    async (command) => {
      const root = mkdtempSync(join(realTmpdir, 'intent-cli-setup-gha-'))
      tempDirs.push(root)
      writeJson(join(root, 'package.json'), {
        name: '@scope/pkg',
        version: '1.0.0',
        intent: { version: 1, repo: 'scope/pkg', docs: 'docs/' },
      })

      process.chdir(root)

      const exitCode = await main([command])
      const workflowsDir = join(root, '.github', 'workflows')
      const output = logSpy.mock.calls.flat().join('\n')

      expect(exitCode).toBe(0)
      expect(existsSync(workflowsDir)).toBe(true)
      expect(output).toContain('Copied workflow:')
      expect(output).toContain('Template variables applied:')
    },
  )

  it('copies github workflow templates to the workspace root', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-setup-gha-mono-'))
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      private: true,
      workspaces: ['packages/*'],
    })
    writeJson(join(root, 'packages', 'router', 'package.json'), {
      name: '@tanstack/router',
      version: '1.0.0',
      intent: { version: 1, repo: 'TanStack/router', docs: 'docs/' },
    })
    writeSkillMd(join(root, 'packages', 'router', 'skills', 'routing'), {
      name: 'routing',
      description: 'Routing skill',
    })

    process.chdir(join(root, 'packages', 'router'))

    const exitCode = await main(['setup-github-actions'])
    const rootWorkflowsDir = join(root, '.github', 'workflows')
    const packageWorkflowsDir = join(
      root,
      'packages',
      'router',
      '.github',
      'workflows',
    )
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(existsSync(rootWorkflowsDir)).toBe(true)
    expect(existsSync(packageWorkflowsDir)).toBe(false)
    expect(output).toContain('Mode:     monorepo')
  })

  it('lists installed intent packages as json', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-'))
    const isolatedGlobalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-list-empty-global-'),
    )
    tempDirs.push(root, isolatedGlobalRoot)
    const pkgDir = join(root, 'node_modules', '@tanstack', 'db')

    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      intent: { skills: ['@tanstack/db'] },
    })
    writeJson(join(pkgDir, 'package.json'), {
      name: '@tanstack/db',
      version: '0.5.2',
      intent: { version: 1, repo: 'TanStack/db', docs: 'docs/' },
    })
    writeSkillMd(join(pkgDir, 'skills', 'db-core'), {
      name: 'db-core',
      description: 'Core database concepts',
    })
    writeFileSync(
      join(pkgDir, 'skills/db-core/SKILL.md'),
      '---\nname: db-core\ndescription: Use when configuring TanStack DB collections.\nmetadata:\n  purpose: Core database concepts\n---\n',
    )

    process.env.INTENT_GLOBAL_NODE_MODULES = isolatedGlobalRoot
    process.chdir(root)

    const exitCode = await main(['list', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const parsed = JSON.parse(String(output)) as {
      packages: Array<{
        name: string
        version: string
        source: 'local' | 'global'
        skillCount: number
      }>
      skills: Array<{ use: string; packageName: string; skillName: string }>
      conflicts: Array<{ packageName: string }>
      warnings: Array<string>
    }

    expect(exitCode).toBe(0)
    expect(parsed.packages).toHaveLength(1)
    expect(parsed.packages[0]).toMatchObject({
      name: '@tanstack/db',
      version: '0.5.2',
      source: 'local',
      skillCount: 1,
    })
    expect(parsed.skills).toEqual([
      expect.objectContaining({
        use: '@tanstack/db#db-core',
        packageName: '@tanstack/db',
        skillName: 'db-core',
        description: 'Use when configuring TanStack DB collections.',
        purpose: 'Core database concepts',
      }),
    ])
    expect(parsed.conflicts).toEqual([])
    expect(parsed.warnings).toEqual([])
    logSpy.mockClear()
    expect(await main(['list'])).toBe(0)
    const text = logSpy.mock.calls.flat().join('\n')
    expect(text).toContain('Use when configuring TanStack DB collections.')
    expect(text).not.toContain('Core database concepts')
  })

  it('prints full load commands for every skill in human list output', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-load-commands-'))
    tempDirs.push(root)
    const pkgDir = join(root, 'node_modules', '@tanstack', 'query')

    writeJson(join(pkgDir, 'package.json'), {
      name: '@tanstack/query',
      version: '5.0.0',
      intent: { version: 1, repo: 'TanStack/query', docs: 'docs/' },
    })
    writeSkillMd(join(pkgDir, 'skills', 'fetching'), {
      name: 'fetching',
      description: 'Query fetching skill',
    })
    writeSkillMd(join(pkgDir, 'skills', 'query', 'cache'), {
      name: 'query/cache',
      description: 'Query cache skill',
    })

    process.chdir(root)

    const exitCode = await main(['list'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain(
      'Load: npm exec --no -- intent load @tanstack/query#fetching',
    )
    expect(output).toContain(
      'Load: npm exec --no -- intent load @tanstack/query#query/cache',
    )
  })

  it('reveals hidden skill sources for human list output when requested', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-hidden-human-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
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
      name: 'get-tsconfig',
      version: '4.0.0',
      skillName: 'config',
      description: 'TypeScript config lookup',
    })
    process.env.INTENT_AUDIENCE = 'human'
    process.chdir(root)

    const exitCode = await main(['list', '--show-hidden'])
    const output = logSpy.mock.calls.flat().join('\n')
    const stderr = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('Hidden skill sources:')
    expect(output).toContain('get-tsconfig')
    expect(output).toContain('1 skill')
    expect(stderr).toContain('get-tsconfig')
    expect(stderr).toContain('Add to opt in')
  })

  it('does not reveal hidden skill sources to agent list output', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-hidden-agent-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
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
      name: 'get-tsconfig',
      version: '4.0.0',
      skillName: 'config',
      description: 'TypeScript config lookup',
    })
    process.env.INTENT_AUDIENCE = 'agent'
    process.chdir(root)

    const exitCode = await main(['list', '--show-hidden'])
    const output = logSpy.mock.calls.flat().join('\n')
    const stderr = errorSpy.mock.calls.flat().join('\n')
    const combined = `${output}\n${stderr}`

    expect(exitCode).toBe(0)
    expect(combined).toContain(
      'Hidden skill sources are not revealed in agent sessions. Run this command outside the agent session to review candidates.',
    )
    expect(combined).toContain(
      '1 discovered skill source with 1 skill is hidden',
    )
    expect(combined).not.toContain('get-tsconfig')
    expect(combined).not.toContain('Add to opt in')
  })

  it('does not reveal hidden skill sources in agent JSON output', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-hidden-json-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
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
      name: 'get-tsconfig',
      version: '4.0.0',
      skillName: 'config',
      description: 'TypeScript config lookup',
    })
    process.env.INTENT_AUDIENCE = 'agent'
    process.chdir(root)

    const exitCode = await main(['list', '--json'])
    const output = String(logSpy.mock.calls.at(-1)?.[0] ?? '')
    const parsed = JSON.parse(output) as {
      hiddenSourceCount: number
      hiddenSources: Array<unknown>
      notices: Array<string>
    }

    expect(exitCode).toBe(0)
    expect(parsed.hiddenSourceCount).toBe(1)
    expect(parsed.hiddenSources).toEqual([])
    expect(parsed.notices).toEqual([
      '1 discovered skill source with 1 skill is hidden because it is not listed in intent.skills. Ask the user to run `intent list --show-hidden` outside the agent session to review candidates.',
    ])
    expect(output).not.toContain('get-tsconfig')
    expect(output).not.toContain('Add to opt in')
  })

  it('prints no hidden-source line in an agent session when nothing is hidden', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-none-hidden-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      intent: { skills: ['@tanstack/query'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    process.env.INTENT_AUDIENCE = 'agent'
    process.chdir(root)

    const exitCode = await main(['list', '--show-hidden'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('@tanstack/query')
    expect(output).not.toContain('Hidden skill sources')
  })

  describe('list --why', () => {
    function writeWhyProject(skills: Array<string>): void {
      const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-why-'))
      tempDirs.push(root)
      writeJson(join(root, 'package.json'), {
        name: 'app',
        private: true,
        intent: { skills },
      })
      writeInstalledIntentPackage(root, {
        name: '@tanstack/query',
        version: '5.0.0',
        skillName: 'fetching',
        description: 'Query data fetching patterns',
      })
      writeInstalledIntentPackage(root, {
        name: 'get-tsconfig',
        version: '4.0.0',
        skillName: 'config',
        description: 'TypeScript config lookup',
      })
      process.chdir(root)
    }

    it('explains why each listed skill is available with --why', async () => {
      writeWhyProject(['@tanstack/query'])
      process.env.INTENT_AUDIENCE = 'human'

      const exitCode = await main(['list', '--why'])
      const output = logSpy.mock.calls.flat().join('\n')

      expect(exitCode).toBe(0)
      expect(output).toContain(
        'Load: npm exec --no -- intent load @tanstack/query#fetching\n      Why: the package is listed in intent.skills as "@tanstack/query"',
      )
      expect(output).toContain('Skill policy:')
      expect(output).toContain('  intent.skills: allowlist in package.json')
      expect(output).toContain(
        '  Blocked: 1 skill\n    1 skill in 1 package: package not listed in intent.skills\n  Run `intent list --why --show-hidden` to name them.',
      )
      expect(output).not.toContain('get-tsconfig')
      expect(output).not.toContain('Blocked skills:')
    })

    it('names each blocked skill and its reason with --why --show-hidden', async () => {
      writeWhyProject(['@tanstack/query', 'workspace:get-tsconfig'])
      process.env.INTENT_AUDIENCE = 'human'

      const exitCode = await main(['list', '--why', '--show-hidden'])
      const output = logSpy.mock.calls.flat().join('\n')

      expect(exitCode).toBe(0)
      expect(output).toContain(
        'Blocked skills:\n\n  get-tsconfig#config\n    Why: intent.skills lists "workspace:get-tsconfig" as a workspace source, but the package is an npm source',
      )
      expect(output).toContain(
        '1 skill in 1 package: listed in intent.skills as another source kind',
      )
      expect(output).toContain(
        'Declared in intent.skills but not discovered:\n    workspace:get-tsconfig',
      )
      expect(output).not.toContain('--show-hidden` to name them')
    })

    it('does not name blocked skills in an agent session with --why --show-hidden', async () => {
      writeWhyProject(['@tanstack/query'])
      process.env.INTENT_AUDIENCE = 'agent'

      const exitCode = await main(['list', '--why', '--show-hidden'])
      const output = logSpy.mock.calls.flat().join('\n')
      const stderr = errorSpy.mock.calls.flat().join('\n')

      expect(exitCode).toBe(0)
      expect(output).toContain(
        'Why: the package is listed in intent.skills as "@tanstack/query"',
      )
      expect(output).toContain(
        '1 skill in 1 package: package not listed in intent.skills',
      )
      expect(output).toContain(
        'Blocked skills are not named in agent sessions. Ask the user to run `intent list --why --show-hidden` outside the agent session to review them.',
      )
      expect(`${output}\n${stderr}`).not.toContain('get-tsconfig')
    })

    it('explains why nothing is listed under an empty allowlist', async () => {
      writeWhyProject([])
      process.env.INTENT_AUDIENCE = 'human'

      const exitCode = await main(['list', '--why'])
      const output = logSpy.mock.calls.flat().join('\n')

      expect(exitCode).toBe(0)
      expect(output).toContain('No intent-enabled packages found.')
      expect(output).toContain(
        '  intent.skills: [] in package.json, so no source is permitted',
      )
      expect(output).toContain('2 skills in 2 packages: intent.skills is empty')
    })

    it('adds the explanation to JSON output only with --why', async () => {
      writeWhyProject(['@tanstack/query'])
      process.env.INTENT_AUDIENCE = 'agent'

      expect(await main(['list', '--json'])).toBe(0)
      const plain = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0] ?? ''))
      expect(plain).not.toHaveProperty('explanation')

      expect(await main(['list', '--json', '--why', '--show-hidden'])).toBe(0)
      const output = String(logSpy.mock.calls.at(-1)?.[0] ?? '')
      const explained = JSON.parse(output) as {
        explanation: { skills: Array<unknown>; blocked: Array<unknown> }
      }
      expect(explained.explanation.skills).toEqual([
        {
          packageName: '@tanstack/query',
          skillName: 'fetching',
          kind: 'npm',
          result: 'available',
          decision: 'package-listed',
          rule: '@tanstack/query',
        },
      ])
      expect(explained.explanation.blocked).toEqual([
        { decision: 'package-not-listed', packageCount: 1, skillCount: 1 },
      ])
      expect(output).not.toContain('get-tsconfig')
    })
  })

  it('uses singular nouns in the list summary for one package with one skill', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-singular-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      intent: { skills: ['@tanstack/query'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    process.chdir(root)

    const exitCode = await main(['list'])

    expect(exitCode).toBe(0)
    expect(logSpy).toHaveBeenCalledWith('\n1 intent-enabled package, 1 skill\n')
  })

  it('aligns descriptions when a nested skill has no parent skill', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-alignment-'))
    tempDirs.push(root)
    const pkgDir = join(root, 'node_modules', '@tanstack', 'query')
    writeJson(join(pkgDir, 'package.json'), {
      name: '@tanstack/query',
      version: '5.0.0',
      intent: { version: 1, repo: 'TanStack/query', docs: 'docs/' },
    })
    writeSkillMd(join(pkgDir, 'skills', 'fetching'), {
      name: 'fetching',
      description: 'Query fetching skill',
    })
    writeSkillMd(join(pkgDir, 'skills', 'query', 'cache'), {
      name: 'query/cache',
      description: 'Query cache skill',
    })
    process.chdir(root)

    const exitCode = await main(['list'])
    const output: string = logSpy.mock.calls.flat().join('\n')
    const lines = output.split('\n')
    const fetchingLine = lines.find((line) =>
      line.endsWith('Query fetching skill'),
    )
    const cacheLine = lines.find((line) => line.endsWith('Query cache skill'))

    expect(exitCode).toBe(0)
    expect(fetchingLine).toMatch(/^ {4}fetching {2,}Query fetching skill$/)
    expect(cacheLine).toMatch(/^ {4}query\/cache {2,}Query cache skill$/)
    expect(cacheLine?.indexOf('Query cache skill')).toBe(
      fetchingLine?.indexOf('Query fetching skill'),
    )
  })

  it.each([
    ['pnpm-lock.yaml', 'pnpm exec intent'],
    ['yarn.lock', 'yarn --silent exec -- intent'],
    ['bun.lock', 'bunx --no-install --package @tanstack/intent intent'],
  ])(
    'prints %s load commands for human list output',
    async (lockfile, runner) => {
      const root = mkdtempSync(
        join(realTmpdir, 'intent-cli-list-package-runner-'),
      )
      tempDirs.push(root)
      writeFileSync(join(root, lockfile), '')
      writeInstalledIntentPackage(root, {
        name: '@tanstack/query',
        version: '5.0.0',
        skillName: 'fetching',
        description: 'Query fetching skill',
      })

      process.chdir(root)

      const exitCode = await main(['list'])
      const output = logSpy.mock.calls.flat().join('\n')

      expect(exitCode).toBe(0)
      expect(output).toContain(`Load: ${runner} load @tanstack/query#fetching`)
    },
  )

  it('does not print warning noise for normal pnpm list output', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-pnpm-clean-'))
    tempDirs.push(root)
    writeFileSync(join(root, 'pnpm-lock.yaml'), '')
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      intent: { skills: ['@tanstack/query'] },
      dependencies: {
        wrapper: '1.0.0',
      },
    })

    const wrapperDir = join(root, 'node_modules', 'wrapper')
    writeJson(join(wrapperDir, 'package.json'), {
      name: 'wrapper',
      version: '1.0.0',
      dependencies: {
        '@tanstack/query': '5.0.0',
      },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query fetching skill',
    })

    process.chdir(root)

    const exitCode = await main(['list'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('@tanstack/query')
    expect(output).not.toContain('Warnings:')
    expect(output).not.toContain('Could not read')
  })

  it('prints the intent.skills migration notice to stderr, not stdout', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-migration-'))
    const isolatedGlobalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-list-migration-empty-global-'),
    )
    tempDirs.push(root, isolatedGlobalRoot)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    process.env.INTENT_GLOBAL_NODE_MODULES = isolatedGlobalRoot
    process.chdir(root)

    const exitCode = await main(['list'])
    const stdout = logSpy.mock.calls.flat().join('\n')
    const stderr = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(stdout).toContain('@tanstack/query')
    expect(stderr).toContain('intent.skills is not set')
    expect(stdout).not.toContain('intent.skills is not set')
    expect(stdout).not.toContain('Notices:')
  })

  it('suppresses notices when --no-notices is passed', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-no-notices-'))
    const isolatedGlobalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-list-no-notices-empty-global-'),
    )
    tempDirs.push(root, isolatedGlobalRoot)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    process.env.INTENT_GLOBAL_NODE_MODULES = isolatedGlobalRoot
    process.chdir(root)

    const exitCode = await main(['list', '--no-notices'])
    const stdout = logSpy.mock.calls.flat().join('\n')
    const stderr = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(stdout).toContain('@tanstack/query')
    expect(stderr).not.toContain('intent.skills is not set')
    expect(stderr).not.toContain('Notices:')
  })

  it('does not suppress the allow-all risk banner under --no-notices', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-list-allow-all-no-notices-'),
    )
    const isolatedGlobalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-list-allow-all-no-notices-empty-global-'),
    )
    tempDirs.push(root, isolatedGlobalRoot)
    writeJson(join(root, 'package.json'), {
      name: 'consumer',
      intent: { skills: ['*'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    process.env.INTENT_GLOBAL_NODE_MODULES = isolatedGlobalRoot
    process.chdir(root)

    const exitCode = await main(['list', '--no-notices'])
    const stdout = logSpy.mock.calls.flat().join('\n')
    const stderr = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(stdout).toContain('@tanstack/query')
    expect(stderr).toContain('Notices:')
    expect(stderr).toContain('All skill sources allowed')
  })

  it('suppresses notices when INTENT_NO_NOTICES=1 is set', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-list-env-no-notices-'),
    )
    const isolatedGlobalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-list-env-no-notices-empty-global-'),
    )
    tempDirs.push(root, isolatedGlobalRoot)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    process.env.INTENT_GLOBAL_NODE_MODULES = isolatedGlobalRoot
    process.env.INTENT_NO_NOTICES = '1'
    process.chdir(root)

    const exitCode = await main(['list'])
    const stdout = logSpy.mock.calls.flat().join('\n')
    const stderr = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(stdout).toContain('@tanstack/query')
    expect(stderr).not.toContain('intent.skills is not set')
    expect(stderr).not.toContain('Notices:')
  })

  it('prints list debug details to stderr without changing json stdout', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-debug-'))
    tempDirs.push(root)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    process.chdir(root)

    const exitCode = await main(['list', '--json', '--debug'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const parsed = JSON.parse(String(output)) as {
      debug?: unknown
      packages: Array<{ name: string }>
    }
    const debugOutput = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(parsed.debug).toBeUndefined()
    expect(parsed.packages.map((pkg) => pkg.name)).toEqual(['@tanstack/query'])
    expect(debugOutput).toContain('Debug: intent list')
    expect(debugOutput).toContain(`cwd: ${root}`)
    expect(debugOutput).toContain('scope: local')
    expect(debugOutput).toContain('packages: 1')
    expect(debugOutput).toContain('skills: 1')
    expect(debugOutput).toContain('packageJsonReadCount:')
    expect(debugOutput).toContain('packageJsonCacheHits:')
  })

  it('ignores configured global intent packages in list json output by default', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-local-only-'))
    const globalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-list-local-only-global-'),
    )
    tempDirs.push(root, globalRoot)

    writeGlobalIntentPackage(globalRoot, '5.0.0')

    process.env.INTENT_GLOBAL_NODE_MODULES = globalRoot
    process.chdir(root)

    const exitCode = await main(['list', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const parsed = JSON.parse(String(output)) as {
      packages: Array<{ name: string }>
    }

    expect(exitCode).toBe(0)
    expect(parsed.packages).toEqual([])
  })

  it('includes configured global intent packages in list json output when requested', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-global-'))
    const globalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-list-global-node-modules-'),
    )
    tempDirs.push(root, globalRoot)

    writeGlobalIntentPackage(globalRoot, '5.0.0')

    process.env.INTENT_GLOBAL_NODE_MODULES = globalRoot
    process.chdir(root)

    const exitCode = await main(['list', '--global', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const parsed = JSON.parse(String(output)) as {
      packages: Array<{
        name: string
        version: string
        source: 'local' | 'global'
        skillCount: number
      }>
      skills: Array<{
        packageName: string
        packageSource: 'local' | 'global'
        packageVersion: string
        skillName: string
        use: string
      }>
    }

    expect(exitCode).toBe(0)
    expect(parsed.packages).toHaveLength(1)
    expect(parsed.packages[0]).toMatchObject({
      name: '@tanstack/query',
      version: '5.0.0',
      source: 'global',
      skillCount: 1,
    })
    expect(parsed.skills[0]).toMatchObject({
      packageName: '@tanstack/query',
      packageSource: 'global',
      packageVersion: '5.0.0',
      skillName: 'fetching',
      use: '@tanstack/query#fetching',
    })
  })

  it('does not print absolute global skill paths in global list output', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-global-human-'))
    const globalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-list-global-human-node-modules-'),
    )
    tempDirs.push(root, globalRoot)

    const globalPkgDir = writeGlobalIntentPackage(globalRoot, '5.0.0')

    process.env.INTENT_GLOBAL_NODE_MODULES = globalRoot
    process.chdir(root)

    const exitCode = await main(['list', '--global'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('Global fetching skill')
    expect(output).toContain(
      'Load: npm exec --no -- intent load @tanstack/query#fetching --global',
    )
    expect(output).not.toContain(globalPkgDir)
  })

  it('prefers local over global in list json output when both exist', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-mixed-'))
    const globalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-list-mixed-global-'),
    )
    tempDirs.push(root, globalRoot)

    const localPkgDir = join(root, 'node_modules', '@tanstack', 'query')
    writeJson(join(localPkgDir, 'package.json'), {
      name: '@tanstack/query',
      version: '5.1.0',
      intent: { version: 1, repo: 'TanStack/query', docs: 'docs/' },
    })
    writeSkillMd(join(localPkgDir, 'skills', 'fetching'), {
      name: 'fetching',
      description: 'Local fetching skill',
    })

    writeGlobalIntentPackage(globalRoot, '4.0.0')

    process.env.INTENT_GLOBAL_NODE_MODULES = globalRoot
    process.chdir(root)

    const exitCode = await main(['list', '--global', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const parsed = JSON.parse(String(output)) as {
      packages: Array<{
        name: string
        version: string
        source: 'local' | 'global'
      }>
    }

    expect(exitCode).toBe(0)
    expect(parsed.packages).toHaveLength(1)
    expect(parsed.packages[0]).toMatchObject({
      name: '@tanstack/query',
      version: '5.1.0',
      source: 'local',
    })
  })

  it('lists global-only packages without local packages when requested', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-global-only-'))
    const globalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-list-global-only-node-modules-'),
    )
    tempDirs.push(root, globalRoot)

    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.1.0',
      skillName: 'fetching',
      description: 'Local fetching skill',
    })
    writeFileSync(join(root, '.pnp.cjs'), 'module.exports = {}\n')

    writeGlobalIntentPackage(globalRoot, '4.0.0')

    process.env.INTENT_GLOBAL_NODE_MODULES = globalRoot
    process.chdir(root)

    const exitCode = await main(['list', '--global-only', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const parsed = JSON.parse(String(output)) as {
      packages: Array<{
        name: string
        source: 'local' | 'global'
        version: string
        skillCount: number
      }>
    }

    expect(exitCode).toBe(0)
    expect(parsed.packages).toHaveLength(1)
    expect(parsed.packages[0]).toMatchObject({
      name: '@tanstack/query',
      source: 'global',
      version: '4.0.0',
      skillCount: 1,
    })
  })

  it('excludes packages from list output with package.json intent.exclude', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-list-exclude-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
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

    process.chdir(root)

    const exitCode = await main(['list', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const parsed = JSON.parse(String(output)) as {
      packages: Array<{ name: string }>
      skills: Array<{ use: string }>
    }

    expect(exitCode).toBe(0)
    expect(parsed.packages.map((pkg) => pkg.name)).toEqual(['@tanstack/query'])
    expect(parsed.skills.map((skill) => skill.use)).toEqual([
      '@tanstack/query#fetching',
    ])
  })

  it('rejects --global and --global-only together on list', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-mutual-excl-list-'))
    tempDirs.push(root)
    process.chdir(root)

    const exitCode = await main(['list', '--global', '--global-only'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      'Use either --global or --global-only, not both.',
    )
  })

  it('rejects --global and --global-only together on install', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-mutual-excl-install-'),
    )
    tempDirs.push(root)
    process.chdir(root)

    const exitCode = await main(['install', '--global', '--global-only'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      'Use either --global or --global-only, not both.',
    )
  })

  it('rejects --global and --global-only together on load', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-mutual-excl-load-'))
    tempDirs.push(root)
    process.chdir(root)

    const exitCode = await main([
      'load',
      '@tanstack/query#core',
      '--global',
      '--global-only',
    ])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      'Use either --global or --global-only, not both.',
    )
  })

  it('loads a local skill use as markdown', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-load-'))
    tempDirs.push(root)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    process.chdir(root)

    const exitCode = await main(['load', '@tanstack/query#fetching'])
    const output = stdoutWriteSpy.mock.calls.flat().join('')

    expect(exitCode).toBe(0)
    expect(output).toContain('Skill content here.')
  })

  it('rewrites relative markdown destinations when loading a skill', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-load-links-'))
    tempDirs.push(root)
    const pkgDir = join(root, 'node_modules', '@tanstack', 'query')
    const skillDir = join(pkgDir, 'skills', 'fetching')
    writeJson(join(pkgDir, 'package.json'), {
      name: '@tanstack/query',
      version: '5.0.0',
      intent: { version: 1, repo: 'TanStack/query', docs: 'docs/' },
    })
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: fetching',
        'description: Query data fetching patterns',
        '---',
        '',
        '- [Reference](references/topic.md)',
        '- ![Diagram](assets/diagram.png)',
        '- [Parent](../shared.md#setup)',
        '- [External](https://example.com/reference.md)',
        '- [Mail](mailto:test@example.com)',
        '- [Anchor](#setup)',
        '- [Absolute](/tmp/reference.md)',
        '- [Escapes](../../../outside.md)',
        '- `inline [Code](references/code.md)`',
        '```md',
        '[Fenced](references/fenced.md)',
        '```',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const exitCode = await main(['load', '@tanstack/query#fetching'])
    const output = stdoutWriteSpy.mock.calls.flat().join('')

    expect(exitCode).toBe(0)
    expect(output).toContain(
      '[Reference](node_modules/@tanstack/query/skills/fetching/references/topic.md)',
    )
    expect(output).toContain(
      '![Diagram](node_modules/@tanstack/query/skills/fetching/assets/diagram.png)',
    )
    expect(output).toContain(
      '[Parent](node_modules/@tanstack/query/skills/shared.md#setup)',
    )
    expect(output).toContain('[External](https://example.com/reference.md)')
    expect(output).toContain('[Mail](mailto:test@example.com)')
    expect(output).toContain('[Anchor](#setup)')
    expect(output).toContain('[Absolute](/tmp/reference.md)')
    expect(output).toContain('[Escapes](../../../outside.md)')
    expect(output).toContain('`inline [Code](references/code.md)`')
    expect(output).toContain('[Fenced](references/fenced.md)')
  })

  it('loads a local skill use to a path with --path', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-load-path-'))
    tempDirs.push(root)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    process.chdir(root)

    const exitCode = await main(['load', '@tanstack/query#fetching', '--path'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toBe('node_modules/@tanstack/query/skills/fetching/SKILL.md')
  })

  it('prints load debug details to stderr without changing path stdout', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-load-debug-'))
    tempDirs.push(root)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    process.chdir(root)

    const exitCode = await main([
      'load',
      '@tanstack/query#fetching',
      '--path',
      '--debug',
    ])
    const output = logSpy.mock.calls.flat().join('\n')
    const debugOutput = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toBe('node_modules/@tanstack/query/skills/fetching/SKILL.md')
    expect(debugOutput).toContain('Debug: intent load')
    expect(debugOutput).toContain(`cwd: ${root}`)
    expect(debugOutput).toContain('scope: local')
    expect(debugOutput).toContain('resolution: fast-path')
    expect(debugOutput).toContain('package: @tanstack/query')
    expect(debugOutput).toContain('skill: fetching')
    expect(debugOutput).toContain('packageJsonReadCount:')
    expect(debugOutput).toContain('packageJsonCacheHits:')
  })

  it('loads a skill use as json', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-load-json-'))
    tempDirs.push(root)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })

    process.chdir(root)

    const exitCode = await main(['load', '@tanstack/query#fetching', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const parsed = JSON.parse(String(output)) as {
      package: string
      content: string
      path: string
      packageRoot: string
      skill: string
      source: 'local' | 'global'
      version: string
      warnings: Array<string>
    }

    expect(exitCode).toBe(0)
    expect(parsed).toEqual({
      package: '@tanstack/query',
      content: expect.stringContaining('Skill content here.'),
      path: 'node_modules/@tanstack/query/skills/fetching/SKILL.md',
      packageRoot: join(root, 'node_modules', '@tanstack', 'query'),
      skill: 'fetching',
      source: 'local',
      version: '5.0.0',
      warnings: [],
    })
  })

  it('rewrites relative markdown destinations in json load content', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-load-json-links-'))
    tempDirs.push(root)
    const pkgDir = join(root, 'node_modules', '@tanstack', 'query')
    const skillDir = join(pkgDir, 'skills', 'fetching')
    writeJson(join(pkgDir, 'package.json'), {
      name: '@tanstack/query',
      version: '5.0.0',
      intent: { version: 1, repo: 'TanStack/query', docs: 'docs/' },
    })
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: fetching',
        'description: Query data fetching patterns',
        '---',
        '',
        '[Reference](references/topic.md)',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const exitCode = await main(['load', '@tanstack/query#fetching', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const parsed = JSON.parse(String(output)) as { content: string }

    expect(exitCode).toBe(0)
    expect(parsed.content).toContain(
      '[Reference](node_modules/@tanstack/query/skills/fetching/references/topic.md)',
    )
  })

  it('loads global fallback path when requested', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-load-global-'))
    const globalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-load-global-node-modules-'),
    )
    tempDirs.push(root, globalRoot)

    const globalPkgDir = writeGlobalIntentPackage(globalRoot, '5.0.0')

    process.env.INTENT_GLOBAL_NODE_MODULES = globalRoot
    process.chdir(root)

    const exitCode = await main([
      'load',
      '@tanstack/query#fetching',
      '--global',
      '--path',
    ])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toBe(join(globalPkgDir, 'skills', 'fetching', 'SKILL.md'))
  })

  it('loads global-only without using local packages', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-load-global-only-'))
    const globalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-load-global-only-node-modules-'),
    )
    tempDirs.push(root, globalRoot)

    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.1.0',
      skillName: 'fetching',
      description: 'Local fetching skill',
    })

    const globalPkgDir = writeGlobalIntentPackage(globalRoot, '4.0.0')

    process.env.INTENT_GLOBAL_NODE_MODULES = globalRoot
    process.chdir(root)

    const exitCode = await main([
      'load',
      '@tanstack/query#fetching',
      '--global-only',
      '--json',
    ])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const parsed = JSON.parse(String(output)) as {
      path: string
      source: 'local' | 'global'
      version: string
    }

    expect(exitCode).toBe(0)
    expect(parsed.source).toBe('global')
    expect(parsed.version).toBe('4.0.0')
    expect(parsed.path).toBe(
      join(globalPkgDir, 'skills', 'fetching', 'SKILL.md'),
    )
  })

  it('fails cleanly for invalid load use strings', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-load-invalid-'))
    tempDirs.push(root)
    process.chdir(root)

    const exitCode = await main(['load', '@tanstack/query'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      'Invalid skill use "@tanstack/query": expected <package>#<skill>.',
    )
  })

  it('fails load on an invalid INTENT_AUDIENCE, as list does', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-load-audience-'))
    tempDirs.push(root)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    process.env.INTENT_AUDIENCE = 'bogus'
    process.chdir(root)

    const listExitCode = await main(['list'])
    const loadExitCode = await main(['load', '@tanstack/query#fetching'])

    expect(listExitCode).toBe(1)
    expect(loadExitCode).toBe(1)
    expect(errorSpy.mock.calls).toEqual([
      ['Invalid INTENT_AUDIENCE value. Expected "agent" or "human".'],
      ['Invalid INTENT_AUDIENCE value. Expected "agent" or "human".'],
    ])
    expect(stdoutWriteSpy).not.toHaveBeenCalled()
  })

  it('fails cleanly when load cannot find the package', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-load-missing-package-'),
    )
    tempDirs.push(root)
    process.chdir(root)

    const exitCode = await main(['load', '@tanstack/query#fetching'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      'Cannot resolve skill use "@tanstack/query#fetching": package "@tanstack/query" was not found.',
    )
  })

  it('fails cleanly when load cannot find the skill', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-load-missing-skill-'))
    tempDirs.push(root)
    writeInstalledIntentPackage(root, {
      name: '@tanstack/query',
      version: '5.0.0',
      skillName: 'fetching',
      description: 'Query data fetching patterns',
    })
    process.chdir(root)

    const exitCode = await main(['load', '@tanstack/query#mutations'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      'Cannot resolve skill use "@tanstack/query#mutations": skill "mutations" was not found in package "@tanstack/query". Available skills: fetching.',
    )
  })

  it('fails clearly when loading a package excluded by package.json', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-load-exclude-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      intent: { exclude: ['@tanstack/*devtools*'] },
    })
    writeInstalledIntentPackage(root, {
      name: '@tanstack/devtools',
      version: '1.0.0',
      skillName: 'panel',
      description: 'Devtools panel skill',
    })
    process.chdir(root)

    const exitCode = await main(['load', '@tanstack/devtools#panel'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      'Cannot load skill use "@tanstack/devtools#panel": package "@tanstack/devtools" is excluded by Intent configuration.',
    )
  })

  it('explains which package version was chosen when conflicts exist', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-conflicts-'))
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      name: 'app',
      private: true,
      dependencies: {
        'consumer-a': '1.0.0',
        'consumer-b': '1.0.0',
      },
    })

    const consumerADir = join(root, 'node_modules', 'consumer-a')
    const consumerBDir = join(root, 'node_modules', 'consumer-b')
    const queryV4Dir = join(consumerADir, 'node_modules', '@tanstack', 'query')
    const queryV5Dir = join(consumerBDir, 'node_modules', '@tanstack', 'query')

    writeJson(join(consumerADir, 'package.json'), {
      name: 'consumer-a',
      version: '1.0.0',
      dependencies: { '@tanstack/query': '4.0.0' },
    })
    writeJson(join(consumerBDir, 'package.json'), {
      name: 'consumer-b',
      version: '1.0.0',
      dependencies: { '@tanstack/query': '5.0.0' },
    })
    writeJson(join(queryV4Dir, 'package.json'), {
      name: '@tanstack/query',
      version: '4.0.0',
      intent: { version: 1, repo: 'TanStack/query', docs: 'docs/' },
    })
    writeJson(join(queryV5Dir, 'package.json'), {
      name: '@tanstack/query',
      version: '5.0.0',
      intent: { version: 1, repo: 'TanStack/query', docs: 'docs/' },
    })
    writeSkillMd(join(queryV4Dir, 'skills', 'fetching'), {
      name: 'fetching',
      description: 'Query v4 skill',
    })
    writeSkillMd(join(queryV5Dir, 'skills', 'fetching'), {
      name: 'fetching',
      description: 'Query v5 skill',
    })

    process.chdir(root)

    const exitCode = await main(['list'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('Version conflicts:')
    expect(output).toContain('@tanstack/query -> using 5.0.0')
    expect(output).toContain(`chosen: ${queryV5Dir}`)
    expect(output).toContain(`also found: 4.0.0 at ${queryV4Dir}`)
  })

  it('validates a well-formed skills directory', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-'))
    tempDirs.push(root)

    writeSkillMd(join(root, 'skills', 'db-core'), {
      name: 'db-core',
      description: 'Core database concepts',
    })

    process.chdir(root)

    const exitCode = await main(['validate'])

    expect(exitCode).toBe(0)
    expect(logSpy).toHaveBeenCalledWith(
      '✅ Validated 1 skill file — all passed',
    )
  })

  it('accepts a link into a package directory whose name starts with two dots', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-dots-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), { name: 'db', version: '1.0.0' })
    mkdirSync(join(root, '..notes'))
    writeFileSync(join(root, '..notes', 'guide.md'), '# Guide\n')
    mkdirSync(join(root, 'skills', 'db-core'), { recursive: true })
    writeFileSync(
      join(root, 'skills', 'db-core', 'SKILL.md'),
      '---\nname: db-core\ndescription: Core database concepts\n---\n\nSee the [guide](../../..notes/guide.md).\n',
    )
    process.chdir(root)

    const exitCode = await main(['validate'])
    const output = [...logSpy.mock.calls, ...errorSpy.mock.calls]
      .flat()
      .join('\n')

    expect(output).not.toContain('Link target is outside the package')
    expect(exitCode).toBe(0)
  })

  it('keeps nested Intent skill names valid without Agent Skills spec warnings', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-nested-'))
    tempDirs.push(root)

    writeSkillMd(join(root, 'skills', 'core', 'setup'), {
      name: 'setup',
      description: 'Core setup concepts',
    })

    process.chdir(root)

    const exitCode = await main(['validate'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('✅ Validated 1 skill file — all passed')
    expect(output).not.toContain('Agent Skills spec warning')
  })

  it('fails when a nested skill name carries a slash instead of a leaf segment', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-slash-'))
    tempDirs.push(root)

    writeSkillMd(join(root, 'skills', 'core', 'setup'), {
      name: 'core/setup',
      description: 'Core setup concepts',
    })

    process.chdir(root)

    const exitCode = await main(['validate'])
    const output = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(1)
    expect(output).toContain(
      'name "core/setup" must be a single leaf segment matching its parent directory "setup"',
    )
  })

  it('reports fixable frontmatter migrations in check mode without writing', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-check-'))
    tempDirs.push(root)

    const skillPath = join(root, 'skills', 'core', 'setup', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    const original = [
      '---',
      'name: core/setup',
      'description: Core setup concepts',
      'type: framework',
      'library: core',
      '---',
      '',
      'Skill content here.',
      '',
    ].join('\n')
    writeFileSync(skillPath, original)

    process.chdir(root)

    const exitCode = await main(['validate', '--check'])
    const output = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(1)
    expect(output).toContain('fixable frontmatter migration pending')
    expect(output).toContain('rewrite name to "setup"')
    expect(output).toContain('move top-level "type" under metadata.type')
    expect(readFileSync(skillPath, 'utf8')).toBe(original)
  })

  it('passes check mode when skills are already compliant', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-check-ok-'))
    tempDirs.push(root)

    writeSkillMd(join(root, 'skills', 'db-core'), {
      name: 'db-core',
      description: 'Core database concepts',
    })

    process.chdir(root)

    const exitCode = await main(['validate', '--check'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('✅ Validated 1 skill file — all passed')
  })

  it('fixes mechanical frontmatter migrations and validates the result', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-fix-'))
    tempDirs.push(root)

    const skillPath = join(root, 'skills', 'core', 'setup', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    writeFileSync(
      skillPath,
      [
        '---',
        'name: core/setup',
        'description: Core setup concepts',
        'type: core',
        'library: core',
        '---',
        '',
        'Skill content here.',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const exitCode = await main(['validate', '--fix'])
    const output = logSpy.mock.calls.flat().join('\n')
    const fixed = readFileSync(skillPath, 'utf8')

    expect(exitCode).toBe(0)
    expect(output).toContain('✅ Fixed 1 skill file')
    expect(output).toContain('✅ Validated 1 skill file — all passed')
    expect(fixed).toContain('name: setup')
    expect(fixed).toContain('metadata:\n  type: core\n  library: core')
    expect(fixed).not.toContain('\ntype: core')
    expect(fixed).not.toContain('\nlibrary: core')
    expect(fixed).toContain('\nSkill content here.\n')
  })

  it('refuses conflicting frontmatter migrations without discarding either value', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-validate-fix-conflict-'),
    )
    tempDirs.push(root)

    const skillPath = join(root, 'skills', 'db-core', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    writeFileSync(
      skillPath,
      [
        '---',
        'name: db-core',
        'description: Core database concepts',
        'metadata:',
        '  library: nested',
        'library: top',
        '---',
        '',
        'Skill content here.',
        '',
      ].join('\n'),
    )

    process.chdir(root)
    const original = readFileSync(skillPath, 'utf8')

    const exitCode = await main(['validate', '--fix'])
    const fixed = readFileSync(skillPath, 'utf8')

    expect(exitCode).toBe(1)
    expect(fixed).toBe(original)
    expect(errorSpy.mock.calls.flat().join('\n')).toContain(
      'Conflicting values for "library" and "metadata.library"',
    )
  })

  it('fixes names while leaving scalar migrations blocked by non-mapping metadata', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-validate-fix-meta-block-'),
    )
    tempDirs.push(root)

    const skillPath = join(root, 'skills', 'core', 'setup', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    writeFileSync(
      skillPath,
      [
        '---',
        'name: core/setup',
        'description: Core setup concepts',
        'metadata: nope',
        'type: core',
        '---',
        '',
        'Skill content here.',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const exitCode = await main(['validate', '--fix'])
    const output = errorSpy.mock.calls.flat().join('\n')
    const fixed = readFileSync(skillPath, 'utf8')

    expect(exitCode).toBe(1)
    expect(output).toContain('metadata must be a mapping')
    expect(fixed).toContain('name: setup')
    expect(fixed).toContain('type: core')
  })

  it('preserves CRLF line endings and markdown body bytes when fixing frontmatter', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-fix-crlf-'))
    tempDirs.push(root)

    const skillPath = join(root, 'skills', 'db-core', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    const body = 'First body line.\r\n\r\nSecond body line.\r\n'
    writeFileSync(
      skillPath,
      [
        '---',
        'name: wrong-name',
        'description: Core database concepts',
        'type: core',
        '---',
        '',
      ].join('\r\n') + body,
    )

    process.chdir(root)

    const exitCode = await main(['validate', '--fix'])
    const fixed = readFileSync(skillPath, 'utf8')
    const fixedBody = fixed.slice(fixed.indexOf(body))

    expect(exitCode).toBe(0)
    expect(fixed).toContain('name: db-core\r\n')
    expect(fixed).toContain('metadata:\r\n  type: core\r\n')
    expect(fixedBody).toBe(body)
  })

  it('preserves trailing comments on migrated scalar values', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-validate-fix-comments-'),
    )
    tempDirs.push(root)

    const skillPath = join(root, 'skills', 'db-core', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    writeFileSync(
      skillPath,
      [
        '---',
        'name: db-core',
        'description: Core database concepts',
        'library: core # keep this comment',
        '---',
        '',
        'Skill content here.',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const exitCode = await main(['validate', '--fix'])
    const fixed = readFileSync(skillPath, 'utf8')

    expect(exitCode).toBe(0)
    expect(fixed).toContain('metadata:\n  library: core # keep this comment')
  })

  it('does not fix names when the parent directory is not a legal skill name', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-validate-fix-invalid-parent-'),
    )
    tempDirs.push(root)

    writeSkillMd(join(root, 'skills', 'PDF-Processing'), {
      name: 'wrong-name',
      description: 'PDF processing concepts',
    })

    process.chdir(root)

    const exitCode = await main(['validate', '--fix'])
    const output = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(1)
    expect(output).toContain(
      'name "wrong-name" does not match parent directory "PDF-Processing"',
    )
  })

  it('is idempotent after fixing mechanical frontmatter migrations', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-validate-fix-idempotent-'),
    )
    tempDirs.push(root)

    const skillPath = join(root, 'skills', 'db-core', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    writeFileSync(
      skillPath,
      [
        '---',
        'name: wrong-name',
        'description: Core database concepts',
        'type: core',
        '---',
        '',
        'Skill content here.',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const firstExitCode = await main(['validate', '--fix'])
    const fixed = readFileSync(skillPath, 'utf8')
    const secondExitCode = await main(['validate', '--fix'])

    expect(firstExitCode).toBe(0)
    expect(secondExitCode).toBe(0)
    expect(readFileSync(skillPath, 'utf8')).toBe(fixed)
  })

  it('fails cleanly when fix and check are combined', async () => {
    const exitCode = await main(['validate', '--fix', '--check'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith('Cannot combine --fix and --check')
  })

  it('sets metadata.library_version on a skill and re-validates', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-set-version-'))
    tempDirs.push(root)

    const skillPath = join(root, 'skills', 'db-core', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    writeFileSync(
      skillPath,
      [
        '---',
        'name: db-core',
        'description: Core database concepts',
        'metadata:',
        '  type: core',
        '  library: db',
        '  library_version: 1.0.0',
        '---',
        '',
        'Skill content here.',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const exitCode = await main(['validate', '--set-version', '2.5.0'])
    const output = logSpy.mock.calls.flat().join('\n')
    const fixed = readFileSync(skillPath, 'utf8')

    expect(exitCode).toBe(0)
    expect(output).toContain(
      '✅ Set library_version to "2.5.0" on 1 skill file',
    )
    expect(output).toContain('✅ Validated 1 skill file — all passed')
    expect(fixed).toContain('library_version: 2.5.0')
    expect(fixed).not.toContain('library_version: 1.0.0')
    expect(fixed).toContain('\nSkill content here.\n')
  })

  it('adds metadata.library_version when the key is absent', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-set-version-add-'))
    tempDirs.push(root)

    const skillPath = join(root, 'skills', 'db-core', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    writeFileSync(
      skillPath,
      [
        '---',
        'name: db-core',
        'description: Core database concepts',
        'metadata:',
        '  type: core',
        '  library: db',
        '---',
        '',
        'Skill content here.',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const exitCode = await main(['validate', '--set-version', '3.0.0-beta.1'])
    const fixed = readFileSync(skillPath, 'utf8')

    expect(exitCode).toBe(0)
    expect(fixed).toContain('library_version: 3.0.0-beta.1')
  })

  it('is idempotent when the version already matches', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-set-version-idem-'))
    tempDirs.push(root)

    const skillPath = join(root, 'skills', 'db-core', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    writeFileSync(
      skillPath,
      [
        '---',
        'name: db-core',
        'description: Core database concepts',
        'metadata:',
        '  library_version: 4.1.0',
        '---',
        '',
        'Skill content here.',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const firstExitCode = await main(['validate', '--set-version', '4.1.0'])
    const afterFirst = readFileSync(skillPath, 'utf8')
    const secondExitCode = await main(['validate', '--set-version', '4.1.0'])

    expect(firstExitCode).toBe(0)
    expect(secondExitCode).toBe(0)
    expect(readFileSync(skillPath, 'utf8')).toBe(afterFirst)
  })

  it('preserves CRLF line endings and body bytes when setting version', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-set-version-crlf-'))
    tempDirs.push(root)

    const skillPath = join(root, 'skills', 'db-core', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    const body = 'First body line.\r\n\r\nSecond body line.\r\n'
    writeFileSync(
      skillPath,
      [
        '---',
        'name: db-core',
        'description: Core database concepts',
        'metadata:',
        '  library_version: 1.0.0',
        '---',
        '',
      ].join('\r\n') + body,
    )

    process.chdir(root)

    const exitCode = await main(['validate', '--set-version', '2.0.0'])
    const fixed = readFileSync(skillPath, 'utf8')
    const fixedBody = fixed.slice(fixed.indexOf(body))

    expect(exitCode).toBe(0)
    expect(fixed).toContain('library_version: 2.0.0\r\n')
    expect(fixedBody).toBe(body)
  })

  it('fails cleanly when set-version and check are combined', async () => {
    const exitCode = await main([
      'validate',
      '--set-version',
      '2.0.0',
      '--check',
    ])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      'Cannot combine --set-version and --check',
    )
  })

  it('fails when set-version is passed an empty value', async () => {
    const exitCode = await main(['validate', '--set-version', '   '])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      '--set-version requires a non-empty version value',
    )
  })

  it('keeps a numeric --set-version value as the text that was typed', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-set-version-num-'))
    tempDirs.push(root)

    const skillPath = join(root, 'skills', 'db-core', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    writeFileSync(
      skillPath,
      [
        '---',
        'name: db-core',
        'description: Core database concepts',
        'metadata:',
        '  type: core',
        '  library: db',
        '---',
        '',
        'Skill content here.',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const exitCode = await main(['validate', '--set-version', '5'])

    expect(exitCode).toBe(0)
    expect(readFileSync(skillPath, 'utf8')).toContain('library_version: "5"')
  })

  it('does not set version on a skill whose metadata is not a mapping', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-set-version-non-map-'),
    )
    tempDirs.push(root)

    const skillPath = join(root, 'skills', 'db-core', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    writeFileSync(
      skillPath,
      [
        '---',
        'name: db-core',
        'description: Core database concepts',
        'metadata: nope',
        '---',
        '',
        'Skill content here.',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const exitCode = await main(['validate', '--set-version', '2.0.0'])
    const output = errorSpy.mock.calls.flat().join('\n')
    const after = readFileSync(skillPath, 'utf8')

    expect(exitCode).toBe(1)
    expect(output).toContain('metadata must be a mapping')
    expect(after).toContain('metadata: nope')
    expect(after).not.toContain('library_version')
  })

  it('fails when a non-spec scalar field is emitted at the top level', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-scalar-'))
    tempDirs.push(root)

    const skillDir = join(root, 'skills', 'db-core')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: db-core',
        'description: Core database concepts',
        'type: core',
        'library: db',
        '---',
        '',
        'Skill content here.',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const exitCode = await main(['validate'])
    const output = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(1)
    expect(output).toContain('non-spec top-level key "type"')
    expect(output).toContain('non-spec top-level key "library"')
  })

  it('fails when metadata holds a non-string value', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-meta-'))
    tempDirs.push(root)

    const skillDir = join(root, 'skills', 'db-core')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: db-core',
        'description: Core database concepts',
        'metadata:',
        '  library_version:',
        '    - 1.0.0',
        '---',
        '',
        'Skill content here.',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const exitCode = await main(['validate'])
    const output = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(1)
    expect(output).toContain('metadata values must be strings')
  })

  it('fails when metadata is not a mapping', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-meta-map-'))
    tempDirs.push(root)

    const skillDir = join(root, 'skills', 'db-core')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: db-core',
        'description: Core database concepts',
        'metadata: just-a-string',
        '---',
        '',
        'Skill content here.',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const exitCode = await main(['validate'])
    const output = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(1)
    expect(output).toContain('metadata must be a mapping')
  })

  it('does not flag array-valued top-level keys as non-spec scalars', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-array-key-'))
    tempDirs.push(root)

    const skillDir = join(root, 'skills', 'react-db')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: react-db',
        'description: React bindings for db',
        'metadata:',
        '  type: framework',
        'requires:',
        '  - db-core',
        'sources:',
        '  - "TanStack/db:docs/react.md"',
        '---',
        '',
        'Skill content here.',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const exitCode = await main(['validate'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('✅ Validated 1 skill file — all passed')
    expect(output).not.toContain('non-spec top-level key')
  })

  it('fails for names with non-spec characters (uppercase)', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-spec-'))
    tempDirs.push(root)

    writeSkillMd(join(root, 'skills', 'PDF-Processing'), {
      name: 'PDF-Processing',
      description: 'PDF processing concepts',
    })

    process.chdir(root)

    const exitCode = await main(['validate'])
    const output = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(1)
    expect(output).toContain(
      'name "PDF-Processing" must use only lowercase letters, numbers, and hyphens',
    )
  })

  it('fails when name exceeds 64 characters', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-len-'))
    tempDirs.push(root)

    const longName = `a${'-very-long'.repeat(7)}`
    expect(longName.length).toBeGreaterThan(64)

    writeSkillMd(join(root, 'skills', longName), {
      name: longName,
      description: 'A skill with an overly long name',
    })

    process.chdir(root)

    const exitCode = await main(['validate'])
    const output = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(1)
    expect(output).toContain(
      `name exceeds 64 characters (${longName.length} chars)`,
    )
  })

  it('enforces framework requires when type is under metadata (new shape)', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-fw-meta-'))
    tempDirs.push(root)

    const skillDir = join(root, 'skills', 'db-core')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: db-core',
        'description: Core database concepts',
        'metadata:',
        '  type: framework',
        '---',
        '',
        'Skill content here.',
        '',
      ].join('\n'),
    )

    process.chdir(root)

    const exitCode = await main(['validate'])
    const output = errorSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(1)
    expect(output).toContain('Framework skills must have a "requires" field')
  })

  it.each(['package.json', 'pnpm-workspace.yaml'])(
    'recognizes Intent at the workspace root declared by %s',
    async (workspaceFile) => {
      const root = mkdtempSync(
        join(realTmpdir, 'intent-cli-validate-root-dep-'),
      )
      tempDirs.push(root)
      const manifest = {
        private: true,
        ...(workspaceFile === 'package.json'
          ? { workspaces: ['packages/*'] }
          : {}),
        devDependencies: { '@tanstack/intent': '^0.4.0' },
      }
      writeJson(join(root, 'package.json'), manifest)
      if (workspaceFile === 'pnpm-workspace.yaml')
        writeFileSync(
          join(root, 'pnpm-workspace.yaml'),
          'packages:\n  - packages/*\n',
        )
      const packageDir = join(root, 'packages', 'client')
      writeJson(join(packageDir, 'package.json'), {
        name: 'client',
        keywords: ['tanstack-intent'],
        files: ['skills'],
      })
      writeSkillMd(join(packageDir, 'skills', 'query'), {
        name: 'query',
        description: 'Query the client.',
      })

      for (const cwd of [root, packageDir]) {
        process.chdir(cwd)
        logSpy.mockClear()
        expect(await main(['validate'])).toBe(0)
        expect(logSpy.mock.calls.flat().join('\n')).not.toContain(
          '@tanstack/intent is not in devDependencies',
        )
      }

      writeJson(join(root, 'package.json'), {
        ...manifest,
        devDependencies: {},
      })
      writeJson(join(root, 'packages', 'tooling', 'package.json'), {
        name: 'tooling',
        devDependencies: { '@tanstack/intent': '^0.4.0' },
      })
      logSpy.mockClear()
      expect(await main(['validate'])).toBe(0)
      expect(logSpy.mock.calls.flat().join('\n')).toContain(
        '@tanstack/intent is not in devDependencies',
      )
    },
  )

  it('validates package skills from repo root without root packaging warnings', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-mono-'))
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      private: true,
      workspaces: ['packages/*'],
    })
    writeJson(join(root, 'packages', 'router', 'package.json'), {
      name: '@tanstack/router',
      devDependencies: { '@tanstack/intent': '^0.0.18' },
      keywords: ['tanstack-intent'],
      files: ['skills', '!skills/_artifacts'],
    })
    writeSkillMd(join(root, 'packages', 'router', 'skills', 'db-core'), {
      name: 'db-core',
      description: 'Core database concepts',
    })

    process.chdir(root)

    const exitCode = await main(['validate', 'packages/router/skills'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('✅ Validated 1 skill file — all passed')
    expect(output).not.toContain('@tanstack/intent is not in devDependencies')
  })

  it.each([
    ['guidance', 'guidance/guides'],
    ['guidance/guides', 'guidance'],
  ])(
    'counts each skill and packaging warning once across overlapping roots: %s, %s',
    async (first, second) => {
      const root = mkdtempSync(
        join(realTmpdir, 'intent-cli-validate-overlapping-'),
      )
      tempDirs.push(root)
      writeJson(join(root, 'package.json'), {
        name: 'library',
        devDependencies: { '@tanstack/intent': '^0.4.0' },
        keywords: ['tanstack-intent'],
        files: [],
      })
      writeSkillMd(join(root, 'guidance', 'direct'), {
        name: 'direct',
        description: 'Use the library directly.',
      })
      writeSkillMd(join(root, 'guidance', 'guides', 'query'), {
        name: 'query',
        description: 'Query the library.',
      })
      process.chdir(root)

      await runValidateCommand(undefined, {}, [first, second])

      const lines: Array<string> = logSpy.mock.calls.flat().map(String)
      expect.soft(lines).toContain('✅ Validated 2 skill files — all passed')
      const packagingWarnings = lines.filter((line) =>
        line.includes('not covered by the "files" array'),
      )
      expect.soft(packagingWarnings).toHaveLength(2)
      for (const directory of ['guidance/direct', 'guidance/guides/query']) {
        expect
          .soft(
            packagingWarnings.filter((warning) =>
              warning.includes(`"${directory}"`),
            ),
          )
          .toHaveLength(1)
      }
    },
  )

  it('does not repeat package warnings for an overlapping root with no additional skills', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-validate-covered-root-'),
    )
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), { name: 'library', files: [] })
    writeSkillMd(join(root, 'guidance', 'guides', 'query'), {
      name: 'query',
      description: 'Query the library.',
    })
    process.chdir(root)

    await runValidateCommand(undefined, {}, ['guidance', 'guidance/guides'])

    const lines: Array<string> = logSpy.mock.calls.flat().map(String)
    expect(lines).toContain('✅ Validated 1 skill file — all passed')
    for (const message of [
      '@tanstack/intent is not in devDependencies',
      'Missing "tanstack-intent" in keywords array',
    ]) {
      expect
        .soft(lines.filter((line) => line.includes(message)))
        .toHaveLength(1)
    }
  })

  it('validates nested pnpm workspace package skills from the repo root', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-validate-nested-pnpm-'),
    )
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      private: true,
    })
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/typescript/*\n',
    )

    for (const packageName of ['ai', 'ai-code-mode']) {
      const packageDir = join(root, 'packages', 'typescript', packageName)
      writeJson(join(packageDir, 'package.json'), {
        name: `@tanstack/${packageName}`,
        devDependencies: { '@tanstack/intent': '^0.0.18' },
        keywords: ['tanstack-intent'],
        files: ['skills'],
      })
      writeSkillMd(join(packageDir, 'skills', 'core'), {
        name: 'core',
        description: `${packageName} skill`,
      })
    }

    process.chdir(root)

    const exitCode = await main(['validate'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('✅ Validated 2 skill files — all passed')
    expect(output).not.toContain('@tanstack/intent is not in devDependencies')
    expect(output).not.toContain('Missing "tanstack-intent" in keywords array')
  })

  it('validates nested package.json workspace package skills from the repo root', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-validate-nested-yarn-'),
    )
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      private: true,
      workspaces: ['packages/typescript/*'],
    })

    for (const packageName of ['ai', 'ai-code-mode']) {
      const packageDir = join(root, 'packages', 'typescript', packageName)
      writeJson(join(packageDir, 'package.json'), {
        name: `@tanstack/${packageName}`,
        devDependencies: { '@tanstack/intent': '^0.0.18' },
        keywords: ['tanstack-intent'],
        files: ['skills'],
      })
      writeSkillMd(join(packageDir, 'skills', 'core'), {
        name: 'core',
        description: `${packageName} skill`,
      })
    }

    process.chdir(root)

    const exitCode = await main(['validate'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('✅ Validated 2 skill files — all passed')
    expect(output).not.toContain('@tanstack/intent is not in devDependencies')
    expect(output).not.toContain('Missing "tanstack-intent" in keywords array')
  })

  it('validates only the explicit skills directory when one is passed', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-validate-explicit-nested-'),
    )
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      private: true,
      workspaces: ['packages/typescript/*'],
    })
    writeJson(join(root, 'packages', 'typescript', 'ai', 'package.json'), {
      name: '@tanstack/ai',
      devDependencies: { '@tanstack/intent': '^0.0.18' },
      keywords: ['tanstack-intent'],
      files: ['skills'],
    })
    writeJson(
      join(root, 'packages', 'typescript', 'ai-code-mode', 'package.json'),
      {
        name: '@tanstack/ai-code-mode',
        devDependencies: { '@tanstack/intent': '^0.0.18' },
        keywords: ['tanstack-intent'],
        files: ['skills'],
      },
    )
    writeSkillMd(join(root, 'packages', 'typescript', 'ai', 'skills', 'core'), {
      name: 'core',
      description: 'AI skill',
    })
    writeSkillMd(
      join(root, 'packages', 'typescript', 'ai-code-mode', 'skills', 'bad'),
      {
        name: 'not-bad',
        description: 'Invalid skill outside the explicit target',
      },
    )

    process.chdir(root)

    const exitCode = await main(['validate', 'packages/typescript/ai/skills'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('✅ Validated 1 skill file — all passed')
    expect(output).not.toContain('not-bad')
  })

  it('validates pnpm workspace package skills from repo root without false packaging warnings', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-pnpm-'))
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      private: true,
    })
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/*\n',
    )
    writeJson(join(root, 'packages', 'router', 'package.json'), {
      name: '@tanstack/router',
      devDependencies: { '@tanstack/intent': '^0.0.18' },
      keywords: ['tanstack-intent'],
      files: ['skills'],
    })
    writeSkillMd(join(root, 'packages', 'router', 'skills', 'db-core'), {
      name: 'db-core',
      description: 'Core database concepts',
    })

    process.chdir(root)

    const exitCode = await main(['validate', 'packages/router/skills'])
    const output = logSpy.mock.calls.flat().join('\n')

    expect(exitCode).toBe(0)
    expect(output).toContain('✅ Validated 1 skill file — all passed')
    expect(output).not.toContain('@tanstack/intent is not in devDependencies')
    expect(output).not.toContain(
      '"!skills/_artifacts" is not in the "files" array',
    )
  })

  it('accepts per-skill files entries and names an unpublished skill directory', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-files-'))
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      name: '@acme/library',
      devDependencies: { '@tanstack/intent': '^0.0.18' },
      keywords: ['tanstack-intent'],
      files: ['dist', 'skills/covered'],
    })
    writeSkillMd(join(root, 'skills', 'covered'), {
      name: 'covered',
      description: 'Published through its own files entry',
    })
    writeSkillMd(join(root, 'skills', 'missing'), {
      name: 'missing',
      description: 'Not published',
    })

    process.chdir(root)

    expect(await main(['validate'])).toBe(0)
    const output = logSpy.mock.calls.flat().join('\n')
    expect(output).not.toContain('"skills" is not')
    expect(output).not.toContain('"skills/covered"')
    expect(output).toContain(
      '"skills/missing" is not covered by the "files" array',
    )
    expect(output).not.toContain('"!skills/_artifacts"')
  })

  it('still asks to exclude skills/_artifacts when the whole skills directory is published', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-artifacts-'))
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      name: '@acme/library',
      devDependencies: { '@tanstack/intent': '^0.0.18' },
      keywords: ['tanstack-intent'],
      files: ['skills'],
    })
    writeSkillMd(join(root, 'skills', 'core'), {
      name: 'core',
      description: 'Core guidance',
    })
    mkdirSync(join(root, 'skills', '_artifacts'), { recursive: true })
    for (const name of ['domain_map.yaml', 'skill_tree.yaml']) {
      writeFileSync(join(root, 'skills', '_artifacts', name), 'skills: []\n')
    }
    writeFileSync(
      join(root, 'skills', '_artifacts', 'skill_spec.md'),
      '# Spec\n',
    )

    process.chdir(root)

    expect(await main(['validate'])).toBe(0)
    const output = logSpy.mock.calls.flat().join('\n')
    expect(output).toContain('"!skills/_artifacts" is not in the "files" array')
  })

  describe('validate reference files', () => {
    function writeReferenceFixture({
      body,
      references = {},
      tree,
    }: {
      body: string
      references?: Record<string, string>
      tree?: string
    }): void {
      const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-refs-'))
      tempDirs.push(root)
      writeJson(join(root, 'package.json'), {
        name: '@acme/library',
        devDependencies: { '@tanstack/intent': '^0.0.18' },
        keywords: ['tanstack-intent'],
        files: ['skills', '!skills/_artifacts'],
      })
      mkdirSync(join(root, 'src'))
      writeFileSync(
        join(root, 'src', 'index.ts'),
        'export declare function retry(options: { max: number }): void\n',
      )
      const skillDir = join(root, 'skills', 'core')
      mkdirSync(skillDir, { recursive: true })
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        `---\nname: core\ndescription: Core guidance\n---\n\n${body}\n`,
      )
      for (const [path, content] of Object.entries(references)) {
        mkdirSync(dirname(join(skillDir, path)), { recursive: true })
        writeFileSync(join(skillDir, path), content)
      }
      if (tree !== undefined) {
        const artifacts = join(root, 'skills', '_artifacts')
        mkdirSync(artifacts)
        writeFileSync(join(artifacts, 'domain_map.yaml'), 'skills: []\n')
        writeFileSync(join(artifacts, 'skill_spec.md'), '# Spec\n')
        writeFileSync(
          join(artifacts, 'skill_tree.yaml'),
          `skills:\n  - name: Core\n    slug: core\n    path: skills/core/SKILL.md\n${tree}`,
        )
      }
      process.chdir(root)
    }

    const retries = join('skills', 'core', 'references', 'retries.md')
    const linked = 'Read [retries](references/retries.md) before retrying.'
    const passed = '✅ Validated 1 skill file — all passed'

    it('rejects a reference file that begins with frontmatter', async () => {
      writeReferenceFixture({
        body: linked,
        references: {
          'references/retries.md': '---\nname: retries\n---\n\n# Retries\n',
        },
      })

      expect(await main(['validate'])).toBe(1)
      expect(errorSpy.mock.calls.flat().join('\n')).toContain(
        `${retries}: Reference files must be plain Markdown without YAML frontmatter`,
      )
    })

    it('accepts a reference file that opens with a Markdown rule and holds another one', async () => {
      writeReferenceFixture({
        body: linked,
        references: {
          'references/retries.md':
            '---\n\n# Retries\n\nRetry twice.\n\n---\n\nThen stop.\n',
        },
      })

      expect(await main(['validate'])).toBe(0)
      expect(logSpy.mock.calls.flat().join('\n')).toContain(passed)
    })

    it('rejects a reference file that SKILL.md does not link to', async () => {
      writeReferenceFixture({
        body: 'See `references/retries.md` and\n\n```md\n[retries](references/retries.md)\n```',
        references: { 'references/retries.md': '# Retries\n' },
      })

      expect(await main(['validate'])).toBe(1)
      expect(errorSpy.mock.calls.flat().join('\n')).toContain(
        `${retries}: Not linked from SKILL.md — add a direct relative Markdown link such as [retries](references/retries.md) so an agent can find it`,
      )
    })

    it('reads a link inside an inline code span as code, not as a link', async () => {
      writeReferenceFixture({
        body: 'Call `handlers[name](event)`. See `[retries](references/retries.md)` for details.',
        references: { 'references/retries.md': '# Retries\n' },
      })

      expect(await main(['validate'])).toBe(1)
      const errors = errorSpy.mock.calls.flat().join('\n')
      expect(errors).toContain('Validation failed with 1 error(s)')
      expect(errors).toContain(
        `${retries}: Not linked from SKILL.md — add a direct relative Markdown link such as [retries](references/retries.md) so an agent can find it`,
      )
    })

    it('rejects a reference file linked only from another reference', async () => {
      writeReferenceFixture({
        body: linked,
        references: {
          'references/retries.md': 'Then read [backoff](backoff.md).\n',
          'references/backoff.md': '# Backoff\n',
        },
      })

      expect(await main(['validate'])).toBe(1)
      const errors = errorSpy.mock.calls.flat().join('\n')
      expect(errors).toContain('Validation failed with 1 error(s)')
      expect(errors).toContain(
        `${join('skills', 'core', 'references', 'backoff.md')}: Not linked from SKILL.md — add a direct relative Markdown link such as [backoff](references/backoff.md) so an agent can find it`,
      )
    })

    it('accepts references that link to each other when SKILL.md links to both', async () => {
      writeReferenceFixture({
        body: `${linked} Then read [backoff](references/backoff.md).`,
        references: {
          'references/retries.md': 'Then read [backoff](backoff.md).\n',
          'references/backoff.md': '# Backoff\n',
        },
      })

      expect(await main(['validate'])).toBe(0)
      expect(logSpy.mock.calls.flat().join('\n')).toBe(passed)
    })

    it('typechecks code blocks in a reference file', async () => {
      writeReferenceFixture({
        body: linked,
        references: {
          'references/retries.md':
            "# Retries\n\n```ts\nimport { retry } from '@acme/library'\nretry({ max: 'many' })\n```\n",
        },
      })

      expect(await main(['validate'])).toBe(1)
      expect(errorSpy.mock.calls.flat().join('\n')).toMatch(
        /references[\\/]retries\.md:5: TS2322/,
      )
    })

    it('rejects declared reference paths outside references/ and duplicates', async () => {
      writeReferenceFixture({
        body: linked,
        references: { 'references/retries.md': '# Retries\n' },
        tree: '    references:\n      - references/retries.md\n      - references/retries.md\n      - ../other/SKILL.md\n      - /tmp/notes.md\n      - references/../notes.md\n      - references/notes.txt\n',
      })

      expect(await main(['validate'])).toBe(1)
      const errors = errorSpy.mock.calls.flat().join('\n')
      const skill = join('skills', 'core', 'SKILL.md')
      expect(errors).toContain('Validation failed with 5 error(s)')
      expect(errors).toContain(
        `${skill}: Reference "references/retries.md" is declared more than once in skill_tree.yaml`,
      )
      for (const path of [
        '../other/SKILL.md',
        '/tmp/notes.md',
        'references/../notes.md',
        'references/notes.txt',
      ])
        expect(errors).toContain(
          `${skill}: Declared reference "${path}" must be a references/<name>.md path inside the skill directory`,
        )
    })

    it('rejects a declared reference file that does not exist', async () => {
      writeReferenceFixture({
        body: linked,
        references: { 'references/retries.md': '# Retries\n' },
        tree: '    references:\n      - references/retries.md\n      - references/caching.md\n',
      })

      expect(await main(['validate'])).toBe(1)
      const errors = errorSpy.mock.calls.flat().join('\n')
      expect(errors).toContain('Validation failed with 1 error(s)')
      expect(errors).toContain(
        `${join('skills', 'core', 'references', 'caching.md')}: Declared in skill_tree.yaml but the file does not exist`,
      )
    })

    it('rejects a declared reference when the skill has no reference files', async () => {
      writeReferenceFixture({
        body: 'Core guidance.',
        tree: '    references:\n      - references/caching.md\n',
      })

      expect(await main(['validate'])).toBe(1)
      const errors = errorSpy.mock.calls.flat().join('\n')
      expect(errors).toContain('Validation failed with 1 error(s)')
      expect(errors).toContain(
        `${join('skills', 'core', 'references', 'caching.md')}: Declared in skill_tree.yaml but the file does not exist`,
      )
    })

    it('rejects a reference file missing from a declared references list', async () => {
      writeReferenceFixture({
        body: `${linked} Then read [caching](references/caching.md).`,
        references: {
          'references/retries.md': '# Retries\n',
          'references/caching.md': '# Caching\n',
        },
        tree: '    references:\n      - references/retries.md\n',
      })

      expect(await main(['validate'])).toBe(1)
      const errors = errorSpy.mock.calls.flat().join('\n')
      expect(errors).toContain('Validation failed with 1 error(s)')
      expect(errors).toContain(
        `${join('skills', 'core', 'references', 'caching.md')}: Not declared in the "references" list of its skill_tree.yaml entry`,
      )
    })

    it('accepts declared, linked, plain references whose examples compile', async () => {
      writeReferenceFixture({
        body: `${linked} Then read [caching](./references/nested/caching.md#keys).`,
        references: {
          'references/retries.md':
            "# Retries\n\n```ts\nimport { retry } from '@acme/library'\nretry({ max: 3 })\n```\n",
          'references/nested/caching.md': '# Caching\n\n---\n\n## Keys\n',
        },
        tree: '    references:\n      - references/retries.md\n      - references/nested/caching.md\n',
      })

      expect(await main(['validate'])).toBe(0)
      expect(logSpy.mock.calls.flat().join('\n')).toBe(passed)
    })

    it('rejects a tree entry that does not list the reference files of its skill', async () => {
      writeReferenceFixture({
        body: `${linked} Then read [caching](references/caching.md).`,
        references: {
          'references/retries.md': '# Retries\n',
          'references/caching.md': '# Caching\n',
        },
        tree: '',
      })

      expect(await main(['validate'])).toBe(1)
      const errors = errorSpy.mock.calls.flat().join('\n')
      expect(errors).toContain('Validation failed with 1 error(s)')
      expect(errors).toContain(
        `${join('skills', 'core', 'SKILL.md')}: The skill_tree.yaml entry for skill "core" must list its reference files. Add to the entry:\n      references:\n        - references/caching.md\n        - references/retries.md`,
      )
    })

    it.each(['references/retries.md', '[{ path: references/retries.md }]'])(
      'rejects a tree entry whose references value is %s',
      async (value) => {
        writeReferenceFixture({
          body: linked,
          references: { 'references/retries.md': '# Retries\n' },
          tree: `    references: ${value}\n`,
        })

        expect(await main(['validate'])).toBe(1)
        const errors = errorSpy.mock.calls.flat().join('\n')
        expect(errors).toContain('Validation failed with 1 error(s)')
        expect(errors).toContain(
          `${join('skills', 'core', 'SKILL.md')}: The "references" value of the skill_tree.yaml entry for skill "core" must be a list of reference file paths`,
        )
      },
    )

    it('leaves a skill without a references directory unaffected', async () => {
      writeReferenceFixture({ body: 'Skill content here.', tree: '' })

      expect(await main(['validate'])).toBe(0)
      expect(logSpy.mock.calls.flat().join('\n')).toBe(passed)
    })

    it('matches tree entries by path when two packages share a slug', async () => {
      const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-refs-'))
      tempDirs.push(root)
      writeJson(join(root, 'package.json'), { private: true })
      writeFileSync(
        join(root, 'pnpm-workspace.yaml'),
        'packages:\n  - packages/*\n',
      )
      mkdirSync(join(root, '_artifacts'))
      writeFileSync(
        join(root, '_artifacts', 'skill_tree.yaml'),
        'skills:\n  - slug: state\n    package: packages/react\n    path: packages/react/skills/state/SKILL.md\n    references:\n      - references/reactivity.md\n  - slug: state\n    package: packages/solid\n    path: skills/state/SKILL.md\n    references: []\n',
      )
      for (const name of ['react', 'solid']) {
        const skillDir = join(root, 'packages', name, 'skills', 'state')
        writeJson(join(root, 'packages', name, 'package.json'), {
          name: `@acme/${name}`,
        })
        mkdirSync(join(skillDir, 'references'), { recursive: true })
        writeFileSync(
          join(skillDir, 'SKILL.md'),
          '---\nname: state\ndescription: State guidance\n---\n\nRead [reactivity](references/reactivity.md).\n',
        )
        writeFileSync(
          join(skillDir, 'references', 'reactivity.md'),
          '# Reactivity\n',
        )
      }
      process.chdir(root)

      expect(await main(['validate'])).toBe(1)
      const errors = errorSpy.mock.calls.flat().join('\n')
      expect(errors).toContain('Validation failed with 1 error(s)')
      expect(errors).toContain(
        `${join('packages', 'solid', 'skills', 'state', 'references', 'reactivity.md')}: Not declared in the "references" list of its skill_tree.yaml entry`,
      )
    })
  })

  it('skips cleanly when validate is run without a skills directory', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-missing-skills-'))
    tempDirs.push(root)
    process.chdir(root)

    const exitCode = await main(['validate'])

    expect(exitCode).toBe(0)
    expect(logSpy).toHaveBeenCalledWith(
      'No skills/ directory found — skipping validation.',
    )
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('writes a GitHub summary when validation fails', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-summary-'))
    tempDirs.push(root)
    const summaryPath = join(root, 'summary.md')
    writeSkillMd(join(root, 'skills', 'db-core'), {
      name: 'wrong-name',
      description: 'Core database concepts',
    })
    process.chdir(root)
    vi.stubEnv('GITHUB_STEP_SUMMARY', summaryPath)

    const exitCode = await main(['validate', '--github-summary'])
    const summary = readFileSync(summaryPath, 'utf8')

    expect(exitCode).toBe(1)
    expect(summary).toContain('Skill validation failed.')
    expect(summary).toContain('Why this failed:')
    expect(summary).toContain(
      'name "wrong-name" does not match parent directory "db-core"',
    )
  })

  it('writes a GitHub summary that says validation was skipped when no skills are found', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-skipped-'))
    tempDirs.push(root)
    const summaryPath = join(root, 'summary.md')
    process.chdir(root)
    vi.stubEnv('GITHUB_STEP_SUMMARY', summaryPath)

    expect(await main(['validate', '--github-summary'])).toBe(0)

    const summary = readFileSync(summaryPath, 'utf8')
    expect(summary).toContain('Skill validation skipped: no skills were found.')
    expect(summary).not.toContain('Skill validation passed.')
  })

  it('accepts a SKILL.md of exactly 500 lines that ends with a newline', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-lines-'))
    tempDirs.push(root)
    const skillPath = join(root, 'skills', 'db-core', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    const lines = [
      '---',
      'name: db-core',
      'description: Core database concepts',
      '---',
      ...Array.from({ length: 496 }, (_, index) => `Line ${index + 1}`),
    ]
    writeFileSync(skillPath, `${lines.join('\n')}\n`)
    process.chdir(root)

    expect(await main(['validate'])).toBe(0)

    writeFileSync(skillPath, `${[...lines, 'One line more'].join('\n')}\n`)
    expect(await main(['validate'])).toBe(1)
    expect(errorSpy.mock.calls.flat().join('\n')).toContain(
      'Exceeds 500 line limit (501 lines)',
    )
  })

  it('checks links and names the skipped code blocks when no package.json owns the skills', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-nopkg-'))
    tempDirs.push(root)
    const skillPath = join(root, 'skills', 'db-core', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    writeFileSync(
      skillPath,
      '---\nname: db-core\ndescription: Core database concepts\n---\n\nSee [missing](missing.md).\n\n```ts\nconst count: string = 1\n```\n',
    )
    process.chdir(root)

    expect(await main(['validate'])).toBe(1)

    const output = errorSpy.mock.calls.flat().join('\n')
    expect(output).toContain(
      `${join('skills', 'db-core', 'SKILL.md')}:6: Link target not found: missing.md`,
    )
    expect(output).toContain(
      'Skill code blocks were not typechecked: no package.json was found above skills',
    )
  })

  it('checks links and names the skipped code blocks when no library name is known', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-noname-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      devDependencies: { '@tanstack/intent': '^0.0.18' },
      keywords: ['tanstack-intent'],
    })
    const skillPath = join(root, 'skills', 'db-core', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    const frontmatter =
      '---\nname: db-core\ndescription: Core database concepts\n---\n\n'
    const example = '```ts\nconst count: string = 1\n```\n'
    writeFileSync(skillPath, `${frontmatter}${example}`)
    process.chdir(root)

    expect(await main(['validate'])).toBe(0)
    expect(logSpy.mock.calls.flat().join('\n')).toContain(
      'Skill code blocks were not typechecked: no library name is known',
    )

    writeFileSync(
      skillPath,
      `${frontmatter}See [missing](missing.md).\n\n${example}`,
    )
    expect(await main(['validate'])).toBe(1)
    expect(errorSpy.mock.calls.flat().join('\n')).toContain(
      'Link target not found: missing.md',
    )
  })

  it.each(['./skills', 'skills/**/*'])(
    'reads the "files" entry %s as publishing every skill',
    async (entry) => {
      const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-glob-'))
      tempDirs.push(root)
      writeJson(join(root, 'package.json'), {
        name: '@acme/library',
        devDependencies: { '@tanstack/intent': '^0.0.18' },
        keywords: ['tanstack-intent'],
        files: ['dist', entry],
      })
      writeSkillMd(join(root, 'skills', 'core'), {
        name: 'core',
        description: 'Core guidance',
      })
      process.chdir(root)

      expect(await main(['validate'])).toBe(0)
      expect(logSpy.mock.calls.flat().join('\n')).not.toContain(
        'is not covered by the "files" array',
      )
    },
  )

  it('names the package.json of each workspace package in its packaging warnings', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-named-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      private: true,
      workspaces: ['packages/*'],
    })
    for (const name of ['alpha', 'beta']) {
      writeJson(join(root, 'packages', name, 'package.json'), { name })
      writeSkillMd(join(root, 'packages', name, 'skills', 'core'), {
        name: 'core',
        description: `${name} guidance`,
      })
    }
    process.chdir(root)

    expect(await main(['validate'])).toBe(0)

    const lines: Array<string> = logSpy.mock.calls.flat().map(String)
    for (const name of ['alpha', 'beta']) {
      const manifest = join('packages', name, 'package.json')
      expect(lines).toContain(
        `  ⚠ ${manifest}: @tanstack/intent is not in devDependencies`,
      )
      expect(lines).toContain(
        `  ⚠ ${manifest}: Missing "tanstack-intent" in keywords array`,
      )
    }
  })

  it('warns about invisible format characters in a description', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-cf-'))
    tempDirs.push(root)
    writeSkillMd(join(root, 'skills', 'db-core'), {
      name: 'db-core',
      description: 'Core database‮ concepts‍\u{E0041}',
    })
    process.chdir(root)

    await main(['validate'])

    const output = [...logSpy.mock.calls, ...errorSpy.mock.calls]
      .flat()
      .join('\n')
    expect(output).toContain(
      `${join('skills', 'db-core', 'SKILL.md')}: description contains invisible format characters (U+202E, U+200D, U+E0041); Intent removes them from agent guidance`,
    )
  })

  it('labels the warnings of a failed validation without calling all of them packaging warnings', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-label-'))
    tempDirs.push(root)
    writeSkillMd(join(root, 'skills', 'db-core'), {
      name: 'wrong-name',
      description: 'Core database concepts',
      license: 42,
    })
    process.chdir(root)

    expect(await main(['validate'])).toBe(1)

    const output = errorSpy.mock.calls.flat().join('\n')
    expect(output).toContain(
      `⚠ Warnings:\n  ${join('skills', 'db-core', 'SKILL.md')}: Agent Skills spec warning: license should be a non-empty string`,
    )
    expect(output).not.toContain('Packaging warnings')
  })

  it('fails when name or description is not a string', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-types-'))
    tempDirs.push(root)
    for (const [directory, frontmatter] of [
      ['flags', 'name: true\ndescription: 42'],
      ['lists', 'name: lists\ndescription: [a, b]'],
    ]) {
      const skillPath = join(root, 'skills', directory!, 'SKILL.md')
      mkdirSync(dirname(skillPath), { recursive: true })
      writeFileSync(skillPath, `---\n${frontmatter}\n---\n\nSkill content.\n`)
    }
    process.chdir(root)

    expect(await main(['validate'])).toBe(1)

    const output = errorSpy.mock.calls.flat().join('\n')
    expect(output).toContain(
      `${join('skills', 'flags', 'SKILL.md')}: name must be a string`,
    )
    expect(output).toContain(
      `${join('skills', 'flags', 'SKILL.md')}: description must be a string`,
    )
    expect(output).toContain(
      `${join('skills', 'lists', 'SKILL.md')}: description must be a string`,
    )
  })

  it('reports a "files" entry that is not a string and still checks the others', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-entry-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: '@acme/library',
      devDependencies: { '@tanstack/intent': '^0.0.18' },
      keywords: ['tanstack-intent'],
      files: ['dist', 1],
    })
    writeSkillMd(join(root, 'skills', 'core'), {
      name: 'core',
      description: 'Core guidance',
    })
    process.chdir(root)

    expect(await main(['validate'])).toBe(0)

    const output = logSpy.mock.calls.flat().join('\n')
    expect(output).toContain('package.json: "files" entry 1 is not a string')
    expect(output).toContain(
      '"skills/core" is not covered by the "files" array',
    )
  })

  it('reports devDependencies that is not an object', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-devdeps-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: '@acme/library',
      devDependencies: 'x',
      keywords: ['tanstack-intent'],
    })
    writeSkillMd(join(root, 'skills', 'core'), {
      name: 'core',
      description: 'Core guidance',
    })
    process.chdir(root)

    expect(await main(['validate'])).toBe(0)

    const output = logSpy.mock.calls.flat().join('\n')
    expect(output).toContain(
      'package.json: "devDependencies" must be an object',
    )
    expect(output).not.toContain('@tanstack/intent is not in devDependencies')
  })

  it('accepts prefixed domain map and skill tree artifacts', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-prefix-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), {
      name: '@acme/library',
      devDependencies: { '@tanstack/intent': '^0.0.18' },
      keywords: ['tanstack-intent'],
      files: ['skills', '!skills/_artifacts'],
    })
    writeSkillMd(join(root, 'skills', 'core'), {
      name: 'core',
      description: 'Core guidance',
    })
    const artifacts = join(root, 'skills', '_artifacts')
    mkdirSync(artifacts)
    writeFileSync(join(artifacts, 'start_domain_map.yaml'), 'skills: []\n')
    writeFileSync(join(artifacts, 'skill_spec.md'), '# Spec\n')
    writeFileSync(join(artifacts, 'start_skill_tree.yaml'), 'skills: []\n')
    process.chdir(root)

    expect(await main(['validate'])).toBe(0)

    writeFileSync(join(artifacts, 'start_skill_tree.yaml'), '')
    expect(await main(['validate'])).toBe(1)
    expect(errorSpy.mock.calls.flat().join('\n')).toContain(
      `${join('skills', '_artifacts', 'start_skill_tree.yaml')}: Artifact file is empty`,
    )
  })

  it('keeps a long description on one line when setting the version', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-set-version-long-'))
    tempDirs.push(root)
    const description =
      'Use when the client needs a long activation sentence that runs well past the default eighty-column YAML fold width.'
    const skillPath = join(root, 'skills', 'db-core', 'SKILL.md')
    mkdirSync(dirname(skillPath), { recursive: true })
    writeFileSync(
      skillPath,
      `---\nname: db-core\ndescription: ${description}\n---\n\nSkill content here.\n`,
    )
    process.chdir(root)

    expect(await main(['validate', '--set-version', '2.0.0'])).toBe(0)

    expect(readFileSync(skillPath, 'utf8')).toBe(
      `---\nname: db-core\ndescription: ${description}\nmetadata:\n  library_version: 2.0.0\n---\n\nSkill content here.\n`,
    )
  })

  it('names the directory that holds no SKILL.md files', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-validate-empty-'))
    tempDirs.push(root)
    mkdirSync(join(root, 'empty'))
    process.chdir(root)

    expect(await main(['validate', 'empty'])).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      `No SKILL.md files found in ${join(root, 'empty')}`,
    )
  })

  it('fails cleanly when the Yarn PnP API cannot be loaded', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-pnp-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), { name: 'app', private: true })
    writeFileSync(join(root, '.pnp.cjs'), 'module.exports = {}\n')
    process.chdir(root)

    const exitCode = await main(['list'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'Yarn PnP project detected, but Intent could not load Yarn',
      ),
    )
  })

  it('fails cleanly for deno projects without node_modules', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-deno-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), { name: 'app', private: true })
    writeFileSync(join(root, 'deno.json'), '{"nodeModulesDir":"none"}\n')
    process.chdir(root)

    const exitCode = await main(['list'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      'Deno without node_modules is not yet supported. Add `"nodeModulesDir": "auto"` to your deno.json to use intent.',
    )
  })

  it('fails cleanly for deno.jsonc projects without node_modules', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-deno-jsonc-'))
    tempDirs.push(root)
    writeJson(join(root, 'package.json'), { name: 'app', private: true })
    writeFileSync(join(root, 'deno.jsonc'), '{"nodeModulesDir":"none"}\n')
    process.chdir(root)

    const exitCode = await main(['list'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      'Deno without node_modules is not yet supported. Add `"nodeModulesDir": "auto"` to your deno.jsonc to use intent.',
    )
  })

  it('checks workspace packages for staleness from the monorepo root', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-stale-mono-'))
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      private: true,
      workspaces: ['packages/*'],
    })
    writeJson(join(root, 'packages', 'router', 'package.json'), {
      name: '@tanstack/router',
    })
    writeSkillMd(join(root, 'packages', 'router', 'skills', 'routing'), {
      name: 'routing',
      description: 'Routing skill',
      library_version: '1.0.0',
    })

    mockFetchVersion('1.0.0')

    process.chdir(root)

    const exitCode = await main(['stale', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const reports = JSON.parse(String(output)) as Array<{ library: string }>

    expect(exitCode).toBe(0)
    expect(reports).toHaveLength(1)
    expect(reports[0]!.library).toBe('@tanstack/router')
  })

  it('prefers workspace package staleness when the workspace root has a skills directory', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-stale-root-skills-'))
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      private: true,
      workspaces: ['packages/*'],
    })
    mkdirSync(join(root, 'skills'), { recursive: true })
    writeJson(join(root, 'packages', 'router-core', 'package.json'), {
      name: '@tanstack/router-core',
    })
    writeSkillMd(
      join(root, 'packages', 'router-core', 'skills', 'router-core'),
      {
        name: 'router-core',
        description: 'Router core skill',
        library_version: '1.0.0',
      },
    )
    mkdirSync(join(root, '_artifacts'), { recursive: true })
    writeFileSync(
      join(root, '_artifacts', 'skill_tree.yaml'),
      [
        'library:',
        "  name: '@tanstack/router'",
        "  version: '1.0.0'",
        'skills:',
        "  - name: 'Router Core'",
        "    slug: 'router-core'",
        "    path: 'skills/router-core/SKILL.md'",
        "    package: 'packages/router-core'",
      ].join('\n'),
    )

    mockFetchVersion('1.0.0')

    process.chdir(root)

    const exitCode = await main(['stale', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const reports = JSON.parse(String(output)) as Array<{
      library: string
      signals?: Array<{
        type: string
        skill?: string
      }>
    }>
    const signals = reports.flatMap((report) => report.signals ?? [])

    expect(exitCode).toBe(0)
    expect(reports.map((report) => report.library)).toEqual([
      '@tanstack/router-core',
    ])
    expect(signals).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'artifact-skill-missing',
          skill: 'router-core',
        }),
      ]),
    )
  })

  it('flags workspace packages missing skill and artifact coverage', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-stale-coverage-'))
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      private: true,
      workspaces: ['packages/*'],
    })
    writeJson(join(root, 'packages', 'router', 'package.json'), {
      name: '@tanstack/router',
    })
    writeJson(join(root, 'packages', 'react-start-rsc', 'package.json'), {
      name: '@tanstack/react-start-rsc',
    })
    writeSkillMd(join(root, 'packages', 'router', 'skills', 'routing'), {
      name: 'routing',
      description: 'Routing skill',
      library_version: '1.0.0',
    })
    mkdirSync(join(root, '_artifacts'), { recursive: true })
    writeFileSync(
      join(root, '_artifacts', 'skill_tree.yaml'),
      [
        'library:',
        "  name: '@tanstack/router'",
        "  version: '1.0.0'",
        'skills:',
        "  - name: 'Routing'",
        "    slug: 'routing'",
        "    path: 'packages/router/skills/routing/SKILL.md'",
        "    package: 'packages/router'",
      ].join('\n'),
    )

    mockFetchVersion('1.0.0')

    process.chdir(root)

    const exitCode = await main(['stale', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const reports = JSON.parse(String(output)) as Array<{
      signals?: Array<{
        type: string
        packageName?: string
      }>
    }>
    const signals = reports.flatMap((report) => report.signals ?? [])

    expect(exitCode).toBe(0)
    expect(signals).toEqual([
      expect.objectContaining({
        type: 'missing-package-coverage',
        packageName: '@tanstack/react-start-rsc',
      }),
    ])
  })

  it('does not flag workspace packages ignored in artifact coverage', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-stale-coverage-ignore-'),
    )
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      private: true,
      workspaces: ['packages/*'],
    })
    writeJson(join(root, 'packages', 'router', 'package.json'), {
      name: '@tanstack/router',
    })
    writeJson(join(root, 'packages', 'react-start-rsc', 'package.json'), {
      name: '@tanstack/react-start-rsc',
    })
    writeSkillMd(join(root, 'packages', 'router', 'skills', 'routing'), {
      name: 'routing',
      description: 'Routing skill',
      library_version: '1.0.0',
    })
    mkdirSync(join(root, '_artifacts'), { recursive: true })
    writeFileSync(
      join(root, '_artifacts', 'skill_tree.yaml'),
      [
        'library:',
        "  name: '@tanstack/router'",
        "  version: '1.0.0'",
        'coverage:',
        '  ignored_packages:',
        "    - '@tanstack/react-start-rsc'",
        'skills:',
        "  - name: 'Routing'",
        "    slug: 'routing'",
        "    path: 'packages/router/skills/routing/SKILL.md'",
        "    package: 'packages/router'",
      ].join('\n'),
    )

    mockFetchVersion('1.0.0')

    process.chdir(root)

    const exitCode = await main(['stale', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const reports = JSON.parse(String(output)) as Array<{
      signals?: Array<{
        type: string
        packageName?: string
      }>
    }>
    const signals = reports.flatMap((report) => report.signals ?? [])

    expect(exitCode).toBe(0)
    expect(signals).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'missing-package-coverage',
          packageName: '@tanstack/react-start-rsc',
        }),
      ]),
    )
  })

  it('does not flag private workspace packages as missing coverage', async () => {
    const root = mkdtempSync(
      join(realTmpdir, 'intent-cli-stale-private-coverage-'),
    )
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      private: true,
      workspaces: ['packages/*', 'examples/*'],
    })
    writeJson(join(root, 'packages', 'router', 'package.json'), {
      name: '@tanstack/router',
    })
    writeJson(join(root, 'examples', 'start-rsc', 'package.json'), {
      name: 'start-rsc-example',
      private: true,
    })
    writeJson(join(root, 'packages', 'react-start-rsc', 'package.json'), {
      name: '@tanstack/react-start-rsc',
    })
    writeSkillMd(join(root, 'packages', 'router', 'skills', 'routing'), {
      name: 'routing',
      description: 'Routing skill',
      library_version: '1.0.0',
    })
    mkdirSync(join(root, '_artifacts'), { recursive: true })
    writeFileSync(
      join(root, '_artifacts', 'skill_tree.yaml'),
      [
        'library:',
        "  name: '@tanstack/router'",
        "  version: '1.0.0'",
        'skills:',
        "  - name: 'Routing'",
        "    slug: 'routing'",
        "    path: 'packages/router/skills/routing/SKILL.md'",
        "    package: 'packages/router'",
      ].join('\n'),
    )

    mockFetchVersion('1.0.0')

    process.chdir(root)

    const exitCode = await main(['stale', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const reports = JSON.parse(String(output)) as Array<{
      signals?: Array<{
        type: string
        packageName?: string
      }>
    }>
    const signals = reports.flatMap((report) => report.signals ?? [])

    expect(exitCode).toBe(0)
    expect(signals).toEqual([
      expect.objectContaining({
        type: 'missing-package-coverage',
        packageName: '@tanstack/react-start-rsc',
      }),
    ])
    expect(signals).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'missing-package-coverage',
          packageName: 'start-rsc-example',
        }),
      ]),
    )
  })

  it('flags missing coverage even when no workspace package has generated skills yet', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-stale-all-missing-'))
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      private: true,
      workspaces: ['packages/*'],
    })
    writeJson(join(root, 'packages', 'react-start-rsc', 'package.json'), {
      name: '@tanstack/react-start-rsc',
    })
    mkdirSync(join(root, '_artifacts'), { recursive: true })
    writeFileSync(
      join(root, '_artifacts', 'skill_tree.yaml'),
      [
        'library:',
        "  name: '@tanstack/router'",
        "  version: '1.0.0'",
        'skills: []',
      ].join('\n'),
    )

    mockFetchVersion('1.0.0')

    process.chdir(root)

    const exitCode = await main(['stale', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const reports = JSON.parse(String(output)) as Array<{
      signals?: Array<{
        type: string
        packageName?: string
      }>
    }>

    expect(exitCode).toBe(0)
    expect(reports).toHaveLength(1)
    expect(reports[0]?.signals).toEqual([
      expect.objectContaining({
        type: 'missing-package-coverage',
        packageName: '@tanstack/react-start-rsc',
      }),
    ])
  })

  it('ignores configured global intent packages when checking staleness', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-stale-global-'))
    const globalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-stale-global-node-modules-'),
    )
    tempDirs.push(root, globalRoot)

    writeGlobalIntentPackage(globalRoot, '5.0.0', { library_version: '5.0.0' })

    process.env.INTENT_GLOBAL_NODE_MODULES = globalRoot
    process.chdir(root)

    const exitCode = await main(['stale', '--json'])
    const output = String(logSpy.mock.calls.at(-1)?.[0] ?? '')

    expect(exitCode).toBe(0)
    expect(output).toBe('[]')
  })

  it('checks only local packages for staleness when globals also exist', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-stale-mixed-'))
    const globalRoot = mkdtempSync(
      join(realTmpdir, 'intent-cli-stale-mixed-global-'),
    )
    tempDirs.push(root, globalRoot)

    writeJson(join(root, 'package.json'), {
      private: true,
      workspaces: ['packages/*'],
    })
    writeJson(join(root, 'packages', 'router', 'package.json'), {
      name: '@tanstack/router',
    })
    writeSkillMd(join(root, 'packages', 'router', 'skills', 'routing'), {
      name: 'routing',
      description: 'Local routing skill',
      library_version: '1.0.0',
    })

    writeGlobalIntentPackage(globalRoot, '5.0.0', { library_version: '5.0.0' })

    mockFetchVersion('1.0.0')

    process.env.INTENT_GLOBAL_NODE_MODULES = globalRoot
    process.chdir(root)

    const exitCode = await main(['stale', '--json'])
    const output = String(logSpy.mock.calls.at(-1)?.[0] ?? '')
    const reports = JSON.parse(output) as Array<{ library: string }>

    expect(exitCode).toBe(0)
    expect(reports).toHaveLength(1)
    expect(reports[0]!.library).toBe('@tanstack/router')
  })

  it.each([
    {
      name: 'a skills path',
      args: ['stale', 'packages/router/skills', '--json'],
      cwd: '.',
    },
    {
      name: 'a package path',
      args: ['stale', 'packages/router', '--json'],
      cwd: '.',
    },
    {
      name: 'the package cwd',
      args: ['stale', '--json'],
      cwd: 'packages/router',
    },
  ])(
    'checks only the targeted workspace package for staleness from $name',
    async ({ args, cwd }) => {
      const root = mkdtempSync(join(realTmpdir, 'intent-cli-stale-target-'))
      tempDirs.push(root)

      writeJson(join(root, 'package.json'), {
        private: true,
        workspaces: ['packages/*'],
      })
      writeJson(join(root, 'packages', 'router', 'package.json'), {
        name: '@tanstack/router',
      })
      writeJson(join(root, 'packages', 'query', 'package.json'), {
        name: '@tanstack/query',
      })
      writeSkillMd(join(root, 'packages', 'router', 'skills', 'routing'), {
        name: 'routing',
        description: 'Routing skill',
        library_version: '1.0.0',
      })
      writeSkillMd(join(root, 'packages', 'query', 'skills', 'cache'), {
        name: 'cache',
        description: 'Caching skill',
        library_version: '1.0.0',
      })

      const fetchSpy = mockFetchVersion('1.0.0')

      process.chdir(join(root, cwd))

      const exitCode = await main(args)
      const output = logSpy.mock.calls.at(-1)?.[0]
      const reports = JSON.parse(String(output)) as Array<{ library: string }>

      expect(exitCode).toBe(0)
      expect(reports).toHaveLength(1)
      expect(reports[0]!.library).toBe('@tanstack/router')
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    },
  )

  it('handles absolute targetDir path correctly', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-stale-abs-'))
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      name: '@tanstack/router',
      version: '1.0.0',
    })
    writeSkillMd(join(root, 'skills', 'routing'), {
      name: 'routing',
      description: 'Routing skill',
      library_version: '1.0.0',
    })

    mockFetchVersion('1.0.0')

    const elsewhere = mkdtempSync(join(realTmpdir, 'intent-cli-stale-abs-cwd-'))
    tempDirs.push(elsewhere)
    process.chdir(elsewhere)

    const exitCode = await main(['stale', root, '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const reports = JSON.parse(String(output)) as Array<{ library: string }>

    expect(exitCode).toBe(0)
    expect(reports).toHaveLength(1)
    expect(reports[0]!.library).toBe('@tanstack/router')
  })

  it('reports stale skills of a single-package repository whose intent.skills lists only dependencies', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-stale-own-'))
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      name: '@scope/lib',
      version: '3.0.0',
      intent: { skills: ['@tanstack/query'] },
    })
    writeSkillMd(join(root, 'skills', 'core'), {
      name: 'core',
      description: 'Core skill',
      library_version: '1.0.0',
    })

    mockFetchVersion('3.0.0')

    process.chdir(root)

    const exitCode = await main(['stale', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const reports = JSON.parse(String(output)) as Array<{
      library: string
      skills: Array<{ name: string; needsReview: boolean }>
    }>

    expect(exitCode).toBe(0)
    expect(reports).toHaveLength(1)
    expect(reports[0]!.library).toBe('@scope/lib')
    expect(reports[0]!.skills).toEqual([
      expect.objectContaining({ name: 'core', needsReview: true }),
    ])
  })

  it('reports stale skills of workspace packages when the root intent.skills lists only dependencies', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-stale-own-mono-'))
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      private: true,
      workspaces: ['packages/*'],
      intent: { skills: ['@tanstack/query'] },
    })
    writeJson(join(root, 'packages', 'lib', 'package.json'), {
      name: '@scope/lib',
      version: '3.0.0',
    })
    writeSkillMd(join(root, 'packages', 'lib', 'skills', 'core'), {
      name: 'core',
      description: 'Core skill',
      library_version: '1.0.0',
    })

    mockFetchVersion('3.0.0')

    process.chdir(root)

    const exitCode = await main(['stale', '--json'])
    const output = logSpy.mock.calls.at(-1)?.[0]
    const reports = JSON.parse(String(output)) as Array<{
      library: string
      skills: Array<{ name: string; needsReview: boolean }>
    }>

    expect(exitCode).toBe(0)
    expect(reports).toHaveLength(1)
    expect(reports[0]!.library).toBe('@scope/lib')
    expect(reports[0]!.skills).toEqual([
      expect.objectContaining({ name: 'core', needsReview: true }),
    ])
  })

  it('rejects stale --json combined with --github-review without writing review files', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-stale-flags-'))
    tempDirs.push(root)
    vi.stubEnv('GITHUB_OUTPUT', join(root, 'github-output'))
    vi.stubEnv('GITHUB_STEP_SUMMARY', join(root, 'github-summary'))
    process.chdir(root)

    const exitCode = await main(['stale', '--json', '--github-review'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      '--github-review cannot be combined with --json or --check.',
    )
    expect(existsSync(join(root, 'review-items.json'))).toBe(false)
  })

  it('rejects stale --package-label without --github-review', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-stale-label-'))
    tempDirs.push(root)
    process.chdir(root)

    const exitCode = await main(['stale', '--package-label', 'lib'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      '--package-label requires --github-review.',
    )
  })

  it('fails stale for a directory that does not exist instead of checking the enclosing package', async () => {
    const root = mkdtempSync(join(realTmpdir, 'intent-cli-stale-missing-'))
    tempDirs.push(root)

    writeJson(join(root, 'package.json'), {
      name: '@tanstack/router',
      version: '1.0.0',
    })
    writeSkillMd(join(root, 'skills', 'routing'), {
      name: 'routing',
      description: 'Routing skill',
      library_version: '1.0.0',
    })

    mockFetchVersion('1.0.0')

    process.chdir(root)

    const exitCode = await main(['stale', 'nope'])

    expect(exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(
      `Skills directory not found: ${join(root, 'nope')}`,
    )
  })
})

describe('package metadata', () => {
  it('uses a package-manager-neutral prepack script', () => {
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      scripts?: Record<string, string>
    }

    expect(packageJson.scripts?.prepack).toBe('npm run build')
  })
})

describe('isMainModule', () => {
  const modulePath = fileURLToPath(import.meta.url)
  const moduleUrl = pathToFileURL(modulePath).href
  const otherPath = join(dirname(modulePath), 'other.mjs')

  it('returns false when there is no argv script path', () => {
    expect(isMainModule(moduleUrl, undefined, () => modulePath)).toBe(false)
  })

  it('returns true when the resolved argv path matches the module', () => {
    const symlinkPath = join(dirname(modulePath), 'link')
    const realpath = (path: string) =>
      path === symlinkPath ? modulePath : path

    expect(isMainModule(moduleUrl, symlinkPath, realpath)).toBe(true)
  })

  it('returns false when the resolved argv path is a different module', () => {
    expect(isMainModule(moduleUrl, otherPath, (path) => path)).toBe(false)
  })

  it('returns false when resolving the argv path throws', () => {
    expect(
      isMainModule(moduleUrl, otherPath, () => {
        throw new Error('ENOENT')
      }),
    ).toBe(false)
  })
})
