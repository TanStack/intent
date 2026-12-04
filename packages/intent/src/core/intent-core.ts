import { resolve, sep } from 'node:path'
import { createIntentFsCache } from '../discovery/fs-cache.js'
import { detectIntentAudience } from '../shared/environment.js'
import { resolveRealRoot } from '../shared/fs-identity.js'
import { errorMessage } from '../shared/guards.js'
import { isWithinOrEqual } from '../shared/paths.js'
import {
  ResolveSkillUseError,
  resolveSkillEntry,
  resolveSkillUse,
} from '../skills/resolver.js'
import { formatSkillUse, parseSkillUse } from '../skills/use.js'
import {
  compileExcludePatterns,
  getEffectiveExcludePatterns,
  hasSkillExcludes,
} from './excludes.js'
import { resolveSkillUseFastPath } from './load-resolution.js'
import { rewriteLoadedSkillMarkdownDestinations } from './markdown.js'
import { explainSourcePolicy } from './policy-explanation.js'
import { resolveProjectContext } from './project-context.js'
import {
  checkLoadAllowed,
  checkResolvedSkillExcluded,
  isSourcePermitted,
  packageNotListedRefusal,
  readSkillSourcesConfig,
  readSkillSourcesDeclaration,
  scanForPolicedIntents,
} from './source-policy.js'
import type { ReadFs } from '../shared/fs-identity.js'
import type { ScanScope } from '../shared/types.js'
import type { ResolveSkillResult } from '../skills/resolver.js'
import type {
  IntentCoreErrorCode,
  IntentCoreOptions,
  IntentListOptions,
  IntentSkillList,
  IntentSkillSummary,
  LoadedIntentSkill,
  LoadedIntentSkillDebug,
  ResolvedIntentSkill,
} from './types.js'

export type {
  IntentAvailableSkillDecision,
  IntentBlockedSkillCount,
  IntentBlockedSkillDecision,
  IntentCoreErrorCode,
  IntentCoreOptions,
  IntentListOptions,
  IntentNotDiscoveredRule,
  IntentPackageSummary,
  IntentSkillExplanation,
  IntentSkillListDebug,
  IntentSkillListExplanation,
  IntentSkillList,
  IntentSkillSummary,
  LoadedIntentSkillDebug,
  LoadedIntentSkill,
  ResolvedIntentSkill,
} from './types.js'

export class IntentCoreError extends Error {
  readonly code: IntentCoreErrorCode
  readonly suggestedSkills?: Array<string>

  constructor(
    code: IntentCoreErrorCode,
    message: string,
    options: { suggestedSkills?: Array<string> } = {},
  ) {
    super(message)
    this.name = 'IntentCoreError'
    this.code = code
    if (options.suggestedSkills) {
      this.suggestedSkills = options.suggestedSkills
    }
  }
}

function toScanScope(options: IntentCoreOptions): ScanScope {
  if (options.global && options.globalOnly) {
    throw new IntentCoreError(
      'invalid-options',
      'Use either global or globalOnly, not both.',
    )
  }

  if (options.globalOnly) return 'global'
  if (options.global) return 'local-and-global'
  return 'local'
}

function resolveCoreCwd(options: IntentCoreOptions): string {
  // POSIX getcwd() returns a path with no symbolic link in it. Only a cwd
  // that a caller passes, or any cwd on Windows, needs its real path found.
  if (options.cwd === undefined && process.platform !== 'win32') {
    return process.cwd()
  }

  const requestedCwd = resolve(process.cwd(), options.cwd ?? process.cwd())
  return resolveRealRoot(requestedCwd)
}

export function listIntentSkills(
  options: IntentListOptions = {},
): IntentSkillList {
  const cwd = resolveCoreCwd(options)
  const scope = toScanScope(options)
  const fsCache = createIntentFsCache()
  const projectContext = resolveProjectContext({ cwd, fsCache })
  const {
    hiddenSourceCount,
    hiddenSources,
    scan,
    excludePatterns,
    scannedPackages,
  } = scanForPolicedIntents({
    cwd,
    scanOptions: { scope, fsCache },
    coreOptions: options,
    context: projectContext,
  })
  const packages = scan.packages
  const skills = packages.flatMap((pkg) =>
    pkg.skills.map((skill): IntentSkillSummary => {
      return {
        use: formatSkillUse(pkg.name, skill.name),
        packageName: pkg.name,
        packageRoot: pkg.packageRoot,
        packageVersion: pkg.version,
        packageSource: pkg.source,
        skillName: skill.name,
        description: skill.description,
        purpose: skill.purpose,
        type: skill.type,
        framework: skill.framework,
      }
    }),
  )

  const result: IntentSkillList = {
    packageManager: scan.packageManager,
    skills,
    packages: packages.map((pkg) => ({
      name: pkg.name,
      version: pkg.version,
      source: pkg.source,
      packageRoot: pkg.packageRoot,
      skillCount: pkg.skills.length,
    })),
    hiddenSourceCount,
    hiddenSources,
    warnings: scan.warnings,
    notices: scan.notices,
    conflicts: scan.conflicts,
  }

  if (options.explain) {
    // The policed scan has read and applied the same declaration, from the
    // cached manifests; this read adds the path of the manifest that holds it.
    result.explanation = explainSourcePolicy(scannedPackages, {
      ...readSkillSourcesDeclaration(cwd, projectContext, fsCache),
      excludeMatchers: compileExcludePatterns(excludePatterns),
      revealBlocked:
        options.showHidden === true &&
        detectIntentAudience(options.audience) === 'human',
    })
  }

  if (options.debug) {
    result.debug = {
      cwd,
      scope,
      excludes: excludePatterns,
      packageCount: result.packages.length,
      skillCount: result.skills.length,
      warningCount: result.warnings.length,
      noticeCount: result.notices.length,
      conflictCount: result.conflicts.length,
      scan: scan.stats,
    }
  }

  return result
}

function toResolvedIntentSkill(
  cwd: string,
  use: string,
  resolved: ResolveSkillResult,
  readFs: ReadFs,
  debug?: LoadedIntentSkillDebug,
): {
  realPackageRoot: string
  realResolvedPath: string
  readFs: ReadFs
  result: ResolvedIntentSkill
} {
  let realResolvedPath: string
  try {
    realResolvedPath = readFs.realpathSync.native(resolve(cwd, resolved.path))
  } catch {
    throw new IntentCoreError(
      'skill-file-not-found',
      `Resolved skill file was not found: ${resolved.path}`,
    )
  }
  const realPackageRoot = readFs.realpathSync.native(
    resolve(cwd, resolved.packageRoot),
  )

  if (!isWithinOrEqual(realResolvedPath, realPackageRoot)) {
    throw new IntentCoreError(
      'skill-path-outside-package',
      `Resolved skill path for "${use}" is outside package root: ${resolved.path}`,
    )
  }

  const result: ResolvedIntentSkill = {
    path: resolved.path,
    packageRoot: resolved.packageRoot,
    packageName: resolved.packageName,
    skillName: resolved.skillName,
    version: resolved.version,
    source: resolved.source,
    warnings: resolved.warnings,
    conflict: resolved.conflict,
  }

  if (debug) {
    result.debug = debug
  }

  return {
    realPackageRoot,
    realResolvedPath,
    readFs,
    result,
  }
}

// On a case-insensitive disk a skill name typed in another letter case reaches
// the skill file, but list and policy know the skill by its directory's own
// name. Such a fast-path hit is dropped and the full listing decides. The real
// path is the one the containment check already resolved, so this costs no
// filesystem call; a SKILL.md that is itself a symlink also takes the listing.
function realPathNamesSkill(realSkillFile: string, skillName: string): boolean {
  const skillSegments = skillName.split('/')
  const typedSuffix = `${sep}${skillSegments.join(sep)}${sep}SKILL.md`
  return realSkillFile.endsWith(typedSuffix)
}

function createLoadedSkillDebug({
  cwd,
  excludes,
  scan,
  resolution,
  resolved,
  scope,
}: {
  cwd: string
  excludes: Array<string>
  scan: LoadedIntentSkillDebug['scan']
  resolution: LoadedIntentSkillDebug['resolution']
  resolved: ResolveSkillResult
  scope: ScanScope
}): LoadedIntentSkillDebug {
  return {
    cwd,
    scope,
    resolution,
    excludes,
    packageName: resolved.packageName,
    skillName: resolved.skillName,
    version: resolved.version,
    source: resolved.source,
    path: resolved.path,
    warningCount: resolved.warnings.length,
    scan,
  }
}

function resolveIntentSkillInCwd(
  cwd: string,
  use: string,
  options: IntentCoreOptions = {},
): {
  realPackageRoot: string
  realResolvedPath: string
  readFs: ReadFs
  result: ResolvedIntentSkill
} {
  let parsedUse: ReturnType<typeof parseSkillUse>
  try {
    parsedUse = parseSkillUse(use)
  } catch (err) {
    throw new IntentCoreError('invalid-skill-use', errorMessage(err))
  }

  // Read before the fast path, which never needs it: an invalid
  // INTENT_AUDIENCE then fails every load, as it fails list, and not only
  // the loads that reach the full scan.
  const audience = detectIntentAudience(options.audience)

  const fsCache = createIntentFsCache()
  const projectContext = resolveProjectContext({ cwd, fsCache })
  const excludePatterns = getEffectiveExcludePatterns(
    options,
    projectContext,
    fsCache,
  )
  const excludeMatchers = compileExcludePatterns(excludePatterns)
  const config = readSkillSourcesConfig(cwd, projectContext, fsCache)

  const refusal = checkLoadAllowed(use, parsedUse, { config, excludeMatchers })
  if (refusal) {
    throw new IntentCoreError(refusal.code, refusal.message)
  }

  const scope = toScanScope(options)
  // An exclude can name a skill by its short name only when no other skill
  // has that name, so the fast path then lists every skill of the package.
  const skillExcludesApply = hasSkillExcludes(
    parsedUse.packageName,
    excludeMatchers,
  )
  const fastPathResolved = resolveSkillUseFastPath(
    parsedUse,
    options,
    projectContext,
    cwd,
    fsCache,
    skillExcludesApply,
  )
  // A skill the policy does not permit is left to the full scan, which
  // refuses it as list hides it: not among the package's listed skills.
  const fastPathPermitted =
    fastPathResolved !== null &&
    isSourcePermitted(
      config,
      fastPathResolved.packageName,
      fastPathResolved.kind,
      fastPathResolved.skillName,
    )
  if (fastPathResolved && fastPathPermitted) {
    const excludedRefusal = checkResolvedSkillExcluded(
      use,
      parsedUse,
      fastPathResolved.skillName,
      excludeMatchers,
      fastPathResolved.packageSkillNames,
    )
    if (excludedRefusal) {
      throw new IntentCoreError(excludedRefusal.code, excludedRefusal.message)
    }
    const fastPathSkill = toResolvedIntentSkill(
      cwd,
      use,
      fastPathResolved,
      fsCache.getReadFs(),
      options.debug
        ? createLoadedSkillDebug({
            cwd,
            excludes: excludePatterns,
            resolution: 'fast-path',
            resolved: fastPathResolved,
            scan: fsCache.getStats(),
            scope,
          })
        : undefined,
    )
    if (
      realPathNamesSkill(
        fastPathSkill.realResolvedPath,
        fastPathResolved.skillName,
      )
    ) {
      return fastPathSkill
    }
  }

  const {
    scan: scanResult,
    scanRoot,
    droppedNames,
    scannedPackages,
  } = scanForPolicedIntents({
    cwd,
    scanOptions: { scope, fsCache },
    coreOptions: { ...options, audience },
    context: projectContext,
    config,
    excludePatterns,
  })
  // Excludes are decided before the policy, as load's pre-check decides them
  // before scanning. The policed scan has dropped excluded skills, so an
  // excluded skill named by its alias is found among the scanned skills.
  const scannedPackage = skillExcludesApply
    ? scannedPackages.find((pkg) => pkg.name === parsedUse.packageName)
    : undefined
  const target = scannedPackage
    ? resolveSkillEntry(
        scannedPackage.name,
        parsedUse.skillName,
        scannedPackage.skills,
      ).skill
    : null
  if (scannedPackage && target) {
    const scannedSkillNames = scannedPackage.skills.map((skill) => skill.name)
    const excludedRefusal = checkResolvedSkillExcluded(
      use,
      parsedUse,
      target.name,
      excludeMatchers,
      scannedSkillNames,
    )
    if (excludedRefusal) {
      throw new IntentCoreError(excludedRefusal.code, excludedRefusal.message)
    }
  }
  if (droppedNames.includes(parsedUse.packageName)) {
    const lateRefusal = packageNotListedRefusal(use, parsedUse.packageName)
    throw new IntentCoreError(lateRefusal.code, lateRefusal.message)
  }
  let resolved: ReturnType<typeof resolveSkillUse>
  try {
    resolved = resolveSkillUse(use, scanResult)
  } catch (err) {
    if (err instanceof ResolveSkillUseError) {
      throw new IntentCoreError(err.code, err.message, {
        suggestedSkills: err.suggestedSkills,
      })
    }
    throw err
  }

  // The scan reports a local skill path relative to its own root. From a
  // subdirectory that root is not cwd, so the path is made absolute, the form
  // the fast path returns for a package outside cwd.
  const resolvedFromCwd =
    scanRoot === cwd
      ? resolved
      : { ...resolved, path: resolve(scanRoot, resolved.path) }

  return toResolvedIntentSkill(
    cwd,
    use,
    resolvedFromCwd,
    fsCache.getReadFs(),
    options.debug
      ? createLoadedSkillDebug({
          cwd,
          excludes: excludePatterns,
          resolution: 'full-scan',
          resolved: resolvedFromCwd,
          scan: scanResult.stats,
          scope,
        })
      : undefined,
  )
}

export function resolveIntentSkill(
  use: string,
  options: IntentCoreOptions = {},
): ResolvedIntentSkill {
  return resolveIntentSkillInCwd(resolveCoreCwd(options), use, options).result
}

export function loadIntentSkill(
  use: string,
  options: IntentCoreOptions = {},
): LoadedIntentSkill {
  const cwd = resolveCoreCwd(options)
  const resolved = resolveIntentSkillInCwd(cwd, use, options)
  const content = rewriteLoadedSkillMarkdownDestinations({
    content: resolved.readFs.readFileSync(resolved.realResolvedPath, 'utf8'),
    cwd,
    packageRoot: resolved.realPackageRoot,
    skillFilePath: resolved.realResolvedPath,
  })

  return {
    ...resolved.result,
    content,
  }
}
