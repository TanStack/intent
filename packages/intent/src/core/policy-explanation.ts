import { findPackageExclude, findSkillExclude } from './excludes.js'
import {
  compileSkillSourcePolicy,
  findUndiscoveredSources,
} from './source-policy.js'
import type { IntentPackage } from '../shared/types.js'
import type { ExcludeMatcher } from './excludes.js'
import type { SkillSourcesConfig } from './skill-sources.js'
import type {
  IntentAvailableSkillDecision,
  IntentBlockedSkillDecision,
  IntentNotDiscoveredRule,
  IntentSkillExplanation,
  IntentSkillListExplanation,
} from './types.js'

type SkillSourceMatcher = ReturnType<
  typeof compileSkillSourcePolicy
>['matchers'][number]

type Decision = { rule?: string } & (
  | { result: 'available'; decision: IntentAvailableSkillDecision }
  | { result: 'blocked'; decision: IntentBlockedSkillDecision }
)

// The order blocked counts are reported in: exclusions first, as they decide
// before intent.skills does.
const BLOCKED_DECISIONS: ReadonlyArray<IntentBlockedSkillDecision> = [
  'package-excluded',
  'skill-excluded',
  'allowlist-empty',
  'package-not-listed',
  'skill-not-listed',
  'source-kind-mismatch',
]

function available(
  decision: IntentAvailableSkillDecision,
  rule?: string,
): Decision {
  return rule === undefined
    ? { result: 'available', decision }
    : { result: 'available', decision, rule }
}

function blocked(
  decision: IntentBlockedSkillDecision,
  rule?: string,
): Decision {
  return rule === undefined
    ? { result: 'blocked', decision }
    : { result: 'blocked', decision, rule }
}

// A package entry permits every skill of the package, so it takes precedence
// over an exact skill entry. An exact package name is the most specific one.
function decideListedSkill(
  pkg: IntentPackage,
  skillName: string,
  matchers: Array<SkillSourceMatcher>,
): Decision {
  let patternRule: string | undefined
  let skillRule: string | undefined
  let packageListed = false

  for (const { source, matchesPackage } of matchers) {
    if (!matchesPackage(pkg.name, pkg.kind)) continue
    packageListed = true
    if ('pattern' in source) {
      patternRule ??= source.raw
    } else if (source.skill === undefined) {
      return available('package-listed', source.raw)
    } else if (source.skill === skillName) {
      skillRule ??= source.raw
    }
  }

  if (patternRule !== undefined) {
    return available('package-pattern-listed', patternRule)
  }
  if (skillRule !== undefined) return available('skill-listed', skillRule)
  if (packageListed) return blocked('skill-not-listed')

  // No entry of the package's own source kind names it, so an entry that
  // matches its name is of the other kind.
  const otherKind = matchers.find(({ matchesPackage }) =>
    matchesPackage(pkg.name),
  )
  return otherKind
    ? blocked('source-kind-mismatch', otherKind.source.raw)
    : blocked('package-not-listed')
}

// Exclusions decide first, so a skill that intent.skills would not permit
// either is reported as excluded.
function decideSkill(
  pkg: IntentPackage,
  skillName: string,
  packageSkillNames: ReadonlyArray<string>,
  config: SkillSourcesConfig,
  matchers: Array<SkillSourceMatcher>,
  excludeMatchers: Array<ExcludeMatcher>,
): Decision {
  const packageExclude = findPackageExclude(pkg.name, excludeMatchers)
  if (packageExclude) return blocked('package-excluded', packageExclude.pattern)

  const skillExclude = findSkillExclude(
    pkg.name,
    skillName,
    excludeMatchers,
    packageSkillNames,
  )
  if (skillExclude) return blocked('skill-excluded', skillExclude.pattern)

  switch (config.mode) {
    case 'absent':
      return available('allowlist-absent')
    case 'allow-all':
      return available('allow-all', '*')
    case 'empty':
      return blocked('allowlist-empty')
    case 'explicit':
      return decideListedSkill(pkg, skillName, matchers)
  }
}

function toNotDiscoveredRule(
  source: SkillSourceMatcher['source'],
): IntentNotDiscoveredRule {
  const rule: IntentNotDiscoveredRule = { rule: source.raw, kind: source.kind }
  if ('id' in source) {
    rule.packageName = source.id
    if (source.skill !== undefined) rule.skillName = source.skill
  }
  return rule
}

// Counted without names, a reason that ties a hidden source to an
// intent.skills entry would let the visible entry name the hidden package. Such
// a source is counted as the hidden-source notice reports it: not listed.
function redactedDecision(
  decision: IntentBlockedSkillDecision,
  hiddenSource: boolean,
): IntentBlockedSkillDecision {
  return hiddenSource &&
    (decision === 'skill-not-listed' || decision === 'source-kind-mismatch')
    ? 'package-not-listed'
    : decision
}

/**
 * Explains the decision `applySourcePolicy` makes for each skill of the
 * scanned packages. Blocked skills are named only with `revealBlocked`;
 * otherwise they are counted, so the explanation names no package or skill
 * that the policy hides.
 */
export function explainSourcePolicy(
  packages: Array<IntentPackage>,
  options: {
    config: SkillSourcesConfig
    manifestPath: string | null
    excludeMatchers: Array<ExcludeMatcher>
    revealBlocked: boolean
  },
): IntentSkillListExplanation {
  const { config, excludeMatchers, manifestPath, revealBlocked } = options
  const { matchers, permits } = compileSkillSourcePolicy(config)
  const skills: Array<IntentSkillExplanation> = []
  const blockedCounts = new Map<
    IntentBlockedSkillDecision,
    { packageNames: Set<string>; skillCount: number }
  >()

  for (const pkg of packages) {
    const packageSkillNames = pkg.skills.map((skill) => skill.name)
    // As applySourcePolicy decides: an explicit allowlist that permits none
    // of the package's skills hides the package as an unlisted source.
    const hiddenSource =
      config.mode === 'explicit' &&
      !pkg.skills.some((skill) => permits(pkg.name, pkg.kind, skill.name))
    for (const skill of pkg.skills) {
      const decision = decideSkill(
        pkg,
        skill.name,
        packageSkillNames,
        config,
        matchers,
        excludeMatchers,
      )

      if (decision.result === 'blocked') {
        const counted = revealBlocked
          ? decision.decision
          : redactedDecision(decision.decision, hiddenSource)
        const count = blockedCounts.get(counted) ?? {
          packageNames: new Set<string>(),
          skillCount: 0,
        }
        count.packageNames.add(pkg.name)
        count.skillCount++
        blockedCounts.set(counted, count)
        if (!revealBlocked) continue
      }

      skills.push({
        packageName: pkg.name,
        skillName: skill.name,
        kind: pkg.kind,
        ...decision,
      })
    }
  }

  return {
    policy: { mode: config.mode, manifestPath },
    skills,
    blocked: BLOCKED_DECISIONS.flatMap((decision) => {
      const count = blockedCounts.get(decision)
      return count
        ? [
            {
              decision,
              packageCount: count.packageNames.size,
              skillCount: count.skillCount,
            },
          ]
        : []
    }),
    notDiscovered: findUndiscoveredSources(matchers, packages).map(
      toNotDiscoveredRule,
    ),
  }
}
