import { existsSync, readFileSync } from 'node:fs'
import { dirname, relative } from 'node:path'
import { applyEdits, modify, parse } from 'jsonc-parser'
import { resolveProjectContext } from '../core/project-context.js'
import { createIntentFsCache } from '../discovery/fs-cache.js'
import { errorMessage, isRecord } from '../shared/guards.js'
import { stringList } from './add.js'
import { planDistribution } from './distribution.js'
import {
  authoringMarker,
  createSkillFileCache,
  isActive,
  isMapEntryFor,
  projectPath,
  readRecord,
  readSkillFrontmatter,
  recordPath,
  skillEntries,
  skillKey,
  skillName,
  skillNamePattern,
  skillNeedsAuthoring,
  skillPath,
} from './project.js'
import type { ParseError } from 'jsonc-parser'
import type { FileChange } from './files.js'
import type { MaintainerProject, MapEntryOwner } from './project.js'

// `./skills`, `skills/`, `skills/*`, and `skills/**/*` all ship every
// directory under `skills`, so none of them needs an entry per skill.
function shipsDirectory(file: string, directory: string): boolean {
  const base = file.replace(/^\.\//, '').replace(/\/(?:\*\*\/\*|\*\*|\*)?$/, '')
  return directory === base || directory.startsWith(`${base}/`)
}

export function planMaintainerSync(project: MaintainerProject) {
  const fsCache = createIntentFsCache()
  const checked = new Set<string>()
  const skillFiles = createSkillFileCache()
  const tree = readRecord(project, 'skill_tree.yaml')
  const originalTree = JSON.stringify(tree.document.toJS())
  const map = readRecord(project, 'domain_map.yaml').document.toJS()
  const entries = skillEntries(project, tree, checked)
  const changes: Array<FileChange> = []
  const problems: Array<string> = []
  const packages = new Map<string, Array<string>>()
  const skills: Array<string> = []
  const names = new Set(
    entries
      .filter(isActive)
      .map((entry) => skillKey(entry.package, skillName(entry))),
  )
  const dependencies = new Map<string, Array<string>>()
  const slugCounts = new Map<string, number>()
  for (const entry of entries) {
    const slug = skillName(entry)
    const count = slugCounts.get(slug) ?? 0
    slugCounts.set(slug, count + 1)
  }
  tree.document.setIn(
    ['generated_from', 'domain_map'],
    relative(project.root, recordPath(project, 'domain_map.yaml')).replaceAll(
      '\\',
      '/',
    ),
  )
  tree.document.setIn(
    ['generated_from', 'skill_spec'],
    relative(project.root, recordPath(project, 'skill_spec.md')).replaceAll(
      '\\',
      '/',
    ),
  )
  for (const [index, entry] of entries.entries()) {
    if (!isActive(entry)) continue
    if (
      entry.package &&
      entry.path.startsWith(`${entry.package}/`) &&
      !existsSync(skillPath(project, entry, checked)) &&
      existsSync(projectPath(project.root, entry.path, checked))
    ) {
      entry.path = entry.path.slice(entry.package.length + 1)
      tree.document.setIn(['skills', index, 'path'], entry.path)
    }
    const path = skillPath(project, entry, checked)
    const name = skillName(entry)
    // Two packages can register one name and one path, so every line about a
    // skill names its package.
    const key = skillKey(entry.package, name)
    const location = entry.package
      ? `${entry.path} in ${entry.package}`
      : entry.path
    // A defect in one skill is reported and the loop goes on, so status and
    // check still show every other skill and the pending reviews.
    if (!existsSync(path)) {
      problems.push(`Missing skill: ${location}`)
      continue
    }
    const fm = readSkillFrontmatter(path, skillFiles)
    if (
      !isRecord(fm) ||
      typeof fm.description !== 'string' ||
      !fm.description.trim()
    ) {
      problems.push(`Invalid skill frontmatter: ${location}`)
      continue
    }
    if (fm.name !== name) {
      problems.push(`Skill identity differs from its tree entry: ${location}`)
      continue
    }
    let sources: Array<string>
    let requires: Array<string>
    try {
      sources = stringList(fm.sources ?? [], `${key} sources`)
      requires = stringList(fm.requires ?? [], `${key} requires`)
    } catch (error) {
      const invalidList = errorMessage(error)
      problems.push(invalidList)
      continue
    }
    dependencies.set(
      key,
      requires
        .map((dependency) => skillKey(entry.package, dependency))
        .filter((dependency) => names.has(dependency)),
    )
    for (const dependency of requires) {
      if (
        skillNamePattern.test(dependency) &&
        !names.has(skillKey(entry.package, dependency))
      )
        problems.push(
          `${key}: prerequisite ${dependency} is not an implemented skill in this tree.`,
        )
    }
    for (const [field, value] of Object.entries({
      description: fm.description,
      purpose: isRecord(fm.metadata) ? fm.metadata.purpose : undefined,
      sources,
      requires,
    })) {
      if (JSON.stringify(entry[field]) === JSON.stringify(value)) continue
      if (value === undefined) tree.document.deleteIn(['skills', index, field])
      else tree.document.setIn(['skills', index, field], value)
    }
    if (skillNeedsAuthoring(path, skillFiles))
      problems.push(`${key}: skill still needs authoring.`)
    const packageRoot = entry.package
      ? projectPath(project.root, entry.package, checked)
      : project.root
    const manifest = fsCache.readPackageJsonResult(packageRoot).packageJson
    const owner: MapEntryOwner = {
      slug: name,
      packageDir: entry.package,
      packageName: manifest?.name,
      shared: (slugCounts.get(name) ?? 0) > 1,
    }
    const candidates: Array<Record<string, unknown>> = map.skills.filter(
      (skill: unknown) => isMapEntryFor(skill, owner),
    )
    const mapped =
      candidates.find((skill) => skill.domain === entry.domain) ?? candidates[0]
    if (!mapped || mapped.domain !== entry.domain)
      problems.push(
        `${key}: reconcile its task/domain entry in domain_map.yaml.`,
      )
    if (
      !mapped ||
      !Array.isArray(mapped.tasks) ||
      !mapped.tasks.length ||
      mapped.tasks.some(
        (task: unknown) => typeof task !== 'string' || !task.trim(),
      )
    )
      problems.push(
        `${key}: record the assessed developer tasks in domain_map.yaml.`,
      )
    skills.push(path)
    const context = resolveProjectContext({
      cwd: project.root,
      targetPath: path,
      fsCache,
    })
    if (context.packageRoot !== packageRoot) {
      problems.push(`Skill ownership differs from its tree entry: ${location}`)
      continue
    }
    const packagePath = projectPath(
      project.root,
      entry.package ? `${entry.package}/package.json` : 'package.json',
      checked,
    )
    const directories = packages.get(packagePath) ?? []
    directories.push(relative(packageRoot, dirname(path)).replaceAll('\\', '/'))
    packages.set(packagePath, directories)
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  function visit(name: string) {
    if (visiting.has(name))
      throw new Error(`Cyclic skill prerequisite: ${name}`)
    if (visited.has(name)) return
    visiting.add(name)
    for (const dependency of dependencies.get(name) ?? []) visit(dependency)
    visiting.delete(name)
    visited.add(name)
  }
  for (const name of dependencies.keys()) visit(name)
  for (const [path, directories] of packages) {
    const source = readFileSync(path, 'utf8')
    const errors: Array<ParseError> = []
    const manifest: unknown = parse(source, errors, {
      allowTrailingComma: true,
    })
    if (errors.length || !isRecord(manifest))
      throw new Error(`Invalid package.json: ${path}`)
    let content = source
    const indent = source.match(/\n([\t ]+)"/)?.[1] ?? '  '
    const options = {
      formattingOptions: {
        insertSpaces: !indent.includes('\t'),
        tabSize: indent.length,
        eol: source.includes('\r\n') ? '\r\n' : '\n',
      },
    }
    const keywords = stringList(manifest.keywords ?? [], `${path} keywords`)
    if (!keywords.includes('tanstack-intent'))
      content = applyEdits(
        content,
        modify(
          content,
          ['keywords'],
          [...keywords, 'tanstack-intent'],
          options,
        ),
      )
    // Without a files allowlist npm includes files by default; adding one would drop unrelated package contents.
    if (manifest.files !== undefined) {
      const files = stringList(manifest.files, `${path} files`)
      // A skill at the package root has no directory of its own to list.
      const additions = directories.filter(
        (directory) =>
          directory !== '' &&
          !files.some((file) => shipsDirectory(file, directory)),
      )
      if (additions.length)
        content = applyEdits(
          content,
          modify(
            content,
            ['files'],
            [...files, ...new Set(additions)],
            options,
          ),
        )
    }
    if (source !== content) changes.push({ path, source, content })
  }
  const nextTree = tree.document.toString()
  if (JSON.stringify(tree.document.toJS()) !== originalTree)
    changes.push({ path: tree.path, source: tree.source, content: nextTree })
  const specPath = recordPath(project, 'skill_spec.md')
  if (!existsSync(specPath))
    throw new Error('Missing skill_spec.md. Run intent maintainer setup.')
  const spec = readFileSync(specPath, 'utf8')
  if (!spec.trim() || spec.includes(authoringMarker))
    problems.push('skill_spec.md still needs authored coverage and decisions.')
  const distribution = planDistribution(project, tree, entries, skillFiles)
  changes.push(...distribution.changes)
  problems.push(...distribution.problems)
  return { changes, problems, skills, distribution }
}
