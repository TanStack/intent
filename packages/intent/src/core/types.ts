import type {
  IntentPackage,
  PackageManager,
  ScanScope,
  ScanStats,
  VersionConflict,
} from '../shared/types.js'

export interface IntentCoreOptions {
  audience?: IntentAudience
  cwd?: string
  debug?: boolean
  global?: boolean
  globalOnly?: boolean
  exclude?: Array<string>
}

export interface IntentListOptions extends IntentCoreOptions {
  // Adds `explanation` to the result.
  explain?: boolean
  // With `explain` in a human session, names each blocked skill. Agent
  // sessions and the default only count blocked skills.
  showHidden?: boolean
}

export type IntentAudience = 'agent' | 'human'

export interface IntentHiddenSourceSummary {
  name: string
  skillCount: number
}

export type IntentAvailableSkillDecision =
  | 'allowlist-absent'
  | 'allow-all'
  | 'package-listed'
  | 'package-pattern-listed'
  | 'skill-listed'

export type IntentBlockedSkillDecision =
  | 'package-excluded'
  | 'skill-excluded'
  | 'allowlist-empty'
  | 'package-not-listed'
  | 'skill-not-listed'
  | 'source-kind-mismatch'

export type IntentSkillExplanation = {
  packageName: string
  skillName: string
  kind: IntentPackage['kind']
  // The intent.skills entry or intent.exclude pattern behind the decision.
  rule?: string
} & (
  | { result: 'available'; decision: IntentAvailableSkillDecision }
  | { result: 'blocked'; decision: IntentBlockedSkillDecision }
)

export interface IntentBlockedSkillCount {
  decision: IntentBlockedSkillDecision
  packageCount: number
  skillCount: number
}

export interface IntentNotDiscoveredRule {
  rule: string
  kind: IntentPackage['kind']
  packageName?: string
  skillName?: string
}

export interface IntentSkillListExplanation {
  policy: {
    mode: 'absent' | 'empty' | 'allow-all' | 'explicit'
    // The package.json whose intent.skills applies, or null when none does.
    manifestPath: string | null
  }
  skills: Array<IntentSkillExplanation>
  blocked: Array<IntentBlockedSkillCount>
  notDiscovered: Array<IntentNotDiscoveredRule>
}

export interface IntentSkillSummary {
  use: string
  packageName: string
  packageRoot: string
  packageVersion: string
  packageSource: IntentPackage['source']
  skillName: string
  description: string
  purpose?: string
  type?: string
  framework?: string
}

export interface IntentPackageSummary {
  name: string
  version: string
  source: IntentPackage['source']
  packageRoot: string
  skillCount: number
}

export interface IntentSkillList {
  packageManager: PackageManager
  skills: Array<IntentSkillSummary>
  packages: Array<IntentPackageSummary>
  hiddenSourceCount: number
  hiddenSources: Array<IntentHiddenSourceSummary>
  warnings: Array<string>
  notices: Array<string>
  conflicts: Array<VersionConflict>
  explanation?: IntentSkillListExplanation
  debug?: IntentSkillListDebug
}

export interface ResolvedIntentSkill {
  path: string
  packageRoot: string
  packageName: string
  skillName: string
  version: string
  source: IntentPackage['source']
  warnings: Array<string>
  conflict: VersionConflict | null
  debug?: LoadedIntentSkillDebug
}

export interface LoadedIntentSkill extends ResolvedIntentSkill {
  content: string
}

export interface IntentSkillListDebug {
  cwd: string
  scope: ScanScope
  excludes: Array<string>
  packageCount: number
  skillCount: number
  warningCount: number
  noticeCount: number
  conflictCount: number
  scan: ScanStats
}

export interface LoadedIntentSkillDebug {
  cwd: string
  scope: ScanScope
  resolution: 'fast-path' | 'full-scan'
  excludes: Array<string>
  packageName: string
  skillName: string
  version: string
  source: IntentPackage['source']
  path: string
  warningCount: number
  scan: ScanStats
}

export type IntentCoreErrorCode =
  | 'invalid-options'
  | 'invalid-skill-use'
  | 'package-not-found'
  | 'package-excluded'
  | 'package-not-listed'
  | 'skill-excluded'
  | 'skill-not-found'
  | 'skill-path-outside-package'
  | 'skill-file-not-found'
