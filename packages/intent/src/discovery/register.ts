import { join, relative, sep } from 'node:path'
import { errorMessage, isRecord, stringArray } from '../shared/guards.js'
import { listNodeModulesPackageDirs } from '../shared/node-modules.js'
import { compareVersions, normalizeVersion } from '../shared/version.js'
import { rewriteSkillLoadPaths } from '../skills/paths.js'
import type {
  IntentConfig,
  IntentPackage,
  NodeModulesScanTarget,
  SkillEntry,
} from '../shared/types.js'
import type { IntentFsCache } from './fs-cache.js'

function isLocalToProject(dirPath: string, projectRoot: string): boolean {
  return (
    dirPath.startsWith(projectRoot + sep) ||
    dirPath.startsWith(projectRoot + '/')
  )
}

function declaresUnsupportedIntentVersion(intent: unknown): boolean {
  return (
    isRecord(intent) && intent.version !== undefined && intent.version !== 1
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

const GITHUB_REPOSITORY_PREFIX =
  /^(?:github:|git@github\.com:|(?:https?|git|ssh):\/\/(?:git@)?github\.com\/)/

// Every spelling of one GitHub repository gives the same `owner/name`, whether
// `repository` is a string or an object. Another host keeps its URL.
function normalizeRepository(repositoryUrl: string): string {
  return repositoryUrl
    .replace(/^git\+/, '')
    .replace(/\.git$/, '')
    .replace(GITHUB_REPOSITORY_PREFIX, '')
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
  const repositoryUrl = isRecord(repository) ? repository.url : repository
  const repo =
    typeof repositoryUrl === 'string'
      ? normalizeRepository(repositoryUrl)
      : null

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
  const segments = relative(projectRoot, packageRoot).split(sep)
  // A scope directory is part of the package's place in node_modules, not a
  // nesting level: `node_modules/@scope/pkg` is as shallow as `node_modules/pkg`.
  const isInScopeDir = segments.at(-2)?.startsWith('@') === true
  return isInScopeDir ? segments.length - 1 : segments.length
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

function shouldReplacePackage(
  existing: IntentPackage,
  candidate: IntentPackage,
  projectRoot: string,
): boolean {
  // Documented precedence: a local copy wins over a global copy of the same
  // package, whatever their versions and paths.
  if (candidate.source !== existing.source) return candidate.source === 'local'

  const existingDepth = getPackageDepth(existing.packageRoot, projectRoot)
  const candidateDepth = getPackageDepth(candidate.packageRoot, projectRoot)
  if (candidateDepth !== existingDepth) return candidateDepth < existingDepth

  return comparePackageVersions(candidate.version, existing.version) > 0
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

  function warnUnreadableDir(dir: string, error: unknown): void {
    const reason = errorMessage(error)
    opts.warnings.push(`Could not read directory ${dir}: ${reason}`)
  }

  function scanNodeModulesDir(
    nodeModulesDir: string,
    source: IntentPackage['source'] = 'local',
  ): void {
    const key = fsCache.getFsIdentity(nodeModulesDir)
    if (scannedNodeModulesDirs.has(key)) return
    scannedNodeModulesDirs.add(key)

    const packageDirs = listNodeModulesPackageDirs(
      nodeModulesDir,
      warnUnreadableDir,
    )
    for (const dirPath of packageDirs) {
      tryRegister(dirPath, null, source)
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
    fallbackName: string | null,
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

    const declaredName =
      typeof pkgJson.name === 'string' && pkgJson.name.trim() !== ''
        ? pkgJson.name
        : null
    const name = declaredName ?? fallbackName
    if (name === null) {
      opts.warnings.push(
        `Skipped the package at ${dirPath}: its package.json has no name`,
      )
      return false
    }

    const version =
      typeof pkgJson.version === 'string' ? pkgJson.version : '0.0.0'
    // An explicit version other than 1 is a format this release cannot read.
    // Deriving a config from `repository` instead would hide that.
    if (declaresUnsupportedIntentVersion(pkgJson.intent)) {
      opts.warnings.push(
        `${name} declares an unsupported "intent.version" in package.json (only version 1 is supported)`,
      )
      return false
    }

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
        getFsIdentity: fsCache.getFsIdentity,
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

    if (shouldReplacePackage(existing, candidate, opts.projectRoot)) {
      opts.packages[existingIndex] = candidate
    }

    return true
  }

  return { scanNodeModulesDir, scanTarget, tryRegister }
}
