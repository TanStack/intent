import { relative } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { isRecord } from '../shared/guards.js'
import { parseFrontmatter } from '../shared/frontmatter.js'
import { readDistribution } from './distribution.js'
import {
  isActive,
  readRecord,
  recordPath,
  skillEntries,
  skillPath,
} from './project.js'
import { writeChanges } from './files.js'
import type { MaintainerProject, SkillEntry } from './project.js'
import type { FileChange } from './files.js'

// SKILL.md owns a skill's prerequisites and the tree holds the copy from the
// last sync. The copy decides when the file is gone or cannot be parsed.
function declaredRequires(
  project: MaintainerProject,
  entry: SkillEntry,
): unknown {
  const path = skillPath(project, entry)
  if (!existsSync(path)) return entry.requires
  const frontmatter = parseFrontmatter(path)
  return isRecord(frontmatter) ? frontmatter.requires : entry.requires
}

// Retiring keeps the tree entry and the domain map history; only the status
// changes. The authored file stays on disk for the maintainer to delete.
export function retireSkill(
  project: MaintainerProject,
  name: string | undefined,
  packageDir?: string,
): { path: string; files: Array<string>; exists: boolean } {
  if (!name)
    throw new Error('Name the skill to remove: maintainer remove <name>.')
  const tree = readRecord(project, 'skill_tree.yaml')
  const entries = skillEntries(project, tree)
  const owner = packageDir === '.' ? undefined : packageDir
  const matches = entries.filter(
    (entry) =>
      (entry.slug ?? entry.name) === name &&
      (packageDir === undefined || entry.package === owner),
  )
  if (matches.length > 1)
    throw new Error(
      `Skill ${name} is registered in more than one package: ${matches
        .map((entry) => entry.package ?? '.')
        .join(', ')}. Select one with --package <directory>.`,
    )
  const entry = matches[0]
  if (!entry) throw new Error(`Skill ${name} is not registered.`)
  const index = entries.indexOf(entry)
  if (entry.status === 'retired')
    throw new Error(`Skill ${name} is already retired.`)
  const distribution = readDistribution(tree)
  if (distribution?.mode === 'repo' && distribution.skills?.includes(name))
    throw new Error(
      `Skill ${name} is selected for repository distribution. Reselect the remaining skills with intent maintainer setup --distribution repo --skill <name>, or opt out with --distribution none, before removing it.`,
    )
  const dependents = entries.filter((other) => {
    if (other === entry || other.package !== entry.package || !isActive(other))
      return false
    const requires = declaredRequires(project, other)
    return Array.isArray(requires) && requires.includes(name)
  })
  if (dependents.length)
    throw new Error(
      `Skill ${name} is required by ${dependents
        .map((other) => other.slug ?? other.name)
        .join(', ')}. Update those prerequisites before removing it.`,
    )
  tree.document.setIn(['skills', index, 'status'], 'retired')
  const specPath = recordPath(project, 'skill_spec.md')
  const spec = existsSync(specPath) ? readFileSync(specPath, 'utf8') : null
  if (spec === null)
    throw new Error('Missing skill_spec.md. Run intent maintainer setup.')
  const path = skillPath(project, entry)
  const relativePath = relative(project.root, path).replaceAll('\\', '/')
  const changes: Array<FileChange> = [
    { path: tree.path, source: tree.source, content: tree.document.toString() },
    {
      path: specPath,
      source: spec,
      content: `${spec.trimEnd()}\n\n- Retired \`${name}\` (${relativePath}). Record why its guidance is no longer needed.\n`,
    },
  ]
  writeChanges(project.root, changes)
  return {
    path: relativePath,
    files: changes.map((change) =>
      relative(project.root, change.path).replaceAll('\\', '/'),
    ),
    exists: existsSync(path),
  }
}
