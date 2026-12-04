import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parse, stringify } from 'yaml'
import { main } from '../src/cli.js'
import { withMaintainerLock } from '../src/maintainer/files.js'
import { createReview } from '../src/review/review.js'
import { repositoryWritePath } from '../src/shared/write-path.js'
import type * as NodeFs from 'node:fs'

// Lets a test release the maintainer lock at the moment the next command
// reads its owner, the window between a failed exclusive open and that read.
const lockRelease = vi.hoisted(() => ({ onRead: false }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>()
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const path = String(args[0])
      if (lockRelease.onRead && path.endsWith('maintainer.lock')) {
        lockRelease.onRead = false
        actual.rmSync(path)
      }
      return actual.readFileSync(...args)
    },
  }
})

// These tests run maintainer commands against real Git repositories.
vi.setConfig({ testTimeout: 30_000 })

let root: string
let previousCwd: string

function write(path: string, content: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

function read(path: string) {
  return readFileSync(join(root, path), 'utf8')
}

beforeEach(() => {
  previousCwd = process.cwd()
  root = mkdtempSync(join(tmpdir(), 'intent-maintainer-'))
  process.chdir(root)
  // Setup copies a workflow that pins Intent's release commit; keep the
  // resolver off the network here.
  process.env.INTENT_WORKFLOW_REF =
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v9.9.9'
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  execFileSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q'], {
    cwd: root,
  })
  write('package.json', '{"name":"library","version":"1.0.0"}\n')
  execFileSync('git', ['-c', 'core.fsmonitor=false', 'add', '.'], { cwd: root })
  execFileSync(
    'git',
    [
      '-c',
      'core.fsmonitor=false',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-qm',
      'Initial',
    ],
    { cwd: root },
  )
})

it('keeps the selected planning directory in the generated CI caller', async () => {
  expect(
    await main([
      'maintainer',
      'setup',
      '--artifacts',
      'planning records',
      '--distribution',
      'none',
    ]),
  ).toBe(0)
  expect(
    parse(read('.github/workflows/check-skills.yml')).jobs.validate.with
      .artifacts,
  ).toBe('planning records')
})

it('writes the maintainer guidance with the Yarn 2 and later command', async () => {
  write(
    'package.json',
    '{"name":"library","version":"1.0.0","packageManager":"yarn@4.18.1"}\n',
  )
  expect(await main(['maintainer', 'setup', '--distribution', 'none'])).toBe(0)
  const guidance = read('AGENTS.md')
  expect(guidance).toContain(
    '`yarn exec intent maintainer meta generate-skill`',
  )
  expect(guidance).toContain('`yarn exec intent maintainer review --json`')
  expect(guidance).not.toContain('--silent')
})

it('rejects Actions expressions in the planning directory before setup writes', async () => {
  expect(
    await main([
      'maintainer',
      'setup',
      '--artifacts',
      '${{ secrets.TOKEN }}',
      '--distribution',
      'none',
    ]),
  ).toBe(1)
  expect(existsSync(join(root, '${{ secrets.TOKEN }}'))).toBe(false)
  expect(existsSync(join(root, '.github'))).toBe(false)
})

it('checks the authored workflow, rejects stale outcomes, and reopens after source edits', async () => {
  write('src/query.ts', 'export const query = () => 1\n')
  expect(await main(['maintainer', 'setup', '--distribution', 'none'])).toBe(0)
  expect(
    await main([
      'maintainer',
      'add',
      'query',
      '--domain',
      'queries',
      '--description',
      'Use when querying with Library.',
      '--source',
      'src/query.ts',
    ]),
  ).toBe(0)
  write(
    'skills/query/SKILL.md',
    '---\nname: query\ndescription: Use when querying with Library.\nsources: [src/query.ts]\n---\nCall query() to obtain the current value.\n',
  )
  write(
    'skills/_artifacts/domain_map.yaml',
    'domains: [{slug: queries, name: Queries}]\nskills:\n  - slug: query\n    domain: queries\n    tasks: [Read the current value]\n',
  )
  write(
    'skills/_artifacts/skill_spec.md',
    '# Skill spec\n\n## Coverage and batch history\n\nThe query task covers src/query.ts; future mutation guidance remains unassessed. Checked query() returns 1.\n',
  )
  expect(await main(['maintainer', 'sync'])).toBe(0)
  const report = createReview(root)
  for (const item of report.items) {
    item.outcome = 'updated'
    item.reason =
      'Checked the query example against the implementation and reconciled all three planning records.'
    item.evidence = [
      'src/query.ts returns 1; the fixture checks the corresponding consumer instruction.',
    ]
  }
  write('.intent/review.json', JSON.stringify(report))
  expect(
    await main(['maintainer', 'review', '--record', '.intent/review.json']),
  ).toBe(0)
  expect(await main(['maintainer', 'check'])).toBe(0)
  write('src/query.ts', 'export const query = () => 2\n')
  expect(await main(['maintainer', 'check'])).toBe(1)
  expect(
    await main(['maintainer', 'review', '--record', '.intent/review.json']),
  ).toBe(1)
  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'status', '--json'])).toBe(0)
  const status = JSON.parse(String(vi.mocked(console.log).mock.calls[0]![0]))
  expect(
    status.review.items.map((item: { kind: string }) => item.kind),
  ).toEqual(expect.arrayContaining(['skill', 'planning']))
}, 30_000)

it('uses a custom shared record from a nested package and rejects malformed companions before writing', async () => {
  write('pnpm-workspace.yaml', 'packages: [packages/*]\n')
  write('packages/client/package.json', '{"name":"client"}\n')
  write('planning/domain_map.yaml', '# Keep these decisions\nskills: []\n')
  process.chdir(join(root, 'packages/client'))
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(read('planning/domain_map.yaml')).toBe(
    '# Keep these decisions\nskills: []\n',
  )
  expect(
    parse(read('planning/skill_tree.yaml')).generated_from.domain_map,
  ).toBe('planning/domain_map.yaml')
  write('planning/skill_tree.yaml', 'skills: [\n')
  const before = read('planning/domain_map.yaml')
  expect(
    await main(['maintainer', 'add', 'query', '--domain', 'queries']),
  ).toBe(1)
  expect(read('planning/domain_map.yaml')).toBe(before)
})

it('does not narrow npm default contents or write for invalid command options', async () => {
  expect(await main(['maintainer', 'setup', '--record', 'report.json'])).toBe(1)
  expect(await main(['maintainer', 'setup'])).toBe(0)
  write(
    'skills/existing/SKILL.md',
    '---\nname: existing\ndescription: Existing guidance\nsources: [package.json]\n---\nRead the package name.\n',
  )
  expect(
    await main(['maintainer', 'add', 'existing', '--domain', 'setup']),
  ).toBe(0)
  expect(await main(['maintainer', 'sync'])).toBe(0)
  expect(JSON.parse(read('package.json')).files).toBeUndefined()
  write('.intent/maintainer.lock', 'Other process\n')
  expect(await main(['maintainer', 'sync'])).toBe(1)
  expect(read('.intent/maintainer.lock')).toBe('Other process\n')
})

it('rejects paths outside the repository and symlinked directories before changing the records', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  const tree = read('skills/_artifacts/skill_tree.yaml')
  const outside = mkdtempSync(join(tmpdir(), 'intent-maintainer-outside-'))
  try {
    symlinkSync(outside, join(root, 'linked'))
    for (const path of [
      '../query/SKILL.md',
      'linked/query/SKILL.md',
      '.git/query/SKILL.md',
    ]) {
      expect(
        await main([
          'maintainer',
          'add',
          'query',
          '--domain',
          'queries',
          '--path',
          path,
          '--description',
          'Query',
          '--source',
          'package.json',
        ]),
      ).toBe(1)
      expect(read('skills/_artifacts/skill_tree.yaml')).toBe(tree)
    }
    expect(existsSync(join(outside, 'query'))).toBe(false)
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
})

it.each(['instructions', 'workflow directory', 'dangling workflow'])(
  'rejects an escaping %s link before setup writes records',
  async (target) => {
    const outside = mkdtempSync(join(tmpdir(), 'intent-setup-outside-'))
    try {
      writeFileSync(join(outside, 'instructions.md'), '# Preserve me\n')
      if (target === 'instructions')
        symlinkSync(join(outside, 'instructions.md'), join(root, 'AGENTS.md'))
      else if (target === 'workflow directory')
        symlinkSync(outside, join(root, '.github'))
      else {
        mkdirSync(join(root, '.github/workflows'), { recursive: true })
        symlinkSync(
          join(outside, 'workflow.yml'),
          join(root, '.github/workflows/check-skills.yml'),
        )
      }
      expect(await main(['maintainer', 'setup'])).toBe(1)
      expect(readFileSync(join(outside, 'instructions.md'), 'utf8')).toBe(
        '# Preserve me\n',
      )
      expect(existsSync(join(outside, 'workflow.yml'))).toBe(false)
      expect(existsSync(join(outside, 'workflows'))).toBe(false)
      expect(existsSync(join(root, 'skills/_artifacts'))).toBe(false)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  },
)

it('rejects invalid distribution inputs before creating any planning records', async () => {
  for (const args of [
    ['--distribution', 'invalid'],
    ['--distribution', 'none', '--skill', 'query'],
    [
      '--distribution',
      'repo',
      '--skill',
      'missing',
      '--repository',
      'owner/library',
    ],
  ]) {
    expect(await main(['maintainer', 'setup', ...args])).toBe(1)
    expect(existsSync(join(root, 'skills/_artifacts'))).toBe(false)
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false)
    expect(existsSync(join(root, '.github'))).toBe(false)
  }
})

it('preserves a safe AGENTS alias while updating its repository destination', async () => {
  write('CLAUDE.md', '# Existing instructions\n')
  symlinkSync('CLAUDE.md', join(root, 'AGENTS.md'))
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(lstatSync(join(root, 'AGENTS.md')).isSymbolicLink()).toBe(true)
  expect(read('CLAUDE.md')).toContain('# Existing instructions\n')
  expect(read('CLAUDE.md')).toContain('<!-- intent-maintainer:start -->')
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(
    read('CLAUDE.md').match(/<!-- intent-maintainer:start -->/g),
  ).toHaveLength(1)
})

it('reviews and checks a repository whose tracked AGENTS alias was set up', async () => {
  write('CLAUDE.md', '# Existing instructions\n')
  symlinkSync('CLAUDE.md', join(root, 'AGENTS.md'))
  expect(await main(['maintainer', 'setup'])).toBe(0)
  execFileSync('git', ['-c', 'core.fsmonitor=false', 'add', '.'], { cwd: root })

  expect(await main(['maintainer', 'status', '--json'])).toBe(0)
  expect(await main(['maintainer', 'check'])).toBe(1)
  expect(console.error).not.toHaveBeenCalledWith(
    expect.stringContaining('Cannot review symbolic link'),
  )
  expect(createReview(root).items.map((item) => item.id)).toContain(
    'planning:skills/_artifacts',
  )
})

it.each([
  '.git/config',
  // A case-insensitive disk opens this as `.git/config`.
  '.GIT/config',
  'node_modules/instructions.md',
  'missing.md',
])(
  'rejects an instruction alias to %s before any setup writes',
  async (target) => {
    if (target.startsWith('node_modules'))
      write(target, '# Dependency instructions\n')
    const before = existsSync(join(root, target)) ? read(target) : undefined
    symlinkSync(target, join(root, 'AGENTS.md'))
    expect(await main(['maintainer', 'setup'])).toBe(1)
    expect(existsSync(join(root, 'skills/_artifacts'))).toBe(false)
    expect(existsSync(join(root, '.github'))).toBe(false)
    if (before !== undefined) expect(read(target)).toBe(before)
    else expect(existsSync(join(root, target))).toBe(false)
  },
)

it.each([
  '.GIT/config',
  'Node_Modules/instructions.md',
  'a/.Git/hooks/pre-commit',
])('rejects the write path %s by its case-folded components', (path) => {
  expect(() => repositoryWritePath(root, join(root, path))).toThrow(
    'Unsafe repository write path',
  )
})

it('can select an existing skill for distribution during first setup', async () => {
  write(
    'skills/query/SKILL.md',
    '---\nname: query\ndescription: Use when querying.\nsources: [package.json]\n---\nRead the package.\n',
  )
  expect(
    await main([
      'maintainer',
      'setup',
      '--distribution',
      'repo',
      '--skill',
      'query',
      '--repository',
      'owner/library',
    ]),
  ).toBe(0)
  expect(
    parse(read('skills/_artifacts/skill_tree.yaml')).distribution,
  ).toMatchObject({
    mode: 'repo',
    repository: 'owner/library',
    skills: ['query'],
  })
})

it('rejects cyclic prerequisites without applying an otherwise valid package update', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  for (const [name, dependency] of [
    ['query', 'cache'],
    ['cache', 'query'],
  ]) {
    expect(
      await main([
        'maintainer',
        'add',
        name!,
        '--domain',
        'queries',
        '--description',
        'Query',
        '--source',
        'package.json',
        '--requires',
        dependency!,
      ]),
    ).toBe(0)
  }
  const manifest = read('package.json')
  const tree = read('skills/_artifacts/skill_tree.yaml')
  expect(await main(['maintainer', 'sync'])).toBe(1)
  expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain(
    'Cyclic skill prerequisite',
  )
  expect(read('package.json')).toBe(manifest)
  expect(read('skills/_artifacts/skill_tree.yaml')).toBe(tree)
})

it('copies the CI workflow once and passes check without a recorded distribution choice', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  const workflow = '.github/workflows/check-skills.yml'
  // The caller pins both reusable workflows to the resolved release commit.
  for (const name of ['check-skills', 'review-skills'])
    expect(read(workflow)).toContain(
      `uses: TanStack/intent/.github/workflows/${name}.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v9.9.9`,
    )
  expect(read(workflow)).toContain("package-label: 'library'")
  write(workflow, '# customized\n')
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(read(workflow)).toBe('# customized\n')
  expect(parse(read('skills/_artifacts/skill_tree.yaml')).distribution).toBe(
    undefined,
  )
  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'status', '--json'])).toBe(0)
  const status = JSON.parse(String(vi.mocked(console.log).mock.calls[0]![0]))
  expect(status.distribution.mode).toBe('none')
  expect(status.problems).not.toContainEqual(
    expect.stringContaining('distribution'),
  )
})

it('validates unregistered workspace skills as well as custom registered roots', async () => {
  write('pnpm-workspace.yaml', 'packages: [packages/*]\n')
  write('packages/client/package.json', '{"name":"client"}\n')
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(
    await main([
      'maintainer',
      'add',
      'query',
      '--path',
      'guidance/query/SKILL.md',
      '--domain',
      'queries',
      '--description',
      'Use query.',
      '--source',
      'package.json',
    ]),
  ).toBe(0)
  write(
    'guidance/query/SKILL.md',
    `---\nname: query\ndescription: ${'x'.repeat(1025)}\n---\nInvalid registered guidance.\n`,
  )
  write(
    'packages/client/skills/missing/SKILL.md',
    `---\nname: missing\ndescription: ${'x'.repeat(1025)}\n---\nInvalid unregistered guidance.\n`,
  )
  expect(await main(['maintainer', 'check'])).toBe(1)
  const errors = vi.mocked(console.error).mock.calls.flat().join('\n')
  expect(errors).toContain(join('guidance', 'query', 'SKILL.md'))
  expect(errors).toContain(
    join('packages', 'client', 'skills', 'missing', 'SKILL.md'),
  )
})

it('writes the check report to the GitHub step summary', async () => {
  const previousSummary = process.env.GITHUB_STEP_SUMMARY
  process.env.GITHUB_STEP_SUMMARY = join(root, 'github-summary')
  try {
    write('src/query.ts', 'export const query = () => 1\n')
    expect(await main(['maintainer', 'setup'])).toBe(0)
    expect(
      await main([
        'maintainer',
        'add',
        'query',
        '--domain',
        'queries',
        '--description',
        'Use when querying with Library.',
        '--source',
        'src/query.ts',
      ]),
    ).toBe(0)
    write(
      'skills/query/SKILL.md',
      '---\nname: query\ndescription: Use when querying with Library.\nsources: [src/query.ts]\n---\nCall query() to obtain the current value.\n',
    )
    write(
      'skills/_artifacts/domain_map.yaml',
      'domains: [{slug: queries, name: Queries}]\nskills:\n  - slug: query\n    domain: queries\n    tasks: [Read the current value]\n',
    )
    write(
      'skills/_artifacts/skill_spec.md',
      '# Skill spec\n\n## Coverage and batch history\n\nThe query task covers src/query.ts; future mutation guidance remains unassessed. Checked query() returns 1.\n',
    )
    expect(await main(['maintainer', 'sync'])).toBe(0)
    const report = createReview(root)
    for (const item of report.items) {
      item.outcome = 'updated'
      item.reason =
        'Checked the query example against the implementation and reconciled all three planning records.'
      item.evidence = [
        'src/query.ts returns 1; the fixture checks the corresponding consumer instruction.',
      ]
    }
    write('.intent/review.json', JSON.stringify(report))
    expect(
      await main(['maintainer', 'review', '--record', '.intent/review.json']),
    ).toBe(0)
    expect(await main(['maintainer', 'check', '--github-summary'])).toBe(0)
    let summary = read('github-summary')
    // Validation writes its section first, then the check.
    expect(summary.indexOf('Skill validation passed.')).toBeLessThan(
      summary.indexOf('Maintainer check passed.'),
    )
    rmSync(join(root, 'github-summary'))
    write('src/query.ts', 'export const query = () => 2\n')
    expect(await main(['maintainer', 'check', '--github-summary'])).toBe(1)
    summary = read('github-summary')
    expect(summary).toContain('Maintainer check failed.')
    expect(summary).toContain(
      '  Review skill skills/query/SKILL.md: changed src/query.ts',
    )
    // The flag belongs to check alone.
    expect(await main(['maintainer', 'status', '--github-summary'])).toBe(1)
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain(
      '--github-summary is not supported by maintainer status',
    )
  } finally {
    if (previousSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY
    else process.env.GITHUB_STEP_SUMMARY = previousSummary
  }
})

it('validates every skills root in one run so check reports all of their errors', async () => {
  write('pnpm-workspace.yaml', 'packages: [packages/*]\n')
  expect(await main(['maintainer', 'setup'])).toBe(0)
  for (const name of ['query', 'cache']) {
    write(`packages/${name}/package.json`, `{"name":"@library/${name}"}\n`)
    expect(
      await main([
        'maintainer',
        'add',
        name,
        '--package',
        `packages/${name}`,
        '--domain',
        'queries',
        '--description',
        `Use for ${name}.`,
        '--source',
        'package.json',
      ]),
    ).toBe(0)
    // Valid for the planning records, over the line limit for validate.
    write(
      `packages/${name}/skills/${name}/SKILL.md`,
      `---\nname: ${name}\ndescription: Use for ${name}.\n---\n${'Guidance.\n'.repeat(500)}`,
    )
  }
  expect(await main(['maintainer', 'check'])).toBe(1)
  const output = vi.mocked(console.error).mock.calls.flat().join('\n')
  expect(output.match(/Validation failed with 2 error/g)).toHaveLength(1)
  for (const name of ['query', 'cache'])
    expect(output).toContain(
      `${join('packages', name, 'skills', name, 'SKILL.md')}: Exceeds 500 line limit`,
    )
})

it('preserves a planning record located directly at the repository root', async () => {
  write('domain_map.yaml', '# Prior scope\nskills: []\n')
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(read('domain_map.yaml')).toBe('# Prior scope\nskills: []\n')
  expect(parse(read('skill_tree.yaml')).generated_from.domain_map).toBe(
    'domain_map.yaml',
  )
})

it('registers existing library skills during setup and skips agent, dependency, and fixture skills', async () => {
  write('pnpm-workspace.yaml', 'packages: [packages/*]\n')
  write('packages/client/package.json', '{"name":"@library/client"}\n')
  write('tests/fixtures/client/package.json', '{"name":"fixture"}\n')
  const guidance =
    '---\nname: query\ndescription: Use when querying.\nmetadata:\n  purpose: Preserve this purpose.\nsources: [package.json]\n---\nAuthored guidance.\n'
  write('packages/client/skills/query/SKILL.md', guidance)
  for (const directory of [
    'skills/root-task',
    '.agents/skills/agent-only',
    '.github/skills/review',
    'node_modules/dependency/skills/dependency',
    'tests/fixtures/client/skills/fixture-task',
  ]) {
    const name = directory.split('/').at(-1)
    write(
      `${directory}/SKILL.md`,
      `---\nname: ${name}\ndescription: Use for ${name}.\nsources: [package.json]\n---\nExisting guidance.\n`,
    )
  }
  expect(await main(['maintainer', 'setup'])).toBe(0)
  const tree = parse(read('_artifacts/skill_tree.yaml'))
  expect(tree.skills).toEqual([
    expect.objectContaining({
      name: 'query',
      package: 'packages/client',
      path: 'skills/query/SKILL.md',
      domain: 'uncategorized',
      purpose: 'Preserve this purpose.',
    }),
    expect.objectContaining({
      name: 'root-task',
      path: 'skills/root-task/SKILL.md',
      domain: 'uncategorized',
    }),
  ])
  expect(read('packages/client/skills/query/SKILL.md')).toBe(guidance)
  expect(parse(read('_artifacts/domain_map.yaml')).skills[0].tasks).toEqual([])
  expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain(
    'Set a domain for uncategorized skills',
  )
  const before = ['skill_tree.yaml', 'domain_map.yaml', 'skill_spec.md'].map(
    (name) => read(`_artifacts/${name}`),
  )
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(
    ['skill_tree.yaml', 'domain_map.yaml', 'skill_spec.md'].map((name) =>
      read(`_artifacts/${name}`),
    ),
  ).toEqual(before)
  expect(existsSync(join(root, '.intent/review-state.json'))).toBe(false)
})

it('infers the domain from frontmatter, the domain map, or the parent directory', async () => {
  write(
    'skills/query/SKILL.md',
    '---\nname: query\ndescription: Query\nmetadata:\n  domain: reads\n---\nGuidance.\n',
  )
  write(
    'skills/writes/mutate/SKILL.md',
    '---\nname: mutate\ndescription: Mutate\n---\nGuidance.\n',
  )
  write(
    'skills/cache/SKILL.md',
    '---\nname: cache\ndescription: Cache\n---\nGuidance.\n',
  )
  write(
    'skills/_artifacts/domain_map.yaml',
    'skills:\n  - name: cache\n    slug: cache\n    domain: storage\n',
  )
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(
    Object.fromEntries(
      parse(read('skills/_artifacts/skill_tree.yaml')).skills.map(
        (skill: { name: string; domain: string }) => [skill.name, skill.domain],
      ),
    ),
  ).toEqual({ cache: 'storage', mutate: 'writes', query: 'reads' })
})

it('reports invalid and conflicting existing skills without registering them', async () => {
  write('pnpm-workspace.yaml', 'packages: [packages/*]\n')
  write('packages/client/package.json', '{"name":"@library/client"}\n')
  write(
    'skills/query/SKILL.md',
    '---\nname: query\ndescription: Query\n---\nGuidance.\n',
  )
  write(
    'packages/client/skills/query/SKILL.md',
    '---\nname: query\ndescription: Query again\n---\nGuidance.\n',
  )
  write('skills/broken/SKILL.md', '---\nname: other\n---\nGuidance.\n')
  write(
    'skills/blank/SKILL.md',
    '---\nname: blank\ndescription: Blank domain\nmetadata:\n  domain: " "\n---\nGuidance.\n',
  )
  write(
    '_artifacts/skill_tree.yaml',
    'skills:\n  - name: taken\n    slug: taken\n    path: elsewhere/taken/SKILL.md\n    domain: d\n',
  )
  write(
    'skills/taken/SKILL.md',
    '---\nname: taken\ndescription: Taken\n---\nGuidance.\n',
  )
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(parse(read('_artifacts/skill_tree.yaml')).skills).toEqual([
    expect.objectContaining({
      name: 'taken',
      path: 'elsewhere/taken/SKILL.md',
    }),
    expect.objectContaining({ name: 'query', package: 'packages/client' }),
    expect.objectContaining({ name: 'blank', domain: 'uncategorized' }),
    expect.objectContaining({ name: 'query', path: 'skills/query/SKILL.md' }),
  ])
  const output = vi.mocked(console.log).mock.calls.flat().join('\n')
  expect(output).toContain(
    'Skipped skills/taken/SKILL.md: Another skill has the same name',
  )
  expect(output).toContain(
    'Skipped skills/broken/SKILL.md: Skill name must match',
  )
  expect(output).not.toContain('skills/query/SKILL.md: Another skill')
})

it('does not register existing skills that review.ignore matches', async () => {
  write(
    'skills/query/SKILL.md',
    '---\nname: query\ndescription: Query\n---\nGuidance.\n',
  )
  write(
    'plugins/review/skills/review-code/SKILL.md',
    '---\nname: review-code\ndescription: Review code\n---\nGuidance.\n',
  )
  write(
    'skills/_artifacts/skill_tree.yaml',
    'library: { name: library }\nreview:\n  ignore: [plugins/**]\nskills: []\n',
  )
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(
    parse(read('skills/_artifacts/skill_tree.yaml')).skills.map(
      (entry: { name: string }) => entry.name,
    ),
  ).toEqual(['query'])
})

it('keeps valid registrations when the planner rejects a candidate in the batch', async () => {
  const contents = new Map(
    ['alpha', 'broken', 'omega'].map((name) => [
      name,
      `---\nname: ${name}\ndescription: Use ${name}.\n---\nAuthored guidance.\n`,
    ]),
  )
  for (const [name, content] of contents)
    write(`skills/${name}/SKILL.md`, content)
  write(
    'skills/_artifacts/domain_map.yaml',
    'skills: [{ slug: broken, domain: "" }]\n',
  )
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(
    parse(read('skills/_artifacts/skill_tree.yaml')).skills.map(
      (entry: { name: string }) => entry.name,
    ),
  ).toEqual(['alpha', 'omega'])
  expect(read('skills/_artifacts/skill_spec.md')).not.toContain(
    'Registered `broken`',
  )
  expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain(
    'Skipped skills/broken/SKILL.md: Set a non-empty domain for broken in skills/_artifacts/domain_map.yaml, then run intent maintainer setup again.',
  )
  for (const [name, content] of contents)
    expect(read(`skills/${name}/SKILL.md`)).toBe(content)
  const records = ['skill_tree.yaml', 'domain_map.yaml', 'skill_spec.md'].map(
    (file) => read(`skills/_artifacts/${file}`),
  )
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(
    ['skill_tree.yaml', 'domain_map.yaml', 'skill_spec.md'].map((file) =>
      read(`skills/_artifacts/${file}`),
    ),
  ).toEqual(records)
})

afterEach(() => {
  process.chdir(previousCwd)
  delete process.env.INTENT_WORKFLOW_REF
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

it('sets up one cumulative record, preserves authored content, and keeps unfinished setup visible', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(read('AGENTS.md')).toContain('maintainer check')
  expect(parse(read('skills/_artifacts/skill_tree.yaml')).skills).toEqual([])
  expect(await main(['maintainer', 'check'])).toBe(1)
  const original =
    read('skills/_artifacts/skill_spec.md') +
    '\nKeep this maintainer decision.\n'
  write('skills/_artifacts/skill_spec.md', original)
  const tree = read('skills/_artifacts/skill_tree.yaml')
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(read('skills/_artifacts/skill_spec.md')).toBe(original)
  expect(read('skills/_artifacts/skill_tree.yaml')).toBe(tree)
})

it('registers a package-owned skill and synchronizes metadata without replacing decisions', async () => {
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  write(
    'packages/client/package.json',
    '{\n  "name": "@library/client",\n  "version": "1.0.0",\n  "files": ["dist"],\n  "scripts": {"build": "tsc"}\n}\n',
  )
  write('packages/client/src/query.ts', 'export const query = () => 1\n')
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(
    await main([
      'maintainer',
      'add',
      'query',
      '--package',
      'packages/client',
      '--domain',
      'queries',
      '--description',
      'Use when querying with Library.',
      '--source',
      'src/query.ts',
    ]),
  ).toBe(0)
  const skill = 'packages/client/skills/query/SKILL.md'
  const tree = parse(read('_artifacts/skill_tree.yaml'))
  expect(tree.skills[0]).toMatchObject({
    name: 'query',
    package: 'packages/client',
    path: 'skills/query/SKILL.md',
    sources: ['src/query.ts'],
  })
  expect(parse(read('_artifacts/domain_map.yaml')).skills[0].slug).toBe('query')
  expect(await main(['maintainer', 'check'])).toBe(1)
  const existing = read(skill)
  expect(
    await main([
      'maintainer',
      'add',
      'query',
      '--package',
      'packages/client',
      '--domain',
      'queries',
    ]),
  ).toBe(1)
  expect(read(skill)).toBe(existing)
  write(
    skill,
    existing.replace(
      'Use when querying with Library.',
      'Use when caching Library queries.',
    ),
  )
  write(
    '_artifacts/skill_spec.md',
    read('_artifacts/skill_spec.md') +
      '\nDecision: retain the synchronous query interface.\n',
  )
  expect(await main(['maintainer', 'sync'])).toBe(0)
  expect(parse(read('_artifacts/skill_tree.yaml')).skills[0].description).toBe(
    'Use when caching Library queries.',
  )
  expect(read('_artifacts/skill_spec.md')).toContain(
    'Decision: retain the synchronous query interface.',
  )
  const manifest = JSON.parse(read('packages/client/package.json'))
  expect(manifest.files).toEqual(['dist', 'skills/query'])
  expect(manifest.scripts).toEqual({ build: 'tsc' })
  const snapshot = [
    skill,
    '_artifacts/skill_tree.yaml',
    '_artifacts/domain_map.yaml',
    '_artifacts/skill_spec.md',
    'packages/client/package.json',
  ].map((path) => [path, read(path)] as const)
  expect(await main(['maintainer', 'sync'])).toBe(0)
  for (const [path, content] of snapshot) expect(read(path)).toBe(content)
})

it('registers a skill with the workspace package that owns the current directory', async () => {
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  write('packages/client/package.json', '{"name":"@library/client"}\n')
  write('packages/client/src/query.ts', 'export const query = () => 1\n')
  expect(await main(['maintainer', 'setup', '--distribution', 'none'])).toBe(0)
  process.chdir(join(root, 'packages/client'))
  expect(
    await main([
      'maintainer',
      'add',
      'query',
      '--domain',
      'queries',
      '--description',
      'Use when querying with Library.',
      '--source',
      'src/query.ts',
    ]),
  ).toBe(0)
  expect(existsSync(join(root, 'packages/client/skills/query/SKILL.md'))).toBe(
    true,
  )
  expect(existsSync(join(root, 'skills'))).toBe(false)
  expect(parse(read('_artifacts/skill_tree.yaml')).skills[0]).toMatchObject({
    name: 'query',
    package: 'packages/client',
    path: 'skills/query/SKILL.md',
  })
  expect(
    vi
      .mocked(console.log)
      .mock.calls.flat()
      .some((line) =>
        String(line).includes(
          'Registered packages/client/skills/query/SKILL.md',
        ),
      ),
  ).toBe(true)
  // An explicit --package remains repository-relative from any directory.
  expect(
    await main([
      'maintainer',
      'add',
      'root-only',
      '--package',
      '.',
      '--domain',
      'setup',
      '--description',
      'Use when configuring the workspace.',
      '--source',
      'pnpm-workspace.yaml',
    ]),
  ).toBe(0)
  expect(existsSync(join(root, 'skills/root-only/SKILL.md'))).toBe(true)
})

it('does not ask for a review of the files setup and sync write', async () => {
  write('src/query.ts', 'export const query = () => 1\n')
  write('pnpm-lock.yaml', 'lockfileVersion: 9\n')
  expect(await main(['maintainer', 'setup', '--distribution', 'none'])).toBe(0)
  expect(
    await main([
      'maintainer',
      'add',
      'query',
      '--domain',
      'queries',
      '--description',
      'Use when querying with Library.',
      '--source',
      'src/query.ts',
    ]),
  ).toBe(0)
  expect(await main(['maintainer', 'sync'])).toBe(0)
  expect(
    createReview(root)
      .items.map((item) => item.id)
      .sort(),
  ).toEqual(['planning:skills/_artifacts', 'skill:skills/query/SKILL.md'])
})

it('names written files, labels install commands, and explains unsupported options', async () => {
  const logs = () => vi.mocked(console.log).mock.calls.flat().map(String)
  const errors = () => vi.mocked(console.error).mock.calls.flat().map(String)
  write('src/query.ts', 'export const query = () => 1\n')
  expect(await main(['maintainer', 'setup', '--distribution', 'none'])).toBe(0)
  vi.mocked(console.log).mockClear()
  expect(
    await main([
      'maintainer',
      'add',
      'query',
      '--domain',
      'queries',
      '--description',
      'Use when querying with Library.',
      '--source',
      'src/query.ts',
    ]),
  ).toBe(0)
  expect(logs()).toEqual([
    'Registered skills/query/SKILL.md.',
    'Updated: skills/query/SKILL.md, skills/_artifacts/skill_tree.yaml, skills/_artifacts/domain_map.yaml, skills/_artifacts/skill_spec.md',
    expect.stringContaining('skills/_artifacts/domain_map.yaml'),
  ])
  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'sync'])).toBe(0)
  expect(logs()[0]).toBe('Synchronized package.json')
  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'sync'])).toBe(0)
  expect(logs()[0]).toBe('Nothing to synchronize.')
  expect(await main(['maintainer', 'sync', '--plugin-name', 'x'])).toBe(1)
  expect(errors().at(-1)).toBe(
    '--plugin-name is not supported by maintainer sync. Run intent maintainer sync --help for its options.',
  )
  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'status'])).toBe(0)
  expect(logs()).toContain(
    '  Review skill skills/query/SKILL.md: changed skills/query/SKILL.md, src/query.ts',
  )
  expect(logs()).toContain(
    '  Review planning records skills/_artifacts: changed skills/_artifacts/domain_map.yaml, skills/_artifacts/skill_spec.md, skills/_artifacts/skill_tree.yaml, skills/query/SKILL.md, src/query.ts',
  )
})

it('reports every missing repository distribution input at once', async () => {
  expect(await main(['maintainer', 'setup', '--distribution', 'repo'])).toBe(1)
  expect(vi.mocked(console.error).mock.calls.flat().map(String).at(-1)).toBe(
    'Repository distribution needs: a GitHub repository with --repository <owner/repo>; a kebab-case name with --plugin-name <name>; the public skills with --skill <name> (repeat for multiple skills).',
  )
})

it('validates each skills root once during check', async () => {
  write('src/query.ts', 'export const query = () => 1\n')
  expect(await main(['maintainer', 'setup', '--distribution', 'none'])).toBe(0)
  for (const name of ['one', 'two']) {
    write(
      `skills/${name}/SKILL.md`,
      `---\nname: ${name}\ndescription: Use ${name}.\nsources: [src/query.ts]\n---\nGuidance.\n`,
    )
    expect(await main(['maintainer', 'add', name, '--domain', 'queries'])).toBe(
      0,
    )
  }
  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'check'])).toBe(1)
  expect(
    vi
      .mocked(console.log)
      .mock.calls.flat()
      .map(String)
      .filter((line) => line.includes('Validated 2 skill files')),
  ).toHaveLength(1)
})

it('records developer tasks at registration and retires a skill without deleting it', async () => {
  const logs = () => vi.mocked(console.log).mock.calls.flat().map(String)
  const errors = () => vi.mocked(console.error).mock.calls.flat().map(String)
  write('src/query.ts', 'export const query = () => 1\n')
  expect(await main(['maintainer', 'setup', '--distribution', 'none'])).toBe(0)
  expect(
    await main([
      'maintainer',
      'add',
      'query',
      '--domain',
      'queries',
      '--description',
      'Use when querying with Library.',
      '--source',
      'src/query.ts',
      '--task',
      'Read the current value',
      '--task',
      'Subscribe to changes',
    ]),
  ).toBe(0)
  expect(
    parse(read('skills/_artifacts/domain_map.yaml')).skills[0].tasks,
  ).toEqual(['Read the current value', 'Subscribe to changes'])
  expect(read('skills/_artifacts/skill_spec.md')).toContain(
    'Developer tasks: Read the current value; Subscribe to changes.',
  )
  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'status'])).toBe(0)
  expect(logs().join('\n')).not.toContain('record the assessed developer tasks')

  expect(
    await main([
      'maintainer',
      'add',
      'dependent',
      '--domain',
      'queries',
      '--description',
      'Use after query.',
      '--source',
      'src/query.ts',
      '--requires',
      'query',
    ]),
  ).toBe(0)
  expect(await main(['maintainer', 'remove', 'query'])).toBe(1)
  expect(errors().at(-1)).toContain('is required by dependent')
  expect(await main(['maintainer', 'remove', 'missing'])).toBe(1)
  expect(errors().at(-1)).toBe('Skill missing is not registered.')

  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'remove', 'dependent'])).toBe(0)
  expect(logs()).toEqual([
    'Retired dependent.',
    'Updated: skills/_artifacts/skill_tree.yaml, skills/_artifacts/skill_spec.md',
    expect.stringContaining('Delete skills/dependent/SKILL.md'),
  ])
  const tree = parse(read('skills/_artifacts/skill_tree.yaml'))
  expect(tree.skills[1]).toMatchObject({ name: 'dependent', status: 'retired' })
  expect(existsSync(join(root, 'skills/dependent/SKILL.md'))).toBe(true)
  expect(read('skills/_artifacts/skill_spec.md')).toContain(
    'Retired `dependent`',
  )
  expect(await main(['maintainer', 'remove', 'dependent'])).toBe(1)
  expect(errors().at(-1)).toBe('Skill dependent is already retired.')
  expect(await main(['maintainer', 'sync'])).toBe(0)
  expect(JSON.parse(read('package.json')).files).toBeUndefined()
})

it('refuses to retire a skill selected for repository distribution', async () => {
  write('src/query.ts', 'export const query = () => 1\n')
  write(
    'package.json',
    '{"name":"library","version":"1.0.0","repository":"https://github.com/acme/library"}\n',
  )
  expect(await main(['maintainer', 'setup'])).toBe(0)
  write(
    'skills/query/SKILL.md',
    '---\nname: query\ndescription: Use when querying with Library.\nsources: [src/query.ts]\n---\nCall query().\n',
  )
  expect(
    await main(['maintainer', 'add', 'query', '--domain', 'queries']),
  ).toBe(0)
  expect(
    await main([
      'maintainer',
      'setup',
      '--distribution',
      'repo',
      '--skill',
      'query',
    ]),
  ).toBe(0)
  expect(await main(['maintainer', 'remove', 'query'])).toBe(1)
  expect(
    vi.mocked(console.error).mock.calls.flat().map(String).at(-1),
  ).toContain('selected for repository distribution')
  expect(
    parse(read('skills/_artifacts/skill_tree.yaml')).skills[0].status,
  ).toBeUndefined()
})

function addPackageSkill(
  packageDir: string,
  name: string,
  requires: Array<string> = [],
  domain = 'state',
) {
  return main([
    'maintainer',
    'add',
    name,
    '--package',
    packageDir,
    '--domain',
    domain,
    '--description',
    `Use ${name} in ${packageDir}.`,
    '--source',
    'package.json',
    ...requires.flatMap((dependency) => ['--requires', dependency]),
  ])
}

it('scopes skill identity and prerequisites to the owning package', async () => {
  const errors = () => vi.mocked(console.error).mock.calls.flat().map(String)
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  write('packages/core/package.json', '{"name":"@library/core"}\n')
  write('packages/react/package.json', '{"name":"@library/react"}\n')
  expect(await main(['maintainer', 'setup', '--distribution', 'none'])).toBe(0)
  expect(await addPackageSkill('packages/core', 'table-state')).toBe(0)
  expect(await addPackageSkill('packages/react', 'table-state')).toBe(0)
  expect(
    await addPackageSkill('packages/react', 'adapter', ['table-state']),
  ).toBe(0)
  expect(await addPackageSkill('packages/core', 'rows', ['adapter'])).toBe(0)
  expect(
    parse(read('_artifacts/skill_tree.yaml')).skills.map(
      (skill: { package: string; name: string }) =>
        `${skill.package}:${skill.name}`,
    ),
  ).toEqual([
    'packages/core:table-state',
    'packages/react:table-state',
    'packages/react:adapter',
    'packages/core:rows',
  ])
  expect(await addPackageSkill('packages/react', 'table-state')).toBe(1)
  expect(errors().at(-1)).toContain('Skill table-state is already registered')

  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'status'])).toBe(0)
  const status = vi.mocked(console.log).mock.calls.flat().join('\n')
  expect(status).toContain('4 skill(s)')
  expect(status).toContain(
    'rows: prerequisite adapter is not an implemented skill in this tree.',
  )
  expect(status).not.toContain('prerequisite table-state')
  expect(await main(['maintainer', 'sync'])).toBe(0)

  expect(await main(['maintainer', 'remove', 'table-state'])).toBe(1)
  expect(errors().at(-1)).toBe(
    'Skill table-state is registered in more than one package: packages/core, packages/react. Select one with --package <directory>.',
  )
  expect(
    await main([
      'maintainer',
      'remove',
      'table-state',
      '--package',
      'packages/react',
    ]),
  ).toBe(1)
  expect(errors().at(-1)).toContain('is required by adapter')
  expect(
    await main([
      'maintainer',
      'remove',
      'table-state',
      '--package',
      'packages/core',
    ]),
  ).toBe(0)
  expect(
    parse(read('_artifacts/skill_tree.yaml')).skills.map(
      (skill: { status?: string }) => skill.status,
    ),
  ).toEqual(['retired', undefined, undefined, undefined])
})

it('records a domain map entry for each package that registers a shared slug', async () => {
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  write('packages/core/package.json', '{"name":"@library/core"}\n')
  write('packages/react/package.json', '{"name":"@library/react"}\n')
  expect(await main(['maintainer', 'setup', '--distribution', 'none'])).toBe(0)
  expect(await addPackageSkill('packages/core', 'table-state')).toBe(0)
  expect(
    await main([
      'maintainer',
      'add',
      'table-state',
      '--package',
      'packages/react',
      '--domain',
      'adapters',
      '--description',
      'Use table-state in packages/react.',
      '--source',
      'package.json',
      '--task',
      'Read state',
    ]),
  ).toBe(0)
  expect(parse(read('_artifacts/domain_map.yaml')).skills).toEqual([
    expect.objectContaining({
      slug: 'table-state',
      domain: 'state',
      packages: ['@library/core'],
      tasks: [],
    }),
    expect.objectContaining({
      slug: 'table-state',
      domain: 'adapters',
      packages: ['@library/react'],
      tasks: ['Read state'],
    }),
  ])
  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'status'])).toBe(0)
  const status = vi.mocked(console.log).mock.calls.flat().join('\n')
  expect(status).toContain('2 skill(s)')
  expect(status).not.toContain('table-state: reconcile')
})

it('does not accept the domain map tasks of another package for a shared slug', async () => {
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  write('packages/core/package.json', '{"name":"@library/core"}\n')
  write('packages/react/package.json', '{"name":"@library/react"}\n')
  expect(await main(['maintainer', 'setup', '--distribution', 'none'])).toBe(0)
  expect(await addPackageSkill('packages/core', 'table-state')).toBe(0)
  expect(await addPackageSkill('packages/react', 'table-state')).toBe(0)
  write(
    '_artifacts/domain_map.yaml',
    'skills:\n  - slug: table-state\n    domain: state\n    packages: ["@library/core"]\n    tasks: [Own state]\n',
  )
  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'status'])).toBe(0)
  const status = vi.mocked(console.log).mock.calls.flat().join('\n')
  expect(status).toContain(
    'packages/react:table-state: record the assessed developer tasks in domain_map.yaml.',
  )
  expect(status).not.toContain('packages/core:table-state: record')
})

it('rejects a repeated skill identity or path within one package', async () => {
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  write('packages/core/package.json', '{"name":"@library/core"}\n')
  write('packages/react/package.json', '{"name":"@library/react"}\n')
  expect(await main(['maintainer', 'setup', '--distribution', 'none'])).toBe(0)
  const entry = (packageDir: string, name: string, path: string) =>
    `  - name: ${name}\n    slug: ${name}\n    domain: state\n    package: ${packageDir}\n    path: ${path}\n`
  const shared =
    entry('packages/core', 'table-state', 'skills/table-state/SKILL.md') +
    entry('packages/react', 'table-state', 'skills/table-state/SKILL.md')
  for (const repeated of [
    entry('packages/core', 'table-state', 'skills/other/table-state/SKILL.md'),
    entry('packages/core', 'renamed', 'skills/table-state/SKILL.md'),
  ]) {
    write('_artifacts/skill_tree.yaml', `skills:\n${shared}${repeated}`)
    expect(await main(['maintainer', 'status'])).toBe(1)
    expect(
      vi.mocked(console.error).mock.calls.flat().map(String).at(-1),
    ).toContain('Duplicate skill identity or path')
  }
})

it('rejects a repository distribution skill name that more than one package registers', async () => {
  write(
    'package.json',
    '{"name":"library","version":"1.0.0","repository":"https://github.com/acme/library"}\n',
  )
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  write('packages/core/package.json', '{"name":"@library/core"}\n')
  write('packages/react/package.json', '{"name":"@library/react"}\n')
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(await addPackageSkill('packages/core', 'table-state')).toBe(0)
  expect(await addPackageSkill('packages/react', 'table-state')).toBe(0)
  expect(await addPackageSkill('packages/react', 'adapter')).toBe(0)
  const tree = read('_artifacts/skill_tree.yaml')
  expect(
    await main([
      'maintainer',
      'setup',
      '--distribution',
      'repo',
      '--skill',
      'table-state',
    ]),
  ).toBe(1)
  expect(vi.mocked(console.error).mock.calls.flat().map(String).at(-1)).toBe(
    'Distribution skill table-state is registered in more than one package: packages/core, packages/react. Repository distribution installs skills by name, so the name must belong to one package.',
  )
  expect(read('_artifacts/skill_tree.yaml')).toBe(tree)
  write(
    'packages/react/skills/adapter/SKILL.md',
    '---\nname: adapter\ndescription: Use adapter in packages/react.\nsources: [package.json]\n---\nAuthored guidance.\n',
  )
  expect(
    await main([
      'maintainer',
      'setup',
      '--distribution',
      'repo',
      '--skill',
      'adapter',
    ]),
  ).toBe(0)
})

it('rewrites a tree path that repeats the package directory', async () => {
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  write('packages/core/package.json', '{"name":"@library/core"}\n')
  expect(await main(['maintainer', 'setup', '--distribution', 'none'])).toBe(0)
  expect(await addPackageSkill('packages/core', 'table-state')).toBe(0)
  expect(await addPackageSkill('packages/core', 'rows')).toBe(0)
  write(
    '_artifacts/skill_tree.yaml',
    read('_artifacts/skill_tree.yaml')
      .replace(
        'path: skills/table-state/SKILL.md',
        'path: packages/core/skills/table-state/SKILL.md',
      )
      .replace(
        'path: skills/rows/SKILL.md',
        'path: packages/core/skills/gone/SKILL.md',
      ),
  )
  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'status'])).toBe(0)
  const status = vi.mocked(console.log).mock.calls.flat().join('\n')
  expect(status).toContain('1 skill(s)')
  expect(status).not.toContain(
    'Missing skill: packages/core/skills/table-state',
  )
  expect(status).toContain('Missing skill: packages/core/skills/gone/SKILL.md')
  expect(await main(['maintainer', 'sync'])).toBe(0)
  expect(
    parse(read('_artifacts/skill_tree.yaml')).skills.map(
      (skill: { path: string }) => skill.path,
    ),
  ).toEqual([
    'skills/table-state/SKILL.md',
    'packages/core/skills/gone/SKILL.md',
  ])
})

function addRootSkill(name: string, extra: Array<string> = []) {
  return main([
    'maintainer',
    'add',
    name,
    '--domain',
    'state',
    '--description',
    `Use ${name}.`,
    '--source',
    'package.json',
    ...extra,
  ])
}

const lastError = () =>
  vi.mocked(console.error).mock.calls.flat().map(String).at(-1)

it.each(['skills/**/*', './skills', 'skills/*'])(
  'leaves a files allowlist alone when %s already ships every skill',
  async (pattern) => {
    const manifest = `{\n  "name": "library",\n  "keywords": ["tanstack-intent"],\n  "files": ["dist", "${pattern}"]\n}\n`
    write('package.json', manifest)
    expect(await main(['maintainer', 'setup'])).toBe(0)
    expect(await addRootSkill('alpha')).toBe(0)
    expect(await addRootSkill('beta')).toBe(0)
    expect(await main(['maintainer', 'sync'])).toBe(0)
    expect(read('package.json')).toBe(manifest)
  },
)

it('adds no empty files entry for a skill at the package root', async () => {
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  write(
    'packages/client/package.json',
    '{\n  "name": "@library/client",\n  "files": ["skills/"]\n}\n',
  )
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(
    await main([
      'maintainer',
      'add',
      'client',
      '--package',
      'packages/client',
      '--path',
      'SKILL.md',
      '--domain',
      'state',
      '--description',
      'Use the client.',
      '--source',
      'package.json',
    ]),
  ).toBe(0)
  expect(await main(['maintainer', 'sync'])).toBe(0)
  expect(JSON.parse(read('packages/client/package.json')).files).toEqual([
    'skills/',
  ])
})

it('registers a skill when the domain map holds an empty list item', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  write('skills/_artifacts/domain_map.yaml', 'skills:\n  -\n')
  expect(await addRootSkill('alpha')).toBe(0)
  expect(parse(read('skills/_artifacts/domain_map.yaml')).skills).toEqual([
    null,
    expect.objectContaining({ slug: 'alpha' }),
  ])
})

it('names the manual step when the added name belongs to a retired entry', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(await addRootSkill('gamma')).toBe(0)
  expect(await main(['maintainer', 'remove', 'gamma'])).toBe(0)
  rmSync(join(root, 'skills/gamma'), { recursive: true })
  expect(await addRootSkill('gamma')).toBe(1)
  expect(lastError()).toBe(
    'Skill gamma is registered with status retired. To make it active, delete that status from its entry in skills/_artifacts/skill_tree.yaml, then run intent maintainer sync.',
  )
})

it.each([
  ['domain', 'state'],
  ['description', 'Use alpha.'],
  ['path', 'skills/alpha/SKILL.md'],
  ['package', '.'],
])(
  'rejects a repeated --%s with a message that names it',
  async (flag, value) => {
    expect(await main(['maintainer', 'setup'])).toBe(0)
    const repeated = [`--${flag}`, value, `--${flag}`, value]
    expect(await addRootSkill('alpha', repeated)).toBe(1)
    expect(lastError()).toBe(
      `--${flag} takes one value, but it was given more than once.`,
    )
    expect(existsSync(join(root, 'skills/alpha'))).toBe(false)
  },
)

it('reads a leading ./ and a trailing slash in --package and --artifacts as the same directory', async () => {
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  write('packages/b/package.json', '{"name":"@library/b"}\n')
  expect(
    await main([
      'maintainer',
      'setup',
      '--artifacts',
      './planning/',
      '--distribution',
      'none',
    ]),
  ).toBe(0)
  expect(existsSync(join(root, 'planning/skill_tree.yaml'))).toBe(true)
  expect(await addPackageSkill('packages/b/', 'first')).toBe(0)
  expect(await addPackageSkill('./packages/b', 'second')).toBe(0)
  expect(
    parse(read('planning/skill_tree.yaml')).skills.map(
      (skill: { package: string; name: string }) =>
        `${skill.package}:${skill.name}`,
    ),
  ).toEqual(['packages/b:first', 'packages/b:second'])
  expect(
    await main(['maintainer', 'remove', 'first', '--package', 'packages/b/']),
  ).toBe(0)
})

it('refuses a workspace package without a name before writing a skill', async () => {
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  write('packages/b/package.json', '{"version":"1.0.0"}\n')
  expect(await main(['maintainer', 'setup', '--distribution', 'none'])).toBe(0)
  const map = read('_artifacts/domain_map.yaml')
  expect(await addPackageSkill('packages/b', 'alpha')).toBe(1)
  expect(lastError()).toBe(
    'packages/b/package.json needs a "name" before a skill can be registered for that package.',
  )
  expect(existsSync(join(root, 'packages/b/skills'))).toBe(false)
  expect(read('_artifacts/domain_map.yaml')).toBe(map)
})

it('writes registered skills as a block list in both YAML records', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(await addRootSkill('alpha')).toBe(0)
  expect(await addRootSkill('beta')).toBe(0)
  for (const record of ['skill_tree.yaml', 'domain_map.yaml']) {
    const content = read(`skills/_artifacts/${record}`)
    expect(content).toContain('\nskills:\n  - name: alpha\n')
    expect(content).toContain('\n  - name: beta\n')
  }
})

it('refuses to select an unfinished skill for repository distribution', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(await addRootSkill('alpha')).toBe(0)
  expect(
    await main([
      'maintainer',
      'setup',
      '--distribution',
      'repo',
      '--skill',
      'alpha',
      '--repository',
      'owner/library',
    ]),
  ).toBe(1)
  expect(lastError()).toBe(
    'Finish authoring alpha before generating distribution files.',
  )
  expect(await main(['maintainer', 'status'])).toBe(0)
})

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'writes no skill file when a planning record cannot be written',
  async () => {
    expect(await main(['maintainer', 'setup'])).toBe(0)
    chmodSync(join(root, 'skills/_artifacts'), 0o555)
    try {
      expect(await addRootSkill('alpha')).toBe(1)
    } finally {
      chmodSync(join(root, 'skills/_artifacts'), 0o755)
    }
    expect(existsSync(join(root, 'skills/alpha/SKILL.md'))).toBe(false)
    expect(await addRootSkill('alpha')).toBe(0)
  },
)

it('reports the process and start time of the command that holds the lock', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  let blocked: number | undefined
  await withMaintainerLock(root, async () => {
    blocked = await main(['maintainer', 'sync'])
  })
  expect(blocked).toBe(1)
  expect(lastError()).toMatch(
    new RegExp(
      `^Another maintainer command holds \\.intent/maintainer\\.lock \\(pid ${process.pid}, started \\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z\\)\\.`,
    ),
  )
})

it('refuses to retire a skill that an unsynced SKILL.md requires', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(await addRootSkill('guide')).toBe(0)
  expect(await addRootSkill('other')).toBe(0)
  write(
    'skills/other/SKILL.md',
    '---\nname: other\ndescription: Use other.\nsources: [package.json]\nrequires: [guide]\n---\nRead guide first.\n',
  )
  expect(await main(['maintainer', 'remove', 'guide'])).toBe(1)
  expect(lastError()).toContain('Skill guide is required by other.')
  expect(
    parse(read('skills/_artifacts/skill_tree.yaml')).skills[0].status,
  ).toBeUndefined()
})

it('reports a defective skill as a problem and still reports the others', async () => {
  write('nested/package.json', '{"name":"nested"}\n')
  expect(await main(['maintainer', 'setup'])).toBe(0)
  for (const name of ['alpha', 'beta', 'gamma'])
    expect(await addRootSkill(name)).toBe(0)
  write('skills/alpha/SKILL.md', '---\nname: alpha\n---\nGuidance.\n')
  write(
    'skills/gamma/SKILL.md',
    '---\nname: gamma\ndescription: Use gamma.\nsources: 5\n---\nGuidance.\n',
  )
  write(
    'nested/skills/delta/SKILL.md',
    '---\nname: delta\ndescription: Use delta.\n---\nGuidance.\n',
  )
  const tree = parse(read('skills/_artifacts/skill_tree.yaml'))
  tree.skills.push({
    name: 'delta',
    slug: 'delta',
    domain: 'state',
    path: 'nested/skills/delta/SKILL.md',
  })
  write('skills/_artifacts/skill_tree.yaml', stringify(tree))
  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'status', '--json'])).toBe(0)
  const status = JSON.parse(String(vi.mocked(console.log).mock.calls[0]![0]))
  expect(status.problems).toEqual(
    expect.arrayContaining([
      'Invalid skill frontmatter: skills/alpha/SKILL.md',
      'gamma sources must be an array of non-empty strings.',
      'Skill ownership differs from its tree entry: nested/skills/delta/SKILL.md',
      'beta: skill still needs authoring.',
    ]),
  )
  expect(status.skills).toContain('skills/beta/SKILL.md')
})

it('asks for setup when skill_spec.md is missing', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  rmSync(join(root, 'skills/_artifacts/skill_spec.md'))
  for (const action of ['sync', 'status']) {
    expect(await main(['maintainer', action])).toBe(1)
    expect(lastError()).toBe(
      'Missing skill_spec.md. Run intent maintainer setup.',
    )
  }
})

it('names the owning package in a problem line', async () => {
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  write('packages/core/package.json', '{"name":"@library/core"}\n')
  write('packages/react/package.json', '{"name":"@library/react"}\n')
  expect(await main(['maintainer', 'setup', '--distribution', 'none'])).toBe(0)
  expect(await addPackageSkill('packages/core', 'setup')).toBe(0)
  expect(await addPackageSkill('packages/react', 'setup')).toBe(0)
  rmSync(join(root, 'packages/react/skills/setup'), { recursive: true })
  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'status'])).toBe(0)
  const status = vi.mocked(console.log).mock.calls.flat().join('\n')
  expect(status).toContain('packages/core:setup: skill still needs authoring.')
  expect(status).toContain(
    'Missing skill: skills/setup/SKILL.md in packages/react',
  )
})

it('reports every other problem when a distribution skill is not ready, and still fails', async () => {
  write(
    'package.json',
    '{"name":"library","version":"1.0.0","repository":"https://github.com/acme/library"}\n',
  )
  expect(await main(['maintainer', 'setup'])).toBe(0)
  for (const name of ['alpha', 'gamma'])
    expect(await addRootSkill(name)).toBe(0)
  write(
    'skills/alpha/SKILL.md',
    '---\nname: alpha\ndescription: Use alpha.\nsources: [package.json]\n---\nAuthored guidance.\n',
  )
  expect(
    await main([
      'maintainer',
      'setup',
      '--distribution',
      'repo',
      '--skill',
      'alpha',
    ]),
  ).toBe(0)
  rmSync(join(root, 'skills/alpha/SKILL.md'))
  write('skills/gamma/SKILL.md', '---\nname: gamma\n---\nGuidance.\n')
  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'status', '--json'])).toBe(1)
  const status = JSON.parse(String(vi.mocked(console.log).mock.calls[0]![0]))
  expect(status.problems).toEqual(
    expect.arrayContaining([
      'Distribution skill is missing: alpha',
      'Invalid skill frontmatter: skills/gamma/SKILL.md',
    ]),
  )
  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'check'])).toBe(1)
  const report = vi.mocked(console.log).mock.calls.flat().join('\n')
  expect(report).toContain('Distribution skill is missing: alpha')
  expect(report).toContain('Invalid skill frontmatter: skills/gamma/SKILL.md')
  expect(await main(['maintainer', 'sync'])).toBe(1)
})

it('keeps a prerequisite when the SKILL.md that requires it cannot be parsed', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(await addRootSkill('guide')).toBe(0)
  expect(await addRootSkill('other', ['--requires', 'guide'])).toBe(0)
  write('skills/other/SKILL.md', '---\nname: [unclosed\n---\nGuidance.\n')
  expect(await main(['maintainer', 'remove', 'guide'])).toBe(1)
  expect(lastError()).toContain('Skill guide is required by other.')
  expect(
    parse(read('skills/_artifacts/skill_tree.yaml')).skills[0].status,
  ).toBeUndefined()
})

it('reports a repeated --unchanged flag instead of a missing reason', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(
    await main([
      'maintainer',
      'review',
      '--unchanged',
      'a',
      '--unchanged',
      'b',
    ]),
  ).toBe(1)
  expect(lastError()).toBe(
    '--unchanged takes one value, but it was given more than once.',
  )
})

it('gates pending reviews in a given directory with maintainer review --check', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  expect(await addRootSkill('guide')).toBe(0)
  expect(await main(['maintainer', 'review', '.', '--check'])).toBe(1)
  expect(lastError()).toMatch(/item\(s\) need skill review\.$/)
})

it('qualifies a legacy domain map row when a second package registers the same slug', async () => {
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  write('packages/core/package.json', '{"name":"@library/core"}\n')
  write('packages/react/package.json', '{"name":"@library/react"}\n')
  expect(await main(['maintainer', 'setup', '--distribution', 'none'])).toBe(0)
  expect(await addPackageSkill('packages/core', 'table-state')).toBe(0)
  const map = parse(read('_artifacts/domain_map.yaml'))
  delete map.skills[0].packages
  write('_artifacts/domain_map.yaml', stringify(map))
  expect(await addPackageSkill('packages/react', 'table-state')).toBe(0)
  expect(parse(read('_artifacts/domain_map.yaml')).skills).toEqual([
    expect.objectContaining({ packages: ['@library/core'] }),
    expect.objectContaining({ packages: ['@library/react'] }),
  ])
  vi.mocked(console.log).mockClear()
  expect(await main(['maintainer', 'status', '--json'])).toBe(0)
  const status = JSON.parse(String(vi.mocked(console.log).mock.calls[0]![0]))
  expect(status.problems.join('\n')).not.toContain('reconcile')
})

it('takes the maintainer lock when its holder releases it during the owner read', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  write('.intent/maintainer.lock', 'pid 1, started 2000-01-01T00:00:00.000Z\n')
  lockRelease.onRead = true
  expect(await main(['maintainer', 'sync'])).toBe(0)
  expect(existsSync(join(root, '.intent/maintainer.lock'))).toBe(false)
})

it('warns when a registered skill path is not under skills/', async () => {
  expect(await main(['maintainer', 'setup'])).toBe(0)
  const add = (name: string, path?: string) =>
    main([
      'maintainer',
      'add',
      name,
      '--domain',
      'queries',
      '--description',
      'Query',
      '--source',
      'package.json',
      ...(path ? ['--path', path] : []),
    ])
  const logged = () => vi.mocked(console.log).mock.calls.flat().join('\n')

  vi.mocked(console.log).mockClear()
  expect(await add('plain')).toBe(0)
  expect(logged()).not.toContain('Warning:')

  vi.mocked(console.log).mockClear()
  expect(await add('custom', 'docs/custom/SKILL.md')).toBe(0)
  expect(logged()).toContain(
    'Warning: docs/custom/SKILL.md is not under skills/. npm consumers discover only <package>/skills, so intent list will not show this skill.',
  )
  expect(existsSync(join(root, 'docs/custom/SKILL.md'))).toBe(true)
})
