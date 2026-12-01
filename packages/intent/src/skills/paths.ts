import { join, relative, win32 } from 'node:path'
import { formatIntentCommand } from '../shared/command-runner.js'
import { toPosixPath } from '../shared/paths.js'
import type { SkillEntry } from '../shared/types.js'
import type { SkillUse } from './use.js'

export function isAbsolutePath(path: string): boolean {
  return win32.isAbsolute(path)
}

interface SkillLoadPathRewrite {
  getFsIdentity: (path: string) => string
  packageName: string
  packageRoot: string
  projectRoot: string
  skills: Array<SkillEntry>
}

export function rewriteSkillLoadPaths({
  getFsIdentity,
  packageName,
  packageRoot,
  projectRoot,
  skills,
}: SkillLoadPathRewrite): void {
  const topLevelPackageRoot = join(projectRoot, 'node_modules', packageName)
  // The top-level entry is a stable path for this package only when it is the
  // same install: a different copy with the same name can sit there.
  const hasStableSymlink =
    packageRoot === topLevelPackageRoot ||
    getFsIdentity(topLevelPackageRoot) === getFsIdentity(packageRoot)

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
