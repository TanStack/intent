import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runValidateCommand } from '../src/commands/validate.js'
import { nodeReadFs } from '../src/shared/fs-identity.js'
import { findSkillFiles } from '../src/shared/skill-files.js'

// chmod cannot take read access away on Windows or from the root user.
const cannotDenyRead = process.platform === 'win32' || process.getuid?.() === 0

const META_DIR = join(__dirname, '..', 'meta')

describe('shipped meta-skills', () => {
  it('keeps every existing meta command available', () => {
    const names = findSkillFiles(META_DIR).map((file) =>
      relative(META_DIR, file).split(sep).slice(0, -1).join('/'),
    )
    expect(names.sort()).toEqual([
      'domain-discovery',
      'generate-skill',
      'skill-staleness-check',
      'tree-generator',
    ])
  })

  it.skipIf(cannotDenyRead)(
    'returns the readable skill files and does not throw when a directory cannot be read',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'intent-skill-files-'))
      const openDir = join(root, 'open')
      const lockedDir = join(root, 'locked')
      for (const dir of [openDir, lockedDir]) {
        mkdirSync(dir)
        writeFileSync(join(dir, 'SKILL.md'), '---\nname: x\n---\n')
      }
      chmodSync(lockedDir, 0o000)
      try {
        expect(findSkillFiles(root)).toEqual([join(openDir, 'SKILL.md')])
      } finally {
        chmodSync(lockedDir, 0o755)
        rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it('walks each real directory once when links branch and rejoin', () => {
    const root = mkdtempSync(join(tmpdir(), 'intent-skill-files-'))
    const depth = 4
    try {
      // Every level holds two links to the next level, so the paths to the
      // last level double with each step down.
      mkdirSync(join(root, 'skills'))
      for (let level = 0; level <= depth; level++) {
        mkdirSync(join(root, `level${level}`))
      }
      writeFileSync(
        join(root, `level${depth}`, 'SKILL.md'),
        '---\nname: x\n---\n',
      )
      for (let level = 0; level < depth; level++) {
        for (const name of ['a', 'b']) {
          symlinkSync(
            join(root, `level${level + 1}`),
            join(root, `level${level}`, name),
            'junction',
          )
        }
      }
      symlinkSync(
        join(root, 'level0'),
        join(root, 'skills', 'entry'),
        'junction',
      )

      const entered: Array<string> = []
      const recordingFs = {
        ...nodeReadFs,
        readdirSync: ((dir: string, ...rest: Array<unknown>) => {
          entered.push(nodeReadFs.realpathSync.native(dir))
          return (
            nodeReadFs.readdirSync as (...args: Array<unknown>) => unknown
          )(dir, ...rest)
        }) as typeof nodeReadFs.readdirSync,
      }

      const files = findSkillFiles(join(root, 'skills'), recordingFs)

      expect(files).toHaveLength(1)
      expect(new Set(entered).size).toBe(entered.length)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('passes the same validator used by library maintainers', async () => {
    await runValidateCommand(META_DIR)
  })
})
