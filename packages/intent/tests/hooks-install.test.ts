import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { HOOK_AGENT_ADAPTERS } from '../src/hooks/adapters.js'
import {
  buildHookRunnerScript,
  formatHookInstallResult,
  runInstallHooks,
} from '../src/hooks/install.js'
import { parseIntentInvocation } from '../src/hooks/policy.js'

const CATALOG_COMMAND = 'pnpm exec intent list --json --no-notices'
const LOAD_COMMAND = 'pnpm exec intent load <package>#<skill>'
const ROUTER_LIST_RESULT = {
  conflicts: [],
  packages: [{ name: '@tanstack/router' }],
  skills: [
    {
      description: 'Router routing guidance',
      use: '@tanstack/router#routing',
    },
  ],
  warnings: [],
}
const tempDirs: Array<string> = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempRoot(name: string): string {
  const root = mkdtempSync(join(tmpdir(), name))
  tempDirs.push(root)
  return root
}

function readJson(filePath: string): Record<string, any> {
  return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, any>
}

describe('hook installer', () => {
  const commands = [
    ['intent list', true],
    ['npm exec --no -- intent list', true],
    ['yarn exec intent load @tanstack/router#routing', true],
    ['bunx --no-install --package @tanstack/intent intent list', true],
    ['pnpm exec intent load @tanstack/router#routing', true],
    ['pnpm dlx @tanstack/intent@latest list --json', true],
    ['npx @tanstack/intent@latest load @tanstack/router#routing', true],
    ['yarn dlx @tanstack/intent list', true],
    ['bunx @tanstack/intent list', true],
    ['npm test || intent load @tanstack/router#routing', true],
    ['echo intent load @tanstack/router#routing', false],
    ['# intent list', false],
    ['intent load', false],
  ] as const

  it.each(['claude', 'codex', 'copilot'] as const)(
    'preserves invocation parsing in the standalone %s runner',
    (agent) => {
      const root = tempRoot(`intent-hooks-parser-${agent}-`)
      const scriptPath = join(root, `intent-${agent}-gate.mjs`)
      writeFileSync(
        scriptPath,
        buildHookRunnerScript(agent, CATALOG_COMMAND, LOAD_COMMAND),
      )
      const denial =
        agent === 'copilot'
          ? { permissionDecision: 'deny' }
          : { hookSpecificOutput: { permissionDecision: 'deny' } }
      for (const [index, [command, checked]] of commands.entries()) {
        const event = {
          cwd: root,
          hook_event_name: 'PreToolUse',
          session_id: `parser-${index}`,
        }
        const edit = {
          ...event,
          tool_name: agent === 'codex' ? 'apply_patch' : 'Edit',
        }
        const before = runHookScript(scriptPath, edit)
        expect(before.status).toBe(0)
        expect(JSON.parse(before.stdout)).toMatchObject(denial)
        const observation = runHookScript(scriptPath, {
          ...event,
          toolName: 'Bash',
          toolArgs: JSON.stringify({ command }),
        })
        expect(observation.status).toBe(0)
        expect(observation.stdout).toBe('')
        const after = runHookScript(scriptPath, edit)
        expect(after.status).toBe(0)
        if (checked) expect(after.stdout).toBe('')
        else expect(JSON.parse(after.stdout)).toMatchObject(denial)
      }
    },
    // Each case launches 39 real Node processes, including three for each runner.
    30_000,
  )

  it.each(['claude', 'codex', 'copilot'] as const)(
    'parses commands in the %s runner exactly like the source parser',
    (agent) => {
      const parseInScript = parserFromScript(
        buildHookRunnerScript(agent, CATALOG_COMMAND, LOAD_COMMAND),
      )
      const inputs = [
        ...commands.map(([command]) => command),
        'INTENT LOAD @tanstack/router#routing',
        'cd packages/app && ../../node_modules/.bin/intent load @tanstack/x#y',
        'node_modules\\.bin\\intent load @tanstack/x#y',
        'my-intent load @tanstack/x#y',
        'cd packages/a\npnpm exec intent list',
        'INTENT_AUDIENCE=agent pnpm exec intent list',
        'pnpm exec intent listen',
        '(cd packages/a && pnpm exec intent list)',
        'intent load --help',
        'intent load --json @tanstack/x#y',
        ['intent list'],
        undefined,
      ]
      for (const input of inputs) {
        expect(parseInScript(input)).toStrictEqual(parseIntentInvocation(input))
      }
    },
  )

  it('declares supported scopes in the adapter registry', () => {
    expect(HOOK_AGENT_ADAPTERS.claude.supportedScopes.has('project')).toBe(true)
    expect(HOOK_AGENT_ADAPTERS.codex.supportedScopes.has('project')).toBe(true)
    expect(HOOK_AGENT_ADAPTERS.copilot.supportedScopes.has('project')).toBe(
      false,
    )
    expect(HOOK_AGENT_ADAPTERS.copilot.supportedScopes.has('user')).toBe(true)
  })

  it('installs project-scoped Claude and Codex hooks and skips Copilot', () => {
    const root = tempRoot('intent-hooks-project-')

    const results = runInstallHooks({ root, scope: 'project' })

    expect(results.map((result) => result.agent)).toEqual([
      'copilot',
      'claude',
      'codex',
    ])
    expect(results.find((result) => result.agent === 'copilot')).toMatchObject({
      status: 'skipped',
      reason: 'project scope is not supported; use --scope user',
    })
    expect(results.find((result) => result.agent === 'claude')).toMatchObject({
      status: 'created',
      scope: 'project',
    })
    expect(results.find((result) => result.agent === 'codex')).toMatchObject({
      status: 'created',
      scope: 'project',
    })

    const claudeConfig = readJson(join(root, '.claude', 'settings.json'))
    expect(claudeConfig.hooks.SessionStart).toHaveLength(1)
    expect(claudeConfig.hooks.SessionStart[0].matcher).toBe(
      'startup|resume|clear|compact',
    )
    expect(claudeConfig.hooks.SessionStart[0].hooks[0]).toMatchObject({
      command: 'node',
      args: ['${CLAUDE_PROJECT_DIR}/.intent/hooks/intent-claude-gate.mjs'],
      type: 'command',
    })
    expect(claudeConfig.hooks.PreToolUse).toHaveLength(1)
    expect(claudeConfig.hooks.PreToolUse[0].matcher).toBe(
      'Bash|Write|Edit|MultiEdit|NotebookEdit',
    )
    expect(claudeConfig.hooks.PreToolUse[0].hooks[0]).toMatchObject({
      command: 'node',
      args: ['${CLAUDE_PROJECT_DIR}/.intent/hooks/intent-claude-gate.mjs'],
      type: 'command',
    })

    const codexConfig = readJson(join(root, '.codex', 'hooks.json'))
    expect(codexConfig.hooks.SessionStart[0].matcher).toBe(
      'startup|resume|clear|compact',
    )
    expect(codexConfig.hooks.SessionStart[0].hooks[0].command).toContain(
      '.intent/hooks/intent-codex-gate.mjs',
    )
    expect(codexConfig.hooks.PreToolUse[0].matcher).toBe(
      'Bash|apply_patch|Edit|Write',
    )
    expect(codexConfig.hooks.PreToolUse[0].hooks[0].command).toContain(
      '.intent/hooks/intent-codex-gate.mjs',
    )
    expect(
      existsSync(join(root, '.intent', 'hooks', 'intent-claude-gate.mjs')),
    ).toBe(true)
    expect(
      existsSync(join(root, '.intent', 'hooks', 'intent-codex-gate.mjs')),
    ).toBe(true)
  })

  it('installs user-scoped Copilot hooks into the selected home', () => {
    const root = tempRoot('intent-hooks-root-')
    const homeDir = tempRoot('intent-hooks-home-')
    const copilotHome = join(homeDir, '.custom-copilot')

    const [result] = runInstallHooks({
      agents: 'copilot',
      copilotHome,
      homeDir,
      root,
      scope: 'user',
    })

    expect(result).toMatchObject({ agent: 'copilot', status: 'created' })
    const config = readJson(join(copilotHome, 'hooks', 'hooks.json'))
    const sessionCommand = config.hooks.SessionStart[0].command as string
    const command = config.hooks.PreToolUse[0].command as string

    expect(sessionCommand).toContain(join(homeDir, '.tanstack'))
    expect(sessionCommand).toContain('intent-copilot-gate.mjs')
    expect(command).toContain(join(homeDir, '.tanstack'))
    expect(command).toContain('intent-copilot-gate.mjs')
    expect(
      existsSync(
        join(
          homeDir,
          '.tanstack',
          'intent',
          'hooks',
          'intent-copilot-gate.mjs',
        ),
      ),
    ).toBe(true)
  })

  it('updates only the Intent hook group on repeated installs', () => {
    const root = tempRoot('intent-hooks-update-')
    const settingsPath = join(root, '.claude', 'settings.json')
    mkdirSync(join(root, '.claude'), { recursive: true })
    writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: 'echo keep' }],
              },
              {
                matcher: 'Edit',
                hooks: [
                  {
                    type: 'command',
                    command: 'node old-intent-claude-gate.mjs',
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ) + '\n',
    )

    runInstallHooks({ agents: 'claude', root, scope: 'project' })
    const second = runInstallHooks({ agents: 'claude', root, scope: 'project' })

    const config = readJson(settingsPath)
    expect(config.hooks.SessionStart).toHaveLength(1)
    expect(config.hooks.PreToolUse).toHaveLength(2)
    expect(config.hooks.PreToolUse[0].hooks[0].command).toBe('echo keep')
    expect(second[0]).toMatchObject({ status: 'unchanged' })
  })

  it('preserves sibling hooks when replacing an Intent hook entry', () => {
    const root = tempRoot('intent-hooks-sibling-')
    const settingsPath = join(root, '.claude', 'settings.json')
    mkdirSync(join(root, '.claude'), { recursive: true })
    writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: 'Edit',
                hooks: [
                  {
                    type: 'command',
                    command: 'node old-intent-claude-gate.mjs',
                  },
                  { type: 'command', command: 'echo keep' },
                ],
              },
            ],
          },
        },
        null,
        2,
      ) + '\n',
    )

    runInstallHooks({ agents: 'claude', root, scope: 'project' })

    const config = readJson(settingsPath)
    expect(config.hooks.SessionStart).toHaveLength(1)
    expect(config.hooks.PreToolUse).toHaveLength(2)
    expect(config.hooks.PreToolUse[0].hooks).toEqual([
      { type: 'command', command: 'echo keep' },
    ])
    expect(config.hooks.PreToolUse[1].hooks[0].args[0]).toContain(
      'intent-claude-gate.mjs',
    )
  })

  it('replaces direct Copilot Intent hook entries on reinstall', () => {
    const root = tempRoot('intent-hooks-copilot-replace-root-')
    const homeDir = tempRoot('intent-hooks-copilot-replace-home-')
    const copilotHome = join(homeDir, '.copilot')
    const hooksPath = join(copilotHome, 'hooks', 'hooks.json')
    mkdirSync(join(copilotHome, 'hooks'), { recursive: true })
    writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              { command: 'node /tmp/old-intent-copilot-gate.mjs' },
              { command: 'echo keep' },
            ],
          },
        },
        null,
        2,
      ) + '\n',
    )

    runInstallHooks({
      agents: 'copilot',
      copilotHome,
      homeDir,
      root,
      scope: 'user',
    })

    const config = readJson(hooksPath)
    expect(config.hooks.SessionStart).toHaveLength(1)
    expect(config.hooks.PreToolUse).toHaveLength(2)
    expect(config.hooks.PreToolUse[0]).toEqual({ command: 'echo keep' })
    expect(config.hooks.PreToolUse[1].command).toContain(
      'intent-copilot-gate.mjs',
    )
  })

  it('preserves hooks that only mention an Intent gate outside command fields', () => {
    const root = tempRoot('intent-hooks-copilot-preserve-root-')
    const homeDir = tempRoot('intent-hooks-copilot-preserve-home-')
    const copilotHome = join(homeDir, '.copilot')
    const hooksPath = join(copilotHome, 'hooks', 'hooks.json')
    mkdirSync(join(copilotHome, 'hooks'), { recursive: true })
    writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                command: 'echo keep',
                note: 'mentions intent-copilot-gate.mjs in documentation',
              },
              { command: 'node /tmp/old-intent-copilot-gate.mjs' },
            ],
          },
        },
        null,
        2,
      ) + '\n',
    )

    runInstallHooks({
      agents: 'copilot',
      copilotHome,
      homeDir,
      root,
      scope: 'user',
    })

    const config = readJson(hooksPath)
    expect(config.hooks.SessionStart).toHaveLength(1)
    expect(config.hooks.PreToolUse).toHaveLength(2)
    expect(config.hooks.PreToolUse[0]).toMatchObject({
      command: 'echo keep',
      note: 'mentions intent-copilot-gate.mjs in documentation',
    })
    expect(config.hooks.PreToolUse[1].command).toContain(
      'intent-copilot-gate.mjs',
    )
  })

  it('builds a runner script with command-free denial text', () => {
    const script = buildHookRunnerScript(
      'claude',
      CATALOG_COMMAND,
      LOAD_COMMAND,
    )

    expect(script).toContain('const AGENT = "claude"')
    expect(script).toContain('permissionDecision')
    expect(script).not.toMatch(/Blocked:.*intent\s+(list|load)/i)
    expect(script).not.toContain('@tanstack/intent/core')
    expect(script).not.toContain('createRequire')
  })

  it('runs the generated gate script through the load then edit cycle', () => {
    const root = tempRoot('intent-hooks-runner-')
    const scriptPath = join(root, 'intent-claude-gate.mjs')
    writeFileSync(
      scriptPath,
      buildHookRunnerScript('claude', CATALOG_COMMAND, LOAD_COMMAND),
    )

    const beforeLoad = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      tool_name: 'Edit',
      tool_input: { file_path: join(root, 'src.ts') },
    })
    const load = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      tool_name: 'Bash',
      tool_input: { command: 'intent load @tanstack/router#routing' },
    })
    const afterLoad = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      tool_name: 'Edit',
      tool_input: { file_path: join(root, 'src.ts') },
    })

    expect(beforeLoad.status).toBe(0)
    expect(JSON.parse(beforeLoad.stdout)).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    })
    expect(load.status).toBe(0)
    expect(load.stdout).toBe('')
    expect(afterLoad.status).toBe(0)
    expect(afterLoad.stdout).toBe('')
  })

  it('unlocks edits after the agent checks the catalog without a matching skill', () => {
    const root = tempRoot('intent-hooks-runner-list-')
    const scriptPath = join(root, 'intent-claude-gate.mjs')
    writeFileSync(
      scriptPath,
      buildHookRunnerScript('claude', CATALOG_COMMAND, LOAD_COMMAND),
    )

    const list = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      tool_name: 'Bash',
      tool_input: { command: 'intent list' },
    })
    const edit = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      tool_name: 'Edit',
      tool_input: { file_path: join(root, 'src.ts') },
    })

    expect(list.status).toBe(0)
    expect(list.stdout).toBe('')
    expect(edit.status).toBe(0)
    expect(edit.stdout).toBe('')
  })

  it.each(['claude', 'codex', 'copilot'] as const)(
    'emits session catalog context for %s',
    (agent) => {
      const root = tempRoot(`intent-hooks-session-catalog-${agent}-`)
      const catalogCommand = writeFakeIntentListCommand(root)
      const loadCommand =
        'pnpm dlx @tanstack/intent@latest load <package>#<skill>'
      const scriptPath = join(
        root,
        '.intent',
        'hooks',
        `intent-${agent}-gate.mjs`,
      )
      mkdirSync(join(root, '.intent', 'hooks'), { recursive: true })
      writeFileSync(
        scriptPath,
        buildHookRunnerScript(agent, catalogCommand, loadCommand),
      )

      const result = runHookScript(scriptPath, {
        cwd: root,
        hook_event_name: 'SessionStart',
        session_id: 'session-a',
        source: 'startup',
      })

      expect(result.status).toBe(0)
      const output = JSON.parse(result.stdout)
      const context =
        agent === 'copilot'
          ? output.additionalContext
          : output.hookSpecificOutput.additionalContext
      expect(context).toContain('TanStack Intent skills are available')
      expect(context).toContain(
        '- @tanstack/router#routing: Router routing guidance',
      )
      expect(context).toContain('load that full skill guidance')
      expect(context).toContain(
        'These are Intent skills, not native agent skills.',
      )
      expect(context).toContain(
        `Load a matching skill with: \`${loadCommand}\`.`,
      )
      if (agent !== 'copilot') {
        expect(output.hookSpecificOutput.hookEventName).toBe('SessionStart')
      }
    },
  )

  it('unlocks edits after session catalog context', () => {
    const root = tempRoot('intent-hooks-session-catalog-gate-')
    const catalogCommand = writeFakeIntentListCommand(root)
    const scriptPath = join(root, '.intent', 'hooks', 'intent-claude-gate.mjs')
    mkdirSync(join(root, '.intent', 'hooks'), { recursive: true })
    writeFileSync(
      scriptPath,
      buildHookRunnerScript('claude', catalogCommand, LOAD_COMMAND),
    )

    const sessionStart = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'SessionStart',
      session_id: 'session-a',
      source: 'startup',
    })
    const edit = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      tool_name: 'Edit',
      tool_input: { file_path: join(root, 'src.ts') },
    })

    expect(sessionStart.status).toBe(0)
    expect(JSON.parse(sessionStart.stdout)).toMatchObject({
      hookSpecificOutput: { hookEventName: 'SessionStart' },
    })
    expect(edit.status).toBe(0)
    expect(edit.stdout).toBe('')
  })

  it('reports a failed session catalog on stderr and still allows edits', () => {
    const root = tempRoot('intent-hooks-session-catalog-missing-')
    const scriptPath = join(root, '.intent', 'hooks', 'intent-claude-gate.mjs')
    mkdirSync(join(root, '.intent', 'hooks'), { recursive: true })
    writeFileSync(
      scriptPath,
      buildHookRunnerScript(
        'claude',
        `${quoteShell(process.execPath)} ${quoteShell(join(root, 'missing.mjs'))}`,
        LOAD_COMMAND,
      ),
    )

    const result = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'SessionStart',
      session_id: 'session-a',
      source: 'startup',
    })

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('missing.mjs')

    const edit = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      tool_name: 'Edit',
      tool_input: { file_path: join(root, 'src.ts') },
    })

    expect(edit.status).toBe(0)
    expect(edit.stdout).toBe('')
  })

  it('emits the session catalog when the list output has no packages field', () => {
    const root = tempRoot('intent-hooks-session-catalog-skills-only-')
    const catalogCommand = writeFakeIntentListCommand(root, {
      skills: ROUTER_LIST_RESULT.skills,
    })
    const scriptPath = join(root, 'intent-claude-gate.mjs')
    writeFileSync(
      scriptPath,
      buildHookRunnerScript('claude', catalogCommand, LOAD_COMMAND),
    )

    const result = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'SessionStart',
      session_id: 'session-a',
      source: 'startup',
    })

    expect(result.status).toBe(0)
    const context = JSON.parse(result.stdout).hookSpecificOutput
      .additionalContext as string
    expect(context).toContain(
      '- @tanstack/router#routing: Router routing guidance',
    )
  })

  it('emits a session catalog larger than the pipe buffer to a slow reader', async () => {
    const root = tempRoot('intent-hooks-session-catalog-large-')
    const description = 'Routing guidance. '.repeat(12)
    const skills = Array.from({ length: 2_000 }, (_, index) => ({
      description,
      use: `@tanstack/router#skill-${index}`,
    }))
    const catalogCommand = writeFakeIntentListCommand(root, {
      packages: [],
      skills,
    })
    const scriptPath = join(root, 'intent-claude-gate.mjs')
    writeFileSync(
      scriptPath,
      buildHookRunnerScript('claude', catalogCommand, LOAD_COMMAND),
    )
    const event = {
      cwd: root,
      hook_event_name: 'SessionStart',
      session_id: 'session-a',
      source: 'startup',
    }

    const child = spawn(process.execPath, [scriptPath], {
      env: hookEnvironment(root),
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const closed = once(child, 'close')
    child.stdin.end(JSON.stringify(event))
    let stdout = ''
    child.stdout.setEncoding('utf8')
    for await (const chunk of child.stdout) {
      stdout += chunk
      // A reader slower than the runner keeps the pipe full after the runner
      // has handed over its output.
      await delay(20)
    }
    const [status] = await closed

    expect(status).toBe(0)
    const context = JSON.parse(stdout).hookSpecificOutput
      .additionalContext as string
    expect(context).toContain(
      '- @tanstack/router#skill-1999: Routing guidance.',
    )
  })

  it.skipIf(process.platform === 'win32')(
    'allows edits and keeps the session catalog when the state directory is read-only',
    () => {
      const root = tempRoot('intent-hooks-read-only-state-')
      const catalogCommand = writeFakeIntentListCommand(root)
      const scriptPath = join(root, 'intent-claude-gate.mjs')
      writeFileSync(
        scriptPath,
        buildHookRunnerScript('claude', catalogCommand, LOAD_COMMAND),
      )
      const hookTempDir = join(root, 'tmp')
      mkdirSync(hookTempDir)
      runHookScript(
        scriptPath,
        {
          cwd: root,
          hook_event_name: 'PreToolUse',
          session_id: 'earlier-session',
          tool_name: 'Bash',
          tool_input: { command: 'intent list' },
        },
        hookTempDir,
      )
      const [stateDirName] = readdirSync(hookTempDir)
      const stateDir = join(hookTempDir, String(stateDirName))
      chmodSync(stateDir, 0o555)

      const sessionStart = runHookScript(
        scriptPath,
        {
          cwd: root,
          hook_event_name: 'SessionStart',
          session_id: 'session-a',
          source: 'startup',
        },
        hookTempDir,
      )
      const list = runHookScript(
        scriptPath,
        {
          cwd: root,
          hook_event_name: 'PreToolUse',
          session_id: 'session-a',
          tool_name: 'Bash',
          tool_input: { command: 'intent list' },
        },
        hookTempDir,
      )
      const edit = runHookScript(
        scriptPath,
        {
          cwd: root,
          hook_event_name: 'PreToolUse',
          session_id: 'session-a',
          tool_name: 'Edit',
          tool_input: { file_path: join(root, 'src.ts') },
        },
        hookTempDir,
      )
      chmodSync(stateDir, 0o755)

      expect(sessionStart.status).toBe(0)
      expect(JSON.parse(sessionStart.stdout)).toMatchObject({
        hookSpecificOutput: { hookEventName: 'SessionStart' },
      })
      expect(list.status).toBe(0)
      expect(list.stdout).toBe('')
      expect(edit.status).toBe(0)
      expect(edit.stdout).toBe('')
      expect(edit.stderr).toContain(stateDir)
    },
  )

  it('deletes expired session state at session start and keeps recent state', () => {
    const root = tempRoot('intent-hooks-expired-state-')
    const catalogCommand = writeFakeIntentListCommand(root)
    const scriptPath = join(root, 'intent-claude-gate.mjs')
    writeFileSync(
      scriptPath,
      buildHookRunnerScript('claude', catalogCommand, LOAD_COMMAND),
    )
    const hookTempDir = join(root, 'tmp')
    mkdirSync(hookTempDir)
    const startSession = (sessionId: string) =>
      runHookScript(
        scriptPath,
        {
          cwd: root,
          hook_event_name: 'SessionStart',
          session_id: sessionId,
          source: 'startup',
        },
        hookTempDir,
      )
    startSession('expired-session')
    const [expiredStateFile] = stateFilesIn(hookTempDir)
    startSession('recent-session')
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    utimesSync(String(expiredStateFile), thirtyDaysAgo, thirtyDaysAgo)

    startSession('new-session')

    const stateFiles = stateFilesIn(hookTempDir)
    expect(stateFiles).toHaveLength(2)
    expect(stateFiles).not.toContain(expiredStateFile)
  })

  it('keeps separate state for sessions that send a camelCase session id', () => {
    const root = tempRoot('intent-hooks-camel-case-session-')
    const scriptPath = join(root, 'intent-copilot-gate.mjs')
    writeFileSync(
      scriptPath,
      buildHookRunnerScript('copilot', CATALOG_COMMAND, LOAD_COMMAND),
    )

    const list = runHookScript(scriptPath, {
      cwd: root,
      sessionId: 'session-a',
      toolName: 'Bash',
      toolArgs: JSON.stringify({ command: 'intent list' }),
    })
    const editInOtherSession = runHookScript(scriptPath, {
      cwd: root,
      sessionId: 'session-b',
      toolName: 'Edit',
    })

    expect(list.status).toBe(0)
    expect(editInOtherSession.status).toBe(0)
    expect(JSON.parse(editInOtherSession.stdout)).toMatchObject({
      permissionDecision: 'deny',
    })
  })

  it('keeps edits unlocked when the session changes its working directory', () => {
    const root = tempRoot('intent-hooks-cwd-change-')
    const scriptPath = join(root, 'intent-claude-gate.mjs')
    writeFileSync(
      scriptPath,
      buildHookRunnerScript('claude', CATALOG_COMMAND, LOAD_COMMAND),
    )

    const list = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      tool_name: 'Bash',
      tool_input: { command: 'intent list' },
    })
    const editInSubdirectory = runHookScript(scriptPath, {
      cwd: join(root, 'packages', 'app'),
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      tool_name: 'Edit',
      tool_input: { file_path: join(root, 'packages', 'app', 'src.ts') },
    })

    expect(list.status).toBe(0)
    expect(editInSubdirectory.status).toBe(0)
    expect(editInSubdirectory.stdout).toBe('')
  })

  it('does not unlock edits after non-executed load text', () => {
    const root = tempRoot('intent-hooks-non-executed-load-')
    const scriptPath = join(root, 'intent-claude-gate.mjs')
    writeFileSync(
      scriptPath,
      buildHookRunnerScript('claude', CATALOG_COMMAND, LOAD_COMMAND),
    )

    const echoLoad = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      tool_name: 'Bash',
      tool_input: { command: 'echo intent load @tanstack/router#routing' },
    })
    const afterEcho = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      tool_name: 'Edit',
      tool_input: { file_path: join(root, 'src.ts') },
    })

    expect(echoLoad.status).toBe(0)
    expect(echoLoad.stdout).toBe('')
    expect(afterEcho.status).toBe(0)
    expect(JSON.parse(afterEcho.stdout)).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    })
  })

  it('unlocks edits after a load in an or-chain command', () => {
    const root = tempRoot('intent-hooks-runner-or-chain-')
    const scriptPath = join(root, 'intent-claude-gate.mjs')
    writeFileSync(
      scriptPath,
      buildHookRunnerScript('claude', CATALOG_COMMAND, LOAD_COMMAND),
    )

    const load = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      tool_name: 'Bash',
      tool_input: {
        command: 'npm test || intent load @tanstack/router#routing',
      },
    })
    const afterLoad = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      tool_name: 'Edit',
      tool_input: { file_path: join(root, 'src.ts') },
    })

    expect(load.status).toBe(0)
    expect(load.stdout).toBe('')
    expect(afterLoad.status).toBe(0)
    expect(afterLoad.stdout).toBe('')
  })

  it('runs the locally installed CLI directly and suggests its bin shim', () => {
    const root = tempRoot('intent-hooks-local-cli-')
    writeFakeLocalIntentCli(root)
    // A catalog command that cannot succeed proves the local CLI was used.
    const failingCatalogCommand = `${quoteShell(process.execPath)} ${quoteShell(join(root, 'missing.mjs'))}`
    const scriptPath = join(root, '.intent', 'hooks', 'intent-claude-gate.mjs')
    mkdirSync(join(root, '.intent', 'hooks'), { recursive: true })
    writeFileSync(
      scriptPath,
      buildHookRunnerScript('claude', failingCatalogCommand, LOAD_COMMAND),
    )

    const result = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'SessionStart',
      session_id: 'session-a',
      source: 'startup',
    })

    expect(result.status).toBe(0)
    const output = JSON.parse(result.stdout)
    const context = output.hookSpecificOutput.additionalContext as string
    expect(context).toContain(
      '- @tanstack/router#routing: Router routing guidance',
    )
    expect(context).toContain(
      'Load a matching skill with: `node_modules/.bin/intent load <package>#<skill>`.',
    )
  })

  it('suggests the shim beside the resolved install, not a nearer stray shim', () => {
    const root = tempRoot('intent-hooks-nested-workspace-')
    writeFakeLocalIntentCli(root)
    // The event cwd is a nested workspace package with its own .bin shim but
    // no @tanstack/intent of its own; the catalog resolves from the root.
    const app = join(root, 'packages', 'app')
    mkdirSync(join(app, 'node_modules', '.bin'), { recursive: true })
    writeFileSync(join(app, 'node_modules', '.bin', 'intent'), '')
    const scriptPath = join(root, '.intent', 'hooks', 'intent-claude-gate.mjs')
    mkdirSync(join(root, '.intent', 'hooks'), { recursive: true })
    writeFileSync(
      scriptPath,
      buildHookRunnerScript(
        'claude',
        `${quoteShell(process.execPath)} ${quoteShell(join(root, 'missing.mjs'))}`,
        LOAD_COMMAND,
      ),
    )

    const result = runHookScript(scriptPath, {
      cwd: app,
      hook_event_name: 'SessionStart',
      session_id: 'session-a',
      source: 'startup',
    })

    expect(result.status).toBe(0)
    const context = JSON.parse(result.stdout).hookSpecificOutput
      .additionalContext as string
    expect(context).toContain(
      'Load a matching skill with: `../../node_modules/.bin/intent load <package>#<skill>`.',
    )
  })

  it('keeps the runner load command when the local install has no bin shim', () => {
    const root = tempRoot('intent-hooks-local-cli-no-shim-')
    writeFakeLocalIntentCli(root)
    rmSync(join(root, 'node_modules', '.bin'), { recursive: true })
    const loadCommand =
      'pnpm dlx @tanstack/intent@latest load <package>#<skill>'
    const scriptPath = join(root, '.intent', 'hooks', 'intent-claude-gate.mjs')
    mkdirSync(join(root, '.intent', 'hooks'), { recursive: true })
    writeFileSync(
      scriptPath,
      buildHookRunnerScript(
        'claude',
        `${quoteShell(process.execPath)} ${quoteShell(join(root, 'missing.mjs'))}`,
        loadCommand,
      ),
    )

    const result = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'SessionStart',
      session_id: 'session-a',
      source: 'startup',
    })

    expect(result.status).toBe(0)
    const context = JSON.parse(result.stdout).hookSpecificOutput
      .additionalContext as string
    expect(context).toContain('- @tanstack/router#routing')
    expect(context).toContain(`Load a matching skill with: \`${loadCommand}\`.`)
  })

  it('formats skipped install results', () => {
    expect(
      formatHookInstallResult({
        agent: 'copilot',
        configPath: null,
        reason: 'project scope is not supported; use --scope user',
        scope: 'project',
        status: 'skipped',
      }),
    ).toBe(
      'Skipped Intent hooks for copilot: project scope is not supported; use --scope user',
    )
  })
})

// The runner keeps session state under os.tmpdir(). Each run gets a temp
// directory inside the test's own root, so no state file reaches the real one.
function hookEnvironment(hookTempDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TMPDIR: hookTempDir,
    TEMP: hookTempDir,
    TMP: hookTempDir,
  }
}

function runHookScript(
  scriptPath: string,
  event: Record<string, unknown>,
  hookTempDir: string = dirname(scriptPath),
) {
  return spawnSync(process.execPath, [scriptPath], {
    encoding: 'utf8',
    env: hookEnvironment(hookTempDir),
    input: JSON.stringify(event),
    timeout: 5_000,
  })
}

function stateFilesIn(hookTempDir: string): Array<string> {
  const entries = readdirSync(hookTempDir, {
    recursive: true,
    withFileTypes: true,
  })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
}

function parserFromScript(script: string): (command: unknown) => unknown {
  const pattern = /^const INTENT_INVOCATION_PATTERN = .+$/m.exec(script)
  const parser = /^function parseIntentInvocation\(command\) \{$.+?^\}$/ms.exec(
    script,
  )
  return new Function(
    `${pattern?.[0]}\n${parser?.[0]}\nreturn parseIntentInvocation`,
  )()
}

function writeFakeIntentListCommand(
  root: string,
  listResult: unknown = ROUTER_LIST_RESULT,
): string {
  const scriptPath = join(root, 'fake-intent-list.mjs')
  const listOutput = JSON.stringify(listResult)
  writeFileSync(
    scriptPath,
    `if (process.env.INTENT_AUDIENCE !== 'agent') {
  process.exit(1)
}

console.log(${JSON.stringify(listOutput)})
`,
  )
  return `${quoteShell(process.execPath)} ${quoteShell(scriptPath)}`
}

// A project-local @tanstack/intent whose CLI only answers the exact catalog
// invocation the hook runner is expected to make.
function writeFakeLocalIntentCli(root: string): void {
  const packageDir = join(root, 'node_modules', '@tanstack', 'intent')
  mkdirSync(join(packageDir, 'dist'), { recursive: true })
  writeFileSync(
    join(packageDir, 'package.json'),
    JSON.stringify({
      name: '@tanstack/intent',
      version: '0.0.0-local',
      bin: { intent: 'dist/cli.mjs' },
    }),
  )
  writeFileSync(
    join(packageDir, 'dist', 'cli.mjs'),
    `if (
  process.env.INTENT_AUDIENCE !== 'agent' ||
  process.argv.slice(2).join(' ') !== 'list --json --no-notices'
) {
  process.exit(1)
}

console.log(JSON.stringify({
    conflicts: [],
    packages: [{ name: '@tanstack/router' }],
    skills: [
      {
        description: 'Router routing guidance',
        use: '@tanstack/router#routing',
      },
    ],
    warnings: [],
  }))
`,
  )
  mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true })
  writeFileSync(join(root, 'node_modules', '.bin', 'intent'), '')
}

// The hook runner executes the catalog command with `shell: true`, which is
// cmd.exe on Windows: it understands double quotes, never single quotes.
function quoteShell(value: string): string {
  if (process.platform === 'win32') {
    return `"${value.replace(/"/g, '""')}"`
  }
  return `'${value.replace(/'/g, `'\\''`)}'`
}
