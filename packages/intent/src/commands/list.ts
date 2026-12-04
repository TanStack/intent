import { relative } from 'node:path'
import { listIntentSkills } from '../core/index.js'
import { detectIntentRunner } from '../discovery/package-manager.js'
import { formatIntentCommand } from '../shared/command-runner.js'
import { detectIntentAudience } from '../shared/environment.js'
import {
  coreOptionsFromGlobalFlags,
  noticeOptionsFromGlobalFlags,
  printDebugInfo,
  printNotices,
  printWarnings,
} from './support.js'
import type {
  IntentBlockedSkillDecision,
  IntentSkillExplanation,
  IntentSkillList,
  IntentSkillListExplanation,
  IntentSkillSummary,
} from '../core/index.js'
import type { IntentAudience } from '../core/types.js'
import type { GlobalScanFlags } from './support.js'

export interface ListCommandOptions extends GlobalScanFlags {
  json?: boolean
  showHidden?: boolean
  why?: boolean
}

function printListDebug(result: IntentSkillList): void {
  if (!result.debug) return

  printDebugInfo('intent list', [
    ['cwd', result.debug.cwd],
    ['scope', result.debug.scope],
    ['excludes', result.debug.excludes],
    ['packages', result.debug.packageCount],
    ['skills', result.debug.skillCount],
    ['warnings', result.debug.warningCount],
    ['notices', result.debug.noticeCount],
    ['conflicts', result.debug.conflictCount],
    ['packageJsonReadCount', result.debug.scan.packageJsonReadCount],
    ['packageJsonCacheHits', result.debug.scan.packageJsonCacheHits],
  ])
}

function printVersionConflicts(result: IntentSkillList): void {
  if (result.conflicts.length === 0) return

  console.log('\nVersion conflicts:\n')
  for (const conflict of result.conflicts) {
    console.log(`  ${conflict.packageName} -> using ${conflict.chosen.version}`)
    console.log(`    chosen: ${conflict.chosen.packageRoot}`)

    for (const variant of conflict.variants) {
      if (variant.packageRoot === conflict.chosen.packageRoot) continue
      console.log(
        `    also found: ${variant.version} at ${variant.packageRoot}`,
      )
    }

    console.log()
  }
}

function groupSkillsByPackageRoot(
  skills: Array<IntentSkillSummary>,
): Map<string, Array<IntentSkillSummary>> {
  const grouped = new Map<string, Array<IntentSkillSummary>>()

  for (const skill of skills) {
    const packageSkills = grouped.get(skill.packageRoot)
    if (packageSkills) {
      packageSkills.push(skill)
    } else {
      grouped.set(skill.packageRoot, [skill])
    }
  }

  return grouped
}

function printHiddenSources(result: IntentSkillList, audience: string): void {
  if (result.hiddenSourceCount === 0) return

  if (audience === 'agent') {
    console.log(
      'Hidden skill sources are not revealed in agent sessions. Run this command outside the agent session to review candidates.',
    )
    return
  }

  if (result.hiddenSources.length === 0) return

  console.log('\nHidden skill sources:\n')
  for (const source of result.hiddenSources) {
    console.log(
      `  ${source.name} (${source.skillCount} ${source.skillCount === 1 ? 'skill' : 'skills'})`,
    )
  }
}

const SOURCE_KINDS = { npm: 'an npm source', workspace: 'a workspace source' }

function describeDecision(explanation: IntentSkillExplanation): string {
  const { kind, rule } = explanation
  switch (explanation.decision) {
    case 'allowlist-absent':
      return 'intent.skills is not set, so every discovered source is shown'
    case 'allow-all':
      return 'intent.skills is ["*"], which permits every source'
    case 'package-listed':
      return `the package is listed in intent.skills as "${rule}"`
    case 'package-pattern-listed':
      return `intent.skills pattern "${rule}" matches the package`
    case 'skill-listed':
      return `the skill is listed in intent.skills as "${rule}"`
    case 'package-excluded':
      return `intent.exclude "${rule}" excludes the package`
    case 'skill-excluded':
      return `intent.exclude "${rule}" excludes the skill`
    case 'allowlist-empty':
      return 'intent.skills is empty, so no source is permitted'
    case 'package-not-listed':
      return 'the package is not listed in intent.skills'
    case 'skill-not-listed':
      return 'intent.skills lists other skills of the package, not this one'
    case 'source-kind-mismatch': {
      const listedKind = kind === 'npm' ? 'workspace' : 'npm'
      return `intent.skills lists "${rule}" as ${SOURCE_KINDS[listedKind]}, but the package is ${SOURCE_KINDS[kind]}`
    }
  }
}

const BLOCKED_LABELS: Record<IntentBlockedSkillDecision, string> = {
  'package-excluded': 'package excluded by intent.exclude',
  'skill-excluded': 'skill excluded by intent.exclude',
  'allowlist-empty': 'intent.skills is empty',
  'package-not-listed': 'package not listed in intent.skills',
  'skill-not-listed': 'skill not listed in intent.skills',
  'source-kind-mismatch': 'listed in intent.skills as another source kind',
}

function describePolicy(policy: IntentSkillListExplanation['policy']): string {
  const where = policy.manifestPath
    ? ` in ${relative(process.cwd(), policy.manifestPath)}`
    : ''
  switch (policy.mode) {
    case 'absent':
      return 'intent.skills: not set, so every discovered source is shown'
    case 'empty':
      return `intent.skills: []${where}, so no source is permitted`
    case 'allow-all':
      return `intent.skills: ["*"]${where}, so every source is permitted`
    case 'explicit':
      return `intent.skills: allowlist${where}`
  }
}

function explanationKey(packageName: string, skillName: string): string {
  return `${packageName}\u0000${skillName}`
}

function formatCount(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`
}

// Starts without a blank line: the skill tree before it ends with one.
function printSkillPolicy(
  explanation: IntentSkillListExplanation,
  audience: IntentAudience,
): void {
  console.log('Skill policy:\n')
  console.log(`  ${describePolicy(explanation.policy)}`)

  const blockedSkills = explanation.skills.filter(
    (skill) => skill.result === 'blocked',
  )
  const blockedSkillCount = explanation.blocked.reduce(
    (sum, count) => sum + count.skillCount,
    0,
  )
  if (blockedSkillCount === 0) {
    console.log('  Blocked: none')
  } else {
    console.log(
      `  Blocked: ${formatCount(blockedSkillCount, 'skill', 'skills')}`,
    )
    for (const count of explanation.blocked) {
      console.log(
        `    ${formatCount(count.skillCount, 'skill', 'skills')} in ${formatCount(count.packageCount, 'package', 'packages')}: ${BLOCKED_LABELS[count.decision]}`,
      )
    }
    if (blockedSkills.length === 0) {
      console.log(
        audience === 'agent'
          ? '  Blocked skills are not named in agent sessions. Ask the user to run `intent list --why --show-hidden` outside the agent session to review them.'
          : '  Run `intent list --why --show-hidden` to name them.',
      )
    }
  }

  if (explanation.notDiscovered.length > 0) {
    console.log('  Declared in intent.skills but not discovered:')
    for (const { rule } of explanation.notDiscovered) {
      console.log(`    ${rule}`)
    }
  }

  if (blockedSkills.length === 0) return

  console.log('\nBlocked skills:\n')
  for (const skill of blockedSkills) {
    console.log(`  ${skill.packageName}#${skill.skillName}`)
    console.log(`    Why: ${describeDecision(skill)}`)
  }
}

export async function runListCommand(
  options: ListCommandOptions,
): Promise<void> {
  const audience = detectIntentAudience()
  const result = listIntentSkills({
    ...coreOptionsFromGlobalFlags(options),
    audience,
    explain: options.why,
    showHidden: options.showHidden,
  })
  const noticeOptions = noticeOptionsFromGlobalFlags(options)
  printListDebug(result)

  if (options.json) {
    const {
      debug: _debug,
      packageManager: _packageManager,
      ...jsonResult
    } = result
    console.log(JSON.stringify(jsonResult, null, 2))
    return
  }

  if (result.packages.length === 0) {
    console.log('No intent-enabled packages found.')
    if (options.showHidden) {
      printHiddenSources(result, audience)
    }
    if (result.explanation) {
      console.log()
      printSkillPolicy(result.explanation, audience)
    }
    if (result.warnings.length > 0) {
      console.log()
      printWarnings(result.warnings)
    }
    printNotices(result.notices, noticeOptions)
    return
  }

  const { computeSkillNameWidth, printSkillTree, printTable } =
    await import('../shared/display.js')

  const packageNoun = result.packages.length === 1 ? 'package' : 'packages'
  const skillNoun = result.skills.length === 1 ? 'skill' : 'skills'
  console.log(
    `\n${result.packages.length} intent-enabled ${packageNoun}, ${result.skills.length} ${skillNoun}\n`,
  )

  const rows = result.packages.map((pkg) => [
    pkg.name,
    pkg.source,
    pkg.version,
    String(pkg.skillCount),
  ])
  printTable(['PACKAGE', 'SOURCE', 'VERSION', 'SKILLS'], rows)

  printVersionConflicts(result)

  if (options.showHidden) {
    printHiddenSources(result, audience)
  }

  const skillsByPackageRoot = groupSkillsByPackageRoot(result.skills)
  const allSkills = result.packages.map((pkg) =>
    (skillsByPackageRoot.get(pkg.packageRoot) ?? []).map((skill) => ({
      name: skill.skillName,
      description: skill.description,
      type: skill.type,
    })),
  )
  const nameWidth = computeSkillNameWidth(allSkills)
  const showTypes = result.skills.some((skill) => skill.type)
  const scopeArgs = options.globalOnly
    ? ['--global-only']
    : options.global
      ? ['--global']
      : []

  const runner = detectIntentRunner()
  const explanations = new Map(
    result.explanation?.skills.map((skill) => [
      explanationKey(skill.packageName, skill.skillName),
      skill,
    ]),
  )

  console.log(`\nSkills:\n`)
  for (const pkg of result.packages) {
    console.log(`  ${pkg.name}`)
    printSkillTree(
      (skillsByPackageRoot.get(pkg.packageRoot) ?? []).map((skill) => {
        const explanation = explanations.get(
          explanationKey(skill.packageName, skill.skillName),
        )
        return {
          name: skill.skillName,
          description: skill.description,
          loadCommand: formatIntentCommand(runner, [
            'load',
            `${skill.packageName}#${skill.skillName}`,
            ...scopeArgs,
          ]),
          type: skill.type,
          why: explanation ? describeDecision(explanation) : undefined,
        }
      }),
      { nameWidth, showTypes },
    )
    console.log()
  }

  if (result.explanation) {
    printSkillPolicy(result.explanation, audience)
    console.log()
  }

  printWarnings(result.warnings)
  printNotices(result.notices, noticeOptions)
}
