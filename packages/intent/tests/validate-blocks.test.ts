import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { main } from '../src/cli.js'
import {
  checkSkillBlocks,
  describeSkillExamples,
} from '../src/validate/blocks.js'
import * as blockChecks from '../src/validate/blocks.js'
import type * as NodeChildProcess from 'node:child_process'
import type TS from 'typescript'

vi.mock('node:child_process', async (importOriginal) => {
  const childProcess = await importOriginal<typeof NodeChildProcess>()
  return { ...childProcess, execFileSync: vi.fn(childProcess.execFileSync) }
})

// Typechecking examples against a real package takes longer than a unit test.
vi.setConfig({ testTimeout: 30_000 })

let root: string
let previousCwd: string

function write(path: string, content: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

function skill(body: string) {
  write(
    'skills/retries/SKILL.md',
    `---\nname: retries\ndescription: Use when retrying requests.\nsources: [src/index.ts]\n---\n# Retries\n\n${body}`,
  )
}

function check() {
  return checkSkillBlocks({
    root,
    packageDir: root,
    library: '@acme/client',
    skills: [
      {
        file: 'skills/retries/SKILL.md',
        content: readFileSync(join(root, 'skills/retries/SKILL.md'), 'utf8'),
      },
    ],
  })
}

beforeEach(() => {
  previousCwd = process.cwd()
  root = mkdtempSync(join(tmpdir(), 'intent-blocks-'))
  process.chdir(root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  write('package.json', '{"name":"@acme/client","version":"1.0.0"}\n')
  write(
    'src/index.ts',
    [
      'export interface RetryOptions { max: number }',
      'export function retry(fn: () => Promise<unknown>, options: RetryOptions): Promise<{ ok: boolean }> {',
      '  return fn().then(() => ({ ok: options.max > 0 }))',
      '}',
      '/** @deprecated Use retry. */',
      'export function legacyRetry(): void {}',
      '',
    ].join('\n'),
  )
})
afterEach(() => {
  process.chdir(previousCwd)
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

describe.each(['TypeScript 6', 'TypeScript 7'])('with %s', (compiler) => {
  // The fixture has no compiler of its own: TypeScript 6 resolves from this
  // repository, and TypeScript 7 is linked in as the fixture's typescript.
  beforeEach(() => {
    if (compiler === 'TypeScript 7') linkTypeScript7()
  })

  it('accepts a partial example whose only gaps are names the snippet leaves out', async () => {
    skill(
      '```ts\nimport { retry } from \'@acme/client\'\n\nconst result = await retry(() => fetchItems(), { max: 3 })\nresult.ok\n```\n\n```json\n{ "not": "checked" }\n```\n',
    )
    const result = await check()
    expect(result.blocks).toBe(1)
    expect(result.findings).toEqual([])
  })

  it('supports APIs that require strict null checks while rejecting null arguments', async () => {
    write(
      'src/index.ts',
      "export declare function createRouter(options: undefined extends number ? 'strictNullChecks must be enabled' : { routeTree: object }): void\n",
    )
    skill(
      "```ts\nimport { createRouter } from '@acme/client'\ncreateRouter({ routeTree: {} })\n```\n",
    )
    expect((await check()).findings).toEqual([])
    skill(
      "```ts\nimport { createRouter } from '@acme/client'\ncreateRouter({ routeTree: null })\n```\n",
    )
    expect((await check()).findings).toContainEqual(
      expect.objectContaining({ message: expect.stringMatching(/TS2322/) }),
    )
  })

  it('tolerates omitted shorthand values without suppressing incompatible options', async () => {
    skill(
      "```ts\nimport { retry } from '@acme/client'\nconst context = { createContext }\nretry(() => fetchItems(context), { max: 'many' })\n```\n",
    )
    expect((await check()).findings.map((finding) => finding.message)).toEqual([
      expect.stringMatching(/TS2322/),
    ])
  })

  it('parses a plain ts block as TypeScript rather than TSX', async () => {
    skill(
      "```ts\nimport { retry } from '@acme/client'\nconst pick = <T>(value: T) => value\nawait retry(() => Promise.resolve(), { max: pick(3) })\n```\n\n```tsx\nconst view = <div>{String(1)}</div>\n```\n",
    )
    expect((await check()).findings).toEqual([])
  })

  it.each(['ts', 'tsx', 'js', 'jsx'])(
    'keeps declarations in separate %s examples independent',
    async (language) => {
      skill(
        `\`\`\`${language}\nconst count = 1\n\`\`\`\n\n\`\`\`${language}\nconst count = 2\n\`\`\`\n`,
      )
      const result = await check()
      expect(result.blocks).toBe(2)
      expect(result.skipped).toBeUndefined()
      expect(result.findings).toEqual([])
    },
  )

  it.each(['js', 'jsx'])(
    'checks library option types in %s examples',
    async (language) => {
      skill(
        `\`\`\`${language}\nimport { retry } from '@acme/client'\nretry(() => fetchItems(), { max: 'many' })\n\`\`\`\n`,
      )
      expect((await check()).findings).toEqual([
        expect.objectContaining({
          line: 10,
          message: expect.stringMatching(/TS2322/),
        }),
      ])
    },
  )

  it.each([
    ['javascript with CRLF', '```javascript\r\n', '\r\n```\r\n'],
    ['JSX with a longer closing fence', '```jsx\n', '\n````\n'],
    ['TypeScript with a tilde fence', '~~~typescript\n', '\n~~~~\n'],
    ['an unclosed JavaScript fence', '```js\n', '\n'],
  ])(
    'does not skip invalid examples in %s',
    async (_name, opening, closing) => {
      skill(
        `${opening}import { retry } from '@acme/client'\nretry(() => Promise.resolve(), { max: 'many' })${closing}`,
      )
      const result = await check()
      expect(result.blocks).toBe(1)
      expect(result.skipped).toBeUndefined()
      expect(result.findings).toContainEqual(
        expect.objectContaining({
          line: 10,
          message: expect.stringMatching(/TS2322/),
        }),
      )
    },
  )

  it.each(['jsx', 'tsx'])(
    'checks actual component props and syntax in %s',
    async (language) => {
      write(
        'src/index.ts',
        'export function Counter(props: { count: number; children?: unknown }) { return null }\n',
      )
      const example = (expression: string) =>
        `\`\`\`${language}\nimport { Counter } from '@acme/client'\nconst view = ${expression}\n\`\`\`\n`
      skill(example('<Counter count={3}><span>Ready</span></Counter>'))
      expect(await check()).toMatchObject({ blocks: 1, findings: [] })
      expect((await check()).skipped).toBeUndefined()
      expect(await main(['validate'])).toBe(0)
      skill(example('<Counter count="many" />'))
      expect((await check()).findings).toContainEqual(
        expect.objectContaining({
          line: 10,
          message: expect.stringMatching(/TS2322/),
        }),
      )
      expect(await main(['validate'])).toBe(1)
      skill(example('<Counter count={3}>'))
      expect((await check()).findings).toContainEqual(
        expect.objectContaining({
          line: 10,
          message: expect.stringMatching(/TS17008/),
        }),
      )
    },
  )

  it('checks JSDoc contracts from a JavaScript library instead of skipping it', async () => {
    rmSync(join(root, 'src/index.ts'))
    write(
      'package.json',
      JSON.stringify({
        name: '@acme/client',
        version: '1.0.0',
        exports: './src/index.js',
      }),
    )
    write(
      'src/index.js',
      '/** @param {{ max: number }} options */\nexport function retry(options) { return options.max }\n',
    )
    skill(
      "```javascript\nimport { retry } from '@acme/client'\nretry({ max: 'many' })\n```\n",
    )
    const result = await check()
    expect(result.skipped).toBeUndefined()
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        line: 10,
        message: expect.stringMatching(/TS2322/),
      }),
    )
  })

  it('never executes examples or the library while validating them', async () => {
    write(
      'src/index.ts',
      `${read('src/index.ts')}\nthrow new Error('The validator executed the library')\n`,
    )
    skill(
      "```js\nimport { retry } from '@acme/client'\nimport { writeFileSync } from 'node:fs'\nwriteFileSync('example-executed', 'unsafe')\nretry(() => Promise.resolve(), { max: 3 })\n```\n",
    )
    expect(await check()).toMatchObject({ blocks: 1, findings: [] })
    expect(existsSync(join(root, 'example-executed'))).toBe(false)
  })

  it.each(['js', 'jsx'])(
    'checks a tracked %s entry declared outside src/index',
    async (extension) => {
      rmSync(join(root, 'src'), { recursive: true })
      const entry = `lib/client.${extension}`
      write(
        'package.json',
        JSON.stringify({
          name: '@acme/client',
          ...(extension === 'js'
            ? { exports: { '.': { import: `./${entry}` } } }
            : { main: entry }),
        }),
      )
      write(
        entry,
        '/** @param {{ max: number }} options */\nexport function retry(options) { return options.max }\n',
      )
      execFileSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q'], {
        cwd: root,
      })
      execFileSync('git', ['-c', 'core.fsmonitor=false', 'add', entry], {
        cwd: root,
      })
      skill(
        `\`\`\`${extension}\nimport { retry } from '@acme/client'\nretry({ max: 'many' })\n\`\`\`\n`,
      )
      const result = await check()
      expect(result.skipped).toBeUndefined()
      expect(result.findings).toContainEqual(
        expect.objectContaining({
          line: 10,
          message: expect.stringMatching(/TS2322/),
        }),
      )
    },
  )

  it('keeps nested examples inside a Markdown fence and still checks following prose links', async () => {
    skill(
      '````markdown\n```jsx\nconst view = <Broken />\n```\n[example](not-a-real-link.md)\n`````\n\nSee [missing](missing.md).\n',
    )
    expect(await check()).toMatchObject({
      blocks: 0,
      findings: [
        expect.objectContaining({
          line: 15,
          message: 'Link target not found: missing.md',
        }),
      ],
    })
  })

  it('checks a fence indented under a list item and a fence inside a blockquote', async () => {
    skill(
      [
        '1. Call it with a number:',
        '',
        '    ```ts',
        "    import { retry } from '@acme/client'",
        "    retry(() => fetchItems(), { max: 'many' })",
        '    ```',
        '',
        '> ```ts',
        "> import { retry } from '@acme/client'",
        "> retry(() => fetchItems(), { max: 'lots' })",
        '> ```',
        '',
      ].join('\n'),
    )
    expect(await check()).toMatchObject({
      blocks: 2,
      findings: [
        expect.objectContaining({
          line: 12,
          message: expect.stringContaining('TS2322'),
        }),
        expect.objectContaining({
          line: 17,
          message: expect.stringContaining('TS2322'),
        }),
      ],
    })
  })

  it('checks a fence that opens on the line of its list marker', async () => {
    skill(
      [
        '- ```ts',
        "  import { retry } from '@acme/client'",
        "  retry(() => fetchItems(), { max: 'many' })",
        '  ```',
        '',
      ].join('\n'),
    )
    expect(await check()).toMatchObject({
      blocks: 1,
      findings: [{ message: expect.stringContaining('TS2322') }],
    })
  })

  it('keeps the code of a quoted fence without a space after the marker as written', async () => {
    skill(['>```ts', "> const text: 'y' = `", '> x`', '>```', ''].join('\n'))
    expect((await check()).findings).toEqual([
      expect.objectContaining({
        message: expect.stringContaining('"\\nx"'),
      }),
    ])
  })

  it('reports a removed option, a missing export, and a broken example with the skill line', async () => {
    skill(
      [
        'Intro line.',
        '',
        '```ts',
        "import { retry, backoff } from '@acme/client'",
        '',
        'await retry(() => fetch("/x"), { attempts: 3 })',
        '```',
        '',
        '```tsx',
        'const count: number = "three"',
        '```',
        '',
        '```ts',
        'const broken = {',
        '```',
        '',
      ].join('\n'),
    )
    const findings = (await check()).findings
    expect(findings).toEqual([
      expect.objectContaining({
        line: 11,
        severity: 'error',
        message: expect.stringMatching(/TS2305: .*'backoff'/),
      }),
      expect.objectContaining({
        line: 13,
        severity: 'error',
        message: expect.stringMatching(/TS2353: .*'attempts'/),
      }),
      expect.objectContaining({
        line: 17,
        severity: 'error',
        message: expect.stringMatching(/TS2322/),
      }),
      // An example that does not parse is reported instead of passing unchecked.
      expect.objectContaining({
        line: 21,
        severity: 'error',
        message: expect.stringMatching(/TS1005/),
      }),
    ])
  })

  it('warns on deprecated imports and fails broken relative links', async () => {
    write('skills/retries/references/backoff.md', '# Backoff\n')
    skill(
      [
        'See [backoff](<references/backoff.md#top>), [again](<../retries/references/backoff.md>), and [missing](references/missing.md#top).',
        'External [docs](https://example.com/x) are not checked.',
        '',
        '```ts',
        "import { legacyRetry } from '@acme/client'",
        'legacyRetry()',
        '```',
        '',
      ].join('\n'),
    )
    expect((await check()).findings).toEqual([
      expect.objectContaining({
        line: 8,
        severity: 'error',
        message: 'Link target not found: references/missing.md#top',
      }),
      expect.objectContaining({
        line: 12,
        severity: 'warning',
        message: 'legacyRetry is deprecated: Use retry.',
      }),
    ])
  })

  it('revalidates unchanged skills after an imported source or link target changes', async () => {
    write('src/index.ts', "export { retry } from './retry'\n")
    write(
      'src/retry.ts',
      'export function retry(options: { max: number }): void {}\n',
    )
    write('skills/retries/reference.md', '# Reference\n')
    skill(
      "See [reference](reference.md).\n\n```ts\nimport { retry } from '@acme/client'\nretry({ max: 3 })\n```\n",
    )
    expect(await main(['validate'])).toBe(0)
    write(
      'src/retry.ts',
      'export function retry(options: { max: string }): void {}\n',
    )
    rmSync(join(root, 'skills/retries/reference.md'))
    expect(await main(['validate'])).toBe(1)
    const errors = vi.mocked(console.error).mock.calls.flat().join('\n')
    expect(errors).toContain('TS2322')
    expect(errors).toContain('Link target not found: reference.md')
  })

  it.each(['__proto__', 'constructor'])(
    'accepts %s as a library name without crashing',
    async (library) => {
      write('package.json', JSON.stringify({ name: library, version: '1.0.0' }))
      skill(
        `\`\`\`ts\nimport { retry } from '${library}'\nretry(() => fetchItems(), { max: 3 })\n\`\`\`\n`,
      )
      expect(await main(['validate'])).toBe(0)
    },
  )

  it('uses tracked hand-written declarations and maps build output back to source', async () => {
    execFileSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q'], {
      cwd: root,
    })
    write('.gitignore', 'dist/\n')
    write('dist/index.d.ts', 'export declare function retry(): void\n')
    write('package.json', '{"name":"@acme/client","types":"dist/index.d.ts"}\n')
    skill(
      "```ts\nimport { retry } from '@acme/client'\nawait retry(() => Promise.resolve(), { max: 3 })\n```\n",
    )
    // dist/ is ignored, so src/index.ts stands in and the call typechecks.
    expect((await check()).findings).toEqual([])
    write('types/index.d.ts', 'export declare function retry(): void\n')
    write(
      'package.json',
      '{"name":"@acme/client","types":"types/index.d.ts"}\n',
    )
    execFileSync('git', ['-c', 'core.fsmonitor=false', 'add', 'types'], {
      cwd: root,
    })
    // A tracked declaration file is the public surface, and the call no longer fits it.
    expect((await check()).findings).toEqual([
      expect.objectContaining({
        line: 10,
        message: expect.stringMatching(/TS2554/),
      }),
    ])
  })

  it('skips a no-check example and requires an expect-error example to fail', async () => {
    const example = (info: string, max: string) =>
      `\`\`\`${info}\nimport { retry } from '@acme/client'\nretry(async () => 1, { max: ${max} })\n\`\`\`\n`
    const findings = async (body: string) => {
      skill(body)
      return (await check()).findings
    }

    expect(
      await findings('```ts no-check\nreadonly retries = retry(\n```\n'),
    ).toEqual([])
    expect(await findings(example('ts expect-error', "'many'"))).toEqual([])
    expect(await findings(example('ts expect-error=TS2322', "'many'"))).toEqual(
      [],
    )
    expect(
      await findings(example('ts expect-error="TS2322"', "'many'")),
    ).toEqual([])
    expect(await findings(example('ts expect-error', '1'))).toEqual([
      {
        file: 'skills/retries/SKILL.md',
        line: 8,
        message:
          'Expected an error, but the example compiles. Remove expect-error or correct the example.',
        severity: 'error',
      },
    ])
    expect(await findings(example('ts expect-error=TS2345', "'many'"))).toEqual(
      [
        expect.objectContaining({
          line: 8,
          message: 'Expected TS2345, but the example reported TS2322.',
        }),
      ],
    )
    expect(await findings(example('ts expect-error=TS2322', '1'))).toEqual([
      expect.objectContaining({
        line: 8,
        message: 'Expected TS2322, but the example compiles.',
      }),
    ])
  })

  it('checks each example on its own when one run shares a cache', async () => {
    const cache = {}
    const run = (max: string) =>
      checkSkillBlocks({
        root,
        packageDir: root,
        library: '@acme/client',
        cache,
        skills: [
          {
            file: 'skills/retries/SKILL.md',
            content: `\`\`\`ts\nimport { retry } from '@acme/client'\nretry(async () => 1, { max: ${max} })\n\`\`\`\n`,
          },
        ],
      })
    expect((await run('1')).findings).toEqual([])
    expect((await run("'many'")).findings).toEqual([
      expect.objectContaining({
        line: 3,
        message: expect.stringMatching(/TS2322/),
      }),
    ])
    expect((await run('2')).findings).toEqual([])
  })

  it('checks imports from sibling workspace packages against their own source', async () => {
    write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
    write('packages/client/package.json', '{"name":"@acme/client"}\n')
    write(
      'packages/client/src/index.ts',
      "import type { Adapter } from '@acme/adapter'\nexport function run<A extends Adapter>(options: { adapter: A; model: A['models'][number] }): void {}\n",
    )
    write('packages/adapter/package.json', '{"name":"@acme/adapter"}\n')
    write(
      'packages/adapter/src/index.ts',
      "export interface Adapter { models: ReadonlyArray<string> }\nexport function openai(): { models: readonly ['gpt-5'] } { return { models: ['gpt-5'] } }\n",
    )
    write(
      'packages/client/skills/run/SKILL.md',
      [
        '---',
        'name: run',
        'description: Use when running.',
        '---',
        '```ts',
        "import { run } from '@acme/client'",
        "import { openai, anthropic } from '@acme/adapter'",
        "run({ adapter: openai(), model: 'gpt-9000' })",
        '```',
        '',
      ].join('\n'),
    )
    const findings = (
      await checkSkillBlocks({
        root,
        packageDir: join(root, 'packages/client'),
        library: '@acme/client',
        skills: [
          {
            file: 'packages/client/skills/run/SKILL.md',
            content: readFileSync(
              join(root, 'packages/client/skills/run/SKILL.md'),
              'utf8',
            ),
          },
        ],
      })
    ).findings
    expect(findings).toEqual([
      expect.objectContaining({
        line: 7,
        message: expect.stringMatching(/TS2305: .*'anthropic'/),
      }),
      expect.objectContaining({
        line: 8,
        message: expect.stringMatching(/TS2322: .*gpt-9000/),
      }),
    ])
  })

  it('ignores links inside fenced examples and checks a skill that documents a sibling package', async () => {
    write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
    write('packages/client/package.json', '{"name":"@acme/client"}\n')
    write('packages/client/src/index.ts', 'export const client = 1\n')
    write('packages/adapter/package.json', '{"name":"@acme/adapter"}\n')
    write(
      'packages/adapter/src/index.ts',
      'export function openai(): void {}\n',
    )
    write(
      'packages/client/skills/adapters/SKILL.md',
      [
        '---',
        'name: adapters',
        'description: Use when choosing an adapter.',
        'metadata:',
        '  library: "@acme/adapter"',
        '---',
        '```md',
        'A [link inside an example](does-not-exist.md) is not checked.',
        '```',
        '```ts',
        "import { openai, gemini } from '@acme/adapter'",
        '```',
        '',
      ].join('\n'),
    )
    const findings = (
      await checkSkillBlocks({
        root,
        packageDir: join(root, 'packages/client'),
        library: '@acme/adapter',
        skills: [
          {
            file: 'packages/client/skills/adapters/SKILL.md',
            content: readFileSync(
              join(root, 'packages/client/skills/adapters/SKILL.md'),
              'utf8',
            ),
          },
        ],
      })
    ).findings
    expect(findings).toEqual([
      expect.objectContaining({
        line: 11,
        message: expect.stringMatching(/TS2305: .*'gemini'/),
      }),
    ])
  })

  it('uses a tracked declaration of a sibling package that is its own git repository', async () => {
    write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
    write('packages/client/package.json', '{"name":"@acme/client"}\n')
    write('packages/client/src/index.ts', 'export const client = 1\n')
    write(
      'packages/adapter/package.json',
      '{"name":"@acme/adapter","types":"types/index.d.ts"}\n',
    )
    write(
      'packages/adapter/src/index.ts',
      'export function openai(): void {}\nexport function gemini(): void {}\n',
    )
    write(
      'packages/adapter/types/index.d.ts',
      'export declare function openai(): void\n',
    )
    execFileSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q'], {
      cwd: root,
    })
    execFileSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q'], {
      cwd: join(root, 'packages/adapter'),
    })
    execFileSync('git', ['-c', 'core.fsmonitor=false', 'add', 'types'], {
      cwd: join(root, 'packages/adapter'),
    })
    write(
      'packages/client/skills/adapters/SKILL.md',
      [
        '---',
        'name: adapters',
        'description: Use when choosing an adapter.',
        '---',
        '```ts',
        "import { openai, gemini } from '@acme/adapter'",
        '```',
        '',
      ].join('\n'),
    )
    const findings = (
      await checkSkillBlocks({
        root,
        packageDir: join(root, 'packages/client'),
        library: '@acme/adapter',
        skills: [
          {
            file: 'packages/client/skills/adapters/SKILL.md',
            content: read('packages/client/skills/adapters/SKILL.md'),
          },
        ],
      })
    ).findings
    expect(findings).toEqual([
      expect.objectContaining({
        line: 6,
        message: expect.stringMatching(/TS2305: .*'gemini'/),
      }),
    ])
  })

  it('skips typechecking with a reason when TypeScript or a type entry is unavailable', async () => {
    skill("```ts\nimport { retry } from '@acme/client'\n```\n")
    expect(
      (
        await checkSkillBlocks(
          {
            root,
            packageDir: root,
            library: '@acme/client',
            skills: [
              {
                file: 'skills/retries/SKILL.md',
                content: readFileSync(
                  join(root, 'skills/retries/SKILL.md'),
                  'utf8',
                ),
              },
            ],
          },
          null,
        )
      ).skipped,
    ).toMatch(/TypeScript is not installed/)
    expect(
      (
        await checkSkillBlocks(
          {
            root,
            packageDir: root,
            library: '@acme/client',
            skills: [
              {
                file: 'skills/retries/SKILL.md',
                content: read('skills/retries/SKILL.md'),
              },
            ],
          },
          { version: '4.9.5', versionMajorMinor: '4.9' } as never,
        )
      ).skipped,
    ).toMatch(/TypeScript 4\.9\.5 is installed; 5\.0 or newer/)
    rmSync(join(root, 'src'), { recursive: true })
    expect((await check()).skipped).toMatch(
      /no type entry found for @acme\/client/,
    )
  })

  it('fails validate on a broken example and reports compile status on pending reviews', async () => {
    skill(
      "```ts\nimport { retry } from '@acme/client'\nawait retry(() => Promise.resolve(), { max: 'many' })\n```\n",
    )
    expect(await main(['validate'])).toBe(1)
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain(
      `${join('skills', 'retries', 'SKILL.md')}:10: TS2322`,
    )
    skill(
      "```ts\nimport { retry } from '@acme/client'\nawait retry(() => Promise.resolve(), { max: 3 })\n```\n",
    )
    expect(await main(['validate'])).toBe(0)
    execFileSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q'], {
      cwd: root,
    })
    expect(await main(['maintainer', 'setup'])).toBe(0)
    execFileSync('git', ['-c', 'core.fsmonitor=false', 'add', '.'], {
      cwd: root,
    })
    execFileSync(
      'git',
      [
        '-c',
        'core.fsmonitor=false',
        '-c',
        'user.name=T',
        '-c',
        'user.email=t@e',
        'commit',
        '-qm',
        'init',
      ],
      { cwd: root },
    )
    write(
      'src/index.ts',
      read('src/index.ts').replace(
        'max: number',
        'max: number; delay?: number',
      ),
    )
    execFileSync(
      'git',
      [
        '-c',
        'core.fsmonitor=false',
        '-c',
        'user.name=T',
        '-c',
        'user.email=t@e',
        'commit',
        '-qam',
        'add delay',
      ],
      { cwd: root },
    )
    vi.mocked(console.log).mockClear()
    expect(await main(['maintainer', 'status'])).toBe(0)
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain(
      'Review skill skills/retries/SKILL.md: changed src/index.ts; examples still compile',
    )
    const descriptions = vi.spyOn(blockChecks, 'describeSkillExamples')
    const checks = vi.spyOn(blockChecks, 'checkSkillBlocks')
    expect(await main(['maintainer', 'check'])).toBe(1) // pending source review
    expect(checks).toHaveBeenCalledTimes(1)
    expect(descriptions).not.toHaveBeenCalled()
    checks.mockClear()
    write(
      'src/index.ts',
      read('src/index.ts').replace('max: number', 'max: string'),
    )
    vi.mocked(console.error).mockClear()
    expect(await main(['maintainer', 'check'])).toBe(1)
    expect(checks).toHaveBeenCalledTimes(1)
    expect(descriptions).not.toHaveBeenCalled()
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain(
      'TS2322',
    )
    expect(existsSync(join(root, '.intent/skill-examples'))).toBe(false)
  })
})

it('checks prose links without loading TypeScript', async () => {
  write('node_modules/typescript/package.json', '{"main":"index.cjs"}\n')
  write(
    'node_modules/typescript/index.cjs',
    "require('node:fs').writeFileSync('typescript-loaded', '')\n",
  )
  skill('See [missing](missing.md).\n')
  expect((await check()).findings).toEqual([
    expect.objectContaining({ message: 'Link target not found: missing.md' }),
  ])
  expect(existsSync(join(root, 'typescript-loaded'))).toBe(false)
})

it('reads links with brackets in the text, a single-quoted title, and a percent-encoded path', async () => {
  write('skills/retries/my notes.md', '# Notes\n')
  skill(
    [
      'See [the [1] notes](references/gone.md).',
      "See [notes](references/lost.md 'Notes').",
      'See [notes](my%20notes.md).',
      'See [![diagram](assets/none.png)](references/none.md).',
      '',
    ].join('\n'),
  )
  expect((await check()).findings).toEqual([
    expect.objectContaining({
      line: 8,
      message: 'Link target not found: references/gone.md',
    }),
    expect.objectContaining({
      line: 9,
      message: 'Link target not found: references/lost.md',
    }),
    expect.objectContaining({
      line: 11,
      message: 'Link target not found: references/none.md',
    }),
    expect.objectContaining({
      line: 11,
      message: 'Link target not found: assets/none.png',
    }),
  ])
})

it('does not let a lone backtick hide a link in the next list item', async () => {
  skill('- Leave a 5` gap.\n- See [missing](missing.md) and `retry`.\n')
  expect((await check()).findings).toEqual([
    expect.objectContaining({
      line: 9,
      message: 'Link target not found: missing.md',
    }),
  ])
})

it('leaves a fence inside an indented code block unchecked', async () => {
  skill(
    [
      'Indent a fence by four spaces to show it as code:',
      '',
      '    ```ts',
      "    import { retry } from '@acme/client'",
      "    retry(() => fetchItems(), { max: 'many' })",
      '    ```',
      '',
    ].join('\n'),
  )
  expect(await check()).toMatchObject({ blocks: 0, findings: [] })
})

it('ends an unclosed fence with its list item and checks the links after it', async () => {
  skill(
    [
      '- Start with:',
      '',
      '    ```ts',
      '    const count = 1',
      '',
      'See [missing](missing.md).',
      '',
    ].join('\n'),
  )
  expect(await check()).toMatchObject({
    blocks: 1,
    findings: [{ line: 13, message: 'Link target not found: missing.md' }],
  })
})

it('ends an unclosed fence with its blockquote and checks the links after it', async () => {
  skill(
    ['> ```ts', '> const count = 1', '', 'See [missing](missing.md).', ''].join(
      '\n',
    ),
  )
  expect(await check()).toMatchObject({
    blocks: 1,
    findings: [{ line: 11, message: 'Link target not found: missing.md' }],
  })
})

it('checks a link after a blockquote fence nested in a list item', async () => {
  skill(
    [
      '- Item:',
      '',
      '    > ~~~text',
      '    > example',
      '> [missing](missing.md)',
      '',
    ].join('\n'),
  )
  expect((await check()).findings).toEqual([
    expect.objectContaining({ message: 'Link target not found: missing.md' }),
  ])
})

it('checks a link after a fence that follows a list item at indent 2', async () => {
  skill(['- Item', '', '  ~~~text', '', '[missing](missing.md)', ''].join('\n'))
  expect((await check()).findings).toEqual([
    expect.objectContaining({ message: 'Link target not found: missing.md' }),
  ])
})

it('checks a link in a block quote after a stray backtick', async () => {
  skill('A stray `.\n> [missing](missing.md) and `code`.\n')
  expect((await check()).findings).toEqual([
    expect.objectContaining({ message: 'Link target not found: missing.md' }),
  ])
})

it('does not read an escaped backtick as a code span opener', async () => {
  skill('Escaped \\` [missing](missing.md) \\`.\n')
  expect((await check()).findings).toEqual([
    expect.objectContaining({ message: 'Link target not found: missing.md' }),
  ])
})

it('reads a destination with balanced parentheses', async () => {
  write('skills/retries/docs/a(b).md', '# A\n')
  skill('See [x](docs/a(b).md).\n')
  expect((await check()).findings).toEqual([])
})

it('reads a link whose title holds escaped quotes', async () => {
  skill('See [x](missing.md "A \\"quoted\\" title").\n')
  expect((await check()).findings).toEqual([
    expect.objectContaining({ message: 'Link target not found: missing.md' }),
  ])
})

it('reads a destination with spaces inside the parentheses', async () => {
  skill('See [x]( missing.md ) and [y](other.md ).\n')
  expect((await check()).findings).toEqual([
    expect.objectContaining({ message: 'Link target not found: missing.md' }),
    expect.objectContaining({ message: 'Link target not found: other.md' }),
  ])
})

it('rejects links that leave the package, even when the target exists', async () => {
  write('docs/guide.md', '# Guide\n')
  write('packages/client/README.md', '# Client\n')
  write(
    'packages/client/skills/run/SKILL.md',
    [
      '---',
      'name: run',
      'description: Use when running.',
      '---',
      'See the [guide](../../../../docs/guide.md#setup).',
      'See the [readme](../../README.md).',
      'See [missing](references/missing.md).',
      'See the [missing guide](../../../../docs/missing.md).',
      '',
    ].join('\n'),
  )
  expect(
    (
      await checkSkillBlocks({
        root,
        packageDir: join(root, 'packages/client'),
        library: '@acme/client',
        skills: [
          {
            file: 'packages/client/skills/run/SKILL.md',
            content: read('packages/client/skills/run/SKILL.md'),
          },
        ],
      })
    ).findings,
  ).toEqual([
    expect.objectContaining({
      line: 5,
      severity: 'error',
      message:
        'Link target is outside the package: ../../../../docs/guide.md#setup',
    }),
    expect.objectContaining({
      line: 7,
      severity: 'error',
      message: 'Link target not found: references/missing.md',
    }),
    expect.objectContaining({
      line: 8,
      severity: 'error',
      message:
        'Link target is outside the package: ../../../../docs/missing.md',
    }),
  ])
})

it('skips typechecking with a reason when TypeScript 7 has no compiler API Intent can use', async () => {
  fakeTypeScript7()
  skill(
    "```ts\nimport { retry } from '@acme/client'\nawait retry(() => Promise.resolve(), { max: 3 })\n```\n",
  )
  expect((await check()).skipped).toBe(
    'TypeScript 7.0.2 has no compiler API that Intent can use; install @typescript/typescript6 beside it',
  )
  expect(await main(['validate'])).toBe(0)
  expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain(
    'Skill code blocks were not typechecked: TypeScript 7.0.2 has no compiler API that Intent can use',
  )
  expect(
    await describeSkillExamples(root, ['skills/retries/SKILL.md']),
  ).toEqual(new Map())
})

it('skips typechecking with a reason when the TypeScript 7 compiler API fails', async () => {
  fakeTypeScript7({ nativeApi: true })
  skill(
    "```ts\nimport { retry } from '@acme/client'\nawait retry(() => Promise.resolve(), { max: 3 })\n```\n",
  )
  expect((await check()).skipped).toBe(
    'TypeScript 7.0.2 could not check the examples: API changed',
  )
  expect(await main(['validate'])).toBe(0)
})

it('checks examples with @typescript/typescript6 installed beside TypeScript 7', async () => {
  fakeTypeScript7({ typescript6: true })
  skill(
    "```ts\nimport { retry } from '@acme/client'\nawait retry(() => Promise.resolve(), { max: 'many' })\n```\n",
  )
  expect((await check()).skipped).toBeUndefined()
  expect(await main(['validate'])).toBe(1)
  expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain(
    `${join('skills', 'retries', 'SKILL.md')}:10: TS2322`,
  )
})

it('names the cause when the installed TypeScript fails to load', async () => {
  write('node_modules/typescript/package.json', '{"main":"index.cjs"}\n')
  write(
    'node_modules/typescript/index.cjs',
    "throw new Error('incomplete install')\n",
  )
  skill("```ts\nimport { retry } from '@acme/client'\n```\n")
  expect(await main(['validate'])).toBe(1)
  expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toMatch(
    /^Cannot load typescript from .*index\.cjs: incomplete install$/,
  )
})

it('names the cause when @typescript/typescript6 fails to load beside TypeScript 7', async () => {
  fakeTypeScript7()
  write(
    'node_modules/@typescript/typescript6/package.json',
    '{"name":"@typescript/typescript6","main":"index.cjs"}\n',
  )
  write(
    'node_modules/@typescript/typescript6/index.cjs',
    "throw new Error('incomplete install')\n",
  )
  skill("```ts\nimport { retry } from '@acme/client'\n```\n")
  expect(await main(['validate'])).toBe(1)
  expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toMatch(
    /^Cannot load @typescript\/typescript6 from .*index\.cjs: incomplete install$/,
  )
})

it('checks examples against a hand-written declaration entry outside a Git checkout', async () => {
  rmSync(join(root, 'src'), { recursive: true })
  write('types/main.d.ts', 'export declare function retry(): void\n')
  write('package.json', '{"name":"@acme/client","types":"types/main.d.ts"}\n')
  skill(
    "```ts\nimport { retry } from '@acme/client'\nawait retry(() => Promise.resolve(), { max: 3 })\n```\n",
  )
  expect(await main(['validate'])).toBe(1)
  expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain(
    `${join('skills', 'retries', 'SKILL.md')}:10: TS2554`,
  )
})

it('never hands a source file built by one compiler to another when a run shares a cache', async () => {
  const compiler = createRequire(import.meta.url)('typescript') as typeof TS
  const built: Array<string> = []
  const otherCompiler: typeof TS = {
    ...compiler,
    createSourceFile(...args: Parameters<typeof TS.createSourceFile>) {
      built.push(args[0])
      return compiler.createSourceFile(...args)
    },
  }
  const cache = {}
  const run = (ts: typeof TS) =>
    checkSkillBlocks(
      {
        root,
        packageDir: root,
        library: '@acme/client',
        cache,
        skills: [
          {
            file: 'skills/retries/SKILL.md',
            content:
              "```ts\nimport { retry } from '@acme/client'\nretry(async () => 1, { max: 1 })\n```\n",
          },
        ],
      },
      ts,
    )
  await run(compiler)
  await run(otherCompiler)
  expect(built.some((path) => path.endsWith('/src/index.ts'))).toBe(true)
})

it('typechecks against the library files once when --set-version validates a second time', async () => {
  skill(
    "```ts\nimport { retry } from '@acme/client'\nawait retry(() => Promise.resolve(), { max: 3 })\n```\n",
  )
  const compiler = linkTypeScript6()
  const libraryReads = vi.spyOn(compiler.sys, 'readFile')

  expect(await main(['validate', '--set-version', '2.0.0'])).toBe(0)

  expect(
    libraryReads.mock.calls.filter(([path]) => path.endsWith('/lib.es5.d.ts')),
  ).toHaveLength(1)
  expect(read('skills/retries/SKILL.md')).toContain('library_version: 2.0.0')
})

it('asks Git for each workspace package entry once across both validation runs', async () => {
  linkTypeScript6()
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  for (const name of ['alpha', 'beta']) {
    write(
      `packages/${name}/package.json`,
      JSON.stringify({ name: `@acme/${name}`, types: 'src/index.ts' }),
    )
    write(`packages/${name}/src/index.ts`, 'export {}\n')
    write(
      `packages/${name}/skills/core/SKILL.md`,
      `---\nname: core\ndescription: Use when testing.\n---\n\`\`\`ts\nconst value = 1\n\`\`\`\n`,
    )
  }
  vi.mocked(execFileSync).mockClear()

  expect(await main(['validate', '--set-version', '2.0.0'])).toBe(0)

  const lookups = vi
    .mocked(execFileSync)
    .mock.calls.filter(([, args]) => args?.includes('ls-files'))
  expect(lookups).toHaveLength(2)
})

it('checks each package against its own workspace when one run shares a cache', async () => {
  const cache = {}
  const run = (workspace: string) =>
    checkSkillBlocks({
      root: join(root, workspace),
      packageDir: join(root, workspace, 'packages/client'),
      library: '@acme/adapter',
      cache,
      skills: [
        {
          file: 'packages/client/skills/run/SKILL.md',
          content:
            "```ts\nimport { openai } from '@acme/adapter'\nopenai()\n```\n",
        },
      ],
    })
  for (const workspace of ['first', 'second']) {
    write(`${workspace}/pnpm-workspace.yaml`, 'packages:\n  - packages/*\n')
    write(
      `${workspace}/packages/client/package.json`,
      '{"name":"@acme/client"}\n',
    )
    write(`${workspace}/packages/client/src/index.ts`, 'export const a = 1\n')
  }
  write('first/packages/other/package.json', '{"name":"@acme/other"}\n')
  write('first/packages/other/src/index.ts', 'export const other = 1\n')
  write('second/packages/adapter/package.json', '{"name":"@acme/adapter"}\n')
  write(
    'second/packages/adapter/src/index.ts',
    'export function openai(): void {}\n',
  )
  await run('first')
  expect((await run('second')).findings).toEqual([])
})

it('checks sibling workspace imports when validate runs from outside the workspace', async () => {
  write('repo/package.json', '{"private":true}\n')
  write('repo/pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  write('repo/packages/client/package.json', '{"name":"@acme/client"}\n')
  write('repo/packages/client/src/index.ts', 'export const client = 1\n')
  write('repo/packages/adapter/package.json', '{"name":"@acme/adapter"}\n')
  write(
    'repo/packages/adapter/src/index.ts',
    'export function openai(): void {}\n',
  )
  write(
    'repo/packages/client/skills/adapters/SKILL.md',
    [
      '---',
      'name: adapters',
      'description: Use when choosing an adapter.',
      '---',
      '```ts',
      "import { openai, gemini } from '@acme/adapter'",
      '```',
      '',
    ].join('\n'),
  )
  expect(
    await main(['validate', join(root, 'repo/packages/client/skills')]),
  ).toBe(1)
  expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toMatch(
    /SKILL\.md:6: TS2305: .*'gemini'/,
  )
})

function read(path: string) {
  return readFileSync(join(root, path), 'utf8')
}

// Pins the fixture to this repository's TypeScript 6, whatever sits above the
// temporary directory, and returns that compiler.
function linkTypeScript6(): typeof TS {
  const load = createRequire(import.meta.url)
  mkdirSync(join(root, 'node_modules'), { recursive: true })
  symlinkSync(
    dirname(load.resolve('typescript/package.json')),
    join(root, 'node_modules', 'typescript'),
    'junction',
  )
  return load('typescript') as typeof TS
}

// Links the TypeScript 7 devDependency in as the fixture's own typescript.
// The typescript7 alias also links TypeScript 7's tsc into this package's
// .bin, so test:types runs the workspace's TypeScript 6 by path.
function linkTypeScript7() {
  mkdirSync(join(root, 'node_modules'), { recursive: true })
  symlinkSync(
    dirname(createRequire(import.meta.url).resolve('typescript7/package.json')),
    join(root, 'node_modules', 'typescript'),
    'junction',
  )
}

// A TypeScript 7 package root exports only its version. `nativeApi` adds the
// unstable compiler entries with an API that fails to start, and the
// @typescript/typescript6 stand-in re-exports this repository's TypeScript 6.
function fakeTypeScript7(
  options: { nativeApi?: boolean; typescript6?: boolean } = {},
) {
  const native = ['async', 'ast', 'ast/is', 'ast/scanner'].map((entry) => [
    `./unstable/${entry}`,
    './native.mjs',
  ])
  write(
    'node_modules/typescript/package.json',
    JSON.stringify({
      name: 'typescript',
      version: '7.0.2',
      exports: {
        '.': './version.cjs',
        ...(options.nativeApi ? Object.fromEntries(native) : {}),
      },
    }),
  )
  write(
    'node_modules/typescript/version.cjs',
    "exports.version = '7.0.2'\nexports.versionMajorMinor = '7.0'\n",
  )
  if (options.nativeApi)
    write(
      'node_modules/typescript/native.mjs',
      "export class API { constructor() { throw new Error('API changed') } }\n",
    )
  if (!options.typescript6) return
  write(
    'node_modules/@typescript/typescript6/package.json',
    '{"name":"@typescript/typescript6","main":"index.cjs"}\n',
  )
  write(
    'node_modules/@typescript/typescript6/index.cjs',
    `module.exports = require(${JSON.stringify(createRequire(import.meta.url).resolve('typescript'))})\n`,
  )
}
