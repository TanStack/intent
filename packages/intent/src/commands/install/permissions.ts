import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import {
  compileExcludePatterns,
  getConfigDirs,
  getEffectiveExcludePatterns,
  isPackageExcluded,
  isSkillExcluded,
} from '../../core/excludes.js'
import { readPackageJson } from '../../core/package-json.js'
import { resolveProjectContext } from '../../core/project-context.js'
import { parseSkillSources } from '../../core/skill-sources.js'
import {
  compileSkillSourcePolicy,
  isSourcePermitted,
} from '../../core/source-policy.js'
// Permission setup and review must show unpoliced candidates for human selection.
// oxlint-disable-next-line no-restricted-imports
import { scanForIntents } from '../../discovery/scanner.js'
import {
  ALLOW_ALL_NOTICE,
  printNotices,
  printWarnings,
} from '../../shared/cli-output.js'
import {
  preparePackageSkillsUpdate,
  writePreparedPackageSkillsUpdate,
} from './package-json.js'
import type { IntentPackage, ScanResult } from '../../shared/types.js'

// Every text field is terminal-safe: permissionPackages cleans the third-party
// text once, so the prompts print these values as they are.
export interface PermissionPackage {
  id: string
  version: string
  skills: Array<{
    id: string
    name: string
    description: string
    // Not selectable. `unshowable` says why when the cause is not intent.exclude.
    excluded: boolean
    unshowable?: true
  }>
}

export interface PermissionSelection {
  skills: Array<string>
  exclude: Array<string>
}

export interface PermissionPrompts {
  selectPermissions: (
    packages: Array<PermissionPackage>,
  ) => Promise<Array<string> | null>
  reviewPermissions: (
    packages: Array<PermissionPackage>,
    selection: PermissionSelection,
  ) => Promise<PermissionSelection | null>
  editPermissions: (
    packages: Array<PermissionPackage>,
    selection: PermissionSelection,
  ) => Promise<PermissionSelection | null>
  confirmWrite: (
    denyAll: boolean,
    review?: boolean,
  ) => Promise<boolean | 'review' | null>
}

export interface PermissionSetupRuntime {
  scan?: (root: string) => ScanResult
  prompts: PermissionPrompts
}

export type PermissionSetupResult =
  | { status: 'canceled' }
  | { status: 'unavailable' }
  | {
      packageJsonPath: string
      status: 'unchanged' | 'updated'
      available?: { skills: number; packages: number }
    }

function selectorForPackage(pkg: IntentPackage): string {
  return pkg.kind === 'workspace' ? `workspace:${pkg.name}` : pkg.name
}

interface PermissionPackageId {
  kind: 'npm' | 'workspace'
  name: string
}

export function parsePermissionPackageId(id: string): PermissionPackageId {
  return id.startsWith('workspace:')
    ? { kind: 'workspace', name: id.slice('workspace:'.length) }
    : { kind: 'npm', name: id }
}

// The locale is fixed so that prompts and saved rules have the same order on
// every machine: without one, the order follows the machine's locale.
function compareText(left: string, right: string): number {
  return left.localeCompare(right, 'en')
}

// Package names, versions, skill names, and descriptions are third-party
// text, and the prompts print them on the screen where the user decides what
// to trust. Removing whole escape sequences can leave a bare ESC, so every
// remaining control character goes too; no sequence can start without one.
function terminalSafeText(text: string): string {
  const withoutSequences = stripVTControlCharacters(text)
  return withoutSequences.replace(/\s+/g, ' ').replace(/\p{Cc}/gu, '')
}

function permissionPackages(
  packages: Array<IntentPackage>,
  excludes: ReturnType<typeof compileExcludePatterns>,
): Array<PermissionPackage> {
  return packages.map((pkg) => {
    const selector = selectorForPackage(pkg)
    const id = terminalSafeText(selector)
    // A rule saved from cleaned text would name a different package or skill
    // than the real one, so a changed name is never selectable.
    const isIdChanged = id !== selector
    const skills = [...pkg.skills].sort((left, right) =>
      compareText(left.name, right.name),
    )
    const skillNames = skills.map((skill) => skill.name)
    return {
      id,
      version: terminalSafeText(pkg.version),
      skills: skills.map((skill) => {
        const name = terminalSafeText(skill.name)
        const isNameChanged = name !== skill.name
        const isUnshowable = isIdChanged || isNameChanged
        return {
          id: `${id}#${name}`,
          name,
          description: terminalSafeText(skill.description),
          excluded:
            isUnshowable ||
            isPackageExcluded(pkg.name, excludes) ||
            isSkillExcluded(pkg.name, skill.name, excludes, skillNames),
          ...(isUnshowable && { unshowable: true as const }),
        }
      }),
    }
  })
}

export function selectedPermissionSkills(
  packages: Array<PermissionPackage>,
  selection: PermissionSelection,
): Array<PermissionPackage['skills'][number]> {
  const policy = compileSkillSourcePolicy(parseSkillSources(selection.skills))
  const excludes = compileExcludePatterns(selection.exclude)
  return packages.flatMap((pkg) => {
    const { kind, name } = parsePermissionPackageId(pkg.id)
    const skillNames = pkg.skills.map((skill) => skill.name)
    return pkg.skills.filter(
      (skill) =>
        !skill.excluded &&
        policy.permits(name, kind, skill.name) &&
        !isSkillExcluded(name, skill.name, excludes, skillNames),
    )
  })
}

function normalizePermissions(selected: Array<string>): Array<string> {
  const values = [...new Set(selected)]
  if (values.includes('*')) return ['*']
  return values
    .filter((value) => {
      const config = parseSkillSources([value])
      if (config.mode !== 'explicit') return true
      const source = config.sources[0]!
      if ('pattern' in source) return true
      const others = parseSkillSources(
        values.filter(
          (other) =>
            other !== value &&
            (source.skill !== undefined || !other.includes('#')),
        ),
      )
      return !isSourcePermitted(others, source.id, source.kind, source.skill)
    })
    .sort(compareText)
}

export async function setupInitialPermissions({
  dryRun = false,
  review = false,
  root,
  runtime,
}: {
  dryRun?: boolean
  review?: boolean
  root: string
  runtime: PermissionSetupRuntime
}): Promise<PermissionSetupResult> {
  const context = resolveProjectContext({ cwd: root })
  if (!context.targetPackageJsonPath) {
    throw new Error(
      'Cannot configure permissions: no owning package.json was found.',
    )
  }

  const originalManifest = readFileSync(context.targetPackageJsonPath, 'utf8')
  const policyManifests = review
    ? getConfigDirs(root, context).map((dir) => ({
        dir,
        manifest: readPackageJson(dir),
      }))
    : []
  const assertPolicyUnchanged = () => {
    if (
      policyManifests.some(
        ({ dir, manifest }) =>
          JSON.stringify(readPackageJson(dir)) !== JSON.stringify(manifest),
      )
    ) {
      throw new Error(
        'Project policy changed during permission review. Run intent install --review again.',
      )
    }
  }
  let initial: Array<string> | undefined
  let inheritedFrom: string | undefined
  if (review) {
    for (const { dir, manifest } of policyManifests) {
      const intent = manifest?.intent as Record<string, unknown> | undefined
      if (intent?.skills === undefined || intent.skills === null) continue
      parseSkillSources(intent.skills)
      initial = intent.skills as Array<string>
      if (join(dir, 'package.json') !== context.targetPackageJsonPath) {
        inheritedFrom = join(dir, 'package.json')
      }
      break
    }
  }

  const scan = (
    runtime.scan ?? ((cwd) => scanForIntents(cwd, { scope: 'local' }))
  )(root)
  const packages = [...scan.packages].sort((left, right) => {
    const leftSelector = selectorForPackage(left)
    const rightSelector = selectorForPackage(right)
    return compareText(leftSelector, rightSelector)
  })
  const excludes = compileExcludePatterns(
    getEffectiveExcludePatterns({}, context),
  )
  printWarnings(scan.warnings)
  const candidates = permissionPackages(packages, excludes)
  const discoveredSkills = candidates.flatMap((pkg) => pkg.skills)
  const excludedCount = discoveredSkills.filter(
    (skill) => skill.excluded && !skill.unshowable,
  ).length
  const availableSkillCount = discoveredSkills.filter(
    (skill) => !skill.excluded,
  ).length
  console.log(
    `Found ${discoveredSkills.length} skill${discoveredSkills.length === 1 ? '' : 's'} in ${packages.length} package${packages.length === 1 ? '' : 's'}.`,
  )
  if (availableSkillCount === 0 && initial === undefined) {
    console.log(
      discoveredSkills.length === 0
        ? 'No intent-enabled skills found. Install a package that ships skills, then run intent install again.'
        : excludedCount === 0
          ? 'No discovered skill has a name that can be shown and saved. Rename them in their packages, then run intent install again.'
          : 'All discovered skills are excluded by intent.exclude. Review your exclusions, then run intent install again.',
    )
    console.log('Permissions and guidance unchanged.')
    return { status: 'unavailable' }
  }
  if (excludedCount > 0) {
    console.log(
      `${excludedCount} skill${excludedCount === 1 ? '' : 's'} excluded by intent.exclude.`,
    )
  }
  console.log('Skills can change when dependencies update.')
  if (inheritedFrom) {
    console.log(
      `Current permissions inherited from ${inheritedFrom}. Confirming changes creates a local override in ${context.targetPackageJsonPath}; inherited exclusions still apply.`,
    )
  }
  let selection: PermissionSelection
  if (initial !== undefined) {
    const edited = await runtime.prompts.editPermissions(candidates, {
      skills: [...initial],
      exclude: [],
    })
    if (edited === null) return { status: 'canceled' }
    selection = edited
  } else {
    const selected = await runtime.prompts.selectPermissions(candidates)
    if (selected === null) return { status: 'canceled' }
    selection = { skills: selected, exclude: [] }
  }
  for (;;) {
    const skills =
      initial === undefined
        ? normalizePermissions(selection.skills)
        : selection.skills
    parseSkillSources(skills)
    const update = preparePackageSkillsUpdate(
      context.targetPackageJsonPath,
      skills,
      selection.exclude,
    )
    assertPolicyUnchanged()
    if (update.source !== originalManifest) {
      throw new Error(
        'Project policy changed during permission review. Run intent install --review again.',
      )
    }
    const enabled = selectedPermissionSkills(candidates, selection)
    const packageCount = new Set(enabled.map((skill) => skill.id.split('#')[0]))
      .size

    console.log(`Permission destination: ${context.targetPackageJsonPath}`)
    if (skills.length === 0) {
      console.log(
        'No skills selected. This disables all skill sources, including future sources, until you edit intent.skills.',
      )
    } else {
      console.log(
        `Selected: ${enabled.length} skill${enabled.length === 1 ? '' : 's'} from ${packageCount} package${packageCount === 1 ? '' : 's'} currently available.`,
      )
      if (skills.some((skill) => !skill.includes('#'))) {
        console.log(
          'Package and scope rules also enable future skills in matching sources. Exclusions still apply.',
        )
      }
    }
    for (const [label, values] of [
      ['intent.skills', skills],
      ['Add to intent.exclude', selection.exclude],
    ] as const) {
      if (values.length === 0) continue
      console.log(`${label}: ${JSON.stringify(values)}`)
    }
    if (initial !== undefined) {
      const before = new Set(initial)
      const after = new Set(skills)
      for (const [label, entries] of [
        ['Add permissions', skills.filter((rule) => !before.has(rule))],
        ['Remove permissions', initial.filter((rule) => !after.has(rule))],
      ] as const) {
        if (entries.length > 0)
          console.log(
            `${label}: ${JSON.stringify(entries.slice(0, 6))}${entries.length > 6 ? ` (+${entries.length - 6} more; choose Show exact proposed configuration in review)` : ''}`,
          )
      }
    }
    if (skills.includes('*')) printNotices([ALLOW_ALL_NOTICE])

    if (dryRun) {
      return {
        packageJsonPath: context.targetPackageJsonPath,
        status: 'unchanged',
      }
    }
    const confirmation = await (initial === undefined
      ? runtime.prompts.confirmWrite(skills.length === 0)
      : runtime.prompts.confirmWrite(skills.length === 0, true))
    if (confirmation === 'review') {
      const reviewed = await (
        initial === undefined
          ? runtime.prompts.reviewPermissions
          : runtime.prompts.editPermissions
      )(candidates, selection)
      if (reviewed === null) return { status: 'canceled' }
      selection = reviewed
      continue
    }
    // A canceled prompt has already printed the cancel line.
    if (confirmation === null) return { status: 'canceled' }
    if (confirmation !== true) {
      console.log('Permissions: canceled.')
      return { status: 'canceled' }
    }
    assertPolicyUnchanged()
    // `intent list` shows a skill whose name cannot be shown here, so the
    // install command counts those with its own scan.
    const isCountExact =
      review || !discoveredSkills.some((skill) => skill.unshowable)
    const unchanged =
      initial !== undefined &&
      JSON.stringify(skills) === JSON.stringify(initial) &&
      selection.exclude.length === 0
    return {
      packageJsonPath: context.targetPackageJsonPath,
      status: unchanged
        ? 'unchanged'
        : writePreparedPackageSkillsUpdate(update),
      available: isCountExact
        ? { skills: enabled.length, packages: packageCount }
        : undefined,
    }
  }
}
