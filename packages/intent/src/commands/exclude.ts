import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fail } from '../shared/cli-error.js'
import { errorMessage } from '../shared/guards.js'
import {
  compileExcludePatterns,
  getEffectiveExcludePatterns,
} from '../core/excludes.js'
import { resolveProjectContext } from '../core/project-context.js'
import {
  preparePackageExcludeUpdate,
  readPackageExcludes,
  writePreparedPackageSkillsUpdate,
} from './install/package-json.js'

export interface ExcludeCommandOptions {
  json?: boolean
}

type ExcludeAction = 'add' | 'list' | 'remove'

function normalizeAction(action: string | undefined): ExcludeAction {
  if (!action) return 'list'
  if (action === 'list' || action === 'add' || action === 'remove')
    return action
  fail(`Unknown exclude action: ${action}. Expected list, add, or remove.`)
}

function readConfiguredExcludes(packageJsonPath: string): Array<string> {
  const excludes = readPackageExcludes(packageJsonPath)
  return excludes.map((entry) => entry.trim()).filter(Boolean)
}

// intent.exclude is combined from the workspace root down to this directory.
// Reading from the parent directory gives the patterns that apply here but
// are set in a parent package.json, which this command does not edit.
function readInheritedExcludes(cwd: string): Array<string> {
  const context = resolveProjectContext({ cwd })
  const parentContext = { ...context, cwd: dirname(cwd) }
  return getEffectiveExcludePatterns({}, parentContext)
}

function writeConfiguredExcludes(
  packageJsonPath: string,
  excludes: Array<string>,
): void {
  const update = preparePackageExcludeUpdate(packageJsonPath, excludes)
  writePreparedPackageSkillsUpdate(update)
}

function normalizePattern(
  pattern: string | undefined,
  action: ExcludeAction,
): string {
  const trimmed = pattern?.trim()
  if (!trimmed) {
    fail(
      `Missing exclude pattern. Expected: intent exclude ${action} <pattern>`,
    )
  }
  return trimmed
}

function validatePattern(pattern: string): void {
  try {
    compileExcludePatterns([pattern])
  } catch (err) {
    fail(`Invalid exclude pattern "${pattern}": ${errorMessage(err)}`)
  }
}

function printExcludesAsJson(excludes: Array<string>): void {
  console.log(JSON.stringify(excludes, null, 2))
}

function printExcludeList(
  excludes: Array<string>,
  inheritedExcludes: Array<string>,
): void {
  const scope = inheritedExcludes.length > 0 ? ' in this package.json' : ''
  if (excludes.length === 0) {
    console.log(`No excludes configured${scope}.`)
  } else {
    console.log(`Configured excludes${scope}:`)
    for (const pattern of excludes) {
      console.log(`- ${pattern}`)
    }
  }

  if (inheritedExcludes.length === 0) return

  console.log('Inherited from a parent package.json (also applied here):')
  for (const pattern of inheritedExcludes) {
    console.log(`- ${pattern}`)
  }
}

export function runExcludeCommand(
  actionArg: string | undefined,
  patternArg: string | undefined,
  options: ExcludeCommandOptions,
): void {
  const action = normalizeAction(actionArg)
  const cwd = process.cwd()
  const packageJsonPath = join(cwd, 'package.json')
  if (!existsSync(packageJsonPath)) {
    fail(`No package.json found in ${cwd}`)
  }
  const currentExcludes = readConfiguredExcludes(packageJsonPath)

  if (action === 'list') {
    if (patternArg) {
      fail('Unexpected pattern for list. Use: intent exclude list [--json]')
    }
    if (options.json) {
      printExcludesAsJson(currentExcludes)
      return
    }
    const inheritedExcludes = readInheritedExcludes(cwd)
    printExcludeList(currentExcludes, inheritedExcludes)
    return
  }

  const pattern = normalizePattern(patternArg, action)
  validatePattern(pattern)
  const report = (excludes: Array<string>, message: string): void => {
    if (options.json) printExcludesAsJson(excludes)
    else console.log(message)
  }

  if (action === 'add') {
    if (currentExcludes.includes(pattern)) {
      report(
        currentExcludes,
        `Exclude pattern "${pattern}" is already configured.`,
      )
      return
    }

    const updated = [...currentExcludes, pattern]
    writeConfiguredExcludes(packageJsonPath, updated)
    report(
      updated,
      `Added exclude pattern "${pattern}" to package.json intent.exclude.`,
    )
    return
  }

  const updated = currentExcludes.filter((value) => value !== pattern)
  if (updated.length === currentExcludes.length) {
    report(currentExcludes, `Exclude pattern "${pattern}" is not configured.`)
    return
  }

  writeConfiguredExcludes(packageJsonPath, updated)
  report(
    updated,
    `Removed exclude pattern "${pattern}" from package.json intent.exclude.`,
  )
}
