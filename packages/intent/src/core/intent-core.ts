import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createIntentFsCache } from '../discovery/fs-cache.js'
import {
  detectIntentCommandPackageManager,
  formatIntentCommand,
} from '../shared/command-runner.js'
import { ResolveSkillUseError, resolveSkillUse } from '../skills/resolver.js'
import { formatSkillUse, parseSkillUse } from '../skills/use.js'
import {
  compileExcludePatterns,
  getEffectiveExcludePatterns,
} from './excludes.js'
import { rewriteLoadedSkillMarkdownDestinations } from './markdown.js'
import { resolveSkillUseFastPath } from './load-resolution.js'
import { resolveProjectContext } from './project-context.js'
import {
  SKILL_OPTIONS_FILE,
  readProjectDependencies,
  readRecordedOptions,
  resolveProjectOptions,
  skillOptionKeys,
} from './skill-options.js'
import {
  checkLoadAllowed,
  isSourcePermitted,
  packageNotListedRefusal,
  readSkillSourcesConfig,
  scanForPolicedIntents,
} from './source-policy.js'
import type { ResolveSkillResult } from '../skills/resolver.js'
import type { IntentFsCache } from '../discovery/fs-cache.js'
import type { ReadFs } from '../shared/utils.js'
import type { ScanOptions, ScanScope } from '../shared/types.js'
import type { ProjectContext } from './project-context.js'
import type { ProjectOptionInputs } from './skill-options.js'
import type {
  IntentCoreErrorCode,
  IntentCoreOptions,
  IntentSkillList,
  IntentSkillSummary,
  LoadedIntentSkill,
  LoadedIntentSkillDebug,
  ResolvedIntentSkill,
} from './types.js'

export type {
  IntentCoreErrorCode,
  IntentCoreOptions,
  IntentPackageSummary,
  IntentSkillListDebug,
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

function toScanOptions(options: IntentCoreOptions): ScanOptions {
  if (options.global && options.globalOnly) {
    throw new IntentCoreError(
      'invalid-options',
      'Use either global or globalOnly, not both.',
    )
  }

  if (options.globalOnly) {
    return { scope: 'global' }
  }

  if (options.global) {
    return { scope: 'local-and-global' }
  }

  return { scope: 'local' }
}

function getScanScope(options: ScanOptions): ScanScope {
  return options.scope ?? (options.includeGlobal ? 'local-and-global' : 'local')
}

function withFsCache(
  options: ScanOptions,
  fsCache: IntentFsCache,
): ScanOptions & { fsCache: IntentFsCache } {
  return { ...options, fsCache }
}

function resolveCoreCwd(options: IntentCoreOptions): string {
  return resolve(process.cwd(), options.cwd ?? process.cwd())
}

export function listIntentSkills(
  options: IntentCoreOptions = {},
): IntentSkillList {
  const cwd = resolveCoreCwd(options)
  const scanOptions = toScanOptions(options)
  const fsCache = createIntentFsCache()
  const projectContext = resolveProjectContext({ cwd, fsCache })
  const { hiddenSourceCount, hiddenSources, scan, excludePatterns } =
    scanForPolicedIntents({
      cwd,
      scanOptions: withFsCache(scanOptions, fsCache),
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

  if (options.debug) {
    result.debug = {
      cwd,
      scope: getScanScope(scanOptions),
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

function resolveFromCwd(cwd: string, path: string): string {
  return resolve(cwd, path)
}

function isResolvedPathInsidePackageRoot(
  path: string,
  packageRoot: string,
): boolean {
  const relativePath = relative(packageRoot, path)
  return (
    relativePath === '' ||
    (!relativePath.startsWith('..') && !isAbsolute(relativePath))
  )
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
    realResolvedPath = readFs.realpathSync.native(
      resolveFromCwd(cwd, resolved.path),
    )
  } catch {
    throw new IntentCoreError(
      'skill-file-not-found',
      `Resolved skill file was not found: ${resolved.path}`,
    )
  }
  const realPackageRoot = readFs.realpathSync.native(
    resolveFromCwd(cwd, resolved.packageRoot),
  )

  if (!isResolvedPathInsidePackageRoot(realResolvedPath, realPackageRoot)) {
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
  fsCache: IntentFsCache
  projectContext: ProjectContext
  realPackageRoot: string
  realResolvedPath: string
  readFs: ReadFs
  result: ResolvedIntentSkill
} {
  let parsedUse: ReturnType<typeof parseSkillUse>
  try {
    parsedUse = parseSkillUse(use)
  } catch (err) {
    throw new IntentCoreError(
      'invalid-skill-use',
      err instanceof Error ? err.message : String(err),
    )
  }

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

  const scanOptions = toScanOptions(options)
  const scope = getScanScope(scanOptions)
  const fastPathResolved = resolveSkillUseFastPath(
    parsedUse,
    options,
    projectContext,
    cwd,
    fsCache,
  )
  if (fastPathResolved) {
    if (
      !isSourcePermitted(
        config,
        parsedUse.packageName,
        fastPathResolved.kind,
        parsedUse.skillName,
      )
    ) {
      const lateRefusal = packageNotListedRefusal(use, parsedUse.packageName)
      throw new IntentCoreError(lateRefusal.code, lateRefusal.message)
    }
    return {
      fsCache,
      projectContext,
      ...toResolvedIntentSkill(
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
      ),
    }
  }

  const { scan: scanResult, droppedNames } = scanForPolicedIntents({
    cwd,
    scanOptions: withFsCache(scanOptions, fsCache),
    coreOptions: options,
    context: projectContext,
  })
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

  return {
    fsCache,
    projectContext,
    ...toResolvedIntentSkill(
      cwd,
      use,
      resolved,
      fsCache.getReadFs(),
      options.debug
        ? createLoadedSkillDebug({
            cwd,
            excludes: excludePatterns,
            resolution: 'full-scan',
            resolved,
            scan: scanResult.stats,
            scope,
          })
        : undefined,
    ),
  }
}

export function resolveIntentSkill(
  use: string,
  options: IntentCoreOptions = {},
): ResolvedIntentSkill {
  return resolveIntentSkillInCwd(resolveCoreCwd(options), use, options).result
}

type ResolvedSkill = ReturnType<typeof resolveIntentSkillInCwd>

interface SkillFile {
  path: string
  text: string
}

export interface IntentSkillOptions {
  use: string
  keys: Array<string>
  optionsText: string
  inputs: ProjectOptionInputs
}

const FILE_NOT_FOUND = 'the file was not found'

// Returns the reason as text when the file cannot be used.
function readSkillFile(
  resolved: ResolvedSkill,
  file: string,
): SkillFile | string {
  const skillDir = dirname(resolved.realResolvedPath)
  const path = join(skillDir, file)
  if (!resolved.readFs.existsSync(path)) return FILE_NOT_FOUND

  const realPath = resolved.readFs.realpathSync.native(path)
  if (!isResolvedPathInsidePackageRoot(realPath, resolved.realPackageRoot)) {
    return 'the file is outside the package'
  }

  const text = resolved.readFs.readFileSync(realPath, 'utf8')
  return { path: realPath, text }
}

function readProjectOptionInputs(
  cwd: string,
  resolved: ResolvedSkill,
  skillUse: string,
  keys: Array<string>,
): ProjectOptionInputs {
  const { projectContext, fsCache } = resolved
  return {
    recorded: readRecordedOptions(cwd, projectContext, fsCache, keys),
    dependencies: readProjectDependencies(cwd, projectContext, fsCache),
    describeConfigureCommand: () => {
      const packageManager = detectIntentCommandPackageManager(cwd, [], fsCache)
      return formatIntentCommand(
        packageManager,
        `configure ${skillUse} <option>=<choice>`,
      )
    },
  }
}

export function loadIntentSkill(
  use: string,
  options: IntentCoreOptions = {},
): LoadedIntentSkill {
  const cwd = resolveCoreCwd(options)
  const resolved = resolveIntentSkillInCwd(cwd, use, options)
  const skillText = resolved.readFs.readFileSync(
    resolved.realResolvedPath,
    'utf8',
  )
  const content = rewriteLoadedSkillMarkdownDestinations({
    content: skillText,
    cwd,
    packageRoot: resolved.realPackageRoot,
    skillFilePath: resolved.realResolvedPath,
  })

  // One probe keeps a skill without options on the path it had before options existed.
  const optionsPath = join(
    dirname(resolved.realResolvedPath),
    SKILL_OPTIONS_FILE,
  )
  if (!resolved.readFs.existsSync(optionsPath)) {
    return { ...resolved.result, content }
  }

  const { packageName, skillName } = resolved.result
  const skillUse = formatSkillUse(packageName, skillName)
  const warnings = [...resolved.result.warnings]
  const optionsFile = readSkillFile(resolved, SKILL_OPTIONS_FILE)
  if (typeof optionsFile === 'string') {
    warnings.push(
      `Ignored ${SKILL_OPTIONS_FILE} for "${skillUse}": ${optionsFile}`,
    )
    return { ...resolved.result, content, warnings }
  }

  const keys = skillOptionKeys(packageName, skillName)
  const inputs = readProjectOptionInputs(cwd, resolved, skillUse, keys)
  const projectOptions = resolveProjectOptions(
    optionsFile.text,
    skillUse,
    inputs,
  )
  warnings.push(...projectOptions.warnings)
  if (!projectOptions.section) {
    return { ...resolved.result, content, warnings }
  }

  const parts = [content.trimEnd(), projectOptions.section.trimEnd()]
  for (const reference of projectOptions.references) {
    const referenceFile = readSkillFile(resolved, reference)
    if (typeof referenceFile === 'string') {
      warnings.push(
        `Ignored reference "${reference}" for "${skillUse}": ${referenceFile}`,
      )
      continue
    }
    const referenceText = rewriteLoadedSkillMarkdownDestinations({
      content: referenceFile.text,
      cwd,
      packageRoot: resolved.realPackageRoot,
      skillFilePath: referenceFile.path,
    })
    parts.push(referenceText.trimEnd())
  }

  const composed = parts.join('\n\n')
  return {
    ...resolved.result,
    content: `${composed}\n`,
    warnings,
  }
}

export function readIntentSkillOptions(
  use: string,
  options: IntentCoreOptions = {},
): IntentSkillOptions {
  const cwd = resolveCoreCwd(options)
  const resolved = resolveIntentSkillInCwd(cwd, use, options)
  const { packageName, skillName } = resolved.result
  const skillUse = formatSkillUse(packageName, skillName)
  const optionsFile = readSkillFile(resolved, SKILL_OPTIONS_FILE)
  if (typeof optionsFile === 'string') {
    const message =
      optionsFile === FILE_NOT_FOUND
        ? `Skill "${skillUse}" has no ${SKILL_OPTIONS_FILE}.`
        : `Cannot read ${SKILL_OPTIONS_FILE} for "${skillUse}": ${optionsFile}.`
    throw new IntentCoreError('skill-options-not-found', message)
  }

  const keys = skillOptionKeys(packageName, skillName)
  return {
    use: skillUse,
    keys,
    optionsText: optionsFile.text,
    inputs: readProjectOptionInputs(cwd, resolved, skillUse, keys),
  }
}
