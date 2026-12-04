import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  findPackagesWithSkills,
  findWorkspacePackages,
  findWorkspaceRoot,
  readWorkspacePatterns,
  resolveWorkspacePackages,
} from '../src/core/workspace-patterns.js'

const roots: Array<string> = []
const cwdStack: Array<string> = []

function createRoot(): string {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), 'workspace-patterns-test-')),
  )
  roots.push(root)
  return root
}

function writePackage(root: string, ...parts: Array<string>): void {
  const dir = join(root, ...parts)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: parts.join('/') }),
  )
}

function writeDenoPackage(root: string, ...parts: Array<string>): void {
  const dir = join(root, ...parts)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'deno.json'),
    JSON.stringify({ name: parts.join('/') }),
  )
}

function writeDir(root: string, ...parts: Array<string>): void {
  mkdirSync(join(root, ...parts), { recursive: true })
}

afterEach(() => {
  if (cwdStack.length > 0) {
    process.chdir(cwdStack.pop()!)
  }

  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function withCwd(dir: string): void {
  cwdStack.push(process.cwd())
  process.chdir(dir)
}

describe('readWorkspacePatterns', () => {
  it('normalizes, drops empty patterns, dedupes, and sorts them', () => {
    const root = createRoot()

    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        workspaces: [
          '',
          './apps/*/packages/*/',
          './packages/*/',
          'apps/*',
          'packages\\*',
          'apps/*',
        ],
      }),
    )

    expect(readWorkspacePatterns(root)).toEqual([
      'apps/*',
      'apps/*/packages/*',
      'packages/*',
    ])
  })

  it('reads workspace patterns from package.json object-form workspaces', () => {
    const root = createRoot()

    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        workspaces: {
          packages: ['./packages/*/', 'apps\\*'],
        },
      }),
    )

    expect(readWorkspacePatterns(root)).toEqual(['apps/*', 'packages/*'])
  })

  it('reads workspace patterns from pnpm-workspace.yaml', () => {
    const root = createRoot()

    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      ['packages:', '  - ./packages/*/', '  - apps\\*'].join('\n'),
    )

    expect(readWorkspacePatterns(root)).toEqual(['apps/*', 'packages/*'])
  })

  it('reads workspace patterns from deno.json', () => {
    const root = createRoot()

    writeFileSync(
      join(root, 'deno.json'),
      JSON.stringify({
        workspace: ['', './apps/*/', 'packages\\*', 'apps/*'],
      }),
    )

    expect(readWorkspacePatterns(root)).toEqual(['apps/*', 'packages/*'])
  })

  it('reads workspace patterns from deno.jsonc', () => {
    const root = createRoot()

    writeFileSync(
      join(root, 'deno.jsonc'),
      `{
        // Deno supports JSONC config files.
        "workspace": [
          "./packages/*/",
          "apps/*",
        ],
      }
      `,
    )

    expect(readWorkspacePatterns(root)).toEqual(['apps/*', 'packages/*'])
  })

  it('reads workspace patterns from Deno object-form workspace members', () => {
    const root = createRoot()

    writeFileSync(
      join(root, 'deno.json'),
      JSON.stringify({
        workspace: {
          members: ['./packages/*/', 'apps\\*'],
        },
      }),
    )

    expect(readWorkspacePatterns(root)).toEqual(['apps/*', 'packages/*'])
  })

  it('prefers package.json workspaces over Deno workspace config', () => {
    const root = createRoot()

    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ workspaces: ['packages/*'] }),
    )
    writeFileSync(
      join(root, 'deno.json'),
      JSON.stringify({ workspace: ['apps/*'] }),
    )

    expect(readWorkspacePatterns(root)).toEqual(['packages/*'])
  })

  it('falls back when a higher-priority config has no workspace field', () => {
    const root = createRoot()

    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'root' }))
    writeFileSync(
      join(root, 'deno.json'),
      JSON.stringify({ workspace: ['packages/*'] }),
    )

    expect(readWorkspacePatterns(root)).toEqual(['packages/*'])
  })

  it('warns and falls back when package.json workspaces contains non-string entries', () => {
    const root = createRoot()
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)

    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ workspaces: [123] }),
    )
    writeFileSync(
      join(root, 'deno.json'),
      JSON.stringify({ workspace: ['packages/*'] }),
    )

    expect(readWorkspacePatterns(root)).toEqual(['packages/*'])
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        `Warning: ignoring invalid workspace patterns in ${join(root, 'package.json')}`,
      ),
    )

    consoleErrorSpy.mockRestore()
  })

  it('throws for an invalid Deno config and names the file', () => {
    const root = createRoot()

    writeFileSync(join(root, 'deno.jsonc'), '{ invalid jsonc')

    expect(() => readWorkspacePatterns(root)).toThrow(
      `Failed to parse workspace configuration from ${join(root, 'deno.jsonc')}`,
    )
  })

  it('throws for an invalid pnpm-workspace.yaml and names the file', () => {
    const root = createRoot()

    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/*\n bad: [',
    )

    expect(() => readWorkspacePatterns(root)).toThrow(
      `Failed to parse workspace configuration from ${join(root, 'pnpm-workspace.yaml')}`,
    )
  })

  it('throws for a workspace file that cannot be read and names the file', () => {
    const root = createRoot()

    mkdirSync(join(root, 'pnpm-workspace.yaml'))

    expect(() => readWorkspacePatterns(root)).toThrow(
      `Failed to read workspace configuration from ${join(root, 'pnpm-workspace.yaml')}`,
    )
  })
})

describe('resolveWorkspacePackages', () => {
  it('dedupes and sorts resolved package roots for simple patterns', () => {
    const root = createRoot()

    writePackage(root, 'packages', 'b-lib')
    writePackage(root, 'packages', 'a-lib')

    expect(
      resolveWorkspacePackages(root, [
        './packages/*/',
        'packages\\*',
        'packages/*',
      ]),
    ).toEqual([
      join(root, 'packages', 'a-lib'),
      join(root, 'packages', 'b-lib'),
    ])
  })

  it('resolves nested workspace patterns segment by segment', () => {
    const root = createRoot()

    writePackage(root, 'apps', 'mobile', 'packages', 'native')
    writePackage(root, 'apps', 'web', 'packages', 'app')
    writePackage(root, 'apps', 'web', 'packages', 'ui')
    writeDir(root, 'apps', 'docs', 'packages', 'guides')

    expect(resolveWorkspacePackages(root, ['apps/*/packages/*'])).toEqual([
      join(root, 'apps', 'mobile', 'packages', 'native'),
      join(root, 'apps', 'web', 'packages', 'app'),
      join(root, 'apps', 'web', 'packages', 'ui'),
    ])
  })

  it('treats normalized nested patterns identically', () => {
    const root = createRoot()

    writePackage(root, 'apps', 'web', 'packages', 'app')

    expect(
      resolveWorkspacePackages(root, [
        './apps/*/packages/*/',
        'apps\\*\\packages\\*',
      ]),
    ).toEqual([join(root, 'apps', 'web', 'packages', 'app')])
  })

  it('supports recursive ** segments across multiple directory levels', () => {
    const root = createRoot()

    writePackage(root, 'apps', 'mobile', 'packages', 'native')
    writePackage(root, 'apps', 'web', 'features', 'packages', 'charts')
    writePackage(root, 'apps', 'web', 'packages', 'app')
    writeDir(root, 'apps', 'web', 'drafts', 'packages', 'notes')

    expect(resolveWorkspacePackages(root, ['apps/**/packages/*'])).toEqual([
      join(root, 'apps', 'mobile', 'packages', 'native'),
      join(root, 'apps', 'web', 'features', 'packages', 'charts'),
      join(root, 'apps', 'web', 'packages', 'app'),
    ])
  })

  it('ignores nonexistent literal segments and directories without package.json', () => {
    const root = createRoot()

    writePackage(root, 'apps', 'web', 'packages', 'app')
    writeDir(root, 'apps', 'web', 'packages', 'docs')

    expect(
      resolveWorkspacePackages(root, [
        '',
        'apps/admin/packages/*',
        'apps/web/packages/*',
      ]),
    ).toEqual([join(root, 'apps', 'web', 'packages', 'app')])
  })

  it('applies exclusion patterns from pnpm-workspace.yaml', () => {
    const root = createRoot()

    writePackage(root, 'packages', 'alpha')
    writePackage(root, 'packages', 'excluded')

    expect(
      resolveWorkspacePackages(root, ['packages/*', '!packages/excluded']),
    ).toEqual([join(root, 'packages', 'alpha')])
  })

  it('matches a prefix, a suffix, and a middle wildcard inside one segment', () => {
    const root = createRoot()

    writePackage(root, 'packages', 'lib-a')
    writePackage(root, 'packages', 'lib-b')
    writePackage(root, 'packages', 'a-pkg')
    writePackage(root, 'packages', 'x-core-y')
    writePackage(root, 'packages', 'other')

    expect(resolveWorkspacePackages(root, ['packages/lib-*'])).toEqual([
      join(root, 'packages', 'lib-a'),
      join(root, 'packages', 'lib-b'),
    ])
    expect(resolveWorkspacePackages(root, ['packages/*-pkg'])).toEqual([
      join(root, 'packages', 'a-pkg'),
    ])
    expect(resolveWorkspacePackages(root, ['packages/x-*-y'])).toEqual([
      join(root, 'packages', 'x-core-y'),
    ])
  })

  it('combines an in-segment wildcard with later segments and exclusions', () => {
    const root = createRoot()

    writePackage(root, 'apps', 'web-app', 'packages', 'ui')
    writePackage(root, 'apps', 'web-app', 'packages', 'old')
    writePackage(root, 'apps', 'docs', 'packages', 'ui')

    expect(
      resolveWorkspacePackages(root, [
        'apps/web-*/packages/*',
        '!apps/web-*/packages/old',
      ]),
    ).toEqual([join(root, 'apps', 'web-app', 'packages', 'ui')])
  })

  it('resolves Deno-only workspace members', () => {
    const root = createRoot()

    writeDenoPackage(root, 'packages', 'deno-lib')
    writePackage(root, 'packages', 'node-lib')
    writeDir(root, 'packages', 'not-a-package')

    expect(resolveWorkspacePackages(root, ['packages/*'])).toEqual([
      join(root, 'packages', 'deno-lib'),
      join(root, 'packages', 'node-lib'),
    ])
  })
})

describe('workspace helpers', () => {
  it('resolves pnpm workspace roots and returns only packages with skills', () => {
    const root = createRoot()

    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      ['packages:', '  - packages/*', "  - '!packages/excluded'"].join('\n'),
    )
    writePackage(root, 'packages', 'alpha')
    writePackage(root, 'packages', 'beta')
    writePackage(root, 'packages', 'excluded')
    writeDir(root, 'packages', 'alpha', 'skills', 'core', 'setup')
    writeDir(root, 'packages', 'excluded', 'skills', 'core', 'setup')
    writeFileSync(
      join(root, 'packages', 'alpha', 'skills', 'core', 'setup', 'SKILL.md'),
      '# alpha skill\n',
    )
    writeFileSync(
      join(root, 'packages', 'excluded', 'skills', 'core', 'setup', 'SKILL.md'),
      '# excluded skill\n',
    )

    const nestedDir = join(root, 'packages', 'alpha', 'src', 'nested')
    writeDir(root, 'packages', 'alpha', 'src', 'nested')
    withCwd(nestedDir)

    expect(findWorkspaceRoot(process.cwd())).toBe(root)
    expect(findPackagesWithSkills(root)).toEqual([
      join(root, 'packages', 'alpha'),
    ])
    expect(findWorkspacePackages(root)).toEqual([
      join(root, 'packages', 'alpha'),
      join(root, 'packages', 'beta'),
    ])
  })

  it('counts a package whose only skill directory is a symlink inside the package', () => {
    const root = createRoot()
    const alphaDir = join(root, 'packages', 'alpha')

    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/*\n',
    )
    writePackage(root, 'packages', 'alpha')
    writeDir(root, 'packages', 'alpha', 'shared', 'core')
    writeDir(root, 'packages', 'alpha', 'skills')
    writeFileSync(join(alphaDir, 'shared', 'core', 'SKILL.md'), '# alpha\n')
    symlinkSync(
      join(alphaDir, 'shared', 'core'),
      join(alphaDir, 'skills', 'core'),
      'junction',
    )
    symlinkSync(alphaDir, join(alphaDir, 'skills', 'package'), 'junction')

    expect(findPackagesWithSkills(root)).toEqual([alphaDir])
  })
})
