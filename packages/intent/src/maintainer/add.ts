import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, posix, relative } from 'node:path'
import { isSeq, stringify } from 'yaml'
import { resolveProjectContext } from '../core/project-context.js'
import { createIntentFsCache } from '../discovery/fs-cache.js'
import { parseFrontmatter } from '../shared/frontmatter.js'
import { isRecord } from '../shared/guards.js'
import { writeChanges } from './files.js'
import {
  authoringMarker,
  isActive,
  isMapEntryFor,
  projectPath,
  readRecord,
  recordPath,
  skillEntries,
  skillKey,
  skillName,
  skillNamePattern,
  skillPath,
} from './project.js'
import type { Document } from 'yaml'
import type { IntentFsCache } from '../discovery/fs-cache.js'
import type { FileChange } from './files.js'
import type { MaintainerProject, MapEntryOwner, SkillEntry } from './project.js'

interface AddSkillOptions {
  package?: string
  path?: string
  domain?: string
  description?: string
  source?: string | Array<string>
  requires?: string | Array<string>
  task?: string | Array<string>
}

interface PackageTarget {
  packageRoot: string
  manifestName: unknown
}

export function stringList(value: unknown, label: string): Array<string> {
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== 'string' || !item.trim())
  )
    throw new Error(`${label} must be an array of non-empty strings.`)
  return [...new Set(value)]
}

export function addSkill(
  project: MaintainerProject,
  name: string | undefined,
  options: AddSkillOptions,
): { path: string; files: Array<string>; warnings: Array<string> } {
  const plan = planAddSkills(project, [{ name, options }])
  writeChanges(project.root, plan.changes)
  return {
    path: plan.paths[0]!,
    warnings: customRootWarnings(options.path),
    files: plan.changes.map((change) =>
      relative(project.root, change.path).replaceAll('\\', '/'),
    ),
  }
}

// Consumer discovery reads only <package>/skills (discovery/register.ts).
function customRootWarnings(path: string | undefined): Array<string> {
  if (path === undefined) return []
  const normalized = posix.normalize(path.replaceAll('\\', '/'))
  if (normalized.startsWith('skills/')) return []
  return [
    `${path} is not under skills/. npm consumers discover only <package>/skills, so intent list will not show this skill.`,
  ]
}

export function planAddSkills(
  project: MaintainerProject,
  additions: Array<{
    name: string | undefined
    options: AddSkillOptions
    frontmatter?: Record<string, unknown>
  }>,
  initialChanges: Array<FileChange> = [],
  onInvalid?: (index: number, error: unknown) => void,
  fsCache: IntentFsCache = createIntentFsCache(),
  checked: Set<string> = new Set(),
) {
  const changes = [...initialChanges]
  const tree = readRecord(project, 'skill_tree.yaml', changes, checked)
  const entries = skillEntries(project, tree, checked)
  const registered = new Map<string, SkillEntry>()
  const slugs: Array<string> = []
  for (const entry of entries) {
    const slug = skillName(entry)
    const key = skillKey(entry.package, slug)
    registered.set(key, entry)
    slugs.push(slug)
  }
  const registeredPaths = new Set(
    entries.map((entry) => skillPath(project, entry, checked)),
  )
  const map = readRecord(project, 'domain_map.yaml', changes, checked)
  const mapSkills: Array<unknown> = map.document.toJS().skills
  const specPath = recordPath(project, 'skill_spec.md', checked)
  const specChange = changes.find((change) => change.path === specPath)
  const spec = existsSync(specPath) ? readFileSync(specPath, 'utf8') : null
  let nextSpec = specChange?.content ?? spec
  if (nextSpec === null)
    throw new Error('Missing skill_spec.md. Run intent maintainer setup.')
  const packages = new Map<string, PackageTarget>()
  const paths: Array<string> = []
  for (const [index, { name, options, frontmatter }] of additions.entries()) {
    let addition: ReturnType<typeof prepareAddition>
    try {
      addition = prepareAddition(
        project,
        name,
        options,
        registered,
        registeredPaths,
        packages,
        fsCache,
        checked,
        frontmatter,
      )
    } catch (error) {
      if (!onInvalid) throw error
      onInvalid(index, error)
      continue
    }
    const { entry, path, packageDir, manifestName, tasks, change } = addition
    if (change) changes.push(change)
    // A map row without `packages` stands for the root package once a slug is
    // shared, so the row of the slug's first workspace package must name it.
    const first = [...registered.values()].find(
      (other) => skillName(other) === entry.name,
    )
    const legacyRow = mapSkills.findIndex(
      (skill) =>
        isRecord(skill) &&
        skill.slug === entry.name &&
        !Array.isArray(skill.packages),
    )
    if (first?.package && legacyRow !== -1) {
      const firstRoot = projectPath(project.root, first.package, checked)
      const firstName =
        fsCache.readPackageJsonResult(firstRoot).packageJson?.name
      if (typeof firstName === 'string' && firstName) {
        map.document.setIn(['skills', legacyRow, 'packages'], [firstName])
        const row = mapSkills[legacyRow]
        if (isRecord(row)) row.packages = [firstName]
      }
    }
    const key = skillKey(packageDir, entry.name)
    registered.set(key, entry)
    registeredPaths.add(path)
    appendSkill(tree.document, entry)
    const owner: MapEntryOwner = {
      slug: entry.name,
      packageDir,
      packageName: manifestName,
      shared: slugs.includes(entry.name),
    }
    slugs.push(entry.name)
    const mapped = mapSkills.some((skill) => isMapEntryFor(skill, owner))
    if (!mapped) {
      const mapEntry = {
        name,
        slug: name,
        domain: options.domain,
        description: entry.purpose ?? entry.description,
        packages: packageDir ? [manifestName] : undefined,
        tasks,
        covers: [],
      }
      appendSkill(map.document, mapEntry)
      mapSkills.push(mapEntry)
    }
    nextSpec = `${nextSpec.trimEnd()}\n\n- Registered \`${name}\` in \`${packageDir ?? '.'}\` (domain \`${options.domain}\`).${tasks.length ? ` Developer tasks: ${tasks.join('; ')}.` : ''} ${tasks.length ? 'Decisions and checks' : 'Task coverage, decisions, and checks'} still need to be recorded.\n`
    paths.push(join(packageDir ?? '', entry.path).replaceAll('\\', '/'))
  }
  if (paths.length) {
    changes.push(
      {
        path: tree.path,
        source: tree.source,
        content: tree.document.toString(),
      },
      { path: map.path, source: map.source, content: map.document.toString() },
      { path: specPath, source: spec, content: nextSpec },
    )
  }
  return {
    changes: [
      ...new Map(changes.map((change) => [change.path, change])).values(),
    ],
    paths,
  }
}

// Setup writes `skills: []`. Appending to that flow sequence would keep every
// later skill inside one bracketed line that people then edit by hand.
function appendSkill(document: Document, skill: Record<string, unknown>): void {
  const skills = document.get('skills')
  if (isSeq(skills)) skills.flow = false
  document.addIn(['skills'], skill)
}

// Validate one candidate completely before adding it to the shared batch.
function prepareAddition(
  project: MaintainerProject,
  name: string | undefined,
  options: AddSkillOptions,
  registered: Map<string, SkillEntry>,
  registeredPaths: Set<string>,
  packages: Map<string, PackageTarget>,
  fsCache: IntentFsCache,
  checked: Set<string>,
  existingFrontmatter?: Record<string, unknown>,
) {
  if (!name || name.length > 64 || !skillNamePattern.test(name))
    throw new Error(
      'Choose a skill name of at most 64 lowercase letters, numbers, and hyphens.',
    )
  if (!options.domain?.trim())
    throw new Error('Choose the task domain with --domain <slug>.')
  const packageDir = options.package === '.' ? undefined : options.package
  const key = skillKey(packageDir, name)
  const existing = registered.get(key)
  // Sync skips an entry with a status, so editing its SKILL.md changes nothing.
  if (existing && !isActive(existing))
    throw new Error(
      `Skill ${name} is registered with status ${String(existing.status)}. To make it active, delete that status from its entry in ${project.artifacts}/skill_tree.yaml, then run intent maintainer sync.`,
    )
  if (existing)
    throw new Error(
      `Skill ${name} is already registered. Edit its SKILL.md, then run intent maintainer sync.`,
    )
  const entry: SkillEntry = {
    name,
    slug: name,
    domain: options.domain,
    package: packageDir,
    path: options.path ?? `skills/${name}/SKILL.md`,
  }
  const path = skillPath(project, entry, checked)
  if (basename(dirname(path)) !== name)
    throw new Error('The skill name must match its parent directory.')
  if (registeredPaths.has(path))
    throw new Error(`Skill path is already registered: ${entry.path}`)
  let pkg = packages.get(packageDir ?? '')
  if (!pkg) {
    const packageRoot = packageDir
      ? projectPath(project.root, packageDir, checked)
      : project.root
    projectPath(
      project.root,
      packageDir ? `${packageDir}/package.json` : 'package.json',
      checked,
    )
    const { packageJson: manifest, error } =
      fsCache.readPackageJsonResult(packageRoot)
    if (!manifest)
      throw error ?? new Error(`Invalid package.json: ${packageRoot}`)
    // domain_map.yaml and the skill's metadata.library identify a workspace
    // package by this name.
    if (packageDir && (typeof manifest.name !== 'string' || !manifest.name))
      throw new Error(
        `${packageDir}/package.json needs a "name" before a skill can be registered for that package.`,
      )
    pkg = { packageRoot, manifestName: manifest.name }
    packages.set(packageDir ?? '', pkg)
  }
  if (
    resolveProjectContext({ cwd: project.root, targetPath: path, fsCache })
      .packageRoot !== pkg.packageRoot
  )
    throw new Error('The skill path must belong to the selected package.')
  let change: FileChange | undefined
  let frontmatter: Record<string, unknown>
  if (existingFrontmatter !== undefined || existsSync(path)) {
    if (options.description || options.source || options.requires)
      throw new Error(
        'To register an existing skill, supply its --path and --domain; edit its frontmatter directly before running sync.',
      )
    const parsed = existingFrontmatter ?? parseFrontmatter(path)
    if (!isRecord(parsed) || parsed.name !== name)
      throw new Error(
        'Existing skill has invalid frontmatter or a different name.',
      )
    frontmatter = parsed
  } else {
    if (!options.description?.trim())
      throw new Error('A new skill needs --description <activation text>.')
    const sources = stringList(
      options.source === undefined ? [] : [options.source].flat(),
      'sources',
    )
    if (!sources.length)
      throw new Error('A new skill needs at least one --source <path>.')
    frontmatter = {
      name,
      description: options.description,
      metadata: { library: pkg.manifestName },
      sources,
      ...(options.requires
        ? { requires: stringList([options.requires].flat(), 'requires') }
        : {}),
    }
    change = {
      path,
      source: null,
      content: `---\n${stringify(frontmatter)}---\n\n${authoringMarker}\n\nWrite the task procedure, working examples, source-backed pitfalls, and completion checks. Add metadata.purpose in your own words. Remove the authoring marker after writing and checking the guidance.\n`,
    }
  }
  if (
    typeof frontmatter.description !== 'string' ||
    !frontmatter.description.trim()
  )
    throw new Error('A skill needs a non-empty description.')
  entry.description = frontmatter.description
  entry.sources = stringList(frontmatter.sources ?? [], 'sources')
  entry.requires = stringList(frontmatter.requires ?? [], 'requires')
  if (
    isRecord(frontmatter.metadata) &&
    typeof frontmatter.metadata.purpose === 'string'
  )
    entry.purpose = frontmatter.metadata.purpose
  const tasks = stringList(
    options.task === undefined ? [] : [options.task].flat(),
    'tasks',
  )
  return {
    entry,
    path,
    packageDir,
    manifestName: pkg.manifestName,
    tasks,
    change,
  }
}
