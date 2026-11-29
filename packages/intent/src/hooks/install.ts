import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, relative } from 'node:path'
import { detectPackageManager } from '../discovery/package-manager.js'
import { fail } from '../shared/cli-error.js'
import { formatIntentCommand } from '../shared/command-runner.js'
import { errorMessage, isRecord } from '../shared/guards.js'
import { toPosixPath } from '../shared/paths.js'
import { ALL_HOOK_AGENTS, HOOK_AGENT_ADAPTERS } from './adapters.js'
import {
  EDIT_TOOLS_BY_AGENT,
  GATE_DENY_REASON,
  INTENT_INVOCATION_PATTERN,
} from './policy.js'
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

  return resolvedAgents.map((agent) =>
    installAgentHook({
      agent,
      copilotHome,
      homeDir,
      root,
      scope: resolvedScope,
    }),
  )
}

export function buildHookRunnerScript(
  agent: HookAgent,
  catalogCommand: string,
  loadCommand: string,
): string {
  const editTools = [...EDIT_TOOLS_BY_AGENT[agent]].sort()

  return `import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { createHash } from 'node:crypto'

const AGENT = ${JSON.stringify(agent)}
const CATALOG_COMMAND = ${JSON.stringify(catalogCommand)}
const LOAD_COMMAND = ${JSON.stringify(loadCommand)}
const EDIT_TOOLS = new Set(${JSON.stringify(editTools)})
const GATE_DENY_REASON = ${JSON.stringify(GATE_DENY_REASON)}
const INTENT_INVOCATION_PATTERN = ${INTENT_INVOCATION_PATTERN}
const STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

// No process.exit() after this: it would end the process before a catalog
// larger than the pipe buffer has reached the agent.
try {
  await main()
} catch (error) {
  // Without output the agent goes on, so a failing hook never blocks it.
  console.error(\`[intent-\${AGENT}-gate] Intent hook error; nothing was blocked: \${error}\`)
}

async function main() {
  const event = readEventFromStdin()
  const stateFile = stateFileForEvent(event)

  if (isSessionStartEvent(event)) {
    const additionalContext = await createSessionCatalogContext(rootForEvent(event))
    if (additionalContext) {
      process.stdout.write(JSON.stringify(sessionStartOutput(additionalContext)))
    }
    // The state steps throw when the state directory cannot be used, so they
    // run after the catalog is written.
    appendObservation(stateFile, { action: 'list', raw: CATALOG_COMMAND })
    removeExpiredStateFiles(dirname(stateFile))
    return
  }

  const observation = observationFromEvent(event)

  if (observation) {
    appendObservation(stateFile, observation)
  }

  const toolName = event?.tool_name ?? event?.toolName
  if (typeof toolName !== 'string' || !EDIT_TOOLS.has(toolName)) return
  if (hasIntentCheck(stateFile)) return

  // Deny only when a check could have been recorded. With state that cannot
  // be written a denial would hold for the whole session, so this throws.
  assertStateDirWritable(dirname(stateFile))
  process.stdout.write(JSON.stringify(denyOutput()))
}

function readEventFromStdin() {
  try {
    return JSON.parse(readFileSync(0, 'utf8'))
  } catch {
    return {}
  }
}

function isSessionStartEvent(event) {
  return (event?.hook_event_name ?? event?.hookEventName) === 'SessionStart'
}

function rootForEvent(event) {
  return typeof event?.cwd === 'string' && event.cwd ? event.cwd : process.cwd()
}

async function createSessionCatalogContext(root) {
  try {
    const localCli = resolveLocalIntentCli(root)
    const result = readIntentList(root, localCli)
    const loadCommand = loadCommandForLocalCli(root, localCli)
    return formatSessionCatalog(result, loadCommand)
  } catch (error) {
    console.error(\`[intent-\${AGENT}-gate] No Intent skill catalog for this session: \${error}\`)
    return ''
  }
}

// When the project has the package installed, run its CLI with this Node
// binary instead of CATALOG_COMMAND. That skips the package-manager runner:
// about 125 ms for npm exec and 175 ms for yarn exec per session start
// (measured on macOS with Node 26), and Yarn 1 takes --json for itself, so its
// runner prints no JSON. Returns the CLI path and the node_modules directory
// it was found in, or null.
function resolveLocalIntentCli(root) {
  let dir = root
  let prev
  while (dir !== prev) {
    const nodeModulesDir = join(dir, 'node_modules')
    const packageJsonPath = join(nodeModulesDir, '@tanstack', 'intent', 'package.json')
    if (existsSync(packageJsonPath)) {
      try {
        const bin = JSON.parse(readFileSync(packageJsonPath, 'utf8')).bin
        const relativeBin = typeof bin === 'string' ? bin : bin && bin.intent
        if (typeof relativeBin === 'string') {
          const cli = join(dirname(packageJsonPath), relativeBin)
          if (existsSync(cli)) return { cli, nodeModulesDir }
        }
      } catch {
      }
      return null
    }
    prev = dir
    dir = dirname(dir)
  }
  return null
}

// The load command shown to the agent. When the catalog came from a local
// install that also has a bin shim, suggest that shim (the same installation);
// otherwise suggest the package-manager runner.
function loadCommandForLocalCli(root, localCli) {
  if (!localCli) return LOAD_COMMAND
  const bin = join(localCli.nodeModulesDir, '.bin', 'intent')
  if (!existsSync(bin)) return LOAD_COMMAND
  return relative(root, bin).split(sep).join('/') + ' load <package>#<skill>'
}

function readIntentList(root, localCli) {
  const options = {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, INTENT_AUDIENCE: 'agent' },
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 9000,
  }
  const output = localCli
    ? execFileSync(process.execPath, [localCli.cli, 'list', '--json', '--no-notices'], options)
    : execFileSync(CATALOG_COMMAND, { ...options, shell: true })
  return JSON.parse(output)
}

function formatSessionCatalog(result, loadCommand) {
  if (!Array.isArray(result.skills) || result.skills.length === 0) return ''

  return [
    'TanStack Intent skills are available in this repository.',
    '',
    'These are Intent skills, not native agent skills.',
    'Load a matching skill with: \`' + loadCommand + '\`.',
    '',
    'Before substantial work, check whether one listed skill clearly matches the user task. If one clearly matches, load that full skill guidance with the Intent CLI before proceeding.',
    '',
    'If no skill clearly matches, continue normally. Do not load a skill just to improve phrasing or gather nonessential context.',
    '',
    'Available local Intent skills:',
    formatSkillCatalog(result.skills),
    formatWarnings(result),
  ]
    .filter(Boolean)
    .join('\\n')
}

function formatSkillCatalog(skills) {
  return skills
    .map((skill) => \`- \${skill.use}: \${normalizeDescription(skill.description)}\`)
    .join('\\n')
}

function normalizeDescription(description) {
  return typeof description === 'string' ? description.replace(/\\s+/g, ' ').trim() : ''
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

function sessionStartOutput(additionalContext) {
  if (AGENT === 'copilot') {
    return { additionalContext }
  }

  return {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext,
    },
  }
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
  if (toolName !== 'Bash') return undefined
  const command = typeof toolInput === 'string' ? safeCommandFromString(toolInput) : commandFromObject(toolInput)
  const parsed = parseIntentInvocation(command)
  if (!parsed || typeof command !== 'string') return undefined
  return { action: parsed.action, skillUse: parsed.skillUse, raw: command }
}

function commandFromObject(value) {
  return value && typeof value === 'object' ? value.command : undefined
}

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

function assertStateDirWritable(stateDir) {
  ensureStateDir(stateDir)
  accessSync(stateDir, constants.W_OK)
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
        return action === 'list' || action === 'load'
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

function installAgentHook({
  agent,
  copilotHome,
  homeDir,
  root,
  scope,
}: {
  agent: HookAgent
  copilotHome?: string
  homeDir: string
  root: string
  scope: HookInstallScope
}): HookInstallResult {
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
    copilotHome: copilotHome ?? process.env.COPILOT_HOME,
    homeDir,
    root,
  })
  const packageManager = detectPackageManager(root)
  const catalogCommand = formatIntentCommand(
    packageManager,
    'list --json --no-notices',
  )
  const loadCommand = formatIntentCommand(
    packageManager,
    'load <package>#<skill>',
  )
  const scriptStatus = writeIfChanged(
    scriptPath,
    buildHookRunnerScript(agent, catalogCommand, loadCommand),
  )
  const relativeScriptPath = relative(root, scriptPath)
  const projectScript =
    scope === 'project' ? toPosixPath(relativeScriptPath) : null
  const configStatus = updateJsonConfig(configPath, (config) =>
    upsertAdapterHooks({
      config,
      configKind: adapter.configKind,
      projectScript,
      scriptPath,
    }),
  )

  return {
    agent,
    configPath,
    scope,
    status:
      scriptStatus === 'created' || configStatus === 'created'
        ? 'created'
        : scriptStatus === 'updated' || configStatus === 'updated'
          ? 'updated'
          : 'unchanged',
  }
}

function upsertAdapterHooks({
  config,
  configKind,
  projectScript,
  scriptPath,
}: {
  config: Record<string, unknown>
  configKind: (typeof HOOK_AGENT_ADAPTERS)[HookAgent]['configKind']
  projectScript: string | null
  scriptPath: string
}): Record<string, unknown> {
  switch (configKind) {
    case 'claude-settings':
      return upsertGateHooks(config, 'claude', {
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
      return upsertGateHooks(config, 'codex', {
        type: 'command',
        command: projectScript
          ? `node "$(git rev-parse --show-toplevel)/${projectScript}"`
          : `node ${quoteShell(scriptPath)}`,
        timeout: 10,
      })
    case 'copilot-hooks':
      return upsertCopilotHooks(config, scriptPath)
  }
}

function upsertGateHooks(
  config: Record<string, unknown>,
  agent: HookAgent,
  entry: Record<string, unknown>,
): Record<string, unknown> {
  const hooks = objectValue(config.hooks)
  hooks.SessionStart = upsertHookGroup(arrayValue(hooks.SessionStart), {
    matcher: 'startup|resume|clear|compact',
    hooks: [{ ...entry, statusMessage: CATALOG_STATUS_MESSAGE }],
  })
  hooks.PreToolUse = upsertHookGroup(arrayValue(hooks.PreToolUse), {
    matcher: ['Bash', ...EDIT_TOOLS_BY_AGENT[agent]].join('|'),
    hooks: [{ ...entry, statusMessage: GATE_STATUS_MESSAGE }],
  })
  return { ...config, hooks }
}

function upsertCopilotHooks(
  config: Record<string, unknown>,
  scriptPath: string,
): Record<string, unknown> {
  const hooks = objectValue(config.hooks)
  hooks.SessionStart = upsertHookGroup(arrayValue(hooks.SessionStart), {
    command: `node ${quoteShell(scriptPath)}`,
  })
  hooks.PreToolUse = upsertHookGroup(arrayValue(hooks.PreToolUse), {
    command: `node ${quoteShell(scriptPath)}`,
  })
  return { ...config, hooks }
}

function upsertHookGroup(
  groups: Array<unknown>,
  nextGroup: Record<string, unknown>,
): Array<unknown> {
  return [...groups.flatMap(withoutIntentHooks), nextGroup]
}

function withoutIntentHooks(value: unknown): Array<unknown> {
  if (!isRecord(value)) return [value]

  const hooks = arrayValue(value.hooks)
  if (hooks.length === 0) return isIntentHook(value) ? [] : [value]

  const nextHooks = hooks.filter((hook) => !isIntentHook(hook))
  if (nextHooks.length === hooks.length) return [value]
  if (nextHooks.length === 0) return []

  return [{ ...value, hooks: nextHooks }]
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
  return /(?:^|[\s"'/])(?:old-)?intent-(claude|codex|copilot)-gate\.mjs(?:$|[?#\s"'])/i.test(
    value,
  )
}

function updateJsonConfig(
  filePath: string,
  update: (config: Record<string, unknown>) => Record<string, unknown>,
): HookInstallStatus {
  const existed = existsSync(filePath)
  const current = existed ? readFileSync(filePath, 'utf8') : ''
  const parsed = current.trim() ? parseJsonObject(filePath, current) : {}
  const next = `${JSON.stringify(update(parsed), null, 2)}\n`

  if (current === next) {
    return 'unchanged'
  }

  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, next)
  return existed ? 'updated' : 'created'
}

function writeIfChanged(filePath: string, content: string): HookInstallStatus {
  const existed = existsSync(filePath)
  if (existed && readFileSync(filePath, 'utf8') === content) {
    return 'unchanged'
  }

  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
  return existed ? 'updated' : 'created'
}

function parseAgents(value: string | undefined): Array<HookAgent> {
  if (!value || value === 'all') {
    return ALL_HOOK_AGENTS
  }

  const agents = value
    .split(',')
    .map((agent) => agent.trim())
    .filter(Boolean)
  const invalid = agents.filter(
    (agent) => !ALL_HOOK_AGENTS.includes(agent as HookAgent),
  )

  if (invalid.length > 0) {
    fail(
      `Unknown hook agent: ${invalid.join(', ')}. Expected ${ALL_HOOK_AGENTS.join(', ')}, or all.`,
    )
  }

  return [...new Set(agents as Array<HookAgent>)]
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
  try {
    const parsed: unknown = JSON.parse(content)
    if (isRecord(parsed)) return parsed
  } catch (err) {
    fail(`Failed to parse ${formatPath(filePath)}: ${errorMessage(err)}`)
  }

  fail(`Failed to parse ${formatPath(filePath)}: expected a JSON object.`)
}

function objectValue(value: unknown): Record<string, unknown> {
  return isRecord(value) ? { ...value } : {}
}

function arrayValue(value: unknown): Array<unknown> {
  return Array.isArray(value) ? value : []
}

function quoteShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function formatPath(filePath: string): string {
  return relative(process.cwd(), filePath) || filePath
}
