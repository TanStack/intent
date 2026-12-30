import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { writeChanges } from '../../maintainer/files.js'
import { formatIntentCommand } from '../../shared/command-runner.js'
import { errorMessage } from '../../shared/guards.js'
import { repositoryWritePath } from '../../shared/write-path.js'
import { isGeneratedMappingSkill } from '../../skills/categories.js'
import { formatSkillUse } from '../../skills/use.js'
import type { FileChange } from '../../maintainer/files.js'
import type { IntentRunner } from '../../shared/command-runner.js'
import type { ScanResult, SkillEntry } from '../../shared/types.js'

export type GuidanceNamespace = 'intent-skills' | 'intent-maintainer'

const INTENT_SKILLS_START = '<!-- intent-skills:start -->'
const INTENT_SKILLS_END = '<!-- intent-skills:end -->'
// `intent validate` rejects a longer description, so the cut never changes
// the phrase of a valid skill.
const MAX_FOR_LENGTH = 1024
// Agents and renderers honor a byte-order mark and YAML front matter only at
// the start of the file, so a new block goes after them.
const LEADING_FRONT_MATTER =
  /^\uFEFF?(?:---\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$))?/

const SUPPORTED_AGENT_CONFIG_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  '.cursorrules',
  '.github/copilot-instructions.md',
]

interface IntentSkillsBlockResult {
  block: string
  mappingCount: number
}

interface WriteIntentSkillsBlockOptions extends IntentSkillsBlockResult {
  root: string
  skipWhenEmpty?: boolean
  namespace?: GuidanceNamespace
}

interface WriteIntentSkillsBlockFileResult {
  mappingCount: number
  status: 'created' | 'unchanged' | 'updated'
  targetPath: string
}

interface WriteIntentSkillsBlockSkippedResult {
  mappingCount: number
  status: 'skipped'
  targetPath: null
}

type WriteIntentSkillsBlockResult =
  | WriteIntentSkillsBlockFileResult
  | WriteIntentSkillsBlockSkippedResult

interface ManagedBlock {
  end: number
  start: number
  text: string
}

interface IntentSkillsVerificationResult {
  errors: Array<string>
  ok: boolean
}

interface IntentSkillsBlockPlan {
  result: WriteIntentSkillsBlockResult
  change?: FileChange
}

function normalizeBlock(content: string): string {
  return content.replace(/\r\n/g, '\n').trimEnd()
}

// A marker counts only when it is alone on its line, so a sentence that names
// a marker is never taken as a block boundary. A byte-order mark may precede
// a marker on the first line.
function findMarkerLine(content: string, marker: string, from: number): number {
  const markerLine = new RegExp(`^[ \\t\\uFEFF]*${marker}[ \\t]*$`, 'gm')
  markerLine.lastIndex = from
  const match = markerLine.exec(content)
  return match ? match.index + match[0].indexOf(marker) : -1
}

function readManagedBlock(
  content: string,
  namespace: GuidanceNamespace,
): {
  errors: Array<string>
  hasMarker: boolean
  managedBlock: ManagedBlock | null
} {
  const startMarker = `<!-- ${namespace}:start -->`
  const endMarker = `<!-- ${namespace}:end -->`
  const start = findMarkerLine(content, startMarker, 0)
  const errors: Array<string> = []
  if (start === -1) errors.push(`Missing ${namespace} start marker.`)

  const endMarkerStart = findMarkerLine(
    content,
    endMarker,
    start === -1 ? 0 : start,
  )
  if (endMarkerStart === -1) errors.push(`Missing ${namespace} end marker.`)

  const hasMarker = start !== -1 || endMarkerStart !== -1

  if (errors.length > 0 || start === -1 || endMarkerStart === -1) {
    return { errors, hasMarker, managedBlock: null }
  }

  const end = endMarkerStart + endMarker.length
  return {
    errors,
    hasMarker,
    managedBlock: {
      end,
      start,
      text: content.slice(start, end),
    },
  }
}

function verifyManagedBlock(
  content: string,
  expectedBlock: string,
  namespace: GuidanceNamespace,
): IntentSkillsVerificationResult {
  const { managedBlock, errors } = readManagedBlock(content, namespace)
  if (!managedBlock) return { errors, ok: false }

  if (normalizeBlock(managedBlock.text) !== normalizeBlock(expectedBlock)) {
    return {
      errors: ['Managed block does not match generated mappings.'],
      ok: false,
    }
  }

  return { errors: [], ok: true }
}

// Where a block goes when the file of its own namespace does not exist: the
// file that holds the other namespace's block, else AGENTS.md.
function newBlockTargetPath(
  root: string,
  namespace: GuidanceNamespace,
  canonicalRoot: string,
): string {
  const otherNamespace =
    namespace === 'intent-skills' ? 'intent-maintainer' : 'intent-skills'
  return (
    findExistingConfigWithManagedBlock(root, otherNamespace, canonicalRoot)
      ?.filePath ??
    repositoryWritePath(root, join(root, 'AGENTS.md'), canonicalRoot)
  )
}

export function resolveIntentSkillsBlockTargetPath(
  root: string,
  namespace: GuidanceNamespace = 'intent-skills',
): string {
  const canonicalRoot = realpathSync(root)
  return (
    findExistingConfigWithManagedBlock(root, namespace, canonicalRoot)
      ?.filePath ?? newBlockTargetPath(root, namespace, canonicalRoot)
  )
}

// The locale is fixed so that the block has the same order on every machine:
// without one, the order follows the locale of the machine that runs install.
function compareNames(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name, 'en')
}

function quoteYamlString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}"`
}

// The description is third-party text. It is written into a user file and
// printed by --dry-run, so it must hold no terminal control character and no
// HTML comment delimiter (a delimiter could hide or imitate a block marker).
// Stripping whole escape sequences can leave a bare ESC, so every remaining
// control character goes too. Format characters (bidi overrides, zero-width
// and tag characters) render as nothing, so they go as well: they could hide
// text from a person reading the file. Each removed part becomes a space, so
// the text around it cannot join into a new sequence or delimiter.
function formatWhen(packageName: string, skill: SkillEntry): string {
  const description = stripVTControlCharacters(skill.description)
    .replace(/\p{Cc}|\p{Cf}|<!--|-->/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (description === '') return `Use ${packageName} ${skill.name}`
  if (description.length <= MAX_FOR_LENGTH) return description

  // Cut on code points: half of a surrogate pair is written as U+FFFD, which
  // never equals the generated text again.
  const codePoints = Array.from(description)
  const head = codePoints.slice(0, MAX_FOR_LENGTH - 3).join('')
  return `${head}...`
}

function formatMappingLines(
  packageManager: IntentRunner,
  packageName: string,
  skill: SkillEntry,
): Array<string> {
  const skillUse = formatSkillUse(packageName, skill.name)
  const loadCommand = formatIntentCommand(packageManager, [
    'load',
    `${packageName}#${skill.name}`,
  ])
  const when = formatWhen(packageName, skill)
  return [
    `  - id: ${quoteYamlString(skillUse)}`,
    `    run: ${quoteYamlString(loadCommand)}`,
    `    for: ${quoteYamlString(when)}`,
  ]
}

// buildIntentSkillsBlock refuses a whole scan when one mapping cannot be
// written as a safe command. `install --map` drops that skill and names it,
// so one odd folder name does not block every other mapping.
export function skipUnmappableSkills(
  scanResult: ScanResult,
  packageManager: IntentRunner = scanResult.packageManager,
): ScanResult {
  const warnings = [...scanResult.warnings]
  const packages = scanResult.packages.map((pkg) => {
    const skills = pkg.skills.filter((skill) => {
      if (!isGeneratedMappingSkill(skill)) return true

      try {
        formatMappingLines(packageManager, pkg.name, skill)
        return true
      } catch (err) {
        const skillUse = JSON.stringify(`${pkg.name}#${skill.name}`)
        warnings.push(
          `No mapping written for ${skillUse}: ${errorMessage(err)}`,
        )
        return false
      }
    })
    return { ...pkg, skills }
  })
  return { ...scanResult, packages, warnings }
}

export function buildIntentSkillsBlock(
  scanResult: ScanResult,
  packageManager: IntentRunner = scanResult.packageManager,
): IntentSkillsBlockResult {
  const lines = [
    INTENT_SKILLS_START,
    '# TanStack Intent - before editing files, run the matching guidance command.',
    'tanstackIntent:',
  ]
  let mappingCount = 0

  for (const pkg of [...scanResult.packages].sort(compareNames)) {
    for (const skill of [...pkg.skills].sort(compareNames)) {
      if (!isGeneratedMappingSkill(skill)) continue

      mappingCount++
      const mappingLines = formatMappingLines(packageManager, pkg.name, skill)
      lines.push(...mappingLines)
    }
  }

  if (mappingCount === 0) {
    lines[2] = 'tanstackIntent: []'
  }

  lines.push(INTENT_SKILLS_END)
  return {
    block: `${lines.join('\n')}\n`,
    mappingCount,
  }
}

export function buildIntentSkillGuidanceBlock(
  packageManager: IntentRunner = 'unknown',
): IntentSkillsBlockResult {
  const listCommand = formatIntentCommand(packageManager, 'list')
  const loadCommand = formatIntentCommand(
    packageManager,
    'load <package>#<skill>',
  )

  return {
    block: `${[
      INTENT_SKILLS_START,
      '## Skill Loading',
      '',
      'Use the repository’s installed Intent. If it is unavailable, report the missing dependency instead of downloading a replacement.',
      'Before editing files for a substantial task:',
      '',
      `- Run \`${listCommand}\` from the workspace root to see available local skills.`,
      `- If a listed skill matches the task, run \`${loadCommand}\` before changing files.`,
      '- Use the loaded `SKILL.md` guidance while making the change.',
      '- Monorepos: when working across packages, run the skill check from the workspace root and prefer the local skill for the package being changed.',
      '- Multiple matches: prefer the most specific local skill for the package or concern you are changing; load additional skills only when the task spans multiple packages or concerns.',
      INTENT_SKILLS_END,
    ].join('\n')}\n`,
    mappingCount: 0,
  }
}

export function buildMaintainerGuidanceBlock(
  packageManager: IntentRunner = 'unknown',
): IntentSkillsBlockResult {
  const command = formatIntentCommand(
    packageManager,
    'maintainer meta generate-skill',
  )
  const reviewCommand = formatIntentCommand(
    packageManager,
    'maintainer review --json',
  )
  return {
    block: [
      '<!-- intent-maintainer:start -->',
      '## Library Skill Maintenance',
      '',
      'Use the repository’s installed Intent. If it is unavailable, report the missing dependency instead of downloading a replacement.',
      `Before substantial library source, documentation, examples, tests, or skill work, run \`${command}\` and follow the packaged maintainer procedure.`,
      'Use the current request and repository evidence. For initial skills, propose a useful batch and reuse any scope already agreed with the maintainer.',
      `Before handing off a skill batch or library change, run \`${reviewCommand}\`. Follow the maintainer procedure to update affected guidance, run task checks, and record completed review outcomes. Report an evidence-backed no-op or missing evidence explicitly.`,
      'Create and incrementally maintain domain_map.yaml, skill_spec.md, and skill_tree.yaml in the established artifact location for every skill batch. Preserve prior tasks, maintainer decisions, and remaining work.',
      'Keep maintainer decisions and changes in the repository; do not require the user to repeat the procedure in later sessions.',
      'Use intent maintainer setup to initialize missing records, maintainer add to register skills, maintainer status to identify work, and maintainer sync to update generated metadata. Finish with intent maintainer check.',
      '<!-- intent-maintainer:end -->',
      '',
    ].join('\n'),
    mappingCount: 0,
  }
}

function detectNewline(content: string): string {
  return content.includes('\r\n') ? '\r\n' : '\n'
}

function withNewlineStyle(content: string, newline: string): string {
  return newline === '\n' ? content : content.replace(/\n/g, newline)
}

function findExistingConfigWithManagedBlock(
  root: string,
  namespace: GuidanceNamespace,
  canonicalRoot: string,
): {
  content: string
  filePath: string
  managedBlock: ManagedBlock
} | null {
  for (const file of SUPPORTED_AGENT_CONFIG_FILES) {
    let filePath: string
    try {
      filePath = repositoryWritePath(root, join(root, file), canonicalRoot)
    } catch {
      // A link that leaves the repository or dangles cannot be the write
      // target, so it is not a candidate. The target that is chosen still
      // passes the same check.
      continue
    }
    if (!existsSync(filePath)) continue

    const content = readFileSync(filePath, 'utf8')
    const { managedBlock, errors, hasMarker } = readManagedBlock(
      content,
      namespace,
    )
    if (managedBlock) return { content, filePath, managedBlock }
    if (hasMarker) {
      throw new Error(
        `Invalid ${namespace} block in ${filePath}: ${errors.join(' ')}`,
      )
    }
  }

  return null
}

// Only the first supported file that holds a block is updated. The caller
// reports the others, which keep their old block.
export function findOtherManagedBlockFiles(
  root: string,
  targetPath: string,
  namespace: GuidanceNamespace,
): Array<string> {
  const target = realpathSync(targetPath)
  const otherFiles: Array<string> = []

  for (const file of SUPPORTED_AGENT_CONFIG_FILES) {
    const filePath = join(root, file)
    // A link to the target is the file that was updated, not a second copy.
    const isFile = statSync(filePath, { throwIfNoEntry: false })?.isFile()
    if (!isFile || realpathSync(filePath) === target) continue

    const content = readFileSync(filePath, 'utf8')
    if (readManagedBlock(content, namespace).managedBlock) otherFiles.push(file)
  }

  return otherFiles
}

function replaceManagedBlock(
  content: string,
  managedBlock: ManagedBlock,
  block: string,
): string {
  const newline = detectNewline(content)
  const styledBlock = withNewlineStyle(block.trimEnd(), newline)
  return `${content.slice(0, managedBlock.start)}${styledBlock}${content.slice(managedBlock.end)}`
}

function planBlockChange({
  block,
  mappingCount,
  root,
  skipWhenEmpty = true,
  namespace = 'intent-skills',
}: WriteIntentSkillsBlockOptions): IntentSkillsBlockPlan {
  if (mappingCount === 0 && skipWhenEmpty) {
    return {
      result: {
        mappingCount,
        status: 'skipped',
        targetPath: null,
      },
    }
  }

  const canonicalRoot = realpathSync(root)
  const existingTarget = findExistingConfigWithManagedBlock(
    root,
    namespace,
    canonicalRoot,
  )
  const targetPath =
    existingTarget?.filePath ??
    newBlockTargetPath(root, namespace, canonicalRoot)

  if (existingTarget) {
    const nextContent = replaceManagedBlock(
      existingTarget.content,
      existingTarget.managedBlock,
      block,
    )
    if (nextContent === existingTarget.content) {
      return {
        result: {
          mappingCount,
          status: 'unchanged',
          targetPath,
        },
      }
    }

    return {
      change: {
        path: targetPath,
        source: existingTarget.content,
        content: nextContent,
      },
      result: {
        mappingCount,
        status: 'updated',
        targetPath,
      },
    }
  }

  if (existsSync(targetPath)) {
    const currentContent = readFileSync(targetPath, 'utf8')
    const newline = detectNewline(currentContent)
    const rest = currentContent.replace(LEADING_FRONT_MATTER, '')
    const leading = currentContent.slice(0, currentContent.length - rest.length)
    // Front matter that ends the file has no line break after its last fence.
    const leadingBreak = /---[ \t]*$/.test(leading) ? newline : ''
    const separator = rest === '' ? '' : newline
    const styledBlock = withNewlineStyle(block, newline)
    const nextContent = `${leading}${leadingBreak}${styledBlock}${separator}${rest}`

    return {
      change: {
        path: targetPath,
        source: currentContent,
        content: nextContent,
      },
      result: {
        mappingCount,
        status: 'updated',
        targetPath,
      },
    }
  }

  return {
    change: { path: targetPath, source: null, content: block },
    result: {
      mappingCount,
      status: 'created',
      targetPath,
    },
  }
}

// Every writer of a managed block plans through this check, so content that
// would not read back as the generated block is never written.
export function planIntentSkillsBlock(
  options: WriteIntentSkillsBlockOptions,
): IntentSkillsBlockPlan {
  const plan = planBlockChange(options)
  if (!plan.change) return plan

  const namespace = options.namespace ?? 'intent-skills'
  const verification = verifyManagedBlock(
    plan.change.content,
    options.block,
    namespace,
  )
  if (!verification.ok) {
    throw new Error(
      `Cannot write the ${namespace} block to ${plan.change.path}: ${verification.errors.join(' ')}`,
    )
  }

  return plan
}

export function writeIntentSkillsBlock(
  options: WriteIntentSkillsBlockOptions,
): WriteIntentSkillsBlockResult {
  const plan = planIntentSkillsBlock(options)
  if (plan.change) writeChanges(options.root, [plan.change])
  return plan.result
}
