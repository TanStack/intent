import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { errorMessage, isRecord, stringArray } from '../shared/guards.js'
import type { Dirent } from 'node:fs'
import type {
  IntentArtifactCoverageIgnore,
  IntentArtifactFile,
  IntentArtifactSet,
  IntentArtifactSkill,
  IntentArtifactWarning,
} from '../shared/types.js'

type ArtifactKind = IntentArtifactFile['kind']

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function detectArtifactKind(fileName: string): ArtifactKind | null {
  if (fileName.endsWith('skill_tree.yaml')) return 'skill-tree'
  if (fileName.endsWith('domain_map.yaml')) return 'domain-map'
  return null
}

function readArtifactYaml(
  artifactPath: string,
  warnings: Array<IntentArtifactWarning>,
): Record<string, unknown> | null {
  let source: string
  try {
    source = readFileSync(artifactPath, 'utf8')
  } catch (err) {
    warnings.push({
      artifactPath,
      message: `Could not read artifact file: ${errorMessage(err)}`,
    })
    return null
  }

  let parsed: unknown
  try {
    parsed = parseYaml(source)
  } catch (err) {
    warnings.push({
      artifactPath,
      message: `Invalid YAML: ${errorMessage(err)}`,
    })
    return null
  }

  if (!isRecord(parsed)) {
    warnings.push({
      artifactPath,
      message: 'Artifact YAML must contain an object at the top level',
    })
    return null
  }

  return parsed
}

function parseArtifactFile(
  artifactPath: string,
  kind: ArtifactKind,
  parsed: Record<string, unknown>,
): IntentArtifactFile {
  const library = isRecord(parsed.library) ? parsed.library : {}
  return {
    path: artifactPath,
    kind,
    libraryName: stringValue(library.name),
    libraryVersion: stringValue(library.version),
  }
}

function parseSkills(
  artifactPath: string,
  kind: ArtifactKind,
  parsed: Record<string, unknown>,
): Array<IntentArtifactSkill> {
  if (!Array.isArray(parsed.skills)) return []

  const skills: Array<IntentArtifactSkill> = []
  for (const skill of parsed.skills) {
    if (!isRecord(skill)) continue

    const packagePath = stringValue(skill.package)
    const packages = stringArray(skill.packages)
    if (packagePath) {
      packages.push(packagePath)
    }

    skills.push({
      artifactPath,
      artifactKind: kind,
      name: stringValue(skill.name),
      slug: stringValue(skill.slug),
      path: stringValue(skill.path),
      package: packagePath,
      packages: [...new Set(packages)].sort((a, b) => a.localeCompare(b)),
      sources: stringArray(skill.sources),
      covers: stringArray(skill.covers),
      ...('references' in skill ? { references: skill.references } : {}),
    })
  }

  return skills
}

function parseCoverageIgnores(
  artifactPath: string,
  parsed: Record<string, unknown>,
): Array<IntentArtifactCoverageIgnore> {
  const coverage = isRecord(parsed.coverage) ? parsed.coverage : null
  const ignored = coverage?.ignored_packages
  if (!Array.isArray(ignored)) return []

  const ignores: Array<IntentArtifactCoverageIgnore> = []
  for (const entry of ignored) {
    if (typeof entry === 'string') {
      if (entry.trim()) {
        ignores.push({ packageName: entry, artifactPath })
      }
      continue
    }

    if (!isRecord(entry)) continue
    const packageName = stringValue(entry.name)
    if (!packageName) continue

    ignores.push({
      packageName,
      reason: stringValue(entry.reason),
      artifactPath,
    })
  }

  return ignores
}

/** Reads `<root>/_artifacts`, the repo-root location `validate` uses for a workspace. */
export function readIntentArtifacts(root: string): IntentArtifactSet | null {
  return readArtifactDirs(root, [join(root, '_artifacts')])
}

/**
 * Reads the records of one package: `<root>/_artifacts`, plus
 * `<root>/skills/_artifacts` where `maintainer setup` puts a standalone
 * library's records.
 */
export function readPackageArtifacts(root: string): IntentArtifactSet | null {
  return readArtifactDirs(root, [
    join(root, '_artifacts'),
    join(root, 'skills', '_artifacts'),
  ])
}

function readArtifactDirs(
  root: string,
  candidateDirs: Array<string>,
): IntentArtifactSet | null {
  const artifactDirs = candidateDirs.filter((dir) => existsSync(dir))
  const [artifactsDir] = artifactDirs
  if (artifactsDir === undefined) return null

  const warnings: Array<IntentArtifactWarning> = []
  const skillTrees: Array<IntentArtifactFile> = []
  const domainMaps: Array<IntentArtifactFile> = []
  const skills: Array<IntentArtifactSkill> = []
  const ignoredPackages: Array<IntentArtifactCoverageIgnore> = []

  for (const dir of artifactDirs) {
    let entries: Array<Dirent>
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (err) {
      warnings.push({
        artifactPath: dir,
        message: `Could not read artifact directory: ${errorMessage(err)}`,
      })
      continue
    }
    for (const entry of entries) {
      const kind = detectArtifactKind(entry.name)
      if (!kind) continue

      const artifactPath = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        warnings.push({
          artifactPath,
          message:
            'Skipped a symlinked artifact file; replace the link with the file itself.',
        })
        continue
      }
      if (!entry.isFile()) continue

      const parsed = readArtifactYaml(artifactPath, warnings)
      if (!parsed) continue

      const artifactFile = parseArtifactFile(artifactPath, kind, parsed)
      if (kind === 'skill-tree') {
        skillTrees.push(artifactFile)
      } else {
        domainMaps.push(artifactFile)
      }

      skills.push(...parseSkills(artifactPath, kind, parsed))
      ignoredPackages.push(...parseCoverageIgnores(artifactPath, parsed))
    }
  }

  return {
    root,
    artifactsDir,
    skillTrees: skillTrees.sort((a, b) => a.path.localeCompare(b.path)),
    domainMaps: domainMaps.sort((a, b) => a.path.localeCompare(b.path)),
    skills: skills.sort((a, b) =>
      `${a.artifactPath}:${a.slug ?? a.name ?? ''}`.localeCompare(
        `${b.artifactPath}:${b.slug ?? b.name ?? ''}`,
      ),
    ),
    ignoredPackages: ignoredPackages.sort((a, b) =>
      a.packageName.localeCompare(b.packageName),
    ),
    warnings,
  }
}
