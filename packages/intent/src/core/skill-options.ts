import { formatSkillUse } from '../skills/use.js'
import { getConfigDirs, skillNameVariants } from './excludes.js'
import { readPackageJson } from './package-json.js'
import type { IntentFsCache } from '../discovery/fs-cache.js'
import type { ProjectContext } from './project-context.js'

export const SKILL_OPTIONS_FILE = 'options.json'

export interface SkillOption {
  question: string
  choices: Array<string>
  default: string
  references?: Record<string, string>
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
  if (
    !Array.isArray(value.choices) ||
    value.choices.length === 0 ||
    !value.choices.every(isText)
  ) {
    return '"choices" must be a non-empty array of non-empty strings'
  }
  if (
    typeof value.default !== 'string' ||
    !value.choices.includes(value.default)
  ) {
    return '"default" must be one of "choices"'
  }
  if (value.references === undefined) return undefined
  if (!isRecord(value.references)) return '"references" must be an object'
  for (const [choice, path] of Object.entries(value.references)) {
    if (!value.choices.includes(choice)) {
      return `"references" names "${choice}", which is not one of "choices"`
    }
    if (!isReferencePath(path)) {
      return `the reference for "${choice}" must be a references/<name>.md path inside the skill directory`
    }
  }
  return undefined
}

export function parseSkillOptions(text: string): {
  options: Array<[string, SkillOption]>
  errors: Array<string>
} {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { options: [], errors: ['Invalid JSON'] }
  }
  if (!isRecord(parsed)) {
    return { options: [], errors: ['Expected a JSON object of options'] }
  }

  const options: Array<[string, SkillOption]> = []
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

  for (const dir of getConfigDirs(cwd, context).reverse()) {
    const intent = readPackageJson(dir, fsCache)?.intent
    const options = isRecord(intent) ? intent.options : undefined
    if (!isRecord(options)) continue
    for (const key of keys) {
      if (isRecord(options[key])) Object.assign(recorded, options[key])
    }
  }

  return recorded
}

export function resolveProjectOptions(
  optionsText: string,
  use: string,
  recorded: Record<string, unknown>,
): { section: string; references: Array<string>; warnings: Array<string> } {
  const { options, errors } = parseSkillOptions(optionsText)
  if (errors.length > 0) {
    return {
      section: '',
      references: [],
      warnings: [
        `Ignored ${SKILL_OPTIONS_FILE} for "${use}": ${errors.join('; ')}`,
      ],
    }
  }
  if (options.length === 0) return { section: '', references: [], warnings: [] }

  const warnings: Array<string> = []
  const declared = new Set(options.map(([name]) => name))
  for (const name of Object.keys(recorded)) {
    if (!declared.has(name)) {
      warnings.push(
        `intent.options for "${use}": "${name}" is not an option of this skill.`,
      )
    }
  }

  const references = new Set<string>()
  const rows = options.map(([name, option]) => {
    const value = recorded[name]
    const isRecorded =
      typeof value === 'string' && option.choices.includes(value)
    const choice = isRecorded ? value : option.default
    const reference = option.references?.[choice]
    if (reference) references.add(reference)
    if (!isRecorded && value !== undefined) {
      warnings.push(
        `intent.options for "${use}": "${name}" is ${JSON.stringify(value)}, which is not one of: ${option.choices.join(', ')}. Using the default.`,
      )
    }
    return {
      isRecorded,
      line: isRecorded
        ? `- ${name}: ${choice}`
        : `- ${name}: ${choice} (default, not recorded). ${option.question} Choices: ${option.choices.join(', ')}.`,
    }
  })
  const lines = rows.map((row) => row.line)
  if (rows.some((row) => !row.isRecorded)) {
    lines.push(
      '',
      `To record a choice, check the repository or ask the user, then run \`intent configure ${use} <option>=<choice>\` with the same runner as \`intent load\`.`,
    )
  }

  return {
    section: `## Project options\n\nChoices this project made for \`${use}\`, from \`intent.options\` in \`package.json\`. Follow the guidance that matches them.\n\n${lines.join('\n')}\n`,
    references: [...references],
    warnings,
  }
}

export function parseChoiceArguments(
  args: Array<string>,
  options: Array<[string, SkillOption]>,
  use: string,
): { choices: Record<string, string>; errors: Array<string> } {
  const declared = new Map(options)
  const choices: Record<string, string> = {}
  const errors: Array<string> = []

  for (const arg of args) {
    const separator = arg.indexOf('=')
    const name = arg.slice(0, separator)
    const value = arg.slice(separator + 1)
    const option = declared.get(name)
    if (separator === -1) {
      errors.push(`Invalid choice "${arg}": expected <option>=<choice>.`)
    } else if (!option) {
      errors.push(
        `Skill "${use}" has no option "${name}". Options: ${[...declared.keys()].join(', ')}.`,
      )
    } else if (!option.choices.includes(value)) {
      errors.push(
        `Option "${name}" must be one of: ${option.choices.join(', ')}. Received "${value}".`,
      )
    } else {
      choices[name] = value
    }
  }

  return { choices, errors }
}
