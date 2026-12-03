import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { parseDocument, stringify } from 'yaml'
import { resolveProjectContext } from '../core/project-context.js'
import { parseFrontmatter } from '../shared/frontmatter.js'
import { isRecord } from '../shared/guards.js'
import type { StdioOptions } from 'node:child_process'
import type { IntentFsCache } from '../discovery/fs-cache.js'
import type { FileChange } from './files.js'

export const authoringMarker = '<!-- intent:needs-authoring -->'
export const skillNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const recordNames = [
  'domain_map.yaml',
  'skill_spec.md',
  'skill_tree.yaml',
]

export interface MaintainerProject {
  root: string
  artifacts: string
}

export function projectPath(
  root: string,
  path: string,
  checked?: Set<string>,
): string {
  if (!path || path.includes('\\') || path.includes('\0') || path.includes(':'))
    throw new Error(
      `Expected a repository-relative path: ${JSON.stringify(path)}`,
    )
  let current = root
  for (const part of path.split('/')) {
    if (!part || ['.', '..', '.git', 'node_modules'].includes(part))
      throw new Error(`Unsafe maintainer path: ${JSON.stringify(path)}`)
    current = join(current, part)
    if (checked?.has(current)) continue
    try {
      if (lstatSync(current).isSymbolicLink())
        throw new Error(`Maintainer paths cannot use symbolic links: ${path}`)
      checked?.add(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return current
}

export function runGit(
  cwd: string,
  args: Array<string>,
  stdio?: StdioOptions,
): string {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio,
  })
}

export function resolveMaintainerProject(
  cwd: string,
  artifacts?: string,
): MaintainerProject {
  let root: string
  try {
    // Git prints forward slashes on every platform; normalize so the root
    // compares equal to paths built with node:path (backslashes on Windows).
    root = resolve(
      runGit(
        cwd,
        ['rev-parse', '--show-toplevel'],
        ['ignore', 'pipe', 'pipe'],
      ).trim(),
    )
  } catch {
    throw new Error('Maintainer commands require a Git working tree.')
  }
  const files = runGit(root, [
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '-z',
    '--',
    ...recordNames.map((name) => `:(glob)**/${name}`),
    ':(exclude,glob)**/node_modules/**',
  ])
  const locations = [...new Set(files.split('\0').filter(Boolean).map(dirname))]
  if (!artifacts && locations.length > 1)
    throw new Error(
      `Multiple planning locations found: ${locations.join(', ')}. Select the established record with --artifacts <directory>.`,
    )
  artifacts ??=
    locations[0] ??
    (resolveProjectContext({ cwd: root }).isMonorepo
      ? '_artifacts'
      : 'skills/_artifacts')
  if (artifacts !== '.') projectPath(root, artifacts)
  return { root, artifacts }
}

export function recordPath(
  project: MaintainerProject,
  name: string,
  checked?: Set<string>,
): string {
  return projectPath(
    project.root,
    join(project.artifacts, name).replaceAll('\\', '/'),
    checked,
  )
}

export function readRecord(
  project: MaintainerProject,
  name: string,
  changes: ReadonlyArray<FileChange> = [],
  checked?: Set<string>,
) {
  const path = recordPath(project, name, checked)
  const pending = changes.find((change) => change.path === path)
  const source = existsSync(path) ? readFileSync(path, 'utf8') : null
  const content = pending?.content ?? source
  if (content === null)
    throw new Error(`Missing ${name}. Run intent maintainer setup.`)
  const document = parseDocument(content)
  const parsed: unknown = document.toJS()
  if (
    document.errors.length ||
    !isRecord(parsed) ||
    !Array.isArray(parsed.skills)
  )
    throw new Error(
      `Invalid ${name}: expected a YAML object with a skills array.`,
    )
  return { path, source, document }
}

export interface SkillEntry extends Record<string, unknown> {
  name: string
  path: string
  package?: string
}

export function skillEntries(
  project: MaintainerProject,
  tree: ReturnType<typeof readRecord>,
  checked: Set<string> = new Set(),
): Array<SkillEntry> {
  const entries: Array<unknown> = tree.document.toJS().skills
  const names = new Set<string>()
  const paths = new Set<string>()
  return entries.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.name !== 'string' ||
      !entry.name ||
      typeof entry.path !== 'string' ||
      (entry.package !== undefined && typeof entry.package !== 'string')
    )
      throw new Error(
        'Each skill tree entry requires name, path, and an optional package directory.',
      )
    const skill = entry as SkillEntry
    const path = skillPath(project, skill, checked)
    const identity = typeof skill.slug === 'string' ? skill.slug : skill.name
    const key = skillKey(skill.package, identity)
    if (names.has(key) || paths.has(path))
      throw new Error(`Duplicate skill identity or path: ${identity}`)
    names.add(key)
    paths.add(path)
    return skill
  })
}

export function skillKey(packageDir: string | undefined, name: string): string {
  return packageDir ? `${packageDir}:${name}` : name
}

export function skillName(entry: SkillEntry): string {
  return String(entry.slug ?? entry.name)
}

export interface MapEntryOwner {
  slug: string
  packageDir: string | undefined
  packageName: unknown
  // True when more than one package registers the slug in the tree.
  shared: boolean
}

// The tree keys a skill by package directory; domain_map.yaml lists package
// names. A slug that one package registers keeps matching by slug alone, so a
// map whose entries carry no `packages` stays valid. Only a shared slug needs
// the entry to name its package; an entry without `packages` then belongs to
// the root package.
export function isMapEntryFor(
  skill: unknown,
  owner: MapEntryOwner,
): skill is Record<string, unknown> {
  if (!isRecord(skill) || skill.slug !== owner.slug) return false
  if (!owner.shared) return true
  if (!Array.isArray(skill.packages)) return owner.packageDir === undefined
  return skill.packages.includes(owner.packageName)
}

export function isActive(entry: SkillEntry): boolean {
  return !['planned', 'retired'].includes(String(entry.status))
}

export function skillPath(
  project: MaintainerProject,
  entry: SkillEntry,
  checked?: Set<string>,
): string {
  const path = projectPath(
    project.root,
    entry.package ? `${entry.package}/${entry.path}` : entry.path,
    checked,
  )
  if (basename(path) !== 'SKILL.md')
    throw new Error(`Skill path must end in SKILL.md: ${entry.path}`)
  return path
}

export interface SkillFileCache {
  frontmatter: Map<string, Record<string, unknown> | null>
  needsAuthoring: Map<string, boolean>
}

export function createSkillFileCache(): SkillFileCache {
  return { frontmatter: new Map(), needsAuthoring: new Map() }
}

// Sync reads each skill file for its own checks and again for the distribution
// checks; a cache from one plan lets both share one read.
export function readSkillFrontmatter(
  path: string,
  cache?: SkillFileCache,
): Record<string, unknown> | null {
  if (!cache) return parseFrontmatter(path)
  if (!cache.frontmatter.has(path))
    cache.frontmatter.set(path, parseFrontmatter(path))
  return cache.frontmatter.get(path)!
}

export function skillNeedsAuthoring(
  path: string,
  cache?: SkillFileCache,
): boolean {
  const cached = cache?.needsAuthoring.get(path)
  if (cached !== undefined) return cached
  const needsAuthoring = readFileSync(path, 'utf8').includes(authoringMarker)
  cache?.needsAuthoring.set(path, needsAuthoring)
  return needsAuthoring
}

export function planSetupRecords(
  project: MaintainerProject,
  fsCache: IntentFsCache,
  checked: Set<string>,
): Array<FileChange> {
  const { root } = project
  const context = resolveProjectContext({ cwd: root, fsCache })
  if (!context.packageRoot)
    throw new Error(
      'Maintainer setup requires package.json at the library root.',
    )
  const { packageJson: manifest, error } = fsCache.readPackageJsonResult(
    context.packageRoot,
  )
  if (!manifest)
    throw error ?? new Error(`Invalid package.json: ${context.packageRoot}`)
  const library = {
    name: manifest.name ?? basename(root),
    version: manifest.version || undefined,
  }
  const defaults: Record<string, string> = {
    'domain_map.yaml': stringify({
      library,
      domains: [],
      skills: [],
      gaps: [],
    }),
    'skill_tree.yaml': stringify({
      library,
      generated_from: {
        domain_map: relative(
          root,
          recordPath(project, 'domain_map.yaml', checked),
        ).replaceAll('\\', '/'),
        skill_spec: relative(
          root,
          recordPath(project, 'skill_spec.md', checked),
        ).replaceAll('\\', '/'),
      },
      skills: [],
    }),
    'skill_spec.md': `# ${library.name} skill spec\n\n${authoringMarker}\n\nDescribe the assessed tasks, confirmed decisions, source evidence, and remaining work. Preserve this history as the library changes. Remove the authoring marker after writing this record.\n\n## Coverage and batch history\n`,
  }
  // Validate surviving records before creating missing companions.
  for (const name of recordNames) {
    if (
      name.endsWith('.yaml') &&
      existsSync(recordPath(project, name, checked))
    )
      readRecord(project, name, [], checked)
  }
  const changes: Array<FileChange> = []
  for (const [name, content] of Object.entries(defaults)) {
    const path = recordPath(project, name, checked)
    if (existsSync(path)) continue
    changes.push({ path, source: null, content })
  }
  return changes
}
