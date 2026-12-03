import { existsSync, readFileSync } from 'node:fs'
import { relative } from 'node:path'
import { resolveProjectContext } from '../core/project-context.js'
import { createIntentFsCache } from '../discovery/fs-cache.js'
import { writeChanges } from '../maintainer/files.js'
import { fail } from '../shared/cli-error.js'
import { renderRepairPatch } from '../shared/patch.js'
import { repositoryWritePath } from '../shared/write-path.js'
import { createExampleRepairs } from '../validate/blocks.js'
import { planFrontmatterRepair } from '../validate/repairs.js'
import {
  collectDefaultSkillsDirs,
  repairRoot,
  resolveSkillsDir,
} from './validate.js'
import type { FileChange } from '../maintainer/files.js'

export interface RepairCommandOptions {
  write?: boolean
  json?: boolean
  patch?: boolean
}

// A report names the file that --write would change, so a symlinked SKILL.md
// reads the same in both. A path --write refuses is reported where it is.
function reportPath(root: string, path: string): string {
  try {
    return repositoryWritePath(root, path)
  } catch {
    return path
  }
}

export async function runRepairCommand(
  dir: string | undefined,
  options: RepairCommandOptions,
) {
  if (options.patch && (options.write || options.json))
    fail('Cannot combine --patch with --write or --json')
  const fsCache = createIntentFsCache()
  const { findSkillFiles } = fsCache
  const context = resolveProjectContext({ cwd: process.cwd(), fsCache })
  const root = repairRoot(context)
  const targetDirectory =
    dir === undefined ? undefined : resolveSkillsDir(dir, fsCache)
  const directories =
    targetDirectory === undefined
      ? collectDefaultSkillsDirs(context, fsCache)
      : [targetDirectory]
  if (targetDirectory !== undefined && !existsSync(targetDirectory))
    fail(`Skills directory not found: ${targetDirectory}`)
  const paths = [...new Set(directories.flatMap(findSkillFiles))]
  if (targetDirectory !== undefined && !paths.length)
    fail(`No SKILL.md files found in ${targetDirectory}`)
  const report = {
    version: 1,
    repairs: [] as Array<{ file: string; changes: Array<string> }>,
    suggestions: [] as Array<{ file: string; line: number; message: string }>,
    problems: [] as Array<{ file: string; message: string }>,
  }
  const changes: Array<FileChange> = []
  const proposed: Array<FileChange & { source: string }> = []
  // A report-only run changes no file, so it may read a skills directory
  // that --write and --patch must refuse.
  const producesChanges = options.write || options.patch
  const exampleRepairs = createExampleRepairs(root)
  // The session closes after the last file, so a failed close is reported
  // against it.
  let lastFile: string | undefined
  try {
    for (const path of paths) {
      const destination = producesChanges
        ? repositoryWritePath(root, path)
        : reportPath(root, path)
      const file = relative(root, destination).replaceAll('\\', '/')
      lastFile = file
      const source = readFileSync(destination, 'utf8')
      const plan = planFrontmatterRepair(destination, source)
      report.problems.push(
        ...plan.problems.map((message) => ({ file, message })),
      )
      if (plan.change) {
        changes.push(plan.change)
        report.repairs.push({ file, changes: plan.changes })
      }
      const examples = await exampleRepairs.plan(plan.change?.content ?? source)
      report.suggestions.push(
        ...examples.suggestions.map((suggestion) => ({ file, ...suggestion })),
      )
      if (examples.skipped)
        report.problems.push({ file, message: examples.skipped })
      if (examples.content !== source)
        proposed.push({ path: destination, source, content: examples.content })
    }
  } finally {
    const closeFailure = await exampleRepairs.close()
    if (closeFailure && lastFile !== undefined)
      report.problems.push({ file: lastFile, message: closeFailure })
  }
  if (options.write) writeChanges(root, changes)
  if (options.patch) process.stdout.write(renderRepairPatch(root, proposed))
  else if (options.json) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(
      `${report.repairs.length} file(s) ${options.write ? 'repaired' : 'with mechanical repairs'}, ${report.suggestions.length} suggestion(s), ${report.problems.length} problem(s).`,
    )
    for (const repair of report.repairs)
      console.log(`${repair.file}: ${repair.changes.join('; ')}`)
    for (const problem of report.problems)
      console.log(`${problem.file}: ${problem.message}`)
    for (const suggestion of report.suggestions)
      console.log(
        `${suggestion.file}:${suggestion.line}: ${suggestion.message}`,
      )
  }
  if (report.problems.length)
    fail(
      'Some repairs need assessment; resolve the reported problems and run repair again.',
    )
}
