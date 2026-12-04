import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { confirm, isCancel, text } from '@clack/prompts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { main } from '../src/cli.js'
import { createReviewPrompts } from '../src/review/prompts.js'
import { createReview, recordReview } from '../src/review/review.js'
import type { ReviewPrompts } from '../src/review/interactive.js'
import type { ClackReviewRuntime } from '../src/review/prompts.js'

// These tests run maintainer commands against real Git repositories.
vi.setConfig({ testTimeout: 30_000 })

let root: string
let cwd: string
// The copied caller delegates to this reusable workflow, which holds the steps.
const workflowPath = fileURLToPath(
  new URL('../../../.github/workflows/check-skills.yml', import.meta.url),
)
beforeEach(() => {
  cwd = process.cwd()
  root = mkdtempSync(join(tmpdir(), 'intent-review-workflow-'))
  process.chdir(root)
  execFileSync('git', ['init', '-q'])
  writeFileSync('package.json', '{"name":"review-fixture","version":"1.0.0"}\n')
  execFileSync('git', ['add', 'package.json'])
  execFileSync('git', [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'fixture',
  ])
})
afterEach(() => {
  process.chdir(cwd)
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

it('records confirmed interactive outcomes through the existing review checks', async () => {
  writeFileSync('new-api.ts', 'export const enabled = true\n')
  const reviewItem = vi.fn(() =>
    Promise.resolve({
      outcome: 'no-change' as const,
      reason: 'The internal flag does not change the documented API.',
      evidence: ['Inspected new-api.ts and the supported developer tasks.'],
    }),
  )
  const confirm = vi.fn(() => Promise.resolve(true))
  expect(
    await main(['maintainer', 'review', '--interactive'], {
      isTTY: true,
      isCI: false,
      reviewPrompts: { reviewItem, confirm },
    }),
  ).toBe(0)
  expect(reviewItem).toHaveBeenCalledOnce()
  expect(confirm).toHaveBeenCalledOnce()
  const state = JSON.parse(readFileSync('.intent/review-state.json', 'utf8'))
  expect(state.items['source:new-api.ts']).toMatchObject({
    outcome: 'no-change',
    reason: 'The internal flag does not change the documented API.',
  })
  expect(createReview(root).items).toEqual([])
})

it('records every pending item in one command with the reviewed files as evidence', async () => {
  writeFileSync('new-api.ts', 'export const enabled = true\n')
  expect(
    await main(['maintainer', 'review', '--unchanged', 'internal flag only']),
  ).toBe(0)
  const state = JSON.parse(readFileSync('.intent/review-state.json', 'utf8'))
  expect(state.items['source:new-api.ts']).toMatchObject({
    outcome: 'no-change',
    reason: 'internal flag only',
    evidence: [expect.stringMatching(/^Changed: new-api\.ts at [a-f0-9]{40}$/)],
  })
  expect(createReview(root).items).toEqual([])
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  expect(
    await main(['maintainer', 'review', '--updated', 'nothing pending']),
  ).toBe(1)
  expect(errorSpy.mock.calls.flat().join('\n')).toContain(
    'Nothing is pending review',
  )
})

it('writes the GitHub review body with the detected package manager', async () => {
  writeFileSync('pnpm-lock.yaml', 'lockfileVersion: 9\n')
  writeFileSync('new-api.ts', 'export const enabled = true\n')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  expect(await main(['review', '--github-review'])).toBe(0)
  const body = readFileSync('pr-body.md', 'utf8')
  expect(body).toContain('`pnpm exec intent maintainer review --json`')
})

it('writes the GitHub review body with the Yarn 2 and later command', async () => {
  writeFileSync(
    'package.json',
    '{"name":"review-fixture","version":"1.0.0","packageManager":"yarn@4.18.1"}\n',
  )
  writeFileSync('new-api.ts', 'export const enabled = true\n')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  expect(await main(['review', '--github-review'])).toBe(0)
  const body = readFileSync('pr-body.md', 'utf8')
  expect(body).toContain('`yarn exec intent maintainer review --json`')
  expect(body).not.toContain('--silent')
})

it('rejects a one-shot outcome without a reason or combined with other modes', async () => {
  writeFileSync('new-api.ts', 'export const enabled = true\n')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  for (const args of [
    ['--unchanged', ' '],
    ['--unchanged', 'a', '--updated', 'b'],
    ['--updated', 'a', '--json'],
    ['--unchanged', 'a', '--interactive'],
  ])
    expect(await main(['maintainer', 'review', ...args])).toBe(1)
  expect(existsSync('.intent/review-state.json')).toBe(false)
})

it('keeps interactive cancellation and CI read-only', async () => {
  writeFileSync('new-api.ts', 'export const enabled = true\n')
  const reviewItem = vi.fn(() => Promise.resolve(null))
  const confirm = vi.fn(() => Promise.resolve(false))
  const runtime = {
    isTTY: true,
    isCI: false,
    reviewPrompts: { reviewItem, confirm },
  }
  expect(await main(['maintainer', 'review', '--interactive'], runtime)).toBe(0)
  expect(existsSync('.intent')).toBe(false)
  reviewItem.mockClear()
  expect(
    await main(['maintainer', 'review', '--interactive'], {
      ...runtime,
      isCI: true,
    }),
  ).toBe(1)
  expect(reviewItem).not.toHaveBeenCalled()
  expect(confirm).not.toHaveBeenCalled()
  expect(existsSync('.intent')).toBe(false)
})

it('shows mapped guidance and source changes while leaving unresolved items pending', async () => {
  writeFileSync('new-api.ts', 'export const enabled = true\n')
  writeFileSync('other-api.ts', 'export const pending = true\n')
  mkdirSync('skills/query', { recursive: true })
  writeFileSync(
    'skills/query/SKILL.md',
    '---\nname: query\ndescription: Query\nsources: [new-api.ts]\n---\nUse the enabled flag.\n',
  )
  const reviewItem: ReviewPrompts['reviewItem'] = (item, inspect) => {
    if (item.kind !== 'skill') return Promise.resolve({ outcome: 'unresolved' })
    expect(inspect('guidance')).toContain('Use the enabled flag.')
    expect(inspect('changes')).toContain('export const enabled = true')
    return Promise.resolve({
      outcome: 'updated',
      reason: 'Guidance matches the enabled flag.',
      evidence: ['Read new-api.ts: enabled is true.'],
    })
  }
  expect(
    await main(['maintainer', 'review', '--interactive'], {
      isTTY: true,
      isCI: false,
      reviewPrompts: {
        reviewItem,
        confirm: () => Promise.resolve(true),
      },
    }),
  ).toBe(0)
  expect(createReview(root).items.map((item) => item.id)).toEqual([
    'source:other-api.ts',
  ])
})

it('rejects interactive decisions after source edits without recording partial outcomes', async () => {
  writeFileSync('new-api.ts', 'export const enabled = true\n')
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  expect(
    await main(['maintainer', 'review', '--interactive'], {
      isTTY: true,
      isCI: false,
      reviewPrompts: {
        reviewItem: () =>
          Promise.resolve({
            outcome: 'no-change',
            reason: 'Inspected the flag.',
            evidence: ['new-api.ts: enabled is true.'],
          }),
        confirm: () => {
          writeFileSync('new-api.ts', 'export const enabled = false\n')
          return Promise.resolve(true)
        },
      },
    }),
  ).toBe(1)
  expect(error.mock.calls.flat().join('\n')).toContain(
    'changed since this report',
  )
  expect(existsSync('.intent/review-state.json')).toBe(false)
})

it('requires evidence and rejects mixed interactive output modes', async () => {
  writeFileSync('new-api.ts', 'export const enabled = true\n')
  const runtime = {
    isTTY: true,
    isCI: false,
    reviewPrompts: {
      reviewItem: () =>
        Promise.resolve({
          outcome: 'no-change' as const,
          reason: '',
          evidence: [],
        }),
      confirm: () => Promise.resolve(true),
    },
  }
  expect(await main(['maintainer', 'review', '--interactive'], runtime)).toBe(1)
  expect(
    await main(['maintainer', 'review', '--interactive', '--json'], runtime),
  ).toBe(1)
  expect(existsSync('.intent/review-state.json')).toBe(false)
})

it('writes release reminders for unreviewed source and none after a recorded outcome', async () => {
  writeFileSync('new-api.ts', 'export const enabled = true\n')
  expect(await main(['review', '--github-review'])).toBe(0)
  expect(JSON.parse(readFileSync('review-items.json', 'utf8'))[0].type).toBe(
    'unmapped-change',
  )
  expect(readFileSync('pr-body.md', 'utf8')).toContain('new-api.ts')
  rmSync('review-items.json')
  rmSync('pr-body.md')
  const report = createReview(root)
  report.items[0]!.outcome = 'out-of-scope'
  report.items[0]!.reason = 'Internal fixture setup, no public developer task.'
  report.items[0]!.evidence = ['new-api.ts']
  recordReview(root, report)
  expect(await main(['review', '--github-review'])).toBe(0)
  expect(JSON.parse(readFileSync('review-items.json', 'utf8'))).toEqual([])
  expect(existsSync('pr-body.md')).toBe(false)
})

it('keeps corrupt state visible as a release check failure', async () => {
  mkdirSync('.intent')
  writeFileSync('.intent/review-state.json', 'not json')
  expect(await main(['review', '--github-review'])).toBe(0)
  expect(JSON.parse(readFileSync('review-items.json', 'utf8'))[0].type).toBe(
    'review-check-failed',
  )
  expect(readFileSync('pr-body.md', 'utf8')).toContain('Invalid review state')
})

it('runs the PR gate for maintainer instructions before any review state exists', () => {
  const template = parse(readFileSync(workflowPath, 'utf8')) as {
    jobs: { validate: { steps: Array<{ name: string; run?: string }> } }
  }
  const script = template.jobs.validate.steps.find(
    (step) => step.name === 'Check skills',
  )!.run!
  mkdirSync('bin')
  writeFileSync(
    'bin/intent',
    '#!/bin/sh\nprintf "%s\\n" "$@" > checked-args\n',
    { mode: 0o755 },
  )
  const options = {
    cwd: root,
    env: {
      ...process.env,
      PATH: [join(root, 'bin'), process.env.PATH].join(delimiter),
      INTENT_REVIEW_BASE: 'fixture-base',
    },
  }
  execFileSync('bash', ['-c', script], options)
  expect(readFileSync('checked-args', 'utf8')).toBe(
    'validate\n--github-summary\n',
  )
  writeFileSync('CLAUDE.md', '<!-- intent-maintainer:start -->\n')
  execFileSync('bash', ['-c', script], options)
  expect(readFileSync('checked-args', 'utf8')).toBe(
    'maintainer\ncheck\n--base\nfixture-base\n--github-summary\n',
  )
  rmSync('CLAUDE.md')
  rmSync('checked-args')
  mkdirSync('.intent')
  writeFileSync('.intent/review-state.json', '{}')
  execFileSync('bash', ['-c', script], options)
  expect(existsSync('checked-args')).toBe(true)
})

function inspectChanges() {
  const viewed: Record<string, string> = {}
  const reviewItem: ReviewPrompts['reviewItem'] = (item, inspect) => {
    viewed[item.path] = inspect('changes')
    return Promise.resolve({ outcome: 'unresolved' })
  }
  const confirm = vi.fn(() => Promise.resolve(false))
  return {
    viewed,
    run: () =>
      main(['maintainer', 'review', '--interactive'], {
        isTTY: true,
        isCI: false,
        reviewPrompts: { reviewItem, confirm },
      }),
  }
}

it('shows the changes of a path that contains a colon in interactive review', async () => {
  mkdirSync('docs')
  writeFileSync('docs/note:v2.md', 'colon content\n')
  const { viewed, run } = inspectChanges()

  expect(await run()).toBe(0)
  expect(viewed['docs/note:v2.md']).toContain('colon content')
})

it('shows the changes of an item that lists more paths than one Git command accepts', async () => {
  mkdirSync('src')
  mkdirSync('skills/query', { recursive: true })
  writeFileSync(
    'skills/query/SKILL.md',
    '---\nname: query\ndescription: Query\nsources: [src/**]\n---\nGuidance.\n',
  )
  const names = Array.from(
    { length: 12_000 },
    (_, index) => `${'a'.repeat(190)}-${index}.ts`,
  )
  for (const name of names)
    writeFileSync(`src/${name}`, `export const n = '${name.slice(-8)}'\n`)
  const { viewed, run } = inspectChanges()

  expect(await run()).toBe(0)
  expect(viewed['skills/query/SKILL.md']).toContain(
    "export const n = '11999.ts'",
  )
})

it('prints a size instead of the bytes of an untracked binary or oversized file', async () => {
  writeFileSync('blob.bin', Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]))
  writeFileSync('big.txt', 'a'.repeat(300 * 1024))
  const { viewed, run } = inspectChanges()

  expect(await run()).toBe(0)
  expect(viewed['blob.bin']).toContain('(binary, 5 bytes)')
  expect(viewed['blob.bin']).not.toContain('\u0000')
  expect(viewed['big.txt']).toContain(`(binary, ${300 * 1024} bytes)`)
  expect(viewed['big.txt']).not.toContain('aaaa')
})

it('asks for the reason and the evidence with their own messages', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  let rendered = ''
  output.on('data', (data) => {
    rendered += data.toString()
  })
  // Each entry is typed into the next text prompt: an empty answer first,
  // which the prompt must refuse with its own message, then the real answer.
  const keystrokes = [
    ['\r', 'because\r'],
    ['\r', 'checked\r'],
  ]
  const typeInto: typeof text = (options) => {
    const answer = text({ ...options, input, output })
    const keys = keystrokes.shift() ?? []
    const send = () => {
      const key = keys.shift()
      if (key === undefined) return
      input.write(key)
      process.nextTick(send)
    }
    process.nextTick(send)
    return answer
  }
  const runtime: ClackReviewRuntime = {
    confirm,
    isCancel,
    select: vi.fn().mockResolvedValue('no-change'),
    text: typeInto,
  }
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const item = {
    id: 'source:new-api.ts',
    kind: 'source' as const,
    path: 'new-api.ts',
    fingerprint: 'a'.repeat(64),
    snapshot: {},
    changedFiles: ['new-api.ts'],
    problems: [],
  }

  const prompts = createReviewPrompts(runtime)
  const decision = await prompts.reviewItem(item, () => '')

  expect(decision).toEqual({
    outcome: 'no-change',
    reason: 'because',
    evidence: ['checked'],
  })
  const frames = stripVTControlCharacters(rendered)
  expect(frames).toContain('Enter the reason for this outcome.')
  expect(frames).toContain('Enter the review evidence.')
  input.destroy()
  output.destroy()
})
