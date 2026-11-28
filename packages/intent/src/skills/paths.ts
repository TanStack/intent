import { existsSync } from 'node:fs'
import { join, relative, win32 } from 'node:path'
import { toPosixPath } from '../shared/paths.js'
import { formatIntentCommand } from '../shared/command-runner.js'
import type { SkillUse } from './use.js'
import type { SkillEntry } from '../shared/types.js'

export function isAbsolutePath(path: string): boolean {
  return win32.isAbsolute(path)
}

export function rewriteSkillLoadPaths({
  packageName,
  packageRoot,
  projectRoot,
  skills,
}: {
  packageName: string
  packageRoot: string
  projectRoot: string
  skills: Array<SkillEntry>
}): void {
  const topLevelPackageRoot =
    packageName !== '' ? join(projectRoot, 'node_modules', packageName) : ''
  const hasStableSymlink =
    topLevelPackageRoot !== '' &&
    (packageRoot === topLevelPackageRoot || existsSync(topLevelPackageRoot))

  for (const skill of skills) {
    if (hasStableSymlink) {
      const relFromPackage = toPosixPath(relative(packageRoot, skill.path))
      skill.path = `node_modules/${packageName}/${relFromPackage}`
    } else {
      skill.path = toPosixPath(relative(projectRoot, skill.path))
    }
  }
}

export function formatRuntimeSkillLookupComment(target: SkillUse): string {
  const command = formatIntentCommand('npm', [
    'load',
    `${target.packageName}#${target.skillName}`,
    '--path',
  ])
  return `Runtime lookup only: run \`${command}\`, and load its reported path for this session. Do not copy the resolved path into this file.`
}
