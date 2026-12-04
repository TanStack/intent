import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  applyEdits,
  format,
  modify,
  parse,
  printParseErrorCode,
} from 'jsonc-parser'
import { detectIntentRunner } from '../discovery/package-manager.js'
import { fail } from '../shared/cli-error.js'
import { formatIntentCommand } from '../shared/command-runner.js'
import { isRecord } from '../shared/guards.js'
import { toPosixPath } from '../shared/paths.js'
import { ALL_HOOK_AGENTS, HOOK_AGENT_ADAPTERS } from './adapters.js'
import {
  EDIT_TOOLS_BY_AGENT,
  GATE_DENY_REASON,
  INTENT_INVOCATION_PATTERN,
} from './policy.js'
import type { FormattingOptions, JSONPath, ParseError } from 'jsonc-parser'
import type { HookAgent, HookInstallScope } from './types.js'

type HookInstallStatus = 'created' | 'skipped' | 'unchanged' | 'updated'

export type HookInstallResult = {
  agent: HookAgent
  scope: HookInstallScope
} & (
  | { configPath: null; reason: string; status: 'skipped' }
  | { configPath: string; status: Exclude<HookInstallStatus, 'skipped'> }
)

export type InstallHooksOptions = {
  agents?: string
  copilotHome?: string
  homeDir?: string
  root: string
  scope?: string
}

type SkippedHookInstall = Extract<HookInstallResult, { status: 'skipped' }>

type FileWrite = {
  content: string
  path: string
  status: HookInstallStatus
}

type HookInstallPlan = {
  agent: HookAgent
  configWrite: FileWrite
  scope: HookInstallScope
  scriptWrite: FileWrite
}

type HookEvent = 'PostToolUse' | 'PreToolUse' | 'SessionStart'

type HookGroupUpsert = {
  event: HookEvent
  group: Record<string, unknown>
}

type IntentRemoval =
  | { kind: 'group' }
  | { hookIndexes: Array<number>; kind: 'hooks' }

type GroupRemoval = {
  groupIndex: number
  removal: IntentRemoval
}

const GATE_STATUS_MESSAGE = 'Checking Intent guidance'
const CATALOG_STATUS_MESSAGE = 'Loading Intent skill catalog'

export function runInstallHooks({
  agents,
  copilotHome,
  homeDir = homedir(),
  root,
  scope,
}: InstallHooksOptions): Array<HookInstallResult> {
  const resolvedScope = parseScope(scope)
  const resolvedAgents = parseAgents(agents)

  // Every file is read and parsed before the first one is written, so a
  // config that cannot be updated leaves no half install behind.
  const plans = resolvedAgents.map((agent) =>
    planAgentHook({
      agent,
      copilotHome,
      homeDir,
      root,
      scope: resolvedScope,
    }),
  )

  return plans.map((plan) =>
    'scriptWrite' in plan ? writeHookInstall(plan) : plan,
  )
}

/** True when the user named agents, so a skipped agent is a failure. */
export function namesAgentsExplicitly(agents: string | undefined): boolean {
  return agents !== undefined && !splitAgentNames(agents).includes('all')
}

export function buildHookRunnerScript(
  agent: HookAgent,
  catalogCommand: string,
  loadCommand: string,
): string {
  const editTools = [...EDIT_TOOLS_BY_AGENT[agent]].sort()

  return `import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'

const AGENT = ${JSON.stringify(agent)}
const CATALOG_COMMAND = ${JSON.stringify(catalogCommand)}
const LOAD_COMMAND = ${JSON.stringify(loadCommand)}
const EDIT_TOOLS = new Set(${JSON.stringify(editTools)})
const GATE_DENY_REASON = ${JSON.stringify(GATE_DENY_REASON)}
const INTENT_INVOCATION_PATTERN = ${INTENT_INVOCATION_PATTERN}
const STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
// Hook context over 10,000 characters is saved to a file and the model sees
// only its first 2,000, so the catalog stays within the limit.
const MAX_CONTEXT_CHARACTERS = 10000

// No process.exit() after this: it would end the process before a catalog
// larger than the pipe buffer has reached the agent.
try {
  main()
} catch (error) {
  // Without output the agent goes on, so a failing hook never blocks it.
  console.error(\`[intent-\${AGENT}-gate] Intent hook error; nothing was blocked: \${error}\`)
}

function main() {
  const event = readEventFromStdin()
  const stateFile = stateFileForEvent(event)

  if (isSessionStartEvent(event)) {
    const catalog = readSessionCatalog(rootForEvent(event))
    const output = catalog.failure
      ? sessionStartOutput(catalogFailureContext(catalog.failure), catalogFailureNotice(catalog.failure))
      : catalog.context
        ? sessionStartOutput(catalog.context)
        : undefined
    if (output) process.stdout.write(JSON.stringify(output))
    // The state steps throw when the state directory cannot be used, so they
    // run after the catalog is written. A failed catalog still lets edits
    // through, so a session without a working Intent CLI is never blocked.
    appendObservation(
      stateFile,
      catalog.failure
        ? { action: 'catalog-unavailable', raw: CATALOG_COMMAND }
        : { action: 'list', raw: CATALOG_COMMAND },
    )
    removeExpiredStateFiles(dirname(stateFile))
    return
  }

  // A lookup counts once it has run. PreToolUse sees only the proposed
  // command, which may never run, may fail, or may be declined.
  if (isPostToolUseEvent(event)) {
    const observation = observationFromEvent(event)
    if (observation && reportsSuccess(event)) appendObservation(stateFile, observation)
    return
  }

  const toolName = event?.tool_name ?? event?.toolName
  if (typeof toolName !== 'string' || !EDIT_TOOLS.has(toolName)) return
  if (hasIntentCheck(stateFile)) return

  // Deny only when a check could have been recorded. With state that cannot
  // be written a denial would hold for the whole session, so this throws.
  assertStateWritable(stateFile)
  process.stdout.write(JSON.stringify(denyOutput()))
}

function readEventFromStdin() {
  try {
    return JSON.parse(readFileSync(0, 'utf8'))
  } catch (error) {
    // An event that cannot be read names no tool, so the action goes on.
    console.error(\`[intent-\${AGENT}-gate] Could not read the hook event; nothing was blocked: \${error}\`)
    return {}
  }
}

function isSessionStartEvent(event) {
  return (event?.hook_event_name ?? event?.hookEventName) === 'SessionStart'
}

// The copilot agent's camelCase payloads carry no event name; only the
// post-command one carries a tool result.
function isPostToolUseEvent(event) {
  const name = event?.hook_event_name ?? event?.hookEventName
  if (name !== undefined) return name === 'PostToolUse' || name === 'postToolUse'
  return event?.toolResult !== undefined || event?.tool_result !== undefined
}

// The claude agent runs PostToolUse only after a tool succeeds, and copilot
// reports a result type. Codex gives hooks no exit code, so a command that
// ran and failed still counts there.
function reportsSuccess(event) {
  const resultType = event.tool_result?.result_type ?? event.toolResult?.resultType
  return resultType === undefined || resultType === 'success'
}

function rootForEvent(event) {
  return typeof event?.cwd === 'string' && event.cwd ? event.cwd : process.cwd()
}

function readSessionCatalog(root) {
  try {
    const result = readIntentList(root)
    return { context: formatSessionCatalog(result, LOAD_COMMAND) }
  } catch (error) {
    console.error(\`[intent-\${AGENT}-gate] No Intent skill catalog for this session: \${error}\`)
    return { failure: normalizeText(String(error?.message ?? error)).slice(0, 500) }
  }
}

function catalogFailureContext(reason) {
  return 'TanStack Intent could not build its skill catalog for this session, so no Intent skills were checked. Edits are not blocked. Reason: ' + reason
}

function catalogFailureNotice(reason) {
  return 'Intent skill catalog unavailable; the agent was shown no Intent skills. ' + reason
}

// The catalog command comes from the installer's runner table. Under that
// runner a project's installed @tanstack/intent is the CLI that runs, the same
// one the guidance tells agents to run. That is accepted: a project's
// node_modules got there through an install that could already run its scripts.
function readIntentList(root) {
  const output = execFileSync(CATALOG_COMMAND, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, INTENT_AUDIENCE: 'agent' },
    maxBuffer: 1024 * 1024,
    shell: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 9000,
  })
  return JSON.parse(output)
}

function formatSessionCatalog(result, loadCommand) {
  if (!Array.isArray(result.skills) || result.skills.length === 0) return ''

  const header = [
    'TanStack Intent skills are available in this repository.',
    'These are Intent skills, not native agent skills.',
    'Load a matching skill with: \`' + loadCommand + '\`.',
    'Before substantial work, check whether one listed skill clearly matches the user task. If one clearly matches, load that full skill guidance with the Intent CLI before proceeding.',
    'If no skill clearly matches, continue normally. Do not load a skill just to improve phrasing or gather nonessential context.',
    'Available local Intent skills:',
  ]
  const skillLines = formatSkillCatalog(result.skills)
  const catalog = [...header, ...skillLines, formatWarnings(result)]
    .filter(Boolean)
    .join('\\n')
  if (catalog.length <= MAX_CONTEXT_CHARACTERS) return catalog

  // Keep the skills that fit, and name the command that lists the rest.
  const shown = []
  let length = header.join('\\n').length
  for (const line of skillLines) {
    const next = length + 1 + line.length
    const remaining = skillLines.length - shown.length - 1
    if (next + 1 + omittedLine(remaining).length > MAX_CONTEXT_CHARACTERS) break
    shown.push(line)
    length = next
  }
  const omitted = omittedLine(skillLines.length - shown.length)
  return [...header, ...shown, omitted].join('\\n')
}

function omittedLine(count) {
  return count + ' more skill(s) and any warnings do not fit here. Run \`' + CATALOG_COMMAND + '\` to see all of them.'
}

function formatSkillCatalog(skills) {
  return skills.map(
    (skill) => \`- \${normalizeText(skill.use)}: \${normalizeText(skill.description)}\`,
  )
}

// Package text reaches the model unseen by the user, so control and format
// characters (bidi overrides, zero-width and tag characters) cannot hide in it.
function normalizeText(text) {
  return typeof text === 'string'
    ? text.replace(/[\\p{Cc}\\p{Cf}]/gu, ' ').replace(/\\s+/g, ' ').trim()
    : ''
}

function formatWarnings(result) {
  const warnings = [
    ...(Array.isArray(result.warnings) ? result.warnings : []),
    ...(Array.isArray(result.conflicts)
      ? result.conflicts.map(
          (conflict) =>
            \`Version conflict for \${conflict.packageName}; using \${conflict.chosen.version}\`,
        )
      : []),
  ]

  if (warnings.length === 0) return ''
  return \`\\nWarnings:\\n\${warnings.map((warning) => \`- \${warning}\`).join('\\n')}\`
}

function sessionStartOutput(additionalContext, userNotice) {
  if (AGENT === 'copilot') {
    return { additionalContext }
  }

  const output = {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext,
    },
  }
  // Only the claude agent documents systemMessage as a notice to the user.
  return AGENT === 'claude' && userNotice ? { systemMessage: userNotice, ...output } : output
}

function stateFileForEvent(event) {
  const sessionId = event?.session_id ?? event?.sessionId
  // A session keeps its record when it changes directory. The directory only
  // separates the sessions of an agent that sends no session id.
  const sessionScope = typeof sessionId === 'string' && sessionId ? sessionId : rootForEvent(event)
  const key = createHash('sha256').update(AGENT + '\\0' + sessionScope).digest('hex')
  // tmpdir() is /tmp for every user on Linux, and a directory that another
  // user created there cannot be written.
  const userId = process.getuid?.() ?? 'user'
  return join(tmpdir(), 'tanstack-intent-hooks-' + userId, key + '.jsonl')
}

function parseIntentInvocation(command) {
  if (typeof command !== 'string') return undefined
  const match = command.match(INTENT_INVOCATION_PATTERN)
  if (!match) return undefined
  const action = match[2].toLowerCase()
  const skillUse = action === 'load' ? match[3] : undefined
  if (action === 'load' && !skillUse) return undefined
  return action === 'load' ? { action, skillUse } : { action }
}

function observationFromEvent(event) {
  if (!event || typeof event !== 'object') return undefined
  const toolName = event.tool_name ?? event.toolName
  const toolInput = event.tool_input ?? event.toolArgs
  // The copilot agent names its shell tool bash in camelCase payloads.
  if (typeof toolName !== 'string' || toolName.toLowerCase() !== 'bash') return undefined
  const command = typeof toolInput === 'string' ? safeCommandFromString(toolInput) : commandFromObject(toolInput)
  const parsed = parseIntentInvocation(command)
  if (!parsed) return undefined
  return { action: parsed.action, skillUse: parsed.skillUse, raw: command }
}

function commandFromObject(value) {
  return value && typeof value === 'object' ? value.command : undefined
}

// Copilot sends toolArgs as a JSON string; any other string is the command.
function safeCommandFromString(value) {
  try {
    const command = commandFromObject(JSON.parse(value))
    return typeof command === 'string' ? command : value
  } catch {
    return value
  }
}

function appendObservation(stateFile, observation) {
  ensureStateDir(dirname(stateFile))
  const record = { ts: new Date().toISOString(), ...observation }
  appendFileSync(stateFile, JSON.stringify(record) + '\\n')
}

function ensureStateDir(stateDir) {
  // The records hold the commands the agent ran: only this user may read them.
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
}

function assertStateWritable(stateFile) {
  ensureStateDir(dirname(stateFile))
  // A writable directory does not make a read-only state file writable.
  appendFileSync(stateFile, '')
}

function removeExpiredStateFiles(stateDir) {
  const expiredBeforeMs = Date.now() - STATE_MAX_AGE_MS
  for (const name of readdirSync(stateDir)) {
    if (!name.endsWith('.jsonl')) continue
    const stateFile = join(stateDir, name)
    // Another session start can delete the same file between the two calls.
    const modifiedMs = statSync(stateFile, { throwIfNoEntry: false })?.mtimeMs
    if (modifiedMs === undefined || modifiedMs >= expiredBeforeMs) continue
    rmSync(stateFile, { force: true })
  }
}

function hasIntentCheck(stateFile) {
  if (!existsSync(stateFile)) return false
  return readFileSync(stateFile, 'utf8')
    .split('\\n')
    .filter(Boolean)
    .some((line) => {
      try {
        const action = JSON.parse(line).action
        return action === 'list' || action === 'load' || action === 'catalog-unavailable'
      } catch {
        return false
      }
    })
}

function denyOutput() {
  if (AGENT === 'copilot') {
    return { permissionDecision: 'deny', permissionDecisionReason: GATE_DENY_REASON }
  }

  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: GATE_DENY_REASON,
    },
  }
}
`
}

export function formatHookInstallResult(result: HookInstallResult): string {
  if (result.status === 'skipped') {
    return `Skipped Intent hooks for ${result.agent}: ${result.reason}`
  }

  const target = formatPath(result.configPath)
  switch (result.status) {
    case 'created':
      return `Installed Intent hooks for ${result.agent} (${result.scope}) in ${target}.`
    case 'updated':
      return `Updated Intent hooks for ${result.agent} (${result.scope}) in ${target}.`
    case 'unchanged':
      return `No changes to Intent hooks for ${result.agent} (${result.scope}); already current.`
  }
}

type PlanAgentHookInput = {
  agent: HookAgent
  copilotHome?: string
  homeDir: string
  root: string
  scope: HookInstallScope
}

function planAgentHook({
  agent,
  copilotHome,
  homeDir,
  root,
  scope,
}: PlanAgentHookInput): HookInstallPlan | SkippedHookInstall {
  const adapter = HOOK_AGENT_ADAPTERS[agent]

  if (!adapter.supportedScopes.has(scope)) {
    return {
      agent,
      configPath: null,
      reason: 'project scope is not supported; use --scope user',
      scope,
      status: 'skipped',
    }
  }

  const { configPath, scriptPath } = adapter.paths(scope, {
    copilotHome: copilotHome || process.env.COPILOT_HOME,
    homeDir,
    root,
  })
  // One user-scope script serves every project, so no project's package
  // manager applies to it.
  const packageManager = scope === 'user' ? 'unknown' : detectIntentRunner(root)
  const catalogCommand = formatIntentCommand(
    packageManager,
    'list --json --no-notices',
  )
  const loadCommand = formatIntentCommand(
    packageManager,
    'load <package>#<skill>',
  )
  const scriptWrite = planFileWrite(
    scriptPath,
    buildHookRunnerScript(agent, catalogCommand, loadCommand),
  )
  const projectScript =
    scope === 'project' ? toPosixPath(relative(root, scriptPath)) : null
  // Without a repository the command cannot ask git for the top level, so
  // Codex gets the absolute path.
  const repositoryRoot =
    scope === 'project' ? findRepositoryRoot(root) : undefined
  const repositoryScript = repositoryRoot
    ? toPosixPath(relative(repositoryRoot, scriptPath))
    : null
  const upserts = hookGroupUpserts({
    configKind: adapter.configKind,
    projectScript,
    repositoryScript,
    scriptPath,
  })
  const configWrite = planConfigWrite(configPath, upserts)

  return { agent, configWrite, scope, scriptWrite }
}

function writeHookInstall({
  agent,
  configWrite,
  scope,
  scriptWrite,
}: HookInstallPlan): HookInstallResult {
  for (const write of [scriptWrite, configWrite]) {
    if (write.status !== 'unchanged') writeFileAtomic(write.path, write.content)
  }

  const statuses = [scriptWrite.status, configWrite.status]
  return {
    agent,
    configPath: configWrite.path,
    scope,
    status: statuses.includes('created')
      ? 'created'
      : statuses.includes('updated')
        ? 'updated'
        : 'unchanged',
  }
}

// Codex runs the command in the session directory, which can be any
// directory of the repository, so the command starts at the repository top
// level; the script stays beside the config that names it.
function findRepositoryRoot(start: string): string | undefined {
  let dir = start
  while (!existsSync(join(dir, '.git'))) {
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
  return dir
}

type HookGroupUpsertInput = {
  configKind: (typeof HOOK_AGENT_ADAPTERS)[HookAgent]['configKind']
  projectScript: string | null
  repositoryScript: string | null
  scriptPath: string
}

function hookGroupUpserts({
  configKind,
  projectScript,
  repositoryScript,
  scriptPath,
}: HookGroupUpsertInput): Array<HookGroupUpsert> {
  switch (configKind) {
    case 'claude-settings':
      return gateGroupUpserts('claude', {
        type: 'command',
        command: 'node',
        args: [
          projectScript
            ? `\${CLAUDE_PROJECT_DIR}/${projectScript}`
            : scriptPath,
        ],
        timeout: 10,
      })
    case 'codex-hooks':
      return gateGroupUpserts('codex', {
        type: 'command',
        command: repositoryScript
          ? `node "$(git rev-parse --show-toplevel)"/${quoteShell(repositoryScript)}`
          : `node ${quoteShell(scriptPath)}`,
        timeout: 10,
      })
    case 'copilot-hooks': {
      const command = `node ${quoteShell(scriptPath)}`
      return [
        { event: 'SessionStart', group: { command } },
        { event: 'PreToolUse', group: { command } },
        { event: 'PostToolUse', group: { command } },
      ]
    }
  }
}

function gateGroupUpserts(
  agent: HookAgent,
  entry: Record<string, unknown>,
): Array<HookGroupUpsert> {
  return [
    {
      event: 'SessionStart',
      group: {
        matcher: 'startup|resume|clear|compact',
        hooks: [{ ...entry, statusMessage: CATALOG_STATUS_MESSAGE }],
      },
    },
    {
      event: 'PreToolUse',
      group: {
        matcher: [...EDIT_TOOLS_BY_AGENT[agent]].join('|'),
        hooks: [{ ...entry, statusMessage: GATE_STATUS_MESSAGE }],
      },
    },
    {
      event: 'PostToolUse',
      group: { matcher: 'Bash', hooks: [entry] },
    },
  ]
}

function intentRemoval(group: unknown): IntentRemoval | undefined {
  if (!isRecord(group)) return undefined

  const hooks = Array.isArray(group.hooks) ? group.hooks : []
  if (hooks.length === 0)
    return isIntentHook(group) ? { kind: 'group' } : undefined

  const hookIndexes = hooks.flatMap((hook, index) =>
    isIntentHook(hook) ? [index] : [],
  )
  if (hookIndexes.length === 0) return undefined
  if (hookIndexes.length === hooks.length) return { kind: 'group' }
  return { hookIndexes, kind: 'hooks' }
}

function isIntentHook(value: unknown): boolean {
  if (!isRecord(value)) return false
  const command = typeof value.command === 'string' ? value.command : ''
  const args = Array.isArray(value.args)
    ? value.args.filter((arg): arg is string => typeof arg === 'string')
    : []

  return [command, ...args].some(isIntentGateScriptReference)
}

function isIntentGateScriptReference(value: string): boolean {
  return /(?:^|[\s"'/\\])intent-(claude|codex|copilot)-gate\.mjs(?:$|[?#\s"'])/i.test(
    value,
  )
}

function planConfigWrite(
  filePath: string,
  upserts: Array<HookGroupUpsert>,
): FileWrite {
  const existed = existsSync(filePath)
  const current = existed ? readFileSync(filePath, 'utf8') : ''
  const isBlank = !current.trim()
  let next = isBlank ? '{}\n' : current

  for (const { event, group } of upserts) {
    next = upsertGroupInText(filePath, next, event, group)
  }

  if (isBlank) {
    const formatting = { eol: '\n', insertSpaces: true, tabSize: 2 }
    next = applyEdits(next, format(next, undefined, formatting))
    next = next.endsWith('\n') ? next : `${next}\n`
  }

  const status =
    next === current ? 'unchanged' : existed ? 'updated' : 'created'
  return { content: next, path: filePath, status }
}

// Edits the text, never the parsed value, so every byte the edit does not
// need stays as the user wrote it.
function upsertGroupInText(
  filePath: string,
  text: string,
  event: HookEvent,
  nextGroup: Record<string, unknown>,
): string {
  const config = parseJsonObject(filePath, text)
  const groups = readEventGroups(filePath, config, event)
  const formatting = formattingOptions(text)

  if (!groups) return editJson(text, ['hooks', event], [nextGroup], formatting)

  const removals = groups.flatMap((group, groupIndex): Array<GroupRemoval> => {
    const removal = intentRemoval(group)
    return removal ? [{ groupIndex, removal }] : []
  })
  const [only] = removals
  const lastIndex = groups.length - 1
  if (
    removals.length === 1 &&
    only?.removal.kind === 'group' &&
    only.groupIndex === lastIndex &&
    isDeepStrictEqual(groups[lastIndex], nextGroup)
  ) {
    return text
  }

  let next = text
  let remaining = groups.length
  for (const { groupIndex, removal } of [...removals].reverse()) {
    if (removal.kind === 'group') {
      next = editJson(next, ['hooks', event, groupIndex], undefined, formatting)
      remaining -= 1
      continue
    }
    for (const hookIndex of [...removal.hookIndexes].reverse()) {
      const path = ['hooks', event, groupIndex, 'hooks', hookIndex]
      next = editJson(next, path, undefined, formatting)
    }
  }
  return editJson(
    next,
    ['hooks', event, remaining],
    nextGroup,
    formatting,
    true,
  )
}

function readEventGroups(
  filePath: string,
  config: Record<string, unknown>,
  event: HookEvent,
): Array<unknown> | undefined {
  if (config.hooks === undefined) return undefined
  if (!isRecord(config.hooks)) {
    fail(
      `Cannot update ${formatPath(filePath)}: "hooks" must be an object. Fix it, then run the command again.`,
    )
  }

  const groups = config.hooks[event]
  if (groups === undefined) return undefined
  if (!Array.isArray(groups)) {
    fail(
      `Cannot update ${formatPath(filePath)}: "hooks.${event}" must be an array. Fix it, then run the command again.`,
    )
  }
  return groups
}

// jsonc-parser reformats the whole line that holds an edit when it is given
// formatting options, which rewrites untouched siblings on that line. Only
// the written text is formatted here.
function editJson(
  text: string,
  path: JSONPath,
  value: unknown,
  formatting: FormattingOptions,
  isArrayInsertion = false,
): string {
  const edits = modify(text, path, value, { isArrayInsertion })
  const edited = applyEdits(text, edits)
  const [edit] = edits
  if (value === undefined || edits.length !== 1 || !edit) return edited

  const writtenRange = { offset: edit.offset, length: edit.content.length }
  const formatEdits = format(edited, writtenRange, formatting)
  return applyEdits(edited, formatEdits)
}

function formattingOptions(content: string): FormattingOptions {
  const indentation = content.match(/(?:^|\r?\n)([ \t]+)"/)?.[1] ?? '  '
  return {
    eol: content.includes('\r\n') ? '\r\n' : '\n',
    insertSpaces: !indentation.includes('\t'),
    tabSize: indentation.includes('\t') ? 1 : indentation.length,
  }
}

function planFileWrite(filePath: string, content: string): FileWrite {
  const existed = existsSync(filePath)
  if (existed && readFileSync(filePath, 'utf8') === content) {
    return { content, path: filePath, status: 'unchanged' }
  }
  return { content, path: filePath, status: existed ? 'updated' : 'created' }
}

// The file is replaced in one step, so an interrupted write never leaves half
// a settings file. A symbolic link is written through, and the mode stays.
function writeFileAtomic(filePath: string, content: string): void {
  const existed = existsSync(filePath)
  const targetPath = existed ? realpathSync(filePath) : filePath
  const targetDir = dirname(targetPath)
  mkdirSync(targetDir, { recursive: true })
  const temporaryName = `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`
  const temporaryPath = join(targetDir, temporaryName)

  try {
    const mode = existed ? statSync(targetPath).mode & 0o777 : undefined
    // The copy is created with the target's mode, so a private file is never
    // readable by others before the rename. The chmod undoes the umask.
    writeFileSync(temporaryPath, content, { flag: 'wx', mode })
    if (mode !== undefined) chmodSync(temporaryPath, mode)
    renameSync(temporaryPath, targetPath)
  } finally {
    rmSync(temporaryPath, { force: true })
  }
}

function splitAgentNames(value: string): Array<string> {
  return value
    .split(',')
    .map((agent) => agent.trim())
    .filter(Boolean)
}

function parseAgents(value: string | undefined): Array<HookAgent> {
  if (value === undefined) {
    return ALL_HOOK_AGENTS
  }

  const names = splitAgentNames(value)
  if (names.length === 0) {
    fail(
      `No hook agents in --agents "${value}". Expected ${ALL_HOOK_AGENTS.join(', ')}, or all.`,
    )
  }

  const invalid = names.filter(
    (name) => name !== 'all' && !ALL_HOOK_AGENTS.includes(name as HookAgent),
  )
  if (invalid.length > 0) {
    fail(
      `Unknown hook agent: ${invalid.join(', ')}. Expected ${ALL_HOOK_AGENTS.join(', ')}, or all.`,
    )
  }

  if (names.includes('all')) return ALL_HOOK_AGENTS
  return [...new Set(names as Array<HookAgent>)]
}

function parseScope(value: string | undefined): HookInstallScope {
  if (!value) return 'project'
  if (value === 'project' || value === 'user') return value
  fail(`Unknown hook scope: ${value}. Expected project or user.`)
}

function parseJsonObject(
  filePath: string,
  content: string,
): Record<string, unknown> {
  const errors: Array<ParseError> = []
  const parsed: unknown = parse(content, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  })

  const [firstError] = errors
  if (firstError) {
    fail(
      `Failed to parse ${formatPath(filePath)}: invalid JSON (${printParseErrorCode(firstError.error)} at offset ${firstError.offset}).`,
    )
  }
  if (!isRecord(parsed)) {
    fail(`Failed to parse ${formatPath(filePath)}: expected a JSON object.`)
  }
  return parsed
}

function quoteShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function formatPath(filePath: string): string {
  return relative(process.cwd(), filePath) || filePath
}
