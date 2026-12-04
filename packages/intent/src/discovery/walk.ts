import { join } from 'node:path'
import { findWorkspacePackages } from '../core/workspace-patterns.js'
import { errorMessage } from '../shared/guards.js'
import {
  createDepDirCache,
  getDeps,
  listNestedNodeModulesPackageDirs,
  resolveDepDir,
} from '../shared/node-modules.js'
import type { IntentPackage } from '../shared/types.js'
import type { IntentFsCache } from './fs-cache.js'

type PackageJson = Record<string, unknown>

interface DependencyWalkerOptions {
  fsCache: IntentFsCache
  projectRoot: string
  scanNodeModulesDir: (nodeModulesDir: string) => void
  tryRegister: (
    dirPath: string,
    fallbackName: string | null,
    source: IntentPackage['source'],
  ) => boolean
  packages: Array<IntentPackage>
  warnings: Array<string>
}

export function createDependencyWalker(opts: DependencyWalkerOptions) {
  const { fsCache } = opts
  const walkVisited = new Set<string>()
  const depDirCache = new Map<string, Map<string, string | null>>()
  const depDirResolution = createDepDirCache()

  function resolveDepDirCached(
    depName: string,
    fromDir: string,
  ): string | null {
    const fromKey = fsCache.getFsIdentity(fromDir)
    let byDepName = depDirCache.get(fromKey)
    if (!byDepName) {
      byDepName = new Map()
      depDirCache.set(fromKey, byDepName)
    }

    let depDir = byDepName.get(depName)
    if (depDir === undefined) {
      depDir = resolveDepDir(depName, fromDir, depDirResolution)
      byDepName.set(depName, depDir)
      // The result is already a real directory, so its identity is itself.
      if (depDir) fsCache.primeFsIdentity(depDir)
    }

    return depDir
  }

  // A dependency is listed with the source of the package that brought it in:
  // what a global package depends on is not part of the project.
  function walkDepsOf(
    pkgJson: PackageJson,
    fromDir: string,
    source: IntentPackage['source'],
    includeDevDeps = false,
  ): void {
    for (const depName of getDeps(pkgJson, includeDevDeps)) {
      const depDir = resolveDepDirCached(depName, fromDir)
      if (!depDir) continue

      opts.tryRegister(depDir, depName, source)
      walkDeps(depDir, depName, source)
    }
  }

  function walkDeps(
    pkgDir: string,
    pkgName: string,
    source: IntentPackage['source'],
  ): void {
    // Resolve from the realpath: a pnpm symlink path can't resolve store-only
    // transitive deps, and walkVisited dedups on realpath so no later retry.
    const pkgKey = fsCache.getFsIdentity(pkgDir)
    if (walkVisited.has(pkgKey)) return
    walkVisited.add(pkgKey)

    const pkgJson = fsCache.readPackageJson(pkgDir)
    if (!pkgJson) {
      opts.warnings.push(
        `Could not read package.json for ${pkgName} (skipping dependency walk)`,
      )
      return
    }

    walkDepsOf(pkgJson, pkgKey, source)
  }

  function walkKnownPackages(): void {
    for (const pkg of [...opts.packages]) {
      walkDeps(pkg.packageRoot, pkg.name, pkg.source)
    }
  }

  function walkProjectDeps(): void {
    const projectPkg = readPkgJsonWithWarning(opts.projectRoot, 'project')
    if (!projectPkg) return
    walkDepsOf(projectPkg, opts.projectRoot, 'local', true)
  }

  function readPkgJsonWithWarning(
    dirPath: string,
    label: string,
  ): PackageJson | null {
    const result = fsCache.readPackageJsonResult(dirPath)
    if (!result.packageJson) {
      const code = (result.error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT') {
        opts.warnings.push(
          `Could not read ${label} package.json at ${dirPath}: ${
            result.error instanceof Error
              ? result.error.message
              : 'invalid package.json'
          }`,
        )
      }
      return null
    }

    return result.packageJson
  }

  function walkWorkspacePackages(): void {
    for (const wsDir of findWorkspacePackages(opts.projectRoot, fsCache)) {
      // A member's own skills/ is listed, as root load already finds it.
      opts.tryRegister(wsDir, null, 'local')
      opts.scanNodeModulesDir(join(wsDir, 'node_modules'))

      const wsPkg = readPkgJsonWithWarning(wsDir, 'workspace')
      if (wsPkg) {
        walkDepsOf(wsPkg, wsDir, 'local')
      }
    }
  }

  // The registrar warns about the same directory in the same words; one
  // warning per directory means skipping a message already recorded.
  function warnUnreadableDir(dir: string, error: unknown): void {
    const message = `Could not read directory ${dir}: ${errorMessage(error)}`
    if (!opts.warnings.includes(message)) opts.warnings.push(message)
  }

  function scanNestedNodeModulesDir(nodeModulesDir: string): void {
    const packageDirs = listNestedNodeModulesPackageDirs(
      nodeModulesDir,
      fsCache.getFsIdentity,
      warnUnreadableDir,
    )
    for (const dirPath of packageDirs) {
      if (!opts.tryRegister(dirPath, null, 'local')) continue

      const pkgJson = fsCache.readPackageJson(dirPath)
      const pkgName =
        typeof pkgJson?.name === 'string' ? pkgJson.name : 'unknown'
      walkDeps(dirPath, pkgName, 'local')
    }
  }

  return {
    scanNestedNodeModulesDir,
    walkKnownPackages,
    walkProjectDeps,
    walkWorkspacePackages,
  }
}
