import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { createIntentFsCache } from '../discovery/fs-cache.js'
import { parseFrontmatter, readScalarField } from '../shared/frontmatter.js'
import { errorMessage, isRecord, stringArray } from '../shared/guards.js'
import { toPosixPath } from '../shared/paths.js'
import {
  compareVersions,
  normalizeVersion,
  versionCore,
} from '../shared/version.js'
import { readPackageArtifacts } from './artifact-coverage.js'
import type { IntentFsCache } from '../discovery/fs-cache.js'
import type {
  IntentArtifactSet,
  IntentArtifactSkill,
  SkillStaleness,
  StalenessReport,
  StalenessSignal,
} from '../shared/types.js'

interface SkillMeta {
  relName: string
  filePath: string
  libraryVersion?: string
  libraryVersionIsNotString: boolean
  sources?: Array<string>
}

type VersionDrift = 'major' | 'minor' | 'patch'

const DRIFT_RANK: Record<VersionDrift, number> = {
  patch: 1,
  minor: 2,
  major: 3,
}

function classifyVersionDrift(
  oldVer: string,
  newVer: string,
): VersionDrift | null {
  const oldVersion = normalizeVersion(oldVer)
  const newVersion = normalizeVersion(newVer)
  if (!oldVersion || !newVersion) return null
  if (compareVersions(newVersion, oldVersion) <= 0) return null

  const previous = versionCore(oldVersion)
  const current = versionCore(newVersion)
  if (!previous || !current) return null

  // The current version is greater, so a prerelease of the same x.y.z only
  // reaches its release: that is a patch-sized change, not a larger one.
  if (current.major !== previous.major) return 'major'
  if (current.minor !== previous.minor) return 'minor'
  return 'patch'
}

function sameVersion(a: string, b: string): boolean {
  const left = normalizeVersion(a)
  const right = normalizeVersion(b)
  return left !== null && right !== null ? left === right : a === b
}

const NPM_REGISTRY_FETCH_TIMEOUT_MS = 5_000

async function fetchNpmVersion(packageName: string): Promise<string | null> {
  try {
    const res = await fetch(
      `https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`,
      { signal: AbortSignal.timeout(NPM_REGISTRY_FETCH_TIMEOUT_MS) },
    )
    if (!res.ok) return null
    const data: unknown = await res.json()
    return isRecord(data) && typeof data.version === 'string'
      ? data.version
      : null
  } catch {
    return null
  }
}

const REVIEW_STATE_FILE = '.intent/review-state.json'

type ReviewReasons =
  | { problem: string }
  | { repositoryRoot: string; bySkillPath: Map<string, Array<string>> }

// A workspace run checks every package against one repository review.
const reviewReasonsByRun = new WeakMap<
  IntentFsCache,
  Map<string, Promise<ReviewReasons>>
>()

function reviewReasonsFor(
  fsCache: IntentFsCache,
  root: string,
): Promise<ReviewReasons> {
  let byRoot = reviewReasonsByRun.get(fsCache)
  if (!byRoot) {
    byRoot = new Map()
    reviewReasonsByRun.set(fsCache, byRoot)
  }
  let reasons = byRoot.get(root)
  if (!reasons) {
    reasons = collectReviewReasons(root)
    byRoot.set(root, reasons)
  }
  return reasons
}

// Loaded on demand: the review needs Git and YAML, and `stale` without review
// state must keep working without them.
async function collectReviewReasons(root: string): Promise<ReviewReasons> {
  const { createReview, readState } = await import('../review/review.js')
  try {
    const report = createReview(root)
    const { state } = readState(report.root)
    const repositoryRoot = realpathSync(report.root)
    const bySkillPath = new Map<string, Array<string>>()
    for (const item of report.items) {
      if (item.kind !== 'skill') continue
      const reasons: Array<string> = []
      if (!state?.items[item.id]) {
        reasons.push('no review is recorded for this skill')
      } else if (item.changedFiles.length > 0) {
        reasons.push(
          `changed since last review (${item.changedFiles.join(', ')})`,
        )
      }
      reasons.push(...item.problems)
      bySkillPath.set(item.path, reasons)
    }
    return { repositoryRoot, bySkillPath }
  } catch (err) {
    return { problem: errorMessage(err) }
  }
}

export function readPackageName(
  packageDir: string,
  fsCache: IntentFsCache,
): string {
  const packageJson = fsCache.readPackageJson(packageDir)
  return typeof packageJson?.name === 'string'
    ? packageJson.name
    : relative(process.cwd(), packageDir) || 'unknown'
}

function normalizeList(values: Array<string> | undefined): Array<string> {
  return [...new Set(values ?? [])].sort((a, b) => a.localeCompare(b))
}

function sameStringList(
  a: Array<string> | undefined,
  b: Array<string>,
): boolean {
  const left = normalizeList(a)
  const right = normalizeList(b)
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  )
}

function artifactPackageMatches(
  artifact: IntentArtifactSkill,
  packageName: string,
  relPackageDir: string,
): boolean {
  if (!relPackageDir) return true

  if (artifact.packages.includes(packageName)) return true
  if (artifact.packages.includes(relPackageDir)) return true
  if (artifact.path?.startsWith(`${relPackageDir}/`)) return true

  return artifact.packages.length === 0 && artifact.path === undefined
}

function resolveArtifactSkillPaths(
  artifact: IntentArtifactSkill,
  packageDir: string,
  artifactRoot: string,
): Array<string> {
  if (!artifact.path) return []

  const candidatePaths = [
    isAbsolute(artifact.path)
      ? artifact.path
      : join(artifactRoot, artifact.path),
    isAbsolute(artifact.path) ? artifact.path : join(packageDir, artifact.path),
  ]

  if (artifact.package && artifact.path.startsWith('skills/')) {
    candidatePaths.push(join(artifactRoot, artifact.package, artifact.path))
  }

  return [...new Set(candidatePaths.map((path) => toPosixPath(resolve(path))))]
}

function findMatchingSkill(
  artifact: IntentArtifactSkill,
  skillsByPath: ReadonlyMap<string, SkillMeta>,
  skillsByName: Map<string, SkillMeta>,
  packageDir: string,
  artifactRoot: string,
): SkillMeta | null {
  for (const candidatePath of resolveArtifactSkillPaths(
    artifact,
    packageDir,
    artifactRoot,
  )) {
    const match = skillsByPath.get(candidatePath)
    if (match) return match
  }

  return (
    (artifact.slug ? skillsByName.get(artifact.slug) : undefined) ??
    (artifact.name ? skillsByName.get(artifact.name) : undefined) ??
    null
  )
}

interface TreeSkillFilesOptions {
  artifactRoot: string
  knownPaths: ReadonlyMap<string, SkillMeta>
  packageArtifacts: Array<IntentArtifactSkill>
  packageDir: string
}

/**
 * SKILL.md files that a tree entry declares outside `<package>/skills`, for
 * example `maintainer add --path guides/guide/SKILL.md`. Only files inside the
 * package count, so a tree cannot point the check at other directories.
 */
function findTreeSkillFiles({
  artifactRoot,
  knownPaths,
  packageArtifacts,
  packageDir,
}: TreeSkillFilesOptions): Array<string> {
  const known = new Set(knownPaths.keys())
  const found: Array<string> = []

  for (const artifact of packageArtifacts) {
    const candidates = resolveArtifactSkillPaths(
      artifact,
      packageDir,
      artifactRoot,
    )
    for (const candidate of candidates) {
      if (known.has(candidate)) break

      const fromPackage = toPosixPath(relative(packageDir, candidate))
      const outsidePackage =
        fromPackage === '' ||
        fromPackage === '..' ||
        fromPackage.startsWith('../') ||
        isAbsolute(fromPackage)
      if (outsidePackage) continue
      if (basename(candidate) !== 'SKILL.md') continue
      // A directory named SKILL.md is not a skill file.
      if (!statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue

      known.add(candidate)
      found.push(candidate)
      break
    }
  }

  return found
}

function skillRelName(
  filePath: string,
  skillsDir: string,
  packageDir: string,
): string {
  const fromSkills = toPosixPath(relative(skillsDir, filePath))
  const relPath = fromSkills.startsWith('../')
    ? toPosixPath(relative(packageDir, filePath))
    : fromSkills
  return relPath.replace(/[/\\]SKILL\.md$/, '')
}

function readLibraryVersionIsNotString(
  fm: Record<string, unknown> | null,
): boolean {
  if (!fm) return false
  const metadata = fm.metadata
  const nested = isRecord(metadata) ? metadata.library_version : undefined
  const raw = nested ?? fm.library_version
  return raw !== undefined && raw !== null && typeof raw !== 'string'
}

// Several packages of a workspace run share one artifact set; the file-level
// warnings must reach the review once, on the first report of the run.
const reportedWarningSets = new WeakSet<IntentArtifactSet>()

function claimParseWarningSignals(
  artifacts: IntentArtifactSet | null,
  library: string,
  artifactRoot: string,
): Array<StalenessSignal> {
  if (!artifacts || reportedWarningSets.has(artifacts)) return []
  reportedWarningSets.add(artifacts)

  return artifacts.warnings.map((warning) => {
    const artifactPath = toPosixPath(
      relative(artifactRoot, warning.artifactPath),
    )
    return {
      type: 'artifact-parse-warning',
      library,
      subject: artifactPath,
      reasons: [warning.message],
      needsReview: true,
      artifactPath,
    }
  })
}

interface ArtifactSignalsOptions {
  artifactRoot: string
  artifacts: IntentArtifactSet | null
  currentVersion: string | null
  library: string
  packageArtifacts: Array<IntentArtifactSkill>
  packageDir: string
  skillMetas: Array<SkillMeta>
  skillsByPath: ReadonlyMap<string, SkillMeta>
}

function buildArtifactSignals({
  artifactRoot,
  artifacts,
  currentVersion,
  library,
  packageArtifacts,
  packageDir,
  skillMetas,
  skillsByPath,
}: ArtifactSignalsOptions): Array<StalenessSignal> {
  if (!artifacts) return []

  const skillsByName = new Map(
    skillMetas.map((skill) => [skill.relName, skill]),
  )

  const artifactFiles = new Map(
    [...artifacts.skillTrees, ...artifacts.domainMaps].map((file) => [
      file.path,
      file,
    ]),
  )

  const signals: Array<StalenessSignal> = []

  for (const artifact of packageArtifacts) {
    const subject = artifact.slug ?? artifact.name ?? artifact.path
    const matchingSkill = findMatchingSkill(
      artifact,
      skillsByPath,
      skillsByName,
      packageDir,
      artifactRoot,
    )

    if (artifact.path && !matchingSkill) {
      signals.push({
        type: 'artifact-skill-missing',
        library,
        subject,
        reasons: [
          `artifact skill path does not resolve to a generated SKILL.md (${artifact.path})`,
        ],
        needsReview: true,
        artifactPath: artifact.artifactPath,
        skill: artifact.slug ?? artifact.name,
      })
      continue
    }

    if (!matchingSkill) continue

    if (
      matchingSkill.sources !== undefined &&
      artifact.sources.length > 0 &&
      !sameStringList(matchingSkill.sources, artifact.sources)
    ) {
      signals.push({
        type: 'artifact-source-drift',
        library,
        subject,
        reasons: ['artifact sources differ from SKILL.md frontmatter sources'],
        needsReview: true,
        artifactPath: artifact.artifactPath,
        skill: matchingSkill.relName,
      })
    }

    const artifactVersion = artifactFiles.get(
      artifact.artifactPath,
    )?.libraryVersion
    if (
      artifactVersion &&
      matchingSkill.libraryVersion &&
      !sameVersion(artifactVersion, matchingSkill.libraryVersion) &&
      (currentVersion === null ||
        !sameVersion(matchingSkill.libraryVersion, currentVersion))
    ) {
      signals.push({
        type: 'artifact-library-version-drift',
        library,
        subject,
        reasons: [
          `artifact library.version (${artifactVersion}) differs from SKILL.md library_version (${matchingSkill.libraryVersion})`,
        ],
        needsReview: true,
        artifactPath: artifact.artifactPath,
        skill: matchingSkill.relName,
      })
    }
  }

  return signals
}

function artifactCoversPackage(
  artifact: IntentArtifactSkill,
  packageName: string,
  relPackageDir: string,
): boolean {
  return (
    artifact.packages.includes(packageName) ||
    artifact.packages.includes(relPackageDir) ||
    artifact.package === packageName ||
    artifact.package === relPackageDir ||
    artifact.path?.startsWith(`${relPackageDir}/`) === true
  )
}

export function buildWorkspaceCoverageSignals({
  artifactRoot,
  artifacts,
  packageDirs,
  fsCache,
}: {
  artifactRoot: string
  artifacts: IntentArtifactSet | null
  packageDirs: Array<string>
  fsCache: IntentFsCache
}): Array<StalenessSignal> {
  if (!artifacts) return []

  const signals: Array<StalenessSignal> = []
  for (const packageDir of packageDirs) {
    const packageJson = fsCache.readPackageJson(packageDir)
    if (packageJson?.private === true) continue

    const hasGeneratedSkill =
      fsCache.findSkillFiles(join(packageDir, 'skills')).length > 0
    if (hasGeneratedSkill) continue

    const packageName = readPackageName(packageDir, fsCache)
    const relPackageDir = toPosixPath(relative(artifactRoot, packageDir))
    const ignored = artifacts.ignoredPackages.some(
      (ignore) =>
        ignore.packageName === packageName ||
        ignore.packageName === relPackageDir,
    )
    if (ignored) continue

    const hasArtifactCoverage = artifacts.skills.some((artifact) =>
      artifactCoversPackage(artifact, packageName, relPackageDir),
    )

    if (hasArtifactCoverage) continue

    signals.push({
      type: 'missing-package-coverage',
      library: packageName,
      subject: packageName,
      reasons: [
        'workspace package is not represented by generated skills or _artifacts coverage',
      ],
      needsReview: true,
      packageName,
      packageRoot: relPackageDir,
    })
  }

  return signals
}

export async function checkStaleness(
  packageDir: string,
  packageName?: string,
  artifactRoot = packageDir,
  {
    fsCache = createIntentFsCache(),
    artifacts = readPackageArtifacts(artifactRoot),
  }: {
    fsCache?: IntentFsCache
    artifacts?: IntentArtifactSet | null
  } = {},
): Promise<StalenessReport> {
  const skillsDir = join(packageDir, 'skills')
  const library = packageName ?? readPackageName(packageDir, fsCache)

  // Claimed before the first await so that, when a workspace runs its packages
  // together, the first package in the list gets the warnings.
  const parseWarningSignals = claimParseWarningSignals(
    artifacts,
    library,
    artifactRoot,
  )

  const relPackageDir = toPosixPath(relative(artifactRoot, packageDir))
  const readSkillMeta = (filePath: string): SkillMeta => {
    const fm = parseFrontmatter(filePath)
    const libraryVersion = readScalarField(fm, 'library_version')
    return {
      relName: skillRelName(filePath, skillsDir, packageDir),
      filePath,
      libraryVersion,
      libraryVersionIsNotString:
        libraryVersion === undefined && readLibraryVersionIsNotString(fm),
      sources: Array.isArray(fm?.sources) ? stringArray(fm.sources) : undefined,
    }
  }

  const generatedSkillFiles = fsCache.findSkillFiles(skillsDir)
  const generatedMetas = generatedSkillFiles.map(readSkillMeta)
  const skillsByPath = new Map(
    generatedMetas.map((skill) => [
      toPosixPath(resolve(skill.filePath)),
      skill,
    ]),
  )
  // A workspace run compares every package with every artifact entry, so
  // this package's entries are picked once for both passes below.
  const packageArtifacts = (artifacts?.skills ?? []).filter((artifact) =>
    artifactPackageMatches(artifact, library, relPackageDir),
  )
  // Tree paths come back already resolved, so they key the map as they are.
  const treeSkillFiles = findTreeSkillFiles({
    artifactRoot,
    knownPaths: skillsByPath,
    packageArtifacts,
    packageDir,
  })
  const treeMetas = treeSkillFiles.map(readSkillMeta)
  for (const skill of treeMetas) skillsByPath.set(skill.filePath, skill)
  const skillMetas = [...generatedMetas, ...treeMetas]

  const localVersion = fsCache.readPackageJson(packageDir)?.version
  const currentVersion = await (typeof localVersion === 'string'
    ? localVersion
    : fetchNpmVersion(library))

  const driftBySkill = new Map<SkillMeta, VersionDrift | null>()
  let largestDrift: { skillVersion: string; drift: VersionDrift } | null = null
  for (const skill of skillMetas) {
    if (!currentVersion || !skill.libraryVersion) continue

    const drift = classifyVersionDrift(skill.libraryVersion, currentVersion)
    driftBySkill.set(skill, drift)
    const isLarger =
      drift !== null &&
      (largestDrift === null ||
        DRIFT_RANK[drift] > DRIFT_RANK[largestDrift.drift])
    if (isLarger) {
      largestDrift = { skillVersion: skill.libraryVersion, drift }
    }
  }

  const firstSkillVersion =
    skillMetas.find((s) => s.libraryVersion)?.libraryVersion ?? null
  const skillVersion = largestDrift?.skillVersion ?? firstSkillVersion
  const versionDrift = largestDrift?.drift ?? null

  const reviewReasons = existsSync(join(artifactRoot, REVIEW_STATE_FILE))
    ? await reviewReasonsFor(fsCache, artifactRoot)
    : null
  const reviewSignals: Array<StalenessSignal> =
    reviewReasons && 'problem' in reviewReasons
      ? [
          {
            type: 'review-state-unreadable',
            library,
            subject: REVIEW_STATE_FILE,
            reasons: [
              `${reviewReasons.problem}; source changes since the last review were not checked`,
            ],
            needsReview: true,
          },
        ]
      : []

  const skills: Array<SkillStaleness> = skillMetas.map((skill) => {
    const reasons: Array<string> = []

    if (skill.libraryVersionIsNotString) {
      reasons.push(
        'library_version is not a string; quote it in the SKILL.md frontmatter (for example "1.0")',
      )
    }

    if (skill.libraryVersion && !currentVersion) {
      reasons.push(
        `the current version could not be determined, so version drift was not checked (library_version ${skill.libraryVersion})`,
      )
    }

    if (driftBySkill.get(skill)) {
      reasons.push(
        `version drift (${skill.libraryVersion} → ${currentVersion})`,
      )
    }

    if (reviewReasons && 'bySkillPath' in reviewReasons) {
      const skillPath = toPosixPath(
        relative(reviewReasons.repositoryRoot, realpathSync(skill.filePath)),
      )
      reasons.push(...(reviewReasons.bySkillPath.get(skillPath) ?? []))
    }

    return {
      name: skill.relName,
      reasons,
      needsReview: reasons.length > 0,
    }
  })

  const artifactSignals = buildArtifactSignals({
    artifactRoot,
    artifacts,
    currentVersion,
    library,
    packageArtifacts,
    packageDir,
    skillMetas,
    skillsByPath,
  })

  return {
    library,
    currentVersion,
    skillVersion,
    versionDrift,
    skills,
    signals: [...parseWarningSignals, ...reviewSignals, ...artifactSignals],
  }
}
