import { getDeps } from '../shared/utils.js'
import { formatSkillUse } from '../skills/use.js'
import { getConfigDirs, skillNameVariants } from './excludes.js'
import { readPackageJson } from './package-json.js'
import type { IntentFsCache } from '../discovery/fs-cache.js'
import type { ProjectContext } from './project-context.js'

export const SKILL_OPTIONS_FILE = 'options.json'

interface SkillOption {
  question: string
  choices: Array<string>
  default: string
  /** Maps a choice to the package that implies it when the project depends on it. */
  detect?: Record<string, string>
  /** Maps a choice to the reference file that applies only to that choice. */
  references?: Record<string, string>
}

export type NamedSkillOption = [name: string, option: SkillOption]

export interface ParsedSkillOptions {
  options: Array<NamedSkillOption>
  errors: Array<string>
}

export interface ProjectOptionInputs {
  recorded: Record<string, unknown>
  dependencies: ReadonlySet<string>
  /** Called only when a choice falls back to its default, so the hint costs nothing otherwise. */
  describeConfigureCommand: () => string
}

export interface ProjectOptionsResolution {
  section: string
  references: Array<string>
  warnings: Array<string>
}

export interface ParsedChoiceArguments {
  choices: Record<string, string>
  errors: Array<string>
}

interface ChoiceInEffect {
  choice: string
  source: 'recorded' | 'detected' | 'default'
  line: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

export function isReferencePath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    /^references\/.+\.md$/.test(path) &&
    !path.includes('\\') &&
    !path
      .split('/')
      .some((part) => part === '' || part === '.' || part === '..')
  )
}

function optionProblem(value: unknown): string | undefined {
  if (!isRecord(value)) return 'must be an object'
  if (!isText(value.question)) return '"question" must be a non-empty string'

  const choices = value.choices
  if (
    !Array.isArray(choices) ||
    choices.length === 0 ||
    !choices.every(isText)
  ) {
    return '"choices" must be a non-empty array of non-empty strings'
  }
  if (typeof value.default !== 'string' || !choices.includes(value.default)) {
    return '"default" must be one of "choices"'
  }

  if (value.detect !== undefined) {
    if (!isRecord(value.detect)) return '"detect" must be an object'
    for (const [choice, packageName] of Object.entries(value.detect)) {
      if (!choices.includes(choice)) {
        return `"detect" names "${choice}", which is not one of "choices"`
      }
      if (!isText(packageName)) {
        return `the package for "${choice}" in "detect" must be a non-empty string`
      }
    }
  }

  if (value.references !== undefined) {
    if (!isRecord(value.references)) return '"references" must be an object'
    for (const [choice, path] of Object.entries(value.references)) {
      if (!choices.includes(choice)) {
        return `"references" names "${choice}", which is not one of "choices"`
      }
      if (!isReferencePath(path)) {
        return `the reference for "${choice}" must be a references/<name>.md path inside the skill directory`
      }
    }
  }

  return undefined
}

export function parseSkillOptions(text: string): ParsedSkillOptions {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { options: [], errors: ['Invalid JSON'] }
  }
  if (!isRecord(parsed)) {
    return { options: [], errors: ['Expected a JSON object of options'] }
  }

  const options: Array<NamedSkillOption> = []
  const errors: Array<string> = []
  for (const [name, value] of Object.entries(parsed)) {
    const problem = optionProblem(value)
    if (problem) errors.push(`Option "${name}": ${problem}`)
    else options.push([name, value as SkillOption])
  }
  return { options, errors }
}

// The canonical key first, then the short alias that `intent load` also accepts.
export function skillOptionKeys(
  packageName: string,
  skillName: string,
): Array<string> {
  return skillNameVariants(packageName, skillName).map((name) =>
    formatSkillUse(packageName, name),
  )
}

export function readRecordedOptions(
  cwd: string,
  context: ProjectContext,
  fsCache: IntentFsCache,
  keys: Array<string>,
): Record<string, unknown> {
  const recorded: Record<string, unknown> = {}
  const rootToCwd = getConfigDirs(cwd, context).reverse()

  for (const dir of rootToCwd) {
    const intent = readPackageJson(dir, fsCache)?.intent
    const options = isRecord(intent) ? intent.options : undefined
    if (!isRecord(options)) continue
    for (const key of keys) {
      if (isRecord(options[key])) Object.assign(recorded, options[key])
    }
  }

  return recorded
}

export function readProjectDependencies(
  cwd: string,
  context: ProjectContext,
  fsCache: IntentFsCache,
): Set<string> {
  const dependencies = new Set<string>()
  const includeDevDependencies = true

  for (const dir of getConfigDirs(cwd, context)) {
    const packageJson = readPackageJson(dir, fsCache)
    if (!packageJson) continue
    for (const name of getDeps(packageJson, includeDevDependencies)) {
      dependencies.add(name)
    }
  }

  return dependencies
}

function describeChoice(
  name: string,
  option: SkillOption,
  recordedValue: unknown,
  dependencies: ReadonlySet<string>,
): ChoiceInEffect {
  if (
    typeof recordedValue === 'string' &&
    option.choices.includes(recordedValue)
  ) {
    return {
      choice: recordedValue,
      source: 'recorded',
      line: `- ${name}: ${recordedValue} (recorded)`,
    }
  }

  const detected = Object.entries(option.detect ?? {}).filter(
    ([, packageName]) => dependencies.has(packageName),
  )
  const onlyDetected = detected.length === 1 ? detected[0] : undefined
  if (onlyDetected) {
    const [choice, packageName] = onlyDetected
    return {
      choice,
      source: 'detected',
      line: `- ${name}: ${choice} (detected from ${packageName})`,
    }
  }

  // Two matching packages give no single answer, so the default applies and the line says why.
  const foundPackages = detected.map(([, packageName]) => packageName)
  const label =
    foundPackages.length > 1
      ? `default; found ${foundPackages.join(' and ')}`
      : 'default'
  const choices = option.choices.join(', ')
  return {
    choice: option.default,
    source: 'default',
    line: `- ${name}: ${option.default} (${label}). ${option.question} Choices: ${choices}.`,
  }
}

export function resolveProjectOptions(
  optionsText: string,
  use: string,
  inputs: ProjectOptionInputs,
): ProjectOptionsResolution {
  const { options, errors } = parseSkillOptions(optionsText)
  if (errors.length > 0) {
    const problems = errors.join('; ')
    return {
      section: '',
      references: [],
      warnings: [`Ignored ${SKILL_OPTIONS_FILE} for "${use}": ${problems}`],
    }
  }
  if (options.length === 0) return { section: '', references: [], warnings: [] }

  const warnings: Array<string> = []
  const declared = new Set(options.map(([name]) => name))
  for (const name of Object.keys(inputs.recorded)) {
    if (!declared.has(name)) {
      warnings.push(
        `intent.options for "${use}": "${name}" is not an option of this skill.`,
      )
    }
  }

  const references = new Set<string>()
  const lines: Array<string> = []
  let usesDefault = false
  for (const [name, option] of options) {
    const recordedValue = inputs.recorded[name]
    const inEffect = describeChoice(
      name,
      option,
      recordedValue,
      inputs.dependencies,
    )
    lines.push(inEffect.line)
    if (inEffect.source === 'default') usesDefault = true

    const reference = option.references?.[inEffect.choice]
    if (reference) references.add(reference)

    const isRejectedRecord =
      recordedValue !== undefined && inEffect.source !== 'recorded'
    if (isRejectedRecord) {
      const shown = JSON.stringify(recordedValue)
      const choices = option.choices.join(', ')
      warnings.push(
        `intent.options for "${use}": "${name}" is ${shown}, which is not one of: ${choices}. It was ignored.`,
      )
    }
  }

  if (usesDefault) {
    const configureCommand = inputs.describeConfigureCommand()
    lines.push(
      '',
      `To record a choice, check the repository or ask the user, then run \`${configureCommand}\`.`,
    )
  }

  const choiceLines = lines.join('\n')
  return {
    section: `## Project options\n\nChoices in effect for \`${use}\`. Follow the guidance that matches them.\n\n${choiceLines}\n`,
    references: [...references],
    warnings,
  }
}

export function parseChoiceArguments(
  args: Array<string>,
  options: Array<NamedSkillOption>,
  use: string,
): ParsedChoiceArguments {
  const declared = new Map(options)
  const choices: Record<string, string> = {}
  const errors: Array<string> = []

  for (const arg of args) {
    const separator = arg.indexOf('=')
    if (separator === -1) {
      errors.push(`Invalid choice "${arg}": expected <option>=<choice>.`)
      continue
    }

    const name = arg.slice(0, separator)
    const value = arg.slice(separator + 1)
    const option = declared.get(name)
    if (!option) {
      const optionNames = [...declared.keys()].join(', ')
      errors.push(
        `Skill "${use}" has no option "${name}". Options: ${optionNames}.`,
      )
      continue
    }
    if (!option.choices.includes(value)) {
      const allowed = option.choices.join(', ')
      errors.push(
        `Option "${name}" must be one of: ${allowed}. Received "${value}".`,
      )
      continue
    }
    choices[name] = value
  }

  return { choices, errors }
}
