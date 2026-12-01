import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createIntentFsCache } from './fs-cache.js'
import type { IntentRunner } from '../shared/command-runner.js'
import type { PackageManager } from '../shared/types.js'
import type { IntentFsCache } from './fs-cache.js'

function readPackageManagerField(
  dir: string,
  fsCache: IntentFsCache,
): PackageManager | null {
  if (!existsSync(join(dir, 'package.json'))) return null
  const value = fsCache.readPackageJson(dir)?.packageManager
  if (typeof value !== 'string') return null

  if (value.startsWith('pnpm@')) return 'pnpm'
  if (value.startsWith('yarn@')) return 'yarn'
  if (value.startsWith('bun@')) return 'bun'
  if (value.startsWith('npm@')) return 'npm'
  return null
}

export function findPnpFileInDir(dir: string): string | null {
  for (const fileName of ['.pnp.cjs', '.pnp.js']) {
    const pnpPath = join(dir, fileName)
    if (existsSync(pnpPath)) return pnpPath
  }
  return null
}

function detectPackageManagerInDir(
  dir: string,
  fsCache: IntentFsCache,
): PackageManager | null {
  const packageManager = readPackageManagerField(dir, fsCache)
  if (packageManager) return packageManager

  if (findPnpFileInDir(dir)) return 'yarn'
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(join(dir, 'bun.lockb')) || existsSync(join(dir, 'bun.lock'))) {
    return 'bun'
  }
  if (existsSync(join(dir, 'yarn.lock'))) return 'yarn'
  if (existsSync(join(dir, 'package-lock.json'))) return 'npm'

  return null
}

type PackageManagerLocation = {
  dir: string | null
  packageManager: PackageManager
}

function findPackageManager(
  cwd: string,
  fsCache: IntentFsCache,
): PackageManagerLocation {
  let dir = resolve(cwd)
  let prev: string | undefined

  while (dir !== prev) {
    const packageManager = detectPackageManagerInDir(dir, fsCache)
    if (packageManager) return { dir, packageManager }

    // A checkout directory or a worktree .git file bounds the project, as in
    // findWorkspaceRoot: a lockfile above it belongs to something else.
    const gitEntry = join(dir, '.git')
    if (existsSync(gitEntry)) break

    prev = dir
    dir = dirname(dir)
  }

  return { dir: null, packageManager: 'unknown' }
}

export function detectPackageManager(
  cwd = process.cwd(),
  fsCache = createIntentFsCache(),
): PackageManager {
  return findPackageManager(cwd, fsCache).packageManager
}

// An explicit yarn@N in package.json decides. Without one, a .yarnrc.yml or a
// .pnp.cjs only exists in a Yarn 2 or later project, and a yarn.lock with the
// v1 header or no marker stays Yarn 1.
function isYarnBerryDir(dir: string, fsCache: IntentFsCache): boolean {
  const field = fsCache.readPackageJson(dir)?.packageManager
  const major =
    typeof field === 'string' ? /^yarn@(\d+)/.exec(field)?.[1] : null
  if (major) return Number(major) >= 2
  return (
    existsSync(join(dir, '.yarnrc.yml')) || existsSync(join(dir, '.pnp.cjs'))
  )
}

export function detectIntentRunner(
  cwd = process.cwd(),
  fsCache = createIntentFsCache(),
): IntentRunner {
  const { dir, packageManager } = findPackageManager(cwd, fsCache)
  if (packageManager !== 'yarn' || dir === null) return packageManager
  return isYarnBerryDir(dir, fsCache) ? 'yarn-berry' : 'yarn'
}
