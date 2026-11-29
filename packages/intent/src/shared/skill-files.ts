import { join } from 'node:path'
import { nodeReadFs } from './fs-identity.js'
import type { Dirent } from 'node:fs'
import type { ReadFs } from './fs-identity.js'

export type UnreadableSkillDirHandler = (dir: string, error: unknown) => void

/**
 * Recursively find all SKILL.md files under a directory. A directory that
 * cannot be read is skipped; `onUnreadableDir` is told about it, and without
 * one the skip is silent.
 */
export function findSkillFiles(
  dir: string,
  fs: ReadFs = nodeReadFs,
  onUnreadableDir?: UnreadableSkillDirHandler,
): Array<string> {
  const files: Array<string> = []
  collectSkillFiles(dir, fs, files, onUnreadableDir)
  return files
}

function collectSkillFiles(
  dir: string,
  fs: ReadFs,
  files: Array<string>,
  onUnreadableDir?: UnreadableSkillDirHandler,
): void {
  let entries: Array<Dirent<string>>
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true, encoding: 'utf8' })
  } catch (error) {
    // A missing directory holds no skills. Any other failure hides skills that
    // exist, so the handler is told. The walk never throws: the skills that can
    // be read are still returned.
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') onUnreadableDir?.(dir, error)
    return
  }

  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectSkillFiles(fullPath, fs, files, onUnreadableDir)
    } else if (entry.name === 'SKILL.md') {
      files.push(fullPath)
    }
  }
}

/**
 * Like `findSkillFiles`, but stops at the first SKILL.md found instead of
 * enumerating the whole tree.
 */
export function hasAnySkillFile(dir: string): boolean {
  let entries: Array<Dirent<string>>
  try {
    entries = nodeReadFs.readdirSync(dir, {
      withFileTypes: true,
      encoding: 'utf8',
    })
  } catch {
    return false
  }

  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (hasAnySkillFile(fullPath)) return true
    } else if (entry.name === 'SKILL.md') {
      return true
    }
  }

  return false
}
