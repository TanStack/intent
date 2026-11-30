import { join } from 'node:path'
import { nodeReadFs } from './fs-identity.js'
import { isWithinOrEqual } from './paths.js'
import type { Dirent } from 'node:fs'
import type { ReadFs } from './fs-identity.js'

/**
 * Recursively find all SKILL.md files under a directory. A symlinked
 * directory is walked like a real one, as a symlinked SKILL.md is returned
 * like a real one; a caller that reads a file checks that it stays inside
 * its package.
 */
export function findSkillFiles(
  dir: string,
  fs: ReadFs = nodeReadFs,
): Array<string> {
  const files: Array<string> = []
  collectSkillFiles(dir, fs, files, [])
  return files
}

/**
 * Returns the real directories that links were followed from on the way down,
 * `dir` included, or null for a link the walk must not follow: it dangles, or
 * its target holds one of those directories and so leads back to the same
 * link without end.
 */
function followDirectoryLink(
  dir: string,
  linkPath: string,
  fs: ReadFs,
  linkOrigins: Array<string>,
): Array<string> | null {
  let realDir: string
  let realTarget: string
  try {
    realDir = fs.realpathSync.native(dir)
    realTarget = fs.realpathSync.native(linkPath)
  } catch {
    return null
  }

  const originsBelowLink = [...linkOrigins, realDir]
  const leadsBack = originsBelowLink.some((origin) =>
    isWithinOrEqual(origin, realTarget),
  )
  return leadsBack ? null : originsBelowLink
}

function collectSkillFiles(
  dir: string,
  fs: ReadFs,
  files: Array<string>,
  linkOrigins: Array<string>,
): void {
  let entries: Array<Dirent<string>>
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true, encoding: 'utf8' })
  } catch {
    return
  }

  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectSkillFiles(fullPath, fs, files, linkOrigins)
    } else if (entry.name === 'SKILL.md') {
      files.push(fullPath)
    } else if (entry.isSymbolicLink()) {
      const originsBelowLink = followDirectoryLink(
        dir,
        fullPath,
        fs,
        linkOrigins,
      )
      if (originsBelowLink) {
        collectSkillFiles(fullPath, fs, files, originsBelowLink)
      }
    }
  }
}

/**
 * Like `findSkillFiles`, but stops at the first SKILL.md found instead of
 * enumerating the whole tree.
 */
export function hasAnySkillFile(
  dir: string,
  linkOrigins: Array<string> = [],
): boolean {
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
      if (hasAnySkillFile(fullPath, linkOrigins)) return true
    } else if (entry.name === 'SKILL.md') {
      return true
    } else if (entry.isSymbolicLink()) {
      const originsBelowLink = followDirectoryLink(
        dir,
        fullPath,
        nodeReadFs,
        linkOrigins,
      )
      if (originsBelowLink && hasAnySkillFile(fullPath, originsBelowLink)) {
        return true
      }
    }
  }

  return false
}
