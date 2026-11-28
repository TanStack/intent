import { join, relative, sep } from 'node:path'
import { isRecord, stringArray } from '../shared/guards.js'
import { rewriteSkillLoadPaths } from '../skills/paths.js'
import { listNodeModulesPackageDirs } from '../shared/node-modules.js'
import { compareVersions, normalizeVersion } from '../shared/version.js'
import type { IntentFsCache } from './fs-cache.js'
import type {
  IntentConfig,
  IntentPackage,
  NodeModulesScanTarget,
  SkillEntry,
} from '../shared/types.js'

function isLocalToProject(dirPath: string, projectRoot: string): boolean {
  return (
    dirPath.startsWith(projectRoot + sep) ||
    dirPath.startsWith(projectRoot + '/')
  )
}

function validateIntentField(intent: unknown): IntentConfig | null {
  if (!isRecord(intent)) return null

  if (intent.version !== 1) return null
  if (typeof intent.repo !== 'string' || !intent.repo) return null
  if (typeof intent.docs !== 'string' || !intent.docs) return null

  const requires = Array.isArray(intent.requires)
    ? stringArray(intent.requires)
    : undefined

  return {
    version: 1,
    repo: intent.repo,
    docs: intent.docs,
    requires,
  }
}

/**
 * Derive an IntentConfig from standard package.json fields when no explicit
 * `intent` field is present. A package with a `skills/` directory signals
 * intent support; `repo` and `docs` are derived from `repository` and
 * `homepage`.
 */
function deriveIntentConfig(
  pkgJson: Record<string, unknown>,
): IntentConfig | null {
  const { repository } = pkgJson
  let repo: string | null = null
  if (typeof repository === 'string') {
    repo = repository
  } else if (isRecord(repository) && typeof repository.url === 'string') {
    repo = repository.url
      .replace(/^git\+/, '')
      .replace(/\.git$/, '')
      .replace(/^https?:\/\/github\.com\//, '')
  }

  const docs =
    typeof pkgJson.homepage === 'string' ? pkgJson.homepage : undefined

  if (!repo) return null

  const requires =
    isRecord(pkgJson.intent) && Array.isArray(pkgJson.intent.requires)
      ? stringArray(pkgJson.intent.requires)
      : undefined

  return {
    version: 1,
    repo,
    docs: docs ?? '',
    requires,
  }
}

function getPackageDepth(packageRoot: string, projectRoot: string): number {
  return relative(projectRoot, packageRoot).split(sep).length
}

function comparePackageVersions(a: string, b: string): number {
  const versionA = normalizeVersion(a)
  const versionB = normalizeVersion(b)

  if (!versionA || !versionB) {
    if (versionA) return 1
    if (versionB) return -1
    return 0
  }

  return compareVersions(versionA, versionB)
}

interface PackageRegistrarOptions {
  discoverSkills: (skillsDir: string, packageName: string) => Array<SkillEntry>
  fsCache: IntentFsCache
  getPackageKind: (packageRoot: string) => IntentPackage['kind']
  packages: Array<IntentPackage>
  projectRoot: string
  rememberVariant: (pkg: IntentPackage) => void
  warnings: Array<string>
}

export function createPackageRegistrar(opts: PackageRegistrarOptions) {
  const { fsCache } = opts
  const packageIndexes = new Map<string, number>()
  const attemptedDirs = new Set<string>()
  const scannedNodeModulesDirs = new Set<string>()

  function scanNodeModulesDir(
    nodeModulesDir: string,
    source: IntentPackage['source'] = 'local',
  ): void {
    const key = fsCache.getFsIdentity(nodeModulesDir)
    if (scannedNodeModulesDirs.has(key)) return
    scannedNodeModulesDirs.add(key)

    for (const dirPath of listNodeModulesPackageDirs(nodeModulesDir)) {
      tryRegister(dirPath, 'unknown', source)
    }
  }

  function scanTarget(
    target: NodeModulesScanTarget,
    source: IntentPackage['source'] = 'local',
  ): void {
    if (!target.path || !target.exists || target.scanned) return
    target.scanned = true
    scanNodeModulesDir(target.path, source)
  }

  function tryRegister(
    dirPath: string,
    fallbackName: string,
    source: IntentPackage['source'] = 'local',
  ): boolean {
    if (attemptedDirs.has(dirPath)) return false
    attemptedDirs.add(dirPath)

    const skillsDir = join(dirPath, 'skills')
    // Checked through the scan's active filesystem: the static `node:fs`
    // binding does not see package roots inside a Yarn PnP zip cache.
    if (!fsCache.exists(skillsDir)) return false

    const key = fsCache.getFsIdentity(dirPath)
    if (key !== dirPath) {
      if (attemptedDirs.has(key)) return false
      attemptedDirs.add(key)
    }

    const pkgJson = fsCache.readPackageJson(dirPath)
    if (!pkgJson) {
      opts.warnings.push(`Could not read package.json for ${dirPath}`)
      return false
    }

    const name = typeof pkgJson.name === 'string' ? pkgJson.name : fallbackName
    const version =
      typeof pkgJson.version === 'string' ? pkgJson.version : '0.0.0'
    const intent =
      validateIntentField(pkgJson.intent) ?? deriveIntentConfig(pkgJson)
    if (!intent) {
      opts.warnings.push(
        `${name} has a skills/ directory but could not determine repo/docs from package.json (add a "repository" field or explicit "intent" config)`,
      )
      return false
    }

    const skills = opts.discoverSkills(skillsDir, name)

    if (isLocalToProject(dirPath, opts.projectRoot)) {
      rewriteSkillLoadPaths({
        packageName: name,
        packageRoot: dirPath,
        projectRoot: opts.projectRoot,
        skills,
      })
    }

    const candidate: IntentPackage = {
      name,
      version,
      intent,
      skills,
      packageRoot: dirPath,
      kind: opts.getPackageKind(dirPath),
      source,
    }
    const existingIndex = packageIndexes.get(name)
    if (existingIndex === undefined) {
      opts.rememberVariant(candidate)
      packageIndexes.set(name, opts.packages.push(candidate) - 1)
      return true
    }

    const existing = opts.packages[existingIndex]!
    opts.rememberVariant(existing)
    opts.rememberVariant(candidate)

    const existingDepth = getPackageDepth(
      existing.packageRoot,
      opts.projectRoot,
    )
    const candidateDepth = getPackageDepth(
      candidate.packageRoot,
      opts.projectRoot,
    )
    const shouldReplace =
      candidateDepth < existingDepth ||
      (candidateDepth === existingDepth &&
        comparePackageVersions(candidate.version, existing.version) > 0)

    if (shouldReplace) {
      opts.packages[existingIndex] = candidate
    }

    return true
  }

  return { scanNodeModulesDir, scanTarget, tryRegister }
}
