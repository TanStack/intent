import { relative } from 'node:path'
import { fail } from '../shared/cli-error.js'
import { IntentCoreError, readIntentSkillOptions } from '../core/index.js'
import { resolveProjectContext } from '../core/project-context.js'
import {
  SKILL_OPTIONS_FILE,
  parseChoiceArguments,
  parseSkillOptions,
  resolveProjectOptions,
} from '../core/skill-options.js'
import {
  preparePackageOptionsUpdate,
  writePreparedPackageSkillsUpdate,
} from './install/package-json.js'
import type { IntentSkillOptions } from '../core/index.js'

function readSkillOptions(use: string): IntentSkillOptions {
  try {
    return readIntentSkillOptions(use)
  } catch (err) {
    if (err instanceof IntentCoreError) fail(err.message)
    throw err
  }
}

export function runConfigureCommand(
  use: string | undefined,
  args: Array<string>,
): void {
  if (!use) {
    fail(
      'Missing skill use. Expected: intent configure <package>#<skill> [<option>=<choice>...]',
    )
  }

  const skill = readSkillOptions(use)
  const { options, errors } = parseSkillOptions(skill.optionsText)
  if (errors.length > 0) {
    fail(
      `Invalid ${SKILL_OPTIONS_FILE} for "${skill.use}": ${errors.join('; ')}`,
    )
  }
  if (options.length === 0) fail(`Skill "${skill.use}" declares no options.`)

  if (args.length === 0) {
    const current = resolveProjectOptions(
      skill.optionsText,
      skill.use,
      skill.inputs,
    )
    console.log(current.section.trimEnd())
    for (const warning of current.warnings) console.error(`Warning: ${warning}`)
    return
  }

  const parsed = parseChoiceArguments(args, options, skill.use)
  if (parsed.errors.length > 0) fail(parsed.errors.join('\n'))

  const packageJsonPath = resolveProjectContext({
    cwd: process.cwd(),
  }).targetPackageJsonPath
  if (!packageJsonPath)
    fail('Cannot record choices: no package.json was found.')

  let result: ReturnType<typeof writePreparedPackageSkillsUpdate>
  try {
    const update = preparePackageOptionsUpdate(
      packageJsonPath,
      skill.keys,
      parsed.choices,
    )
    result = writePreparedPackageSkillsUpdate(update)
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err))
  }

  const summary = Object.entries(parsed.choices)
    .map(([name, value]) => `${name}=${value}`)
    .join(', ')
  console.log(
    `${result === 'updated' ? 'Recorded' : 'Already recorded'} ${summary} for ${skill.use} in ${relative(process.cwd(), packageJsonPath)}.`,
  )
}
