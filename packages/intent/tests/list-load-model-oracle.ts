/**
 * The shared parts of the list and load oracles: the history grammar, the
 * model, the driver, and the checks. Each law has its own oracle file, named
 * `list-load-<law>.oracle.ts`, so the gap check reruns only the laws that own a
 * changed function.
 *
 * The easy case to get wrong is a package with two skills that share a short
 * name. With skills `x` and `a/x`, `load('a#x')` means `x`, and `a/x` keeps its
 * own name. An exclude of `a#x` must remove `x` alone.
 *
 * Three parts decide the answer. The catalog is what list shows. The gate is
 * the policy check that load runs before and after it resolves a skill. The
 * fast path is load's direct look into `node_modules`, which skips the full
 * scan when it finds the package.
 *
 * The model reads only the history: which packages are installed, with which
 * skills, the workspace layout, and the policy. The driver writes that tree
 * to a temporary directory, calls list once, and loads a fixed set of uses:
 * every skill of every package by its full name and by its short name, plus
 * malformed uses. The check compares at the list result and at each load.
 *
 * Limits shared by every law: global scans, Yarn PnP, nested workspace
 * members with their own policy, and exclude patterns with a wildcard inside
 * a skill name are not generated.
 *
 * Every law also carries a work bound of 1. Under the gap check, a change to
 * owned code that makes the same history do more work fails the law `work
 * bound`, so a shortcut that exists only for speed cannot be lost unseen.
 * Decision by Sarah (GitHub LadyBluenotes), 2026-12-02.
 */
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { differs, pass, violation } from '@tanstack/oracles'
import fc from 'fast-check'
import { afterAll } from 'vitest'
import { listIntentSkills, loadIntentSkill } from '../src/core/intent-core.js'
import type { Observation, Verdict } from '@tanstack/oracles'

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------
//
// A history is one project: three npm packages that may be installed, a
// second copy of `b` under a host package, one workspace package `w`, the
// directory load and list run from, and the policy. Each package can ship
// `core`, `x`, and `<short>/x`, so two skills can share a short name.

// `null` is documented to behave like an absent key: it inherits.
type AllowMode = 'absent' | 'null' | 'list'
type SkillSet = { core: boolean; x: boolean; prefixedX: boolean }
type WorkspaceLayout = 'none' | 'unlinked' | 'root-link'
type ProjectDirectory = 'root' | 'src'

const ALLOW_ENTRIES = [
  '*',
  'a',
  'b',
  '@s/c',
  '@s/*',
  'b*c',
  '@*/*',
  '*-*',
  'w',
  'workspace:w',
  'workspace:*',
  'a#core',
  'a#x',
  'a#a/x',
  'b#core',
  '@s/c#c/x',
  'workspace:w#w/x',
] as const
type AllowEntry = (typeof ALLOW_ENTRIES)[number]

const EXCLUDE_ENTRIES = [
  'a',
  '@s/*',
  'a#core',
  'a#x',
  'a#a/x',
  '*#core',
  '*#x',
  'b#*',
  'w#x',
  '@s/c#c/x',
] as const
type ExcludeEntry = (typeof EXCLUDE_ENTRIES)[number]

export type History = {
  a: SkillSet | null
  b: SkillSet | null
  bNested: SkillSet | null
  c: SkillSet | null
  workspace: WorkspaceLayout
  w: SkillSet
  directory: ProjectDirectory
  allowMode: AllowMode
  allow: Record<AllowEntry, boolean>
  exclude: Record<ExcludeEntry, boolean>
}

function flagsFor<const TKey extends string>(
  keys: ReadonlyArray<TKey>,
): fc.Arbitrary<Record<TKey, boolean>> {
  const entries = keys.map((key) => [key, fc.boolean()] as const)
  const model = Object.fromEntries(entries) as Record<
    TKey,
    fc.Arbitrary<boolean>
  >
  return fc.record<Record<TKey, boolean>>(model)
}

const skillSet: fc.Arbitrary<SkillSet> = fc.record({
  core: fc.boolean(),
  x: fc.boolean(),
  prefixedX: fc.boolean(),
})

const history: fc.Arbitrary<History> = fc.record({
  a: fc.option(skillSet),
  b: fc.option(skillSet),
  bNested: fc.option(skillSet),
  c: fc.option(skillSet),
  workspace: fc.constantFrom<WorkspaceLayout>('none', 'unlinked', 'root-link'),
  w: skillSet,
  directory: fc.constantFrom<ProjectDirectory>('root', 'src'),
  allowMode: fc.constantFrom<AllowMode>('absent', 'null', 'list'),
  allow: flagsFor(ALLOW_ENTRIES),
  exclude: flagsFor(EXCLUDE_ENTRIES),
})

const NO_SKILLS: SkillSet = { core: false, x: false, prefixedX: false }
const NO_ALLOW = Object.fromEntries(
  ALLOW_ENTRIES.map((entry) => [entry, false]),
) as Record<AllowEntry, boolean>
const NO_EXCLUDE = Object.fromEntries(
  EXCLUDE_ENTRIES.map((entry) => [entry, false]),
) as Record<ExcludeEntry, boolean>

type PackageName = 'a' | 'b' | '@s/c' | 'w'
const PACKAGE_NAMES: ReadonlyArray<PackageName> = ['a', 'b', '@s/c', 'w']

function shortName(packageName: PackageName): string {
  const slash = packageName.lastIndexOf('/')
  return slash === -1 ? packageName : packageName.slice(slash + 1)
}

function skillNames(packageName: PackageName, set: SkillSet): Array<string> {
  const names: Array<string> = []
  if (set.core) names.push('core')
  if (set.x) names.push('x')
  if (set.prefixedX) names.push(`${shortName(packageName)}/x`)
  return names
}

// Every skill of every package by its full name and by its short name, and
// the malformed uses that docs/cli/intent-load.md lists errors for.
const REQUESTS: ReadonlyArray<string> = [
  ...PACKAGE_NAMES.flatMap((name) => [
    `${name}#core`,
    `${name}#x`,
    `${name}#${shortName(name)}/x`,
  ]),
  'a',
  '#core',
  'a#',
  '@s/../b#core',
  'missing#core',
  'a/sub#core',
]

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------
//
// The model computes the catalog from the documented rules alone. A package
// may have several allowed skill lists: either copy of `b` when two ship
// skills.

type SourceKind = 'npm' | 'workspace'
type DiscoveredPackage = {
  name: PackageName
  kind: SourceKind
  options: Array<Array<string>>
}
export type ExpectedCatalog = {
  packages: Array<DiscoveredPackage>
}

function hasSkills(set: SkillSet | null): set is SkillSet {
  return set !== null && (set.core || set.x || set.prefixedX)
}

// docs/concepts/trust-model.md: discovery finds every installed package that
// ships a skills/ directory.
function discoverPackages(plan: History): Array<DiscoveredPackage> {
  const discovered: Array<DiscoveredPackage> = []
  for (const [name, set] of [
    ['a', plan.a],
    ['@s/c', plan.c],
  ] as const) {
    if (!hasSkills(set)) continue
    discovered.push({ name, kind: 'npm', options: [skillNames(name, set)] })
  }

  const bCopies = [plan.b, plan.bNested].filter(hasSkills)
  if (bCopies.length > 0) {
    const options = bCopies.map((set) => skillNames('b', set))
    discovered.push({ name: 'b', kind: 'npm', options })
  }

  // Every workspace package is a source, linked into node_modules or not.
  // Decision by Sarah (GitHub LadyBluenotes), 2026-12-03.
  if (plan.workspace !== 'none' && hasSkills(plan.w)) {
    const wSkills = skillNames('w', plan.w)
    discovered.push({ name: 'w', kind: 'workspace', options: [wSkills] })
  }

  return discovered
}

function globMatches(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
  const source = `^${escaped.replaceAll('*', '.*')}$`
  return new RegExp(source, 's').test(value)
}

// docs/concepts/configuration.md, "Source entries" and "Special forms".
function entryPermits(
  entry: AllowEntry,
  pkg: DiscoveredPackage,
  skill: string,
): boolean {
  if (entry === '*') return true
  const isWorkspaceEntry = entry.startsWith('workspace:')
  const entryKind: SourceKind = isWorkspaceEntry ? 'workspace' : 'npm'
  if (entryKind !== pkg.kind) return false
  const selector = isWorkspaceEntry ? entry.slice('workspace:'.length) : entry
  const [namePart, skillPart] = selector.split('#')
  if (!globMatches(namePart!, pkg.name)) return false
  return skillPart === undefined || skillPart === skill
}

function permittedSkills(
  plan: History,
  pkg: DiscoveredPackage,
  skills: Array<string>,
): Array<string> {
  if (plan.allowMode !== 'list') return skills
  const entries = ALLOW_ENTRIES.filter((entry) => plan.allow[entry])
  return skills.filter((skill) =>
    entries.some((entry) => entryPermits(entry, pkg, skill)),
  )
}

// docs/cli/intent-load.md: a short name selects the package-prefixed skill
// when no skill has that exact name.
function namedSkill(
  packageName: PackageName,
  name: string,
  skills: Array<string>,
): string | undefined {
  if (skills.includes(name)) return name
  return skills.find((skill) => skill === `${shortName(packageName)}/${name}`)
}

function excludeTouches(entry: ExcludeEntry, packageName: string): boolean {
  const [namePart] = entry.split('#')
  return globMatches(namePart!, packageName)
}

// docs/concepts/configuration.md, "Exclusion patterns": a package entry or
// `#*` removes the package, and `pkg#name` removes one named skill.
function excludeRemoves(
  entry: ExcludeEntry,
  packageName: PackageName,
  skills: Array<string>,
  skill: string,
): boolean {
  if (!excludeTouches(entry, packageName)) return false
  const [, skillPart] = entry.split('#')
  if (skillPart === undefined || skillPart === '*') return true
  return namedSkill(packageName, skillPart, skills) === skill
}

export function expectedCatalog(plan: History): ExpectedCatalog {
  return { packages: discoverPackages(plan) }
}

function activeExcludes(plan: History): Array<ExcludeEntry> {
  return EXCLUDE_ENTRIES.filter((entry) => plan.exclude[entry])
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

export type Listed = { use: string; version: string; packageRoot: string }
export type PackageRow = {
  name: string
  version: string
  packageRoot: string
  skillCount: number
}
type LoadedSkill = {
  use: string
  version: string
  packageRoot: string
  path: string
  content: string
}
type LoadOutcome =
  | { loaded: LoadedSkill }
  | { error: { name: string; code: string; message: string } }
type ListOutcome =
  | {
      skills: Array<Listed>
      packages: Array<PackageRow>
      notices: Array<string>
      hiddenNames: Array<string>
    }
  | { listError: string }

// The file text names its package, version, and skill, so the content law can
// tell which copy's file load returned. It has no links for load to rewrite.
function skillFileText(
  packageName: string,
  version: string,
  skill: string,
): string {
  return `---\nname: ${skill}\ndescription: Use ${skill}.\n---\n\n${packageName}@${version} ${skill}\n`
}

function writePackage(
  dir: string,
  manifest: Record<string, unknown>,
  skills: Array<string>,
): void {
  mkdirSync(dir, { recursive: true })
  const packageJson: Record<string, unknown> = {
    version: '1.0.0',
    repository: 'https://github.com/example/skills',
    ...manifest,
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(packageJson))
  const packageName = String(packageJson.name)
  const version = String(packageJson.version)
  for (const skill of skills) {
    const skillDir = join(dir, 'skills', skill)
    mkdirSync(skillDir, { recursive: true })
    const skillFile = skillFileText(packageName, version, skill)
    writeFileSync(join(skillDir, 'SKILL.md'), skillFile)
  }
}

// The config-errors law writes a broken value in place of intent.exclude.
type ProjectOverrides = { exclude?: { value: unknown } }

// One folder per oracle file holds every project it writes, and is removed
// after the file's tests, so no history pays to delete its project. Vitest
// runs these files in worker threads, where process 'exit' never fires. Each
// history gets a new project: reusing one for a repeated history hid 36 changes
// from the work bound in the gap check, for no measurable speed gain.
const FIXTURE_BASE = realpathSync(mkdtempSync(join(tmpdir(), 'intent-oracle-')))
afterAll(() => {
  rmSync(FIXTURE_BASE, { recursive: true, force: true })
})

function writeProject(plan: History, overrides: ProjectOverrides = {}): string {
  const root = mkdtempSync(join(FIXTURE_BASE, 'project-'))
  mkdirSync(join(root, '.git'))
  mkdirSync(join(root, 'src'))

  const dependencies: Record<string, string> = {}
  if (plan.a) dependencies.a = '1.0.0'
  if (plan.b) dependencies.b = '1.0.0'
  if (plan.c) dependencies['@s/c'] = '1.0.0'
  if (plan.bNested) dependencies.h = '1.0.0'

  const intent: Record<string, unknown> = {}
  if (plan.allowMode === 'list') {
    intent.skills = ALLOW_ENTRIES.filter((entry) => plan.allow[entry])
  }
  if (plan.allowMode === 'null') intent.skills = null
  const excludes = activeExcludes(plan)
  if (excludes.length > 0) intent.exclude = excludes
  if (overrides.exclude) intent.exclude = overrides.exclude.value

  const rootManifest: Record<string, unknown> = {
    name: 'app',
    private: true,
    dependencies,
    intent,
  }
  if (plan.workspace !== 'none') rootManifest.workspaces = ['packages/*']
  writePackage(root, rootManifest, [])

  const modules = join(root, 'node_modules')
  if (plan.a) {
    writePackage(join(modules, 'a'), { name: 'a' }, skillNames('a', plan.a))
    // A folder inside a package with its own nameless package.json, which a
    // use shaped like a path (`a/sub#core`) must never reach.
    writePackage(join(modules, 'a', 'sub'), {}, ['core'])
  }
  if (plan.b)
    writePackage(join(modules, 'b'), { name: 'b' }, skillNames('b', plan.b))
  if (plan.c) {
    const cSkills = skillNames('@s/c', plan.c)
    writePackage(join(modules, '@s', 'c'), { name: '@s/c' }, cSkills)
  }
  if (plan.bNested) {
    const host = join(modules, 'h')
    writePackage(host, { name: 'h', dependencies: { b: '2.0.0' } }, [])
    const nestedSkills = skillNames('b', plan.bNested)
    const nestedManifest = { name: 'b', version: '2.0.0' }
    writePackage(join(host, 'node_modules', 'b'), nestedManifest, nestedSkills)
  }
  if (plan.workspace !== 'none') {
    const wDir = join(root, 'packages', 'w')
    writePackage(wDir, { name: 'w' }, skillNames('w', plan.w))
    if (plan.workspace === 'root-link') {
      mkdirSync(modules, { recursive: true })
      symlinkSync(join('..', 'packages', 'w'), join(modules, 'w'))
    }
  }

  return root
}

type LoadFunction = typeof loadIntentSkill

function loadOutcome(
  load: LoadFunction,
  use: string,
  cwd: string,
  root: string,
): LoadOutcome {
  try {
    const skill = load(use, { cwd, audience: 'human' })
    const absolutePath = resolve(cwd, skill.path)
    return {
      loaded: {
        use: `${skill.packageName}#${skill.skillName}`,
        version: skill.version,
        packageRoot: relative(root, skill.packageRoot),
        path: relative(root, absolutePath),
        content: skill.content,
      },
    }
  } catch (error) {
    const failure = error as {
      name?: unknown
      code?: unknown
      message?: unknown
    }
    const message = String(failure.message)
    return {
      error: {
        name: String(failure.name),
        code: String(failure.code),
        message: message.replaceAll(root, '<root>'),
      },
    }
  }
}

function listOutcome(cwd: string, root: string): ListOutcome {
  try {
    const result = listIntentSkills({ cwd, audience: 'human' })
    const skills = result.skills.map((skill) => ({
      use: skill.use,
      version: skill.packageVersion,
      packageRoot: relative(root, skill.packageRoot),
    }))
    const packages = result.packages.map((pkg) => ({
      name: pkg.name,
      version: pkg.version,
      packageRoot: relative(root, pkg.packageRoot),
      skillCount: pkg.skillCount,
    }))
    const hiddenNames = result.hiddenSources.map((source) => source.name)
    return { skills, packages, notices: result.notices, hiddenNames }
  } catch (error) {
    const message = String(error)
    return { listError: message.replaceAll(root, '<root>') }
  }
}

// Only the fast-path law passes a full-scan load, so the other laws skip the
// second set of loads.
type DriverOptions = {
  fullScanLoad: LoadFunction | null
  overrides?: ProjectOverrides
}

export function runProject(
  plan: History,
  observe: (checkpoint: string, value: unknown) => void,
  options: DriverOptions,
): void {
  const root = writeProject(plan, options.overrides)
  const cwd = plan.directory === 'root' ? root : join(root, 'src')
  observe('list', listOutcome(cwd, root))

  for (const use of REQUESTS) {
    observe(`load ${use}`, loadOutcome(loadIntentSkill, use, cwd, root))
    if (!options.fullScanLoad) continue
    const fullScanOutcome = loadOutcome(options.fullScanLoad, use, cwd, root)
    observe(`full-scan ${use}`, fullScanOutcome)
  }
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

type Trace = ReadonlyArray<Observation>

function observed<TValue>(
  trace: Trace,
  checkpoint: string,
): TValue | undefined {
  return trace.find((entry) => entry.checkpoint === checkpoint)?.value as
    | TValue
    | undefined
}

function listedSkills(trace: Trace): Array<Listed> {
  const list = observed<ListOutcome>(trace, 'list')
  return list && 'skills' in list ? list.skills : []
}

export function checkAgreement(trace: Trace): Verdict {
  const listed = new Map(listedSkills(trace).map((skill) => [skill.use, skill]))
  for (const use of REQUESTS) {
    const outcome = observed<LoadOutcome>(trace, `load ${use}`)
    if (!outcome) continue
    if ('loaded' in outcome) {
      const shown = listed.get(outcome.loaded.use)
      if (!shown) {
        return violation(
          `load ${use}`,
          `load returned ${outcome.loaded.use}, which list does not show`,
          'list-load-agree',
          { actual: outcome.loaded, expected: [...listed.keys()] },
        )
      }
      const loadedCopy = {
        version: outcome.loaded.version,
        packageRoot: outcome.loaded.packageRoot,
      }
      const shownCopy = {
        version: shown.version,
        packageRoot: shown.packageRoot,
      }
      const copyDiffers = differs(
        `load ${use}`,
        'list-load-agree',
        loadedCopy,
        shownCopy,
        'load returned a different copy of the package than list shows',
      )
      if (copyDiffers) return copyDiffers
      continue
    }
    if (listed.has(use)) {
      return violation(
        `load ${use}`,
        `list shows ${use}, but load refused it`,
        'list-load-agree',
        { actual: outcome.error, expected: listed.get(use) },
      )
    }
  }
  return pass
}

type PolicyLaw = 'policy-rules' | 'exact-exclude'

export function checkCatalog(
  plan: History,
  trace: Trace,
  expected: ExpectedCatalog,
  law: PolicyLaw,
): Verdict {
  const listed = listedSkills(trace)
  const excludes = activeExcludes(plan)
  for (const pkg of expected.packages) {
    const touched = excludes.some((entry) => excludeTouches(entry, pkg.name))
    const lawForPackage: PolicyLaw = touched ? 'exact-exclude' : 'policy-rules'
    if (lawForPackage !== law) continue

    const prefix = `${pkg.name}#`
    const shown = listed
      .filter((skill) => skill.use.startsWith(prefix))
      .map((skill) => skill.use.slice(prefix.length))
      .sort()
    const allowed = pkg.options.map((skills) =>
      permittedSkills(plan, pkg, skills)
        .filter(
          (skill) =>
            !excludes.some((entry) =>
              excludeRemoves(entry, pkg.name, skills, skill),
            ),
        )
        .sort(),
    )
    const matchesAnOption = allowed.some(
      (option) => option.join('\n') === shown.join('\n'),
    )
    if (!matchesAnOption) {
      return violation(
        'list',
        `list shows the wrong skills for ${pkg.name}`,
        law,
        { actual: shown, expected: allowed },
      )
    }
  }

  const discoveredNames = new Set(expected.packages.map((pkg) => pkg.name))
  const stray = listed.find(
    (skill) => !discoveredNames.has(skill.use.split('#')[0] as PackageName),
  )
  if (stray && law === 'policy-rules') {
    return violation(
      'list',
      `list shows ${stray.use} from no installed package`,
      law,
    )
  }
  return pass
}

// docs/cli/intent-load.md, "Common errors". `...` in the docs stands for the
// use, package, or skill the message names.
const DOCUMENTED_ERRORS: Record<string, ReadonlyArray<string>> = {
  'invalid-skill-use': [
    'Invalid skill use "...": expected <package>#<skill>.',
    'Invalid skill use "...": package is required.',
    'Invalid skill use "...": skill is required.',
  ],
  'package-not-found': [
    'Cannot resolve skill use "...": package "..." was not found.',
  ],
  'skill-not-found': [
    'Cannot resolve skill use "...": skill "..." was not found in package "...".',
  ],
  'package-not-listed': [
    'Cannot load skill use "...": package "..." is not listed in intent.skills.',
  ],
  'package-excluded': [
    'Cannot load skill use "...": package "..." is excluded by Intent configuration.',
  ],
  'skill-excluded': [
    'Cannot load skill use "...": skill "..." is excluded by Intent configuration.',
  ],
}

function matchesDocumented(template: string, message: string): boolean {
  const pieces = template.split('...')
  const escapedPieces = pieces.map((piece) =>
    piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  )
  const source = `^${escapedPieces.join('[^"]*')}`
  return new RegExp(source).test(message)
}

export function checkDocumentedErrors(trace: Trace): Verdict {
  const list = observed<ListOutcome>(trace, 'list')
  if (list && 'listError' in list) {
    return violation(
      'list',
      `list threw: ${list.listError}`,
      'documented-errors',
    )
  }
  for (const use of REQUESTS) {
    const outcome = observed<LoadOutcome>(trace, `load ${use}`)
    if (!outcome || 'loaded' in outcome) continue
    const templates = DOCUMENTED_ERRORS[outcome.error.code] ?? []
    const isCoreError = outcome.error.name === 'IntentCoreError'
    const documented = templates.some((template) =>
      matchesDocumented(template, outcome.error.message),
    )
    if (isCoreError && documented) continue
    return violation(
      `load ${use}`,
      'load failed with an error the docs do not list',
      'documented-errors',
      { actual: outcome.error, expected: Object.keys(DOCUMENTED_ERRORS) },
    )
  }
  return pass
}

type PathAnswer =
  | {
      loaded: {
        use: string
        version: string
        packageRoot: string
        path: string
      }
    }
  | { refused: string }

function pathAnswer(outcome: LoadOutcome | undefined): PathAnswer | undefined {
  if (!outcome) return undefined
  if ('loaded' in outcome) return { loaded: outcome.loaded }
  return { refused: outcome.error.code }
}

export function checkFastPath(trace: Trace): Verdict {
  for (const use of REQUESTS) {
    const fastAnswer = pathAnswer(observed<LoadOutcome>(trace, `load ${use}`))
    const fullAnswer = pathAnswer(
      observed<LoadOutcome>(trace, `full-scan ${use}`),
    )
    const difference = differs(
      `load ${use}`,
      'fast-path',
      fastAnswer,
      fullAnswer,
      'load answers differently with the fast path than with the full scan',
    )
    if (difference) return difference
  }
  return pass
}

// The content law: load returns the text of the SKILL.md it found. Either
// copy of b may be the one found, so each copy that ships the skill is an
// allowed answer.
type PackageCopy = { version: string; set: SkillSet | null }

function packageCopies(plan: History, packageName: string): Array<PackageCopy> {
  if (packageName === 'a') return [{ version: '1.0.0', set: plan.a }]
  if (packageName === '@s/c') return [{ version: '1.0.0', set: plan.c }]
  if (packageName === 'w') {
    const set = plan.workspace === 'none' ? null : plan.w
    return [{ version: '1.0.0', set }]
  }
  if (packageName === 'b') {
    return [
      { version: '1.0.0', set: plan.b },
      { version: '2.0.0', set: plan.bNested },
    ]
  }
  return []
}

function splitUse(use: string): { packageName: string; skill: string } {
  const hash = use.indexOf('#')
  return { packageName: use.slice(0, hash), skill: use.slice(hash + 1) }
}

export function checkContent(plan: History, trace: Trace): Verdict {
  for (const use of REQUESTS) {
    const outcome = observed<LoadOutcome>(trace, `load ${use}`)
    if (!outcome || !('loaded' in outcome)) continue
    const { packageName, skill } = splitUse(outcome.loaded.use)
    const allowed = packageCopies(plan, packageName)
      .filter(
        (copy) =>
          copy.set !== null &&
          skillNames(packageName as PackageName, copy.set).includes(skill),
      )
      .map((copy) => skillFileText(packageName, copy.version, skill))
    if (allowed.includes(outcome.loaded.content)) continue
    return violation(
      `load ${use}`,
      'load returned text that is not the SKILL.md it found',
      'load-content',
      { actual: outcome.loaded.content, expected: allowed },
    )
  }
  return pass
}

// The package-table law: each row matches the skills list shows for that
// package, and a row with no shown skills counts none.
export function checkPackageTable(trace: Trace): Verdict {
  const list = observed<ListOutcome>(trace, 'list')
  if (!list || 'listError' in list) return pass

  const rows = new Map<string, PackageRow>()
  for (const row of list.packages) {
    if (rows.has(row.name)) {
      return violation(
        'list',
        `the table has two rows for ${row.name}`,
        'package-table',
      )
    }
    rows.set(row.name, row)
  }

  const shownByPackage = new Map<string, Array<Listed>>()
  for (const skill of list.skills) {
    const { packageName } = splitUse(skill.use)
    const shown = shownByPackage.get(packageName) ?? []
    shown.push(skill)
    shownByPackage.set(packageName, shown)
  }

  for (const [packageName, shown] of shownByPackage) {
    const first = shown[0]!
    const expectedRow = {
      name: packageName,
      version: first.version,
      packageRoot: first.packageRoot,
      skillCount: shown.length,
    }
    const rowDiffers = differs(
      'list',
      'package-table',
      rows.get(packageName),
      expectedRow,
      `the table row for ${packageName} does not match its skills`,
    )
    if (rowDiffers) return rowDiffers
  }

  for (const row of rows.values()) {
    if (shownByPackage.has(row.name) || row.skillCount === 0) continue
    return violation(
      'list',
      `the table counts ${row.skillCount} skills for ${row.name}, which list does not show`,
      'package-table',
    )
  }
  return pass
}

// The notices law, from docs/concepts/configuration.md, "Special forms" and
// "Discovery notices": one notice for an absent, empty, or "*" allowlist; for
// an explicit allowlist, one notice that names every hidden package, and one
// for each entry that was not discovered.
type DiscoveredChoice = { pkg: DiscoveredPackage; skills: Array<string> }
type NoticeExpectation = {
  count: number
  hidden: Array<string>
  undiscovered: Array<string>
}

function discoveryChoices(
  expected: ExpectedCatalog,
): Array<Array<DiscoveredChoice>> {
  let combinations: Array<Array<DiscoveredChoice>> = [[]]
  for (const pkg of expected.packages) {
    const next: Array<Array<DiscoveredChoice>> = []
    for (const combination of combinations) {
      for (const skills of pkg.options) {
        // An empty option is a package that was not discovered.
        const choice = skills.length === 0 ? [] : [{ pkg, skills }]
        next.push([...combination, ...choice])
      }
    }
    combinations = next
  }
  return combinations
}

function packageExcluded(plan: History, packageName: string): boolean {
  return activeExcludes(plan).some((entry) => {
    if (!excludeTouches(entry, packageName)) return false
    const [, skillPart] = entry.split('#')
    return skillPart === undefined || skillPart === '*'
  })
}

function entryMatchesPackage(
  entry: AllowEntry,
  pkg: DiscoveredPackage,
): boolean {
  const isWorkspaceEntry = entry.startsWith('workspace:')
  const entryKind: SourceKind = isWorkspaceEntry ? 'workspace' : 'npm'
  if (entryKind !== pkg.kind) return false
  const selector = isWorkspaceEntry ? entry.slice('workspace:'.length) : entry
  const [namePart] = selector.split('#')
  return globMatches(namePart!, pkg.name)
}

function expectedNotices(
  plan: History,
  discovered: Array<DiscoveredChoice>,
): NoticeExpectation {
  const modeNotice = { count: 1, hidden: [], undiscovered: [] }
  if (plan.allowMode !== 'list') return modeNotice
  const entries = ALLOW_ENTRIES.filter((entry) => plan.allow[entry])
  if (entries.length === 0 || entries.includes('*')) return modeNotice

  const hidden = discovered
    .filter(
      ({ pkg, skills }) =>
        !packageExcluded(plan, pkg.name) &&
        permittedSkills(plan, pkg, skills).length === 0,
    )
    .map(({ pkg }) => pkg.name)
    .sort()

  const undiscovered = entries.filter((entry) => {
    const match = discovered.find(({ pkg }) => entryMatchesPackage(entry, pkg))
    if (!match) return true
    const [, skillPart] = entry.split('#')
    return skillPart !== undefined && !match.skills.includes(skillPart)
  })

  const count = (hidden.length > 0 ? 1 : 0) + undiscovered.length
  return { count, hidden, undiscovered }
}

const NAME_CHARACTER = /[A-Za-z0-9@/._*#:-]/

// A period that ends a sentence is not part of the name before it.
function endsName(notice: string, at: number): boolean {
  const after = notice[at]
  if (after === undefined || !NAME_CHARACTER.test(after)) return true
  const next = notice[at + 1]
  return after === '.' && (next === undefined || /\s/.test(next))
}

function mentions(notice: string, name: string): boolean {
  let at = notice.indexOf(name)
  while (at !== -1) {
    const before = notice[at - 1]
    const startsName = before === undefined || !NAME_CHARACTER.test(before)
    if (startsName && endsName(notice, at + name.length)) return true
    at = notice.indexOf(name, at + 1)
  }
  return false
}

export function checkNotices(
  plan: History,
  trace: Trace,
  expected: ExpectedCatalog,
): Verdict {
  const list = observed<ListOutcome>(trace, 'list')
  if (!list || 'listError' in list) return pass
  const allText = list.notices.every((notice) => typeof notice === 'string')
  if (!allText) {
    return violation(
      'list',
      'list returned a notice that is not text',
      'list-notices',
      {
        actual: list.notices,
        expected: 'text notices',
      },
    )
  }

  const observedHidden = [...list.hiddenNames].sort()
  const allowed = discoveryChoices(expected).map((discovered) =>
    expectedNotices(plan, discovered),
  )
  const matchesAnOption = allowed.some(
    (expectation) =>
      list.notices.length === expectation.count &&
      observedHidden.join('\n') === expectation.hidden.join('\n') &&
      [...expectation.hidden, ...expectation.undiscovered].every((name) =>
        list.notices.some((notice) => mentions(notice, name)),
      ),
  )
  if (matchesAnOption) return pass
  return violation('list', 'list printed the wrong notices', 'list-notices', {
    actual: { notices: list.notices, hidden: observedHidden },
    expected: allowed,
  })
}

// The config-errors law. Each broken value is one that docs/concepts/
// trust-model.md and the exclude validation refuse; list and load must stop
// with an error that names the manifest, never read it as no exclusions.
const BROKEN_EXCLUDES = {
  'a string': 'a',
  'a number': 5,
  'an object': { 0: 'a' },
  'a nested array': [['a']],
  'a number entry': ['a', 5],
  'an empty package part': ['#core'],
  'an empty skill part': ['a#'],
  'whitespace inside a name': ['a b'],
  'a source prefix': ['workspace:a'],
} as const
type BrokenExclude = keyof typeof BROKEN_EXCLUDES
const BROKEN_NAMES = Object.keys(BROKEN_EXCLUDES) as Array<BrokenExclude>

export type BrokenHistory = { project: History; broken: BrokenExclude }

const brokenHistory: fc.Arbitrary<BrokenHistory> = fc.record({
  project: history,
  broken: fc.constantFrom(...BROKEN_NAMES),
})

export const brokenHistories = {
  arbitrary: brokenHistory,
  states: BROKEN_NAMES,
  runs: 10,
  fixedSeeds: [1],
  bases: 1,
  constructed: BROKEN_NAMES.map((broken) => ({
    name: broken,
    enters: [broken],
    build: (base: BrokenHistory): BrokenHistory => ({ ...base, broken }),
  })),
}

export const reachedBroken = (plan: BrokenHistory) => [plan.broken]

export function runBrokenProject(
  plan: BrokenHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const value = BROKEN_EXCLUDES[plan.broken]
  runProject(plan.project, observe, {
    fullScanLoad: null,
    overrides: { exclude: { value } },
  })
}

const MANIFEST = '<root>/package.json'

export function checkConfigErrors(trace: Trace): Verdict {
  const list = observed<ListOutcome>(trace, 'list')
  if (!list || !('listError' in list) || !list.listError.includes(MANIFEST)) {
    return violation(
      'list',
      'list did not stop with an error that names the manifest',
      'config-errors',
      { actual: list, expected: MANIFEST },
    )
  }
  for (const use of REQUESTS) {
    const outcome = observed<LoadOutcome>(trace, `load ${use}`)
    if (!outcome) continue
    const namesManifest =
      'error' in outcome && outcome.error.message.includes(MANIFEST)
    const malformedUse =
      'error' in outcome && outcome.error.code === 'invalid-skill-use'
    if (namesManifest || malformedUse) continue
    return violation(
      `load ${use}`,
      'load did not stop with an error that names the manifest',
      'config-errors',
      { actual: outcome, expected: MANIFEST },
    )
  }
  return pass
}

// ---------------------------------------------------------------------------
// Reach
// ---------------------------------------------------------------------------

const STATES = [
  'every skill permitted',
  'one skill excluded',
  'two copies of b ship different skills',
  'workspace package not linked',
  'excluded skill shares a short name',
  'listing from a subdirectory',
  'exact selector matches no skill',
  'short name of a prefixed skill',
  'package pattern with text around its star',
  'empty allowlist',
  'package patterns with two stars',
] as const

function sameSkills(left: SkillSet, right: SkillSet): boolean {
  return (
    left.core === right.core &&
    left.x === right.x &&
    left.prefixedX === right.prefixedX
  )
}

function reachedStates(plan: History): Array<string> {
  const states: Array<string> = []
  const excludes = activeExcludes(plan)
  if (plan.allowMode === 'absent' && excludes.length === 0 && plan.a?.core) {
    states.push('every skill permitted')
  }
  const onlyACore = excludes.length === 1 && excludes[0] === 'a#core'
  if (onlyACore && plan.a?.core && plan.a.x) states.push('one skill excluded')
  if (
    hasSkills(plan.b) &&
    hasSkills(plan.bNested) &&
    !sameSkills(plan.b, plan.bNested)
  ) {
    states.push('two copies of b ship different skills')
  }
  if (plan.workspace === 'unlinked' && hasSkills(plan.w)) {
    states.push('workspace package not linked')
  }
  const namesShortX = plan.exclude['a#x'] || plan.exclude['a#a/x']
  if (plan.a?.x && plan.a.prefixedX && namesShortX) {
    states.push('excluded skill shares a short name')
  }
  if (plan.directory === 'src') states.push('listing from a subdirectory')
  if (plan.allowMode === 'list' && plan.allow['a#x'] && plan.a && !plan.a.x) {
    states.push('exact selector matches no skill')
  }
  if (plan.a?.prefixedX && !plan.a.x)
    states.push('short name of a prefixed skill')
  // Only `b*c` is chosen, and @s/c ends with its suffix but not its prefix.
  const chosen = ALLOW_ENTRIES.filter((entry) => plan.allow[entry])
  const onlyStarPattern = chosen.length === 1 && chosen[0] === 'b*c'
  if (plan.allowMode === 'list' && onlyStarPattern && hasSkills(plan.c)) {
    states.push('package pattern with text around its star')
  }
  if (plan.allowMode === 'list' && chosen.length === 0) {
    states.push('empty allowlist')
  }
  const twoStarPatterns = chosen.every(
    (entry) => entry === '@*/*' || entry === '*-*',
  )
  if (
    plan.allowMode === 'list' &&
    chosen.length === 2 &&
    twoStarPatterns &&
    hasSkills(plan.a) &&
    hasSkills(plan.c)
  ) {
    states.push('package patterns with two stars')
  }
  return states
}

const PLAIN: History = {
  a: { core: true, x: true, prefixedX: false },
  b: null,
  bNested: null,
  c: null,
  workspace: 'none',
  w: NO_SKILLS,
  directory: 'root',
  allowMode: 'absent',
  allow: NO_ALLOW,
  exclude: NO_EXCLUDE,
}

const constructed = [
  {
    name: 'every skill permitted',
    enters: ['every skill permitted'],
    build: (base: History): History => ({
      ...base,
      ...PLAIN,
      b: base.b,
      c: base.c,
    }),
  },
  {
    name: 'one skill excluded',
    enters: ['one skill excluded'],
    build: (base: History): History => ({
      ...base,
      a: { core: true, x: true, prefixedX: false },
      exclude: { ...NO_EXCLUDE, 'a#core': true },
    }),
  },
  {
    name: 'two copies of b ship different skills',
    enters: ['two copies of b ship different skills'],
    build: (base: History): History => ({
      ...base,
      b: { core: true, x: false, prefixedX: false },
      bNested: { core: true, x: true, prefixedX: false },
    }),
  },
  {
    name: 'workspace package not linked',
    enters: ['workspace package not linked'],
    build: (base: History): History => ({
      ...base,
      workspace: 'unlinked',
      w: { core: true, x: false, prefixedX: false },
      allowMode: 'absent',
    }),
  },
  {
    name: 'excluded skill shares a short name',
    enters: ['excluded skill shares a short name'],
    build: (base: History): History => ({
      ...base,
      a: { core: base.a?.core ?? false, x: true, prefixedX: true },
      exclude: { ...base.exclude, 'a#x': true },
    }),
  },
  {
    name: 'listing from a subdirectory',
    enters: ['listing from a subdirectory'],
    build: (base: History): History => ({ ...base, directory: 'src' }),
  },
  {
    name: 'exact selector matches no skill',
    enters: ['exact selector matches no skill'],
    build: (base: History): History => ({
      ...base,
      a: { core: true, x: false, prefixedX: base.a?.prefixedX ?? false },
      allowMode: 'list',
      allow: { ...base.allow, '*': false, 'a#x': true },
    }),
  },
  {
    name: 'short name of a prefixed skill',
    enters: ['short name of a prefixed skill'],
    build: (base: History): History => ({
      ...base,
      a: { core: base.a?.core ?? false, x: false, prefixedX: true },
    }),
  },
  {
    name: 'package pattern with text around its star',
    enters: ['package pattern with text around its star'],
    build: (base: History): History => ({
      ...base,
      c: { core: true, x: false, prefixedX: false },
      allowMode: 'list',
      allow: { ...NO_ALLOW, 'b*c': true },
    }),
  },
  {
    name: 'empty allowlist',
    enters: ['empty allowlist'],
    build: (base: History): History => ({
      ...base,
      a: { core: true, x: false, prefixedX: false },
      allowMode: 'list',
      allow: NO_ALLOW,
    }),
  },
  {
    name: 'package patterns with two stars',
    enters: ['package patterns with two stars'],
    build: (base: History): History => ({
      ...base,
      a: { core: true, x: false, prefixedX: false },
      c: { core: true, x: false, prefixedX: false },
      allowMode: 'list',
      allow: { ...NO_ALLOW, '@*/*': true, '*-*': true },
    }),
  },
]

// Regressions found by these laws, kept as fixed histories.
const EXACT_ALLOWLIST_REFUSAL: History = {
  ...PLAIN,
  a: null,
  b: { core: true, x: true, prefixedX: false },
  allowMode: 'list',
  allow: { ...NO_ALLOW, 'b#core': true },
}

export const histories = {
  arbitrary: history,
  states: STATES,
  runs: 25,
  fixedSeeds: [1],
  bases: 2,
  constructed,
  fixed: [
    {
      name: 'an exact allowlist refuses another skill of its package',
      history: EXACT_ALLOWLIST_REFUSAL,
    },
  ],
}

export const reached = (plan: History) => reachedStates(plan)
export const plainDriver = (
  plan: History,
  observe: (checkpoint: string, value: unknown) => void,
) => runProject(plan, observe, { fullScanLoad: null })
