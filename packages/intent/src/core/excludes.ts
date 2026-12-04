import { dirname, join } from 'node:path'
import { errorMessage, isRecord, stringArray } from '../shared/guards.js'
import { isWithinOrEqual } from '../shared/paths.js'
import { getPackagePrefixedSkillAlias } from '../skills/use.js'
import { readPackageJson } from './package-json.js'
import { validateId, validateSkill } from './skill-sources.js'
import type { IntentFsCache } from '../discovery/fs-cache.js'
import type { ProjectContext } from './project-context.js'
import type { IntentCoreOptions } from './types.js'

const MAX_EXCLUDE_PATTERN_LENGTH = 200
const PACKAGE_NAME_BOUNDARY = /[^a-zA-Z0-9_.-]/

export interface ExcludeMatcher {
  pattern: string
  matchesPackage: (packageName: string) => boolean
  matchesSkill?: (skillName: string) => boolean
}

function normalizeExcludePatterns(value: unknown): Array<string> {
  return stringArray(value)
    .map((pattern) => pattern.trim())
    .filter(Boolean)
}

function readPackageExcludes(
  dir: string,
  fsCache?: IntentFsCache,
): Array<string> {
  const intent = readPackageJson(dir, fsCache)?.intent
  if (!isRecord(intent)) return []

  // A null exclude is read as not declared, as a null intent.skills is. Any
  // other shape was meant to restrict something, so it must not read as empty.
  const exclude = intent.exclude
  if (exclude === undefined || exclude === null) return []
  if (
    !Array.isArray(exclude) ||
    exclude.some((entry) => typeof entry !== 'string')
  ) {
    const manifestPath = join(dir, 'package.json')
    throw new Error(
      `Invalid Intent policy manifest ${manifestPath}: intent.exclude must be an array of strings.`,
    )
  }

  const patterns = normalizeExcludePatterns(exclude)
  assertPatternsCompile(
    patterns,
    `Invalid Intent policy manifest ${join(dir, 'package.json')}`,
  )
  return patterns
}

// Compiling again in each caller is cheap; this pass only attaches the source,
// which the compiled matchers no longer carry.
function assertPatternsCompile(
  patterns: Array<string>,
  sourceLabel: string,
): void {
  try {
    compileExcludePatterns(patterns)
  } catch (error) {
    throw new Error(`${sourceLabel}: ${errorMessage(error)}`)
  }
}

export function getConfigDirs(
  cwd: string,
  context: ProjectContext,
): Array<string> {
  const root = context.workspaceRoot ?? context.packageRoot ?? cwd
  const dirs: Array<string> = []
  let dir = cwd

  while (isWithinOrEqual(dir, root)) {
    dirs.push(dir)
    if (dir === root) break

    const next = dirname(dir)
    if (next === dir) break
    dir = next
  }

  return dirs
}

function getConfigExcludePatterns(
  cwd: string,
  context: ProjectContext,
  fsCache?: IntentFsCache,
): Array<string> {
  return [...getConfigDirs(cwd, context)]
    .reverse()
    .flatMap((dir) => readPackageExcludes(dir, fsCache))
}

export function getEffectiveExcludePatterns(
  options: IntentCoreOptions,
  context: ProjectContext,
  fsCache?: IntentFsCache,
): Array<string> {
  const optionPatterns = normalizeExcludePatterns(options.exclude)
  assertPatternsCompile(optionPatterns, 'Invalid Intent exclude option')
  return [
    ...getConfigExcludePatterns(context.cwd, context, fsCache),
    ...optionPatterns,
  ]
}

function assertPatternLength(pattern: string): void {
  if (pattern.length > MAX_EXCLUDE_PATTERN_LENGTH) {
    throw new Error(
      `Intent exclude pattern is too long: ${pattern.length} characters. Maximum is ${MAX_EXCLUDE_PATTERN_LENGTH}.`,
    )
  }
}

function assertValidSegment(pattern: string, invalid: string | null): void {
  if (invalid) {
    throw new Error(
      `Intent exclude pattern "${pattern}" is invalid: ${invalid}`,
    )
  }
}

// Matched without a RegExp: a pattern of several `.*` backtracks for seconds
// on a long name that almost matches, and `.` does not match a line terminator.
export function compileWildcardPattern(
  segment: string,
): (value: string) => boolean {
  const firstStar = segment.indexOf('*')
  if (firstStar === -1) {
    return (value) => value === segment
  }

  const lastStar = segment.lastIndexOf('*')
  const prefix = segment.slice(0, firstStar)
  const suffix = segment.slice(lastStar + 1)
  const middleParts = segment
    .slice(firstStar + 1, lastStar)
    .split('*')
    .filter(Boolean)

  return (value) => {
    const suffixStart = value.length - suffix.length
    if (suffixStart < prefix.length) return false
    if (!value.startsWith(prefix) || !value.endsWith(suffix)) return false

    // Taking the leftmost occurrence of each part leaves the most room for
    // the parts after it, so one pass decides the match.
    let searchFrom = prefix.length
    for (const part of middleParts) {
      const partStart = value.indexOf(part, searchFrom)
      if (partStart === -1) return false
      searchFrom = partStart + part.length
    }
    return searchFrom <= suffixStart
  }
}

export function compileExcludePatterns(
  patterns: Array<string>,
): Array<ExcludeMatcher> {
  return patterns.map((pattern) => {
    assertPatternLength(pattern)

    const hashIndex = pattern.indexOf('#')
    if (hashIndex === -1) {
      const invalidPackage = validateId(pattern)
      assertValidSegment(pattern, invalidPackage)
      return { pattern, matchesPackage: compileWildcardPattern(pattern) }
    }

    const packageSegment = pattern.slice(0, hashIndex)
    const skillSegment = pattern.slice(hashIndex + 1)
    const invalidSegment =
      validateId(packageSegment) ?? validateSkill(skillSegment)
    assertValidSegment(pattern, invalidSegment)

    if (skillSegment.replace(/\*+/g, '*') === '*') {
      return {
        pattern,
        matchesPackage: compileWildcardPattern(packageSegment),
      }
    }

    return {
      pattern,
      matchesPackage: compileWildcardPattern(packageSegment),
      matchesSkill: compileWildcardPattern(skillSegment),
    }
  })
}

// Deliberately kind-agnostic, unlike the allowlist — not a gap to close later.
export function findPackageExclude(
  packageName: string,
  matchers: Array<ExcludeMatcher>,
): ExcludeMatcher | undefined {
  return matchers.find(
    (matcher) =>
      matcher.matchesSkill === undefined && matcher.matchesPackage(packageName),
  )
}

export function isPackageExcluded(
  packageName: string,
  matchers: Array<ExcludeMatcher>,
): boolean {
  return findPackageExclude(packageName, matchers) !== undefined
}

function findSkillNameExclude(
  packageName: string,
  skillName: string,
  matchers: Array<ExcludeMatcher>,
): ExcludeMatcher | undefined {
  return matchers.find((matcher) => {
    if (!matcher.matchesPackage(packageName)) return false
    if (matcher.matchesSkill === undefined) return true
    return matcher.matchesSkill(skillName)
  })
}

// Matches the name as written, with no alias: load's check before it knows
// the package's skills.
export function isSkillNameExcluded(
  packageName: string,
  skillName: string,
  matchers: Array<ExcludeMatcher>,
): boolean {
  return findSkillNameExclude(packageName, skillName, matchers) !== undefined
}

// An exclude names a skill by its name, or by its short name when no other
// skill of the package has that name, as load reads a short name.
export function findSkillExclude(
  packageName: string,
  skillName: string,
  matchers: Array<ExcludeMatcher>,
  packageSkillNames: ReadonlyArray<string>,
): ExcludeMatcher | undefined {
  const byName = findSkillNameExclude(packageName, skillName, matchers)
  if (byName) return byName
  const alias = getPackagePrefixedSkillAlias(packageName, skillName)
  if (alias === null || packageSkillNames.includes(alias)) return undefined
  return findSkillNameExclude(packageName, alias, matchers)
}

export function isSkillExcluded(
  packageName: string,
  skillName: string,
  matchers: Array<ExcludeMatcher>,
  packageSkillNames: ReadonlyArray<string>,
): boolean {
  return (
    findSkillExclude(packageName, skillName, matchers, packageSkillNames) !==
    undefined
  )
}

// Whether an exclude names single skills of this package, so a decision
// about one of its skills needs the package's whole skill list.
export function hasSkillExcludes(
  packageName: string,
  matchers: Array<ExcludeMatcher>,
): boolean {
  return matchers.some(
    (matcher) =>
      matcher.matchesSkill !== undefined && matcher.matchesPackage(packageName),
  )
}

export function warningMentionsPackage(
  warning: string,
  packageName: string,
): boolean {
  let idx = warning.indexOf(packageName)

  while (idx !== -1) {
    const before = warning[idx - 1]
    const after = warning[idx + packageName.length]
    if (
      (before === undefined || PACKAGE_NAME_BOUNDARY.test(before)) &&
      (after === undefined || PACKAGE_NAME_BOUNDARY.test(after))
    ) {
      return true
    }

    idx = warning.indexOf(packageName, idx + packageName.length)
  }

  return false
}
