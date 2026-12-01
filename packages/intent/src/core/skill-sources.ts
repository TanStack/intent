// Static-discovery invariant: this module only inspects strings. It never
// resolves, requires, or executes any discovered package.

const MAX_PACKAGE_PATTERN_LENGTH = 200

type SkillSource = { raw: string; kind: 'npm' | 'workspace' } & (
  | { id: string; skill?: string }
  | { pattern: string }
)

/**
 * `absent` (key missing, v0 upgrade path) and `empty` (`[]`) are deliberately
 * distinct: absent is show-all, empty is deny-all.
 */
export type SkillSourcesConfig =
  | { mode: 'absent' }
  | { mode: 'empty' }
  | { mode: 'allow-all' }
  | { mode: 'explicit'; sources: Array<SkillSource> }

export interface SkillSourceIssue {
  raw: string | null
  message: string
}

export class SkillSourcesParseError extends Error {
  readonly issues: Array<SkillSourceIssue>

  constructor(issues: Array<SkillSourceIssue>) {
    super(formatIssues(issues))
    this.name = 'SkillSourcesParseError'
    this.issues = issues
  }
}

/**
 * Strictness is fail-whole-list: every malformed entry is collected and
 * reported together, and a single bad entry rejects the entire list rather
 * than silently applying a partial allowlist.
 */
export function parseSkillSources(value: unknown): SkillSourcesConfig {
  if (value === undefined || value === null) {
    return { mode: 'absent' }
  }

  if (!Array.isArray(value)) {
    throw new SkillSourcesParseError([
      {
        raw: null,
        message: `intent.skills must be an array of source strings, received ${describeType(
          value,
        )}.`,
      },
    ])
  }

  if (value.length === 0) {
    return { mode: 'empty' }
  }

  const issues: Array<SkillSourceIssue> = []
  const sources: Array<SkillSource> = []
  const seenRaw = new Set<string>()
  const seenIdentity = new Set<string>()
  let allowAll = false

  for (const entry of value) {
    if (typeof entry !== 'string') {
      issues.push({
        raw: null,
        message: `Entry must be a string, received ${describeType(entry)}.`,
      })
      continue
    }

    if (seenRaw.has(entry)) {
      issues.push({ raw: entry, message: 'Duplicate entry.' })
      continue
    }
    seenRaw.add(entry)

    const trimmed = entry.trim()
    if (trimmed === '') {
      issues.push({ raw: entry, message: 'Entry is empty.' })
      continue
    }

    if (entry === '*') {
      allowAll = true
      continue
    }

    // Only the exact raw entry is the trust-all switch. Whitespace must not
    // turn a package pattern into allow-all after normalization.
    if (trimmed === '*') {
      issues.push({
        raw: entry,
        message: 'The "*" wildcard must be the exact entry "*".',
      })
      continue
    }

    const parsed = parseEntry(entry, trimmed)
    if ('message' in parsed) {
      issues.push(parsed)
      continue
    }

    const selector = 'pattern' in parsed ? parsed.pattern : parsed.id
    const skill = 'skill' in parsed ? parsed.skill : undefined
    const identity = `${parsed.kind}\u0000${selector}\u0000${skill ?? ''}`
    if (seenIdentity.has(identity)) continue
    seenIdentity.add(identity)
    sources.push(parsed)
  }

  if (issues.length > 0) {
    throw new SkillSourcesParseError(issues)
  }

  if (allowAll) {
    return { mode: 'allow-all' }
  }

  return { mode: 'explicit', sources }
}

function parseEntry(
  raw: string,
  trimmed: string,
): SkillSource | SkillSourceIssue {
  // A source prefix sits in the package part. The part after "#" is a skill
  // name, where a colon is not a prefix separator.
  const hashIndex = trimmed.indexOf('#')
  const packagePart = hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex)
  const colon = packagePart.indexOf(':')

  // npm names cannot contain ':', so a colon-free entry is unambiguously npm.
  if (colon === -1) return packageSource(raw, trimmed, 'npm')

  const prefix = trimmed.slice(0, colon)
  const rest = trimmed.slice(colon + 1).trim()

  switch (prefix) {
    case 'workspace': {
      if (rest === '') {
        return {
          raw,
          message: `Workspace source "${trimmed}" is missing a package name.`,
        }
      }
      return packageSource(raw, rest, 'workspace')
    }
    case 'git':
      return {
        raw,
        message: `Git source "${trimmed}" is not supported.`,
      }
    default:
      return {
        raw,
        message: `Unknown source prefix "${prefix}" in "${trimmed}".`,
      }
  }
}

function packageSource(
  raw: string,
  selector: string,
  kind: 'npm' | 'workspace',
): SkillSource | SkillSourceIssue {
  const hashIndex = selector.indexOf('#')
  if (hashIndex === -1) {
    const invalid = validateId(selector)
    if (invalid) {
      const entry = raw.trim()
      return { raw, message: `Invalid ${kind} source "${entry}": ${invalid}` }
    }
    if (!selector.includes('*')) return { raw, id: selector, kind }
    if (selector.length > MAX_PACKAGE_PATTERN_LENGTH) {
      return {
        raw,
        message: `package pattern is too long: ${selector.length} characters. Maximum is ${MAX_PACKAGE_PATTERN_LENGTH}.`,
      }
    }
    return { raw, pattern: selector, kind }
  }

  const id = selector.slice(0, hashIndex)
  const skill = selector.slice(hashIndex + 1)
  const invalidId = validateId(id)
  if (invalidId) return { raw, message: invalidId }
  if (id.includes('*')) {
    return {
      raw,
      message: 'exact package selectors cannot contain "*".',
    }
  }
  const invalidSkill = validateSkill(skill)
  if (invalidSkill) return { raw, message: invalidSkill }
  if (skill.includes('#')) {
    return { raw, message: 'skill names cannot contain "#".' }
  }
  if (skill.includes('*')) {
    return { raw, message: 'exact skill selectors cannot contain "*".' }
  }
  return { raw, id, kind, skill }
}

// validateId and validateSkill hold the rules every selector follows, in
// intent.skills and in intent.exclude. A rule for one list only (no "*" in an
// exact selector) stays with that list.
export function validateId(id: string): string | null {
  if (id === '') return 'package name is empty.'
  if (/\s/.test(id)) {
    return 'package names cannot contain whitespace.'
  }
  if (id.includes(':')) {
    return 'package names cannot contain ":".'
  }
  return null
}

export function validateSkill(skill: string): string | null {
  if (skill === '') return 'skill name is empty.'
  if (/\s/.test(skill)) return 'skill names cannot contain whitespace.'
  return null
}

function describeType(value: unknown): string {
  if (value === null) return 'null'
  return Array.isArray(value) ? 'array' : typeof value
}

function formatIssues(issues: Array<SkillSourceIssue>): string {
  const lines = issues.map((issue) =>
    issue.raw === null
      ? `  - ${issue.message}`
      : `  - "${issue.raw}": ${issue.message}`,
  )
  return ['Invalid intent.skills configuration:', ...lines].join('\n')
}
