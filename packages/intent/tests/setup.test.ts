import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resolveIntentWorkflowRef,
  runEditPackageJson,
  runEditPackageJsonAll,
  runSetupGithubActions,
} from '../src/setup/index.js'
import type {
  EditPackageJsonResult,
  MonorepoResult,
} from '../src/setup/index.js'

const repoRoot = join(import.meta.dirname, '..', '..', '..')

let root: string
let metaDir: string

function writePkg(data: Record<string, unknown>, indent?: number): void {
  writeFileSync(join(root, 'package.json'), JSON.stringify(data, null, indent))
}

function readPkg(): Record<string, any> {
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'setup-test-'))
  metaDir = join(root, 'meta')

  mkdirSync(join(metaDir, 'templates', 'workflows'), { recursive: true })

  writeFileSync(
    join(metaDir, 'templates', 'workflows', 'check-skills.yml'),
    readFileSync(
      join(
        repoRoot,
        'packages/intent/meta/templates/workflows/check-skills.yml',
      ),
      'utf8',
    ),
  )
  // Keep the resolver off the network in these tests.
  process.env.INTENT_WORKFLOW_REF =
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v9.9.9'
})

afterEach(() => {
  delete process.env.INTENT_WORKFLOW_REF
  rmSync(root, { recursive: true, force: true })
})

describe('runEditPackageJson', () => {
  it('adds skills and !skills/_artifacts to files array', () => {
    writePkg({ name: 'test-pkg', files: ['dist', 'src'] }, 2)

    const result = runEditPackageJson(root)
    expect(result.added).toContain('files: "skills"')
    expect(result.added).toContain('files: "!skills/_artifacts"')

    const pkg = readPkg()
    expect(pkg.files).toContain('skills')
    expect(pkg.files).toContain('!skills/_artifacts')
    expect(pkg.files).toContain('dist')
    expect(pkg.files).toContain('src')
  })

  it('adds tanstack-intent keyword when keywords array is missing', () => {
    writePkg({ name: 'test-pkg', files: [] }, 2)

    const result = runEditPackageJson(root)
    expect(result.added).toContain('keywords: "tanstack-intent"')

    const pkg = readPkg()
    expect(pkg.keywords).toEqual(['tanstack-intent'])
  })

  it('adds tanstack-intent keyword to existing keywords array', () => {
    writePkg({ name: 'test-pkg', files: [], keywords: ['react', 'router'] }, 2)

    const result = runEditPackageJson(root)
    expect(result.added).toContain('keywords: "tanstack-intent"')

    const pkg = readPkg()
    expect(pkg.keywords).toContain('tanstack-intent')
    expect(pkg.keywords).toContain('react')
    expect(pkg.keywords).toContain('router')
  })

  it('reports already present when tanstack-intent keyword exists', () => {
    writePkg({ name: 'test-pkg', files: [], keywords: ['tanstack-intent'] }, 2)

    const result = runEditPackageJson(root)
    expect(result.alreadyPresent).toContain('keywords: "tanstack-intent"')
    expect(result.added).not.toEqual(
      expect.arrayContaining([expect.stringContaining('keywords')]),
    )
  })

  it('does not duplicate entries on a second run', () => {
    writePkg({ name: 'test-pkg', files: ['dist'] }, 2)

    runEditPackageJson(root)
    const result = runEditPackageJson(root)

    expect(result.added).toHaveLength(0)
    expect(result.alreadyPresent.length).toBeGreaterThan(0)

    const pkg = readPkg()
    const skillsCount = pkg.files.filter((f: string) => f === 'skills').length
    expect(skillsCount).toBe(1)
  })

  it('preserves existing package.json content', () => {
    writePkg(
      {
        name: 'test-pkg',
        version: '1.0.0',
        description: 'A test package',
        files: ['dist'],
      },
      2,
    )

    runEditPackageJson(root)

    const pkg = readPkg()
    expect(pkg.name).toBe('test-pkg')
    expect(pkg.version).toBe('1.0.0')
    expect(pkg.description).toBe('A test package')
    expect(pkg.files).toContain('dist')
  })

  it('preserves existing bin entries untouched', () => {
    writePkg(
      { name: 'test-pkg', files: [], bin: { 'my-cli': './bin/cli.js' } },
      2,
    )

    runEditPackageJson(root)

    const pkg = readPkg() as Record<string, unknown>
    const bin = pkg.bin as Record<string, string>
    expect(bin['my-cli']).toBe('./bin/cli.js')
    expect(bin.intent).toBeUndefined()
  })

  it('leaves an absent files allowlist absent', () => {
    writePkg({ name: 'test-pkg', main: 'dist/index.js' }, 2)

    const result = runEditPackageJson(root)

    expect(readPkg().files).toBeUndefined()
    expect(result.added).toEqual(['keywords: "tanstack-intent"'])
  })

  it('returns empty result when no package.json exists', () => {
    const result = runEditPackageJson(root)
    expect(result.added).toHaveLength(0)
    expect(result.alreadyPresent).toHaveLength(0)
  })

  it('skips !skills/_artifacts in monorepo packages', () => {
    const monoRoot = mkdtempSync(join(tmpdir(), 'mono-root-'))
    const pkgDir = join(monoRoot, 'packages', 'my-lib')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(
      join(monoRoot, 'package.json'),
      JSON.stringify({ workspaces: ['packages/*'] }),
    )
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name: '@scope/my-lib', files: ['dist'] }, null, 2),
    )

    const result = runEditPackageJson(pkgDir)
    expect(result.added).toContain('files: "skills"')
    expect(result.added).not.toEqual(
      expect.arrayContaining([expect.stringContaining('!skills/_artifacts')]),
    )

    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
    expect(pkg.files).not.toContain('!skills/_artifacts')

    rmSync(monoRoot, { recursive: true, force: true })
  })

  it('skips !skills/_artifacts in pnpm workspace packages', () => {
    const monoRoot = createMonorepo()
    const pkgDir = join(monoRoot, 'packages', 'lib-a')

    const result = runEditPackageJson(pkgDir)

    expect(result.added).toContain('files: "skills"')
    expect(result.added).not.toEqual(
      expect.arrayContaining([expect.stringContaining('!skills/_artifacts')]),
    )

    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
    expect(pkg.files).toContain('skills')
    expect(pkg.files).not.toContain('!skills/_artifacts')

    rmSync(monoRoot, { recursive: true, force: true })
  })

  it('updates the owning package when given a workspace skills dir path', () => {
    const monoRoot = createMonorepo()
    const pkgDir = join(monoRoot, 'packages', 'lib-a')
    const skillsDir = join(pkgDir, 'skills')

    const result = runEditPackageJson(skillsDir)

    expect(result.added).toContain('files: "skills"')

    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
    expect(pkg.files).toContain('skills')
    expect(pkg.files).not.toContain('!skills/_artifacts')

    rmSync(monoRoot, { recursive: true, force: true })
  })

  it('preserves 4-space indentation', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'test-pkg', files: ['dist'] }, null, 4),
    )

    runEditPackageJson(root)

    const raw = readFileSync(join(root, 'package.json'), 'utf8')
    expect(raw).toContain('    "name"')
    expect(raw).not.toMatch(/^ {2}"name"/m)
  })

  it('preserves tab indentation', () => {
    writeFileSync(
      join(root, 'package.json'),
      '{\n\t"name": "test-pkg",\n\t"files": [\n\t\t"dist"\n\t]\n}\n',
    )

    runEditPackageJson(root)

    expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(
      '{\n\t"name": "test-pkg",\n\t"files": [\n\t\t"dist",\n\t\t"skills",\n\t\t"!skills/_artifacts"\n\t],\n\t"keywords": [\n\t\t"tanstack-intent"\n\t]\n}\n',
    )
  })

  it('preserves CRLF line endings and their indentation', () => {
    writeFileSync(
      join(root, 'package.json'),
      '{\r\n  "name": "test-pkg",\r\n  "keywords": [\r\n    "react"\r\n  ]\r\n}\r\n',
    )

    runEditPackageJson(root)

    expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(
      '{\r\n  "name": "test-pkg",\r\n  "keywords": [\r\n    "react",\r\n    "tanstack-intent"\r\n  ]\r\n}\r\n',
    )
  })

  it('does not rewrite package.json when nothing is added', () => {
    const raw =
      '{"name":"test-pkg",\n  "keywords": ["tanstack-intent"], "files": ["skills", "!skills/_artifacts"]}'
    writeFileSync(join(root, 'package.json'), raw)

    const result = runEditPackageJson(root)

    expect(result.added).toEqual([])
    expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(raw)
  })

  it.each(['keywords', 'files'])(
    'fails without writing when %s is not an array',
    (field) => {
      const raw = `{\n  "name": "test-pkg",\n  "${field}": "react, router"\n}\n`
      writeFileSync(join(root, 'package.json'), raw)

      expect(() => runEditPackageJson(root)).toThrow(
        `Cannot update ${join(root, 'package.json')}: "${field}" must be an array.`,
      )
      expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(raw)
    },
  )
})

describe('runSetupGithubActions', () => {
  it.each([
    "client'",
    'client\npermissions: write-all',
    '${{ secrets.TOKEN }}',
  ])('rejects a workflow label containing syntax: %s', (name) => {
    writePkg({ name })
    expect(() => runSetupGithubActions(root, metaDir)).toThrow(
      'unsafe package label',
    )
    expect(existsSync(join(root, '.github'))).toBe(false)
  })

  it('fails with one message that names an unparsable workspace package.json', () => {
    const monoRoot = createMonorepo({
      packages: [{ name: 'router', hasSkills: true }],
    })
    const packageJsonPath = join(monoRoot, 'packages', 'router', 'package.json')
    writeFileSync(packageJsonPath, '{ "name": ')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      expect(() => runSetupGithubActions(monoRoot, metaDir)).toThrow(
        `Cannot read ${packageJsonPath}: `,
      )
      expect(error).not.toHaveBeenCalled()
      expect(existsSync(join(monoRoot, '.github'))).toBe(false)
    } finally {
      error.mockRestore()
      rmSync(monoRoot, { recursive: true, force: true })
    }
  })

  it('fails with a message that names a workspace package.json that holds null', () => {
    const monoRoot = createMonorepo({
      packages: [{ name: 'router', hasSkills: true }],
    })
    const packageJsonPath = join(monoRoot, 'packages', 'router', 'package.json')
    writeFileSync(packageJsonPath, 'null')

    try {
      expect(() => runSetupGithubActions(monoRoot, metaDir)).toThrow(
        `Cannot read ${packageJsonPath}: package.json must contain an object.`,
      )
      expect(existsSync(join(monoRoot, '.github'))).toBe(false)
    } finally {
      rmSync(monoRoot, { recursive: true, force: true })
    }
  })

  it('copies workflow templates with variable substitution', () => {
    writePkg({
      name: '@tanstack/query',
      intent: { repo: 'TanStack/query', docs: 'docs/' },
    })

    const result = runSetupGithubActions(root, metaDir)
    expect(result.workflows).toHaveLength(1)
    expect(result.skipped).toHaveLength(0)

    expect(
      existsSync(join(root, '.github', 'workflows', 'notify-intent.yml')),
    ).toBe(false)

    const checkContent = readFileSync(
      join(root, '.github', 'workflows', 'check-skills.yml'),
      'utf8',
    )
    expect(checkContent).toContain("package-label: '@tanstack/query'")
    expect(checkContent).toContain('# intent-workflow-version: 6')
    expect(checkContent).toContain('repair: true')
    for (const name of [
      'check-skills',
      'review-skills',
      'publish-skill-review',
    ])
      expect(checkContent).toContain(
        `uses: TanStack/intent/.github/workflows/${name}.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v9.9.9`,
      )
  })

  it('ships one caller workflow whose reusable workflow validates skills through the CLI', () => {
    const checkContent = readFileSync(
      join(
        repoRoot,
        'packages',
        'intent',
        'meta',
        'templates',
        'workflows',
        'check-skills.yml',
      ),
      'utf8',
    )
    const validate = readFileSync(
      join(repoRoot, '.github', 'workflows', 'check-skills.yml'),
      'utf8',
    )
    const review = readFileSync(
      join(repoRoot, '.github', 'workflows', 'review-skills.yml'),
      'utf8',
    )

    expect(checkContent).toContain('pull_request:')
    // Each caller job pins the release commit and grants only what its
    // workflow needs; the privileged publisher is separately gated.
    expect(checkContent).toContain(
      'uses: TanStack/intent/.github/workflows/check-skills.yml@{{INTENT_WORKFLOW_REF}}',
    )
    expect(checkContent).toContain(
      'uses: TanStack/intent/.github/workflows/review-skills.yml@{{INTENT_WORKFLOW_REF}}',
    )
    expect(checkContent).toMatch(
      /validate:\n\s+if: [^\n]+\n\s+permissions:\n\s+contents: read\n/,
    )
    expect(checkContent).not.toMatch(/^permissions:\n\s+contents: write/m)
    expect(checkContent).toContain("package-label: '{{PACKAGE_LABEL}}'")
    expect(checkContent).not.toContain('npm install')
    for (const workflow of [validate, review]) {
      expect(workflow).toContain('workflow_call:')
      expect(workflow).toContain('persist-credentials: false')
      expect(workflow).not.toContain('persist-credentials: true')
      // Intent runs from the repository's lockfile, never from `latest`.
      expect(workflow).not.toContain('@tanstack/intent@latest')
      expect(workflow).toContain('node_modules/.bin/intent')
      expect(workflow).not.toContain('-type d -name skills -print')
      expect(workflow).not.toContain('packages/*/skills')
      expect(workflow).not.toContain('JSON.parse')
      expect(workflow).not.toContain('node <<')
    }
    expect(validate).toContain('intent validate --github-summary')
    expect(validate).toContain('intent maintainer check --base')
    expect(validate).toMatch(/permissions:\n\s+contents: read\n/)
    expect(validate).not.toContain('secrets.GITHUB_TOKEN')
    expect(review).toContain('intent stale --github-review')
  })

  it('uses only matching packaged workflow metadata and refuses a mutable fallback', () => {
    writePkg({ name: '@tanstack/intent', version: '1.2.3' })
    expect(() => resolveIntentWorkflowRef(root)).toThrow(
      'No immutable workflow reference',
    )
    mkdirSync(join(root, 'dist'))
    const metadata = (value: unknown) =>
      writeFileSync(join(root, 'dist/workflow-ref.json'), JSON.stringify(value))
    metadata({ version: '1.2.3', commit: 'b'.repeat(40) })
    expect(resolveIntentWorkflowRef(root)).toBe(`${'b'.repeat(40)} # v1.2.3`)
    for (const value of [
      null,
      { version: 'other', commit: 'b'.repeat(40) },
      { version: '1.2.3', commit: 'main' },
      { version: '1.2.3', commit: null },
    ]) {
      metadata(value)
      expect(() => resolveIntentWorkflowRef(root)).toThrow(
        'No immutable workflow reference',
      )
    }
  })

  it.each([
    'main',
    'v1.2.3',
    'abc123',
    `${'a'.repeat(40)}\npermissions: write-all`,
  ])(
    'rejects unsafe workflow override %s without copying a workflow',
    (ref) => {
      process.env.INTENT_WORKFLOW_REF = ref
      expect(() => runSetupGithubActions(root, metaDir)).toThrow(
        'full 40-character commit SHA',
      )
      expect(existsSync(join(root, '.github'))).toBe(false)
    },
  )

  it('copies templates with defaults when no package.json', () => {
    const result = runSetupGithubActions(root, metaDir)
    expect(result.workflows).toHaveLength(1)

    expect(
      existsSync(join(root, '.github', 'workflows', 'notify-intent.yml')),
    ).toBe(false)
    expect(
      existsSync(join(root, '.github', 'workflows', 'check-skills.yml')),
    ).toBe(true)
    expect(
      existsSync(join(root, '.github', 'workflows', 'validate-skills.yml')),
    ).toBe(false)
  })

  it('skips existing workflow files', () => {
    runSetupGithubActions(root, metaDir)
    const result = runSetupGithubActions(root, metaDir)
    expect(result.workflows).toHaveLength(0)
    expect(result.skipped).toHaveLength(1)
  })

  it('does not resolve a release reference when every workflow already exists', () => {
    runSetupGithubActions(root, metaDir)
    mkdirSync(join(root, 'bin'))
    const calls = join(root, 'git-calls')
    writeFileSync(
      join(root, 'bin/git'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nexit 1\n`,
      { mode: 0o755 },
    )
    vi.stubEnv('PATH', `${join(root, 'bin')}:${process.env.PATH}`)
    vi.stubEnv('INTENT_WORKFLOW_REF', '')
    try {
      expect(runSetupGithubActions(root, metaDir).workflows).toEqual([])
      expect(
        existsSync(calls) ? readFileSync(calls, 'utf8') : '',
      ).not.toContain('ls-remote')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('returns no workflows when the templates directory is missing', () => {
    const emptyMeta = join(root, 'empty-meta')
    mkdirSync(emptyMeta)
    const result = runSetupGithubActions(root, emptyMeta)
    expect(result.workflows).toHaveLength(0)
  })

  it('writes workflows to the workspace root with monorepo-aware substitutions', () => {
    const monoRoot = createMonorepo({
      packages: [
        { name: 'router', hasSkills: true },
        { name: 'start', hasSkills: true },
      ],
    })

    writeFileSync(
      join(monoRoot, 'package.json'),
      JSON.stringify(
        { name: 'root', private: true, workspaces: ['packages/*'] },
        null,
        2,
      ),
    )
    writeFileSync(
      join(monoRoot, 'packages', 'router', 'package.json'),
      JSON.stringify(
        {
          name: '@tanstack/react-router',
          intent: { repo: 'TanStack/router', docs: 'docs/' },
        },
        null,
        2,
      ),
    )

    const result = runSetupGithubActions(
      join(monoRoot, 'packages', 'router'),
      metaDir,
    )

    expect(result.workflows).toEqual(
      expect.arrayContaining([
        join(monoRoot, '.github', 'workflows', 'check-skills.yml'),
      ]),
    )
    expect(result.workflows).toHaveLength(1)
    expect(
      existsSync(join(monoRoot, 'packages', 'router', '.github', 'workflows')),
    ).toBe(false)

    expect(
      existsSync(join(monoRoot, '.github', 'workflows', 'notify-intent.yml')),
    ).toBe(false)

    const checkContent = readFileSync(
      join(monoRoot, '.github', 'workflows', 'check-skills.yml'),
      'utf8',
    )
    expect(checkContent).toContain("package-label: '@tanstack/router'")
    expect(checkContent).toContain(
      'review-skills.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v9.9.9',
    )

    rmSync(monoRoot, { recursive: true, force: true })
  })

  it('writes workflows to the Deno workspace root from a workspace package', () => {
    const monoRoot = createMonorepo({
      usePackageJsonWorkspaces: true,
      packages: [
        { name: 'router', hasSkills: true },
        { name: 'start', hasSkills: true },
      ],
    })

    writeFileSync(
      join(monoRoot, 'package.json'),
      JSON.stringify({ name: 'root', private: true }, null, 2),
    )
    writeFileSync(
      join(monoRoot, 'deno.jsonc'),
      `{
        // Deno workspace config should be used for monorepo resolution.
        "workspace": [
          "packages/*",
        ],
      }
      `,
    )
    writeFileSync(
      join(monoRoot, 'packages', 'router', 'package.json'),
      JSON.stringify(
        {
          name: '@tanstack/react-router',
          intent: { repo: 'TanStack/router', docs: 'docs/' },
        },
        null,
        2,
      ),
    )

    const result = runSetupGithubActions(
      join(monoRoot, 'packages', 'router'),
      metaDir,
    )

    expect(result.workflows).toEqual(
      expect.arrayContaining([
        join(monoRoot, '.github', 'workflows', 'check-skills.yml'),
      ]),
    )
    expect(result.workflows).toHaveLength(1)
    expect(
      existsSync(join(monoRoot, 'packages', 'router', '.github', 'workflows')),
    ).toBe(false)

    expect(
      existsSync(join(monoRoot, '.github', 'workflows', 'notify-intent.yml')),
    ).toBe(false)

    rmSync(monoRoot, { recursive: true, force: true })
  })
})

function createMonorepo(opts?: {
  usePackageJsonWorkspaces?: boolean
  packages?: Array<{ name: string; hasSkills?: boolean }>
}): string {
  const monoRoot = mkdtempSync(join(tmpdir(), 'mono-test-'))
  const packages = opts?.packages ?? [
    { name: 'lib-a', hasSkills: true },
    { name: 'lib-b', hasSkills: false },
  ]

  if (opts?.usePackageJsonWorkspaces) {
    writeFileSync(
      join(monoRoot, 'package.json'),
      JSON.stringify({ private: true, workspaces: ['packages/*'] }, null, 2),
    )
  } else {
    writeFileSync(
      join(monoRoot, 'package.json'),
      JSON.stringify({ private: true }, null, 2),
    )
    writeFileSync(
      join(monoRoot, 'pnpm-workspace.yaml'),
      'packages:\n  - "packages/*"\n',
    )
  }

  for (const pkg of packages) {
    const pkgDir = join(monoRoot, 'packages', pkg.name)
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name: `@scope/${pkg.name}`, files: ['dist'] }, null, 2),
    )
    if (pkg.hasSkills) {
      const skillDir = join(pkgDir, 'skills', 'core', 'setup')
      mkdirSync(skillDir, { recursive: true })
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        '---\nname: core/setup\ndescription: test\n---\n# Setup\n',
      )
    }
  }

  return monoRoot
}

describe('runEditPackageJsonAll', () => {
  it('updates only packages with skills in pnpm monorepo', () => {
    const monoRoot = createMonorepo()

    const results = runEditPackageJsonAll(monoRoot) as Array<MonorepoResult>

    expect(Array.isArray(results)).toBe(true)
    expect(results).toHaveLength(1)
    expect(results[0]!.package).toBe(join('packages', 'lib-a'))
    expect(results[0]!.result.added).toContain('files: "skills"')

    const libBPkg = JSON.parse(
      readFileSync(join(monoRoot, 'packages', 'lib-b', 'package.json'), 'utf8'),
    )
    expect(libBPkg.files).toEqual(['dist'])

    rmSync(monoRoot, { recursive: true, force: true })
  })

  it('updates only packages with skills using package.json workspaces', () => {
    const monoRoot = createMonorepo({ usePackageJsonWorkspaces: true })

    const results = runEditPackageJsonAll(monoRoot) as Array<MonorepoResult>

    expect(Array.isArray(results)).toBe(true)
    expect(results).toHaveLength(1)
    expect(results[0]!.package).toBe(join('packages', 'lib-a'))

    rmSync(monoRoot, { recursive: true, force: true })
  })

  it('falls back to single-package when no workspace config exists', () => {
    writePkg({ name: 'test-pkg', files: ['dist'] }, 2)

    const result = runEditPackageJsonAll(root) as EditPackageJsonResult

    expect(Array.isArray(result)).toBe(false)
    expect(result.added).toContain('files: "skills"')
  })

  it('returns empty array when monorepo has no packages with skills', () => {
    const monoRoot = createMonorepo({
      packages: [
        { name: 'lib-a', hasSkills: false },
        { name: 'lib-b', hasSkills: false },
      ],
    })

    const results = runEditPackageJsonAll(monoRoot)

    expect(Array.isArray(results)).toBe(true)
    expect(results).toHaveLength(0)

    const rootPkg = JSON.parse(
      readFileSync(join(monoRoot, 'package.json'), 'utf8'),
    )
    expect(rootPkg.files).toBeUndefined()

    rmSync(monoRoot, { recursive: true, force: true })
  })
})
