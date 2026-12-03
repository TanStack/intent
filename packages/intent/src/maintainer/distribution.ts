import { existsSync, readFileSync } from 'node:fs'
import { dirname, relative } from 'node:path'
import { applyEdits, modify } from 'jsonc-parser'
import { errorMessage, isRecord } from '../shared/guards.js'
import { stringList } from './add.js'
import {
  isActive,
  projectPath,
  readRecord,
  readSkillFrontmatter,
  skillEntries,
  skillNamePattern,
  skillNeedsAuthoring,
  skillPath,
} from './project.js'
import type { FileChange } from './files.js'
import type {
  MaintainerProject,
  SkillEntry,
  SkillFileCache,
} from './project.js'

export interface DistributionOptions {
  distribution?: string
  repository?: string
  pluginName?: string
  skill?: string | Array<string>
}

interface Distribution {
  mode: 'repo' | 'none'
  repository?: string
  name?: string
  skills?: Array<string>
}

const repositoryPattern =
  /^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/

function assertDistribution(value: unknown): asserts value is Distribution {
  if (!isRecord(value) || !['repo', 'none'].includes(String(value.mode)))
    throw new Error('skill_tree.yaml distribution.mode must be repo or none.')
  if (value.mode === 'repo' || value.name !== undefined) {
    if (
      typeof value.repository !== 'string' ||
      !repositoryPattern.test(value.repository) ||
      typeof value.name !== 'string' ||
      !skillNamePattern.test(value.name)
    )
      throw new Error(
        'Repository distribution requires an owner/repo repository and a kebab-case plugin name.',
      )
    if (!stringList(value.skills, 'distribution.skills').length)
      throw new Error('Choose at least one distribution skill.')
  }
}

export function readDistribution(
  tree: ReturnType<typeof readRecord>,
): Distribution | undefined {
  const value: unknown = tree.document.toJS().distribution
  if (value === undefined) return undefined
  assertDistribution(value)
  return value
}

function readJson(
  path: string,
  source = readFileSync(path, 'utf8'),
): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(source)
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}: ${errorMessage(error)}`)
  }
  if (!isRecord(value)) throw new Error(`Expected a JSON object: ${path}`)
  return value
}

// Accepts the forms that source review reads from the same `repository`
// field: an object with `url`, the `github:` shorthand, an scp-style
// `git@github.com:` address, and any URL on github.com. The owner/repo case is
// kept because it is printed in install commands.
function githubRepository(declared: unknown): string {
  if (isRecord(declared)) return githubRepository(declared.url)
  if (typeof declared !== 'string') return ''
  let path = declared
  if (declared.startsWith('git@github.com:')) {
    path = declared.slice('git@github.com:'.length)
  } else if (declared.includes('://')) {
    if (!URL.canParse(declared)) return ''
    const url = new URL(declared)
    if (url.hostname !== 'github.com') return ''
    path = url.pathname.slice(1)
  } else if (declared.startsWith('github:')) {
    path = declared.slice('github:'.length)
  }
  return path.match(/^([^/:\s]+\/[^/:\s]+?)(?:\.git)?\/?$/)?.[1] ?? ''
}

function inferDistributionRepository(project: MaintainerProject): string {
  const manifest = readJson(projectPath(project.root, 'package.json'))
  return githubRepository(manifest.repository)
}

export function planDistributionChoice(
  project: MaintainerProject,
  options: DistributionOptions,
  changes: ReadonlyArray<FileChange>,
): FileChange | undefined {
  if (!options.distribution) {
    if (options.repository || options.pluginName || options.skill)
      throw new Error(
        'Use --distribution repo when choosing repository skills.',
      )
    return
  }
  if (!['repo', 'none'].includes(options.distribution))
    throw new Error('--distribution must be repo or none.')
  const tree = readRecord(project, 'skill_tree.yaml', changes)
  const previous = readDistribution(tree)
  let distribution: Distribution
  if (options.distribution === 'none') {
    if (options.repository || options.pluginName || options.skill)
      throw new Error(
        '--distribution none does not take repository, plugin-name, or skill options.',
      )
    distribution = { ...previous, mode: 'none' }
  } else {
    const repository =
      options.repository ??
      previous?.repository ??
      inferDistributionRepository(project)
    const missing: Array<string> = []
    if (!repositoryPattern.test(repository))
      missing.push('a GitHub repository with --repository <owner/repo>')
    const existingManifest = projectPath(
      project.root,
      '.claude-plugin/plugin.json',
    )
    const existingName = existsSync(existingManifest)
      ? readJson(existingManifest).name
      : undefined
    const name =
      options.pluginName ??
      previous?.name ??
      (typeof existingName === 'string'
        ? existingName
        : repository
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/-$/, ''))
    if (!skillNamePattern.test(name))
      missing.push('a kebab-case name with --plugin-name <name>')
    if (previous?.name && previous.name !== name)
      throw new Error(
        `Keep the existing plugin name ${previous.name}; renaming a published plugin requires a separate migration.`,
      )
    const skills = options.skill
      ? stringList([options.skill].flat(), '--skill')
      : (previous?.skills ?? [])
    if (!skills.length)
      missing.push(
        'the public skills with --skill <name> (repeat for multiple skills)',
      )
    if (missing.length)
      throw new Error(`Repository distribution needs: ${missing.join('; ')}.`)
    const entries = skillEntries(project, tree)
    for (const selected of skills)
      exportedSkill(project, entries, skills, selected)
    distribution = { mode: 'repo', repository, name, skills }
  }
  if (JSON.stringify(previous) === JSON.stringify(distribution)) return
  tree.document.set('distribution', distribution)
  return {
    path: tree.path,
    source: tree.source,
    content: tree.document.toString(),
  }
}

function distributionEntry(
  entries: ReadonlyArray<SkillEntry>,
  name: string,
): SkillEntry | undefined {
  const matches = entries.filter((skill) => (skill.slug ?? skill.name) === name)
  if (matches.length > 1)
    throw new Error(
      `Distribution skill ${name} is registered in more than one package: ${matches
        .map((skill) => skill.package ?? '.')
        .join(
          ', ',
        )}. Repository distribution installs skills by name, so the name must belong to one package.`,
    )
  return matches[0]
}

interface ExportedSkill {
  name: string
  path: string
}

// Setup and sync apply this one rule, so setup never records a selection that
// sync, status, and check then refuse to read.
function exportedSkill(
  project: MaintainerProject,
  entries: ReadonlyArray<SkillEntry>,
  selected: ReadonlyArray<string>,
  name: string,
  skillFiles?: SkillFileCache,
): ExportedSkill {
  const entry = distributionEntry(entries, name)
  if (!entry || !isActive(entry))
    throw new Error(
      `Distribution skill is not an implemented tree entry: ${name}`,
    )
  const path = skillPath(project, entry)
  if (!existsSync(path))
    throw new Error(`Distribution skill is missing: ${name}`)
  const fm = readSkillFrontmatter(path, skillFiles)
  if (!isRecord(fm) || fm.name !== name || !skillNamePattern.test(name))
    throw new Error(`Invalid distribution skill identity: ${name}`)
  if (skillNeedsAuthoring(path, skillFiles))
    throw new Error(
      `Finish authoring ${name} before generating distribution files.`,
    )
  const requires = stringList(fm.requires ?? [], `${name} requires`)
  for (const dependency of requires) {
    const registered = entries.some(
      (skill) =>
        skill.package === entry.package &&
        (skill.slug ?? skill.name) === dependency,
    )
    if (registered && !selected.includes(dependency))
      throw new Error(
        `Select prerequisite ${dependency} explicitly alongside ${name}.`,
      )
  }
  const exportedPath = relative(project.root, path).replaceAll('\\', '/')
  return { name, path: exportedPath }
}

function jsonChange(
  project: MaintainerProject,
  path: string,
  update: (current: Record<string, unknown>) => Record<string, unknown>,
): FileChange | undefined {
  const absolute = projectPath(project.root, path)
  const source = existsSync(absolute) ? readFileSync(absolute, 'utf8') : null
  const current = source === null ? {} : readJson(absolute, source)
  const fields = update(current)
  let content = source ?? '{}\n'
  const indent = content.match(/\n([\t ]+)"/)?.[1] ?? '  '
  const options = {
    formattingOptions: {
      insertSpaces: !indent.includes('\t'),
      tabSize: indent.length,
      eol: content.includes('\r\n') ? '\r\n' : '\n',
    },
  }
  for (const [field, value] of Object.entries(fields)) {
    if (JSON.stringify(current[field]) !== JSON.stringify(value))
      content = applyEdits(content, modify(content, [field], value, options))
  }
  return content === source ? undefined : { path: absolute, source, content }
}

function shellCommand(args: Array<string>): string {
  return args
    .map((arg) =>
      /^[a-zA-Z0-9_./@#-]+$/.test(arg)
        ? arg
        : `'${arg.replaceAll("'", "'\\''")}'`,
    )
    .join(' ')
}

export function planDistribution(
  project: MaintainerProject,
  tree: ReturnType<typeof readRecord>,
  entries: ReadonlyArray<SkillEntry>,
  skillFiles?: SkillFileCache,
) {
  // Package-only distribution is the default; repository distribution is an
  // explicit opt-in through maintainer setup --distribution repo.
  const config = readDistribution(tree) ?? { mode: 'none' as const }
  const changes: Array<FileChange> = []
  const commands: Array<string> = []
  const problems: Array<string> = []
  if (config.mode === 'none' && !config.name)
    return { changes, commands, mode: config.mode, problems }
  const { name, repository } = config
  const selected = config.mode === 'repo' ? config.skills! : []
  const exported: Array<ExportedSkill> = []
  for (const selectedName of selected) {
    try {
      exported.push(
        exportedSkill(project, entries, selected, selectedName, skillFiles),
      )
    } catch (error) {
      problems.push(errorMessage(error))
    }
  }
  // No distribution file is planned from a partial selection.
  if (problems.length) return { changes, commands, mode: config.mode, problems }
  const paths = exported.map((skill) => `./${dirname(skill.path)}`)
  let claudeMarketplaceName: unknown = name
  for (const directory of ['.claude-plugin', '.cursor-plugin']) {
    const pluginPath = `${directory}/plugin.json`
    if (
      config.mode === 'repo' ||
      existsSync(projectPath(project.root, pluginPath))
    ) {
      const change = jsonChange(project, pluginPath, (current) => {
        if (current.name !== undefined && current.name !== name)
          throw new Error(
            `${pluginPath} belongs to plugin ${String(current.name)}, not ${name}.`,
          )
        return { name, skills: paths }
      })
      if (change) changes.push(change)
    }
    const marketplacePath = `${directory}/marketplace.json`
    if (
      config.mode === 'repo' ||
      existsSync(projectPath(project.root, marketplacePath))
    ) {
      const change = jsonChange(project, marketplacePath, (current) => {
        if (
          current.metadata !== undefined &&
          (!isRecord(current.metadata) ||
            (current.metadata.pluginRoot !== undefined &&
              !['', '.', './'].includes(String(current.metadata.pluginRoot))))
        )
          throw new Error(
            `${marketplacePath} metadata.pluginRoot must use the repository root for selected skill distribution.`,
          )
        if (
          current.name !== undefined &&
          (typeof current.name !== 'string' ||
            !skillNamePattern.test(current.name))
        )
          throw new Error(`Invalid marketplace name in ${marketplacePath}.`)
        if (
          current.owner !== undefined &&
          (!isRecord(current.owner) ||
            typeof current.owner.name !== 'string' ||
            !current.owner.name.trim())
        )
          throw new Error(`Invalid marketplace owner in ${marketplacePath}.`)
        if (
          current.plugins !== undefined &&
          (!Array.isArray(current.plugins) ||
            current.plugins.some((plugin) => !isRecord(plugin)))
        )
          throw new Error(`Invalid plugins array in ${marketplacePath}.`)
        const plugins = (current.plugins ?? []) as Array<
          Record<string, unknown>
        >
        const existing = plugins.filter((plugin) => plugin.name === name)
        if (existing.length > 1)
          throw new Error(`Duplicate plugin ${name} in ${marketplacePath}.`)
        if (
          existing[0]?.source !== undefined &&
          !['.', './'].includes(String(existing[0].source))
        )
          throw new Error(
            `Plugin ${name} in ${marketplacePath} uses a different source.`,
          )
        if (
          config.mode === 'repo' &&
          directory === '.claude-plugin' &&
          existing[0]?.strict === false
        )
          throw new Error(
            `Plugin ${name} in ${marketplacePath} uses strict: false, which conflicts with the generated plugin.json components. Use strict: true or omit strict before syncing.`,
          )
        const next = plugins.filter((plugin) => plugin.name !== name)
        if (config.mode === 'repo')
          next.push({ ...existing[0], name, source: './', skills: paths })
        if (directory === '.claude-plugin')
          claudeMarketplaceName = current.name ?? name
        return {
          name: current.name ?? name,
          owner: current.owner ?? { name: repository!.split('/')[0] },
          plugins: next,
        }
      })
      if (change) changes.push(change)
    }
  }
  const install =
    config.mode === 'repo'
      ? {
          skills: [
            'npx',
            'skills',
            'add',
            repository!,
            '--full-depth',
            '--skill',
            ...selected,
          ],
          github: exported.map((skill) => [
            'gh',
            'skill',
            'add',
            repository!,
            skill.path,
          ]),
        }
      : { skills: [], github: [] }
  const inventory = jsonChange(
    project,
    '.intent/skill-distribution.json',
    () => ({
      schemaVersion: 1,
      mode: config.mode,
      repository,
      skills: exported,
      install,
    }),
  )
  if (inventory) changes.push(inventory)
  if (config.mode === 'repo') {
    commands.push(
      shellCommand(install.skills),
      ...install.github.map(shellCommand),
    )
    commands.push(
      `/plugin marketplace add ${repository}`,
      `/plugin install ${name}@${String(claudeMarketplaceName)}`,
    )
  }
  return { changes, commands, mode: config.mode, problems }
}
