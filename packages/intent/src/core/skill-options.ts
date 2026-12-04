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
  /** Maps an earlier option to the choices under which this option applies. */
  when?: Record<string, Array<string>>
}

export type NamedSkillOption = [name: string, option: SkillOption]

export interface ParsedSkillOptions {
  options: Array<NamedSkillOption>
  errors: Array<string>
}

export interface ProjectOptionInputs {
  recorded: Record<string, unknown>
  dependencies: ReadonlySet<string>
  /** Called only when the command is printed, so a load with every choice known pays nothing for it. */
  describeConfigureCommand: () => string
}

export interface ProjectOptionsResolution {
  section: string
  references: Array<string>
  warnings: Array<string>
}

export interface ProjectOptionsList {
  text: string
  warnings: Array<string>
}

export interface SkippedOptionNote {
  name: string
  condition: string
}

export interface ParsedChoiceArguments {
  choices: Record<string, string>
  errors: Array<string>
}

type ChoiceSource =
  | { kind: 'recorded' }
  | { kind: 'detected'; packageName: string }
  | { kind: 'default'; foundPackages: Array<string> }

interface ChoiceInEffect {
  choice: string
  source: ChoiceSource
}

interface AppliedOption extends ChoiceInEffect {
  applies: true
  name: string
  option: SkillOption
}

interface SkippedOption {
  applies: false
  name: string
  option: SkillOption
  condition: string
}

type ResolvedOption = AppliedOption | SkippedOption

interface ResolvedOptions {
  resolved: Array<ResolvedOption>
  warnings: Array<string>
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

// A condition may only name an option declared earlier, so conditions cannot form a loop.
function whenProblem(
  when: unknown,
  earlierOptions: ReadonlyMap<string, SkillOption>,
): string | undefined {
  if (!isRecord(when)) return '"when" must be an object'

  for (const [earlierName, allowed] of Object.entries(when)) {
    const earlierOption = earlierOptions.get(earlierName)
    if (!earlierOption) {
      return `"when" names "${earlierName}", which is not an option declared before this one`
    }
    if (!Array.isArray(allowed) || allowed.length === 0) {
      return `the choices for "${earlierName}" in "when" must be a non-empty array`
    }
    for (const choice of allowed) {
      if (!earlierOption.choices.includes(choice)) {
        return `"when" lists "${String(choice)}" for "${earlierName}", which is not one of its choices`
      }
    }
  }

  return undefined
}

function optionProblem(
  value: unknown,
  earlierOptions: ReadonlyMap<string, SkillOption>,
): string | undefined {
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

  if (value.when !== undefined) return whenProblem(value.when, earlierOptions)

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
  const earlierOptions = new Map<string, SkillOption>()
  const errors: Array<string> = []
  for (const [name, value] of Object.entries(parsed)) {
    const problem = optionProblem(value, earlierOptions)
    if (problem) {
      errors.push(`Option "${name}": ${problem}`)
      continue
    }
    const option = value as SkillOption
    options.push([name, option])
    earlierOptions.set(name, option)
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

function chooseOption(
  option: SkillOption,
  recordedValue: unknown,
  dependencies: ReadonlySet<string>,
): ChoiceInEffect {
  if (
    typeof recordedValue === 'string' &&
    option.choices.includes(recordedValue)
  ) {
    return { choice: recordedValue, source: { kind: 'recorded' } }
  }

  const detected = Object.entries(option.detect ?? {}).filter(
    ([, packageName]) => dependencies.has(packageName),
  )
  const onlyDetected = detected.length === 1 ? detected[0] : undefined
  if (onlyDetected) {
    const [choice, packageName] = onlyDetected
    return { choice, source: { kind: 'detected', packageName } }
  }

  // Two matching packages give no single answer, so the default applies and the label says why.
  const foundPackages = detected.map(([, packageName]) => packageName)
  return {
    choice: option.default,
    source: { kind: 'default', foundPackages },
  }
}

function sourceLabel(source: ChoiceSource): string {
  if (source.kind === 'recorded') return 'recorded'
  if (source.kind === 'detected') return `detected from ${source.packageName}`
  if (source.foundPackages.length > 1) {
    return `default; found ${source.foundPackages.join(' and ')}`
  }
  return 'default'
}

function describeCondition(when: Record<string, Array<string>>): string {
  const parts = Object.entries(when).map(
    ([earlierName, allowed]) => `${earlierName} is ${allowed.join(' or ')}`,
  )
  return `applies when ${parts.join(' and ')}`
}

function resolveOptions(
  options: Array<NamedSkillOption>,
  use: string,
  inputs: ProjectOptionInputs,
): ResolvedOptions {
  const warnings: Array<string> = []
  const declared = new Set(options.map(([name]) => name))
  for (const name of Object.keys(inputs.recorded)) {
    if (!declared.has(name)) {
      warnings.push(
        `intent.options for "${use}": "${name}" is not an option of this skill.`,
      )
    }
  }

  const resolved: Array<ResolvedOption> = []
  const choicesInEffect = new Map<string, string>()
  for (const [name, option] of options) {
    const when = option.when ?? {}
    // A skipped earlier option has no choice in effect, so anything that depends on it is skipped too.
    const applies = Object.entries(when).every(([earlierName, allowed]) => {
      const earlierChoice = choicesInEffect.get(earlierName)
      return earlierChoice !== undefined && allowed.includes(earlierChoice)
    })
    if (!applies) {
      const condition = describeCondition(when)
      resolved.push({ applies: false, name, option, condition })
      continue
    }

    const recordedValue = inputs.recorded[name]
    const inEffect = chooseOption(option, recordedValue, inputs.dependencies)
    choicesInEffect.set(name, inEffect.choice)
    resolved.push({ applies: true, name, option, ...inEffect })

    const isRejectedRecord =
      recordedValue !== undefined && inEffect.source.kind !== 'recorded'
    if (isRejectedRecord) {
      const shown = JSON.stringify(recordedValue)
      const choices = option.choices.join(', ')
      warnings.push(
        `intent.options for "${use}": "${name}" is ${shown}, which is not one of: ${choices}. It was ignored.`,
      )
    }
  }

  return { resolved, warnings }
}

function isApplied(resolved: ResolvedOption): resolved is AppliedOption {
  return resolved.applies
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

  const { resolved, warnings } = resolveOptions(options, use, inputs)
  const applied = resolved.filter(isApplied)
  if (applied.length === 0) return { section: '', references: [], warnings }

  const references = new Set<string>()
  const lines: Array<string> = []
  let usesDefault = false
  for (const { name, option, choice, source } of applied) {
    const reference = option.references?.[choice]
    if (reference) references.add(reference)

    const label = sourceLabel(source)
    if (source.kind !== 'default') {
      lines.push(`- ${name}: ${choice} (${label})`)
      continue
    }
    // The question and the choices cost tokens on every load, so they print only while the choice is open.
    usesDefault = true
    const choices = option.choices.join(', ')
    lines.push(
      `- ${name}: ${choice} (${label}). ${option.question} Choices: ${choices}.`,
    )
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

export function listProjectOptions(
  options: Array<NamedSkillOption>,
  use: string,
  inputs: ProjectOptionInputs,
): ProjectOptionsList {
  const { resolved, warnings } = resolveOptions(options, use, inputs)

  const blocks = resolved.map((entry) => {
    const state = entry.applies
      ? `${entry.choice} (${sourceLabel(entry.source)})`
      : `not applicable (${entry.condition})`
    const choices = entry.option.choices.join(', ')
    return [
      `${entry.name}: ${state}`,
      `  ${entry.option.question}`,
      `  Choices: ${choices}`,
    ].join('\n')
  })

  const configureCommand = inputs.describeConfigureCommand()
  const text = [
    `Options for ${use}`,
    ...blocks,
    `Record a choice with \`${configureCommand}\`.`,
  ].join('\n\n')
  return { text, warnings }
}

export function findSkippedOptions(
  options: Array<NamedSkillOption>,
  use: string,
  inputs: ProjectOptionInputs,
): Array<SkippedOptionNote> {
  const { resolved } = resolveOptions(options, use, inputs)

  const skipped: Array<SkippedOptionNote> = []
  for (const entry of resolved) {
    if (entry.applies) continue
    skipped.push({ name: entry.name, condition: entry.condition })
  }
  return skipped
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
