import { join } from 'node:path'
import { isRecord } from '../shared/guards.js'
import { createFsIdentityCache, nodeReadFs } from '../shared/fs-identity.js'
import { findSkillFiles as findSkillFilesUncached } from '../shared/skill-files.js'
import type { UnreadableSkillDirHandler } from '../shared/skill-files.js'
import type { ReadFs } from '../shared/fs-identity.js'

type PackageJsonReadResult = {
  packageJson: Record<string, unknown> | null
  error: unknown | null
}

type SkillFilesResult = {
  files: Array<string>
  unreadableDirs: Array<{ dir: string; error: unknown }>
}

type IntentFsCacheStats = {
  packageJsonReadCount: number
  packageJsonCacheHits: number
}

export type IntentFsCache = {
  readPackageJson: (dir: string) => Record<string, unknown> | null
  readPackageJsonResult: (dir: string) => PackageJsonReadResult
  findSkillFiles: (dir: string) => Array<string>
  /** Like `findSkillFiles`, and tells the handler about each unreadable directory. */
  findSkillFilesReporting: (
    dir: string,
    onUnreadableDir: UnreadableSkillDirHandler,
  ) => Array<string>
  getFsIdentity: (path: string) => string
  /** Record a directory known not to be a symlink, skipping its `lstat`. */
  primeFsIdentity: (realPath: string) => void
  getStats: () => IntentFsCacheStats
  /**
   * Swap the filesystem used for all reads. Under Yarn PnP the scanner installs
   * Yarn's libzip-patched `fs` here once, so subsequent reads reach files inside
   * `.yarn/cache/*.zip`. The patched `fs` also serves real paths, so it is safe
   * to use for every read after the swap.
   */
  useFs: (fs: ReadFs) => void
  /** The filesystem currently used for reads (patched under Yarn PnP). */
  getReadFs: () => ReadFs
  exists: (path: string) => boolean
}

export function createIntentFsCache(): IntentFsCache {
  const packageJsonCache = new Map<string, PackageJsonReadResult>()
  const skillFilesCache = new Map<string, SkillFilesResult>()
  let activeFs: ReadFs = nodeReadFs
  const getFsIdentity = createFsIdentityCache(() => activeFs)
  const stats: IntentFsCacheStats = {
    packageJsonReadCount: 0,
    packageJsonCacheHits: 0,
  }

  function readPackageJsonResult(dir: string): PackageJsonReadResult {
    const key = getFsIdentity(dir)
    const cached = packageJsonCache.get(key)
    if (cached) {
      stats.packageJsonCacheHits += 1
      return cached
    }

    stats.packageJsonReadCount += 1
    try {
      const parsed = JSON.parse(
        activeFs.readFileSync(join(dir, 'package.json'), 'utf8'),
      ) as unknown
      const result = {
        packageJson: isRecord(parsed) ? parsed : null,
        error: null,
      }
      packageJsonCache.set(key, result)
      return result
    } catch (error) {
      const result = { packageJson: null, error }
      packageJsonCache.set(key, result)
      return result
    }
  }

  function readPackageJson(dir: string): Record<string, unknown> | null {
    return readPackageJsonResult(dir).packageJson
  }

  // The unreadable directories are cached with the files, so a call with a
  // handler and a call without one get the same files, and a cached hit still
  // reports every unreadable directory to its handler.
  function findSkillFilesReporting(
    dir: string,
    onUnreadableDir?: UnreadableSkillDirHandler,
  ): Array<string> {
    const key = getFsIdentity(dir)
    let result = skillFilesCache.get(key)
    if (!result) {
      const unreadableDirs: SkillFilesResult['unreadableDirs'] = []
      const files = findSkillFilesUncached(
        dir,
        activeFs,
        (unreadableDir, error) =>
          unreadableDirs.push({ dir: unreadableDir, error }),
      )
      result = { files, unreadableDirs }
      skillFilesCache.set(key, result)
    }

    for (const unreadable of result.unreadableDirs) {
      onUnreadableDir?.(unreadable.dir, unreadable.error)
    }
    return [...result.files]
  }

  // Callers pass this to `flatMap`, so it must not take a second parameter.
  function findSkillFiles(dir: string): Array<string> {
    return findSkillFilesReporting(dir)
  }

  return {
    readPackageJson,
    readPackageJsonResult,
    findSkillFiles,
    findSkillFilesReporting,
    getFsIdentity,
    primeFsIdentity: getFsIdentity.prime,
    getStats: () => ({ ...stats }),
    useFs: (fs: ReadFs) => {
      activeFs = fs
    },
    getReadFs: () => activeFs,
    exists: (path: string) => activeFs.existsSync(path),
  }
}
