import { join } from 'node:path'
import { createIntentFsCache } from '../discovery/fs-cache.js'
import { scanForIntents } from '../discovery/scanner.js'
import { ALLOW_ALL_NOTICE } from '../shared/cli-output.js'
import { detectIntentAudience } from '../shared/environment.js'
import { isRecord } from '../shared/guards.js'
import {
  compileExcludePatterns,
  compileWildcardPattern,
  getConfigDirs,
  getEffectiveExcludePatterns,
  isPackageExcluded,
  isSkillExcluded,
  isSkillNameExcluded,
  warningMentionsPackage,
} from './excludes.js'
import { readPackageJson } from './package-json.js'
import { resolveProjectContext } from './project-context.js'
import { parseSkillSources } from './skill-sources.js'
import type { IntentFsCache } from '../discovery/fs-cache.js'
import type { ScanOptionsWithFsCache } from '../discovery/scanner.js'
import type { IntentPackage, ScanResult } from '../shared/types.js'
import type { SkillUse } from '../skills/use.js'
import type { ExcludeMatcher } from './excludes.js'
import type { ProjectContext } from './project-context.js'
import type { SkillSourcesConfig } from './skill-sources.js'
import type {
  IntentAudience,
  IntentCoreOptions,
  IntentHiddenSourceSummary,
} from './types.js'

export const MIGRATION_NOTICE =
  'intent.skills is not set — all discovered skill sources are surfaced. A future version will require an explicit intent.skills allowlist; add one to opt in to specific sources.'

export const EMPTY_NOTE =
  'intent.skills is empty — no skill sources are permitted.'

interface SourcePolicyOptions {
  audience?: IntentAudience
  config: SkillSourcesConfig
  excludeMatchers: Array<ExcludeMatcher>
}

type LoadRefusalCode =
  | 'package-excluded'
  | 'package-not-listed'
  | 'skill-excluded'

interface LoadRefusal {
  code: LoadRefusalCode
  message: string
}

type ExplicitSkillSource = Extract<
  SkillSourcesConfig,
  { mode: 'explicit' }
>['sources'][number]

interface SkillSourceMatcher {
  source: ExplicitSkillSource
  matchesPackage: (
    packageName: string,
    packageKind?: 'npm' | 'workspace',
  ) => boolean
}

function compileSkillSourceMatcher(
  source: ExplicitSkillSource,
): SkillSourceMatcher {
  const matchesName =
    'pattern' in source
      ? compileWildcardPattern(source.pattern)
      : (packageName: string) => source.id === packageName

  return {
    source,
    matchesPackage: (packageName, packageKind) =>
      (packageKind === undefined || source.kind === packageKind) &&
      matchesName(packageName),
  }
}

export function compileSkillSourcePolicy(config: SkillSourcesConfig): {
  matchers: Array<SkillSourceMatcher>
  permits: (
    packageName: string,
    packageKind?: 'npm' | 'workspace',
    skillName?: string,
  ) => boolean
} {
  switch (config.mode) {
    case 'absent':
    case 'allow-all':
      return { matchers: [], permits: () => true }
    case 'empty':
      return { matchers: [], permits: () => false }
    case 'explicit': {
      const matchers = config.sources.map(compileSkillSourceMatcher)
      return {
        matchers,
        permits: (packageName, packageKind, skillName) =>
          matchers.some(
            (matcher) =>
              matcher.matchesPackage(packageName, packageKind) &&
              (!('skill' in matcher.source) ||
                matcher.source.skill === undefined ||
                skillName === undefined ||
                matcher.source.skill === skillName),
          ),
      }
    }
  }
}

export function isSourcePermitted(
  config: SkillSourcesConfig,
  packageName: string,
  packageKind?: 'npm' | 'workspace',
  skillName?: string,
): boolean {
  return compileSkillSourcePolicy(config).permits(
    packageName,
    packageKind,
    skillName,
  )
}

export function packageNotListedRefusal(
  use: string,
  packageName: string,
): LoadRefusal {
  return {
    code: 'package-not-listed',
    message: `Cannot load skill use "${use}": package "${packageName}" is not listed in intent.skills.`,
  }
}

function skillExcludedRefusal(
  use: string,
  packageName: string,
  skillName: string,
): LoadRefusal {
  return {
    code: 'skill-excluded',
    message: `Cannot load skill use "${use}": skill "${packageName}#${skillName}" is excluded by Intent configuration.`,
  }
}

// `name` or `@scope/name`. Any other slash makes the name a path: the load
// fast path joins it under node_modules and reaches a directory that no
// allowlist or exclude entry names.
function hasNpmPackageNameShape(packageName: string): boolean {
  const segments = packageName.split('/')
  const expectedSegmentCount = packageName.startsWith('@') ? 2 : 1
  return (
    segments.length === expectedSegmentCount &&
    segments.every(
      (segment) =>
        segment !== '' && !segment.startsWith('.') && !segment.includes('\\'),
    )
  )
}

interface LoadPolicy {
  config: SkillSourcesConfig
  excludeMatchers: Array<ExcludeMatcher>
}

export function checkLoadAllowed(
  use: string,
  parsed: SkillUse,
  params: LoadPolicy,
): LoadRefusal | null {
  const { config, excludeMatchers } = params
  const { packageName, skillName } = parsed

  if (!hasNpmPackageNameShape(packageName)) {
    return packageNotListedRefusal(use, packageName)
  }

  if (isPackageExcluded(packageName, excludeMatchers)) {
    return {
      code: 'package-excluded',
      message: `Cannot load skill use "${use}": package "${packageName}" is excluded by Intent configuration.`,
    }
  }

  // Package-only pre-check: the source kind and the skill's listed name are
  // not known until resolution, and the caller may have typed an alias.
  // Load decides again on the resolved skill.
  if (!isSourcePermitted(config, packageName)) {
    return packageNotListedRefusal(use, packageName)
  }

  if (isSkillNameExcluded(packageName, skillName, excludeMatchers)) {
    return skillExcludedRefusal(use, packageName, skillName)
  }

  return null
}

// Decides on the name `list` shows for the skill, with the package's whole
// skill list, so an alias is excluded exactly when the skill it resolves to is.
// The refusal names the skill as the caller typed it.
export function checkResolvedSkillExcluded(
  use: string,
  requested: SkillUse,
  resolvedSkillName: string,
  excludeMatchers: Array<ExcludeMatcher>,
  packageSkillNames: ReadonlyArray<string>,
): LoadRefusal | null {
  const { packageName, skillName } = requested
  const excluded = isSkillExcluded(
    packageName,
    resolvedSkillName,
    excludeMatchers,
    packageSkillNames,
  )
  return excluded ? skillExcludedRefusal(use, packageName, skillName) : null
}

function pluralize(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : plural
}

function formatUnlistedNotice(
  hiddenSources: Array<IntentHiddenSourceSummary>,
  audience: IntentAudience,
): string {
  const sourceCount = hiddenSources.length
  const skillCount = hiddenSources.reduce(
    (sum, source) => sum + source.skillCount,
    0,
  )

  if (audience === 'agent') {
    return `${sourceCount} discovered ${pluralize(sourceCount, 'skill source', 'skill sources')} with ${skillCount} ${pluralize(skillCount, 'skill', 'skills')} ${pluralize(sourceCount, 'is', 'are')} hidden because ${pluralize(sourceCount, 'it is', 'they are')} not listed in intent.skills. Ask the user to run \`intent list --show-hidden\` outside the agent session to review candidates.`
  }

  // The first localeCompare in a process loads the ICU collator, so the agent
  // notice, which names no package, never sorts. Code-unit order would change
  // the order people see for mixed-case and non-ASCII names.
  const sorted = [...hiddenSources].sort((a, b) => a.name.localeCompare(b.name))
  return `${sourceCount} discovered ${pluralize(sourceCount, 'package ships', 'packages ship')} skills but ${pluralize(sourceCount, 'is', 'are')} not listed in intent.skills: ${sorted.map((source) => source.name).join(', ')}. Add to opt in.`
}

// An entry is discovered when a scanned package matches it and, for an exact
// entry, has the named skill. An excluded package still counts as discovered.
export function findUndiscoveredSources(
  matchers: Array<SkillSourceMatcher>,
  packages: Array<IntentPackage>,
): Array<ExplicitSkillSource> {
  return matchers
    .filter(({ source, matchesPackage }) => {
      const pkg = packages.find((candidate) =>
        matchesPackage(candidate.name, candidate.kind),
      )
      return (
        !pkg ||
        ('skill' in source &&
          source.skill !== undefined &&
          !pkg.skills.some((skill) => skill.name === source.skill))
      )
    })
    .map(({ source }) => source)
}

interface SourcePolicyResult {
  hiddenSourceCount: number
  hiddenSources: Array<IntentHiddenSourceSummary>
  packages: Array<IntentPackage>
  notices: Array<string>
}

export function applySourcePolicy(
  scanResult: { packages: Array<IntentPackage> },
  options: SourcePolicyOptions,
): SourcePolicyResult {
  const { config, excludeMatchers } = options
  const audience = options.audience ?? 'human'
  const sourcePolicy = compileSkillSourcePolicy(config)
  const notices: Array<string> = []

  const packages: Array<IntentPackage> = []
  const hiddenSources: Array<IntentHiddenSourceSummary> = []

  for (const pkg of scanResult.packages) {
    if (isPackageExcluded(pkg.name, excludeMatchers)) continue

    if (!sourcePolicy.permits(pkg.name, pkg.kind)) {
      if (config.mode === 'explicit') {
        hiddenSources.push({ name: pkg.name, skillCount: pkg.skills.length })
      }
      continue
    }

    const permittedSkills = pkg.skills.filter((skill) =>
      sourcePolicy.permits(pkg.name, pkg.kind, skill.name),
    )
    // An exact entry permits one skill, not its package. When no skill of
    // the package is permitted, the package is as unlisted as one that no
    // entry names. Only an explicit allowlist can reach this state.
    if (permittedSkills.length === 0 && pkg.skills.length > 0) {
      hiddenSources.push({ name: pkg.name, skillCount: pkg.skills.length })
      continue
    }

    const skillNames = pkg.skills.map((skill) => skill.name)
    const skills = permittedSkills.filter(
      (skill) =>
        !isSkillExcluded(pkg.name, skill.name, excludeMatchers, skillNames),
    )
    packages.push(
      skills.length === pkg.skills.length ? pkg : { ...pkg, skills },
    )
  }

  if (hiddenSources.length > 0) {
    notices.push(formatUnlistedNotice(hiddenSources, audience))
  }

  for (const source of findUndiscoveredSources(
    sourcePolicy.matchers,
    scanResult.packages,
  )) {
    notices.push(
      `"${source.raw}" is declared in intent.skills but was not discovered.`,
    )
  }

  if (config.mode === 'absent') notices.push(MIGRATION_NOTICE)
  else if (config.mode === 'allow-all') notices.push(ALLOW_ALL_NOTICE)
  else if (config.mode === 'empty') notices.push(EMPTY_NOTE)

  return {
    hiddenSourceCount: hiddenSources.length,
    hiddenSources,
    packages,
    notices,
  }
}

interface SkillSourcesDeclaration {
  config: SkillSourcesConfig
  // The package.json that declares the effective intent.skills, or null.
  manifestPath: string | null
}

// A null/undefined intent.skills is treated as not-declared so it cannot
// shadow a stricter parent allowlist.
export function readSkillSourcesDeclaration(
  cwd: string,
  context: ProjectContext = resolveProjectContext({ cwd }),
  fsCache?: IntentFsCache,
): SkillSourcesDeclaration {
  for (const dir of getConfigDirs(cwd, context)) {
    const intent = readPackageJson(dir, fsCache)?.intent
    if (!isRecord(intent)) continue

    if ('skills' in intent) {
      const skills = intent.skills
      if (skills === null || skills === undefined) continue
      return {
        config: parseSkillSources(skills),
        manifestPath: join(dir, 'package.json'),
      }
    }
  }

  return { config: { mode: 'absent' }, manifestPath: null }
}

export function readSkillSourcesConfig(
  cwd: string,
  context: ProjectContext = resolveProjectContext({ cwd }),
  fsCache?: IntentFsCache,
): SkillSourcesConfig {
  return readSkillSourcesDeclaration(cwd, context, fsCache).config
}

interface PolicedScan {
  hiddenSourceCount: number
  hiddenSources: Array<IntentHiddenSourceSummary>
  scan: ScanResult
  scanRoot: string
  excludePatterns: Array<string>
  droppedNames: Array<string>
  // Before the policy filters them: load's exclude decision needs every skill.
  scannedPackages: Array<IntentPackage>
}

export function scanForPolicedIntents(params: {
  cwd: string
  scanOptions: ScanOptionsWithFsCache
  coreOptions: IntentCoreOptions
  context?: ProjectContext
  config?: SkillSourcesConfig
  excludePatterns?: Array<string>
}): PolicedScan {
  const { cwd, scanOptions, coreOptions } = params
  const fsCache = scanOptions.fsCache ?? createIntentFsCache()
  const context = params.context ?? resolveProjectContext({ cwd, fsCache })
  const audience = detectIntentAudience(coreOptions.audience)
  const cachedScanOptions = { ...scanOptions, fsCache }
  // Scanned from the root that policy and the load fast path use, so a
  // subdirectory without its own package.json sees the same packages.
  const scanRoot = context.packageRoot ?? cwd
  const scanResult = scanForIntents(scanRoot, cachedScanOptions)
  const config = params.config ?? readSkillSourcesConfig(cwd, context, fsCache)
  const excludePatterns =
    params.excludePatterns ??
    getEffectiveExcludePatterns(coreOptions, context, fsCache)
  const excludeMatchers = compileExcludePatterns(excludePatterns)

  const policy = applySourcePolicy(scanResult, {
    audience,
    config,
    excludeMatchers,
  })

  // Name-only Sets, correct because the scanner guarantees at most one
  // package per name (createPackageRegistrar dedups before this runs).
  const survivingNames = new Set(policy.packages.map((pkg) => pkg.name))
  const droppedNames = scanResult.packages
    .map((pkg) => pkg.name)
    .filter((name) => !survivingNames.has(name))

  return {
    hiddenSourceCount: policy.hiddenSourceCount,
    hiddenSources: audience === 'agent' ? [] : policy.hiddenSources,
    scan: {
      ...scanResult,
      packages: policy.packages,
      warnings: scanResult.warnings.filter(
        (warning) =>
          !droppedNames.some((name) => warningMentionsPackage(warning, name)),
      ),
      notices: policy.notices,
      conflicts: scanResult.conflicts.filter((conflict) =>
        survivingNames.has(conflict.packageName),
      ),
    },
    scanRoot,
    excludePatterns,
    droppedNames,
    scannedPackages: scanResult.packages,
  }
}
