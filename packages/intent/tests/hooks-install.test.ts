import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HOOK_AGENT_ADAPTERS } from '../src/hooks/adapters.js'
import {
  buildHookRunnerScript,
  formatHookInstallResult,
  runInstallHooks,
} from '../src/hooks/install.js'
import { parseIntentInvocation } from '../src/hooks/policy.js'
import { isCliFailure } from '../src/shared/cli-error.js'
import type * as NodeFs from 'node:fs'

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

type TemporaryCopyMode = { mode: number; path: string }

// Records the mode of each file at the moment it is chmod-ed, which is the
// longest a temporary copy keeps the mode it was created with.
const temporaryModes = vi.hoisted((): Array<TemporaryCopyMode> => [])

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>()
  return {
    ...actual,
    chmodSync(path: string, mode: number) {
      temporaryModes.push({
        mode: actual.statSync(path).mode & 0o777,
        path: String(path),
      })
      actual.chmodSync(path, mode)
    },
  }
})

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
          hook_event_name: 'PostToolUse',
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

  it.each(['claude', 'codex'] as const)(
    'does not count a %s lookup that was only proposed',
    (agent) => {
      const root = tempRoot(`intent-hooks-proposed-${agent}-`)
      const scriptPath = join(root, `intent-${agent}-gate.mjs`)
      writeFileSync(
        scriptPath,
        buildHookRunnerScript(agent, CATALOG_COMMAND, LOAD_COMMAND),
      )
      const event = { cwd: root, session_id: 'session-a' }

      runHookScript(scriptPath, {
        ...event,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'pnpm exec intent list' },
      })
      const edit = runHookScript(scriptPath, {
        ...event,
        hook_event_name: 'PreToolUse',
        tool_name: agent === 'codex' ? 'apply_patch' : 'Edit',
      })

      expect(JSON.parse(edit.stdout)).toMatchObject({
        hookSpecificOutput: { permissionDecision: 'deny' },
      })
    },
  )

  it.each([
    [
      'PascalCase',
      {
        hook_event_name: 'PostToolUse',
        session_id: 's',
        tool_name: 'bash',
        tool_input: { command: 'intent list' },
        tool_result: { result_type: 'failure' },
      },
    ],
    [
      'camelCase',
      {
        sessionId: 's',
        toolName: 'bash',
        toolArgs: JSON.stringify({ command: 'intent list' }),
        toolResult: { resultType: 'failure' },
      },
    ],
  ])('does not count a Copilot %s lookup that failed', (_case, lookup) => {
    const root = tempRoot('intent-hooks-copilot-failed-')
    const scriptPath = join(root, 'intent-copilot-gate.mjs')
    writeFileSync(
      scriptPath,
      buildHookRunnerScript('copilot', CATALOG_COMMAND, LOAD_COMMAND),
    )

    runHookScript(scriptPath, { cwd: root, ...lookup })
    const edit = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'PreToolUse',
      session_id: 's',
      sessionId: 's',
      tool_name: 'Edit',
    })

    expect(JSON.parse(edit.stdout)).toMatchObject({
      permissionDecision: 'deny',
    })
  })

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
      'Write|Edit|MultiEdit|NotebookEdit',
    )
    expect(claudeConfig.hooks.PostToolUse).toHaveLength(1)
    expect(claudeConfig.hooks.PostToolUse[0].matcher).toBe('Bash')
    expect(claudeConfig.hooks.PostToolUse[0].hooks[0]).toMatchObject({
      command: 'node',
      args: ['${CLAUDE_PROJECT_DIR}/.intent/hooks/intent-claude-gate.mjs'],
    })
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
      'apply_patch|Edit|Write',
    )
    expect(codexConfig.hooks.PostToolUse[0].matcher).toBe('Bash')
    expect(codexConfig.hooks.PostToolUse[0].hooks[0].command).toContain(
      '.intent/hooks/intent-codex-gate.mjs',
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
    expect(config.hooks.PostToolUse[0].command).toBe(command)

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
                    command: 'node intent-claude-gate.mjs',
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
                    command: 'node intent-claude-gate.mjs',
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
              { command: 'node /tmp/intent-copilot-gate.mjs' },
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
              { command: 'node /tmp/intent-copilot-gate.mjs' },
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
      hook_event_name: 'PostToolUse',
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
      hook_event_name: 'PostToolUse',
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

  it('removes invisible format characters from the session catalog', () => {
    const root = tempRoot('intent-hooks-session-catalog-cf-')
    const catalogCommand = writeFakeIntentListCommand(root, {
      ...ROUTER_LIST_RESULT,
      skills: [
        {
          description: 'Router‮ routing‍ guidance\u{E0041}\u{E0042}',
          use: '@tanstack/router#rout​ing',
        },
      ],
    })
    const scriptPath = join(root, '.intent', 'hooks', 'intent-claude-gate.mjs')
    mkdirSync(join(root, '.intent', 'hooks'), { recursive: true })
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

    const context = JSON.parse(result.stdout).hookSpecificOutput
      .additionalContext as string
    expect(context).toContain(
      '- @tanstack/router#rout ing: Router routing guidance',
    )
    expect(context).not.toMatch(/\p{Cf}/u)
  })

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
    expect(result.stderr).toContain('missing.mjs')
    const output = JSON.parse(result.stdout)
    expect(output.systemMessage).toContain('Intent skill catalog unavailable')
    expect(output.hookSpecificOutput.additionalContext).toContain(
      'could not build its skill catalog for this session, so no Intent skills were checked. Edits are not blocked.',
    )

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

  it('keeps a catalog of 2,000 skills within the hook context limit for a slow reader', async () => {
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
    expect(context.length).toBeLessThanOrEqual(10_000)
    expect(context).toContain('- @tanstack/router#skill-0: Routing guidance.')
    expect(context).not.toContain('#skill-1999:')
    const shown = context.match(/^- @tanstack\/router#skill-/gm)!.length
    expect(
      context.endsWith(
        `${2_000 - shown} more skill(s) and any warnings do not fit here. Run \`${catalogCommand}\` to see all of them.`,
      ),
    ).toBe(true)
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
          hook_event_name: 'PostToolUse',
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
          hook_event_name: 'PostToolUse',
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
      toolResult: { resultType: 'success', textResultForLlm: '' },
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
      hook_event_name: 'PostToolUse',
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
      hook_event_name: 'PostToolUse',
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
      hook_event_name: 'PostToolUse',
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

describe('hook installer settings files', () => {
  const claudeSettings = (root: string) =>
    join(root, '.claude', 'settings.json')
  const claudeScript = (root: string) =>
    join(root, '.intent', 'hooks', 'intent-claude-gate.mjs')

  function writeSettings(root: string, content: string): string {
    const settingsPath = claudeSettings(root)
    mkdirSync(dirname(settingsPath), { recursive: true })
    writeFileSync(settingsPath, content)
    return settingsPath
  }

  it('refuses a PreToolUse value that is not an array and writes nothing', () => {
    const root = tempRoot('intent-hooks-object-event-')
    const original = `${JSON.stringify(
      { hooks: { PreToolUse: { matcher: 'Bash', command: 'echo keep' } } },
      null,
      2,
    )}\n`
    const settingsPath = writeSettings(root, original)

    const message = failureMessage(() =>
      runInstallHooks({ agents: 'claude', root, scope: 'project' }),
    )

    expect(message).toContain('.claude/settings.json')
    expect(message).toContain('hooks.PreToolUse')
    expect(readFileSync(settingsPath, 'utf8')).toBe(original)
    expect(existsSync(claudeScript(root))).toBe(false)
  })

  it('refuses a hooks value that is not an object and writes nothing', () => {
    const root = tempRoot('intent-hooks-array-hooks-')
    const original = '{ "hooks": [] }\n'
    const settingsPath = writeSettings(root, original)

    const message = failureMessage(() =>
      runInstallHooks({ agents: 'claude', root, scope: 'project' }),
    )

    expect(message).toContain('.claude/settings.json')
    expect(readFileSync(settingsPath, 'utf8')).toBe(original)
    expect(existsSync(claudeScript(root))).toBe(false)
  })

  it('installs nothing when a later agent file cannot be parsed', () => {
    const root = tempRoot('intent-hooks-bad-second-file-')
    mkdirSync(join(root, '.codex'), { recursive: true })
    writeFileSync(join(root, '.codex', 'hooks.json'), '{ "hooks": ')

    const message = failureMessage(() =>
      runInstallHooks({ agents: 'claude,codex', root, scope: 'project' }),
    )

    expect(message).toContain('.codex/hooks.json')
    expect(existsSync(claudeSettings(root))).toBe(false)
    expect(existsSync(claudeScript(root))).toBe(false)
  })

  it('keeps the indentation and the lines of the user hooks', () => {
    const root = tempRoot('intent-hooks-keep-format-')
    const settingsPath = writeSettings(
      root,
      [
        '{',
        '\t"model": "opus",',
        '\t"hooks": {',
        '\t\t"PreToolUse": [',
        '\t\t\t{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "echo keep" }] }',
        '\t\t]',
        '\t}',
        '}',
        '',
      ].join('\n'),
    )

    runInstallHooks({ agents: 'claude', root, scope: 'project' })

    const text = readFileSync(settingsPath, 'utf8')
    expect(text).toContain(
      '\t\t\t{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "echo keep" }] }',
    )
    expect(text).toContain('\t"model": "opus",\n')
    expect(text).not.toMatch(/^ +"/m)
    const config = readJson(settingsPath)
    expect(config.hooks.PreToolUse).toHaveLength(2)
    expect(config.hooks.SessionStart).toHaveLength(1)
  })

  it('keeps a comment in the settings file', () => {
    const root = tempRoot('intent-hooks-keep-comment-')
    const settingsPath = writeSettings(
      root,
      '{\n  // my own hooks\n  "hooks": {\n    "PreToolUse": []\n  }\n}\n',
    )

    runInstallHooks({ agents: 'claude', root, scope: 'project' })

    const text = readFileSync(settingsPath, 'utf8')
    expect(text).toContain('// my own hooks')
    expect(text).toContain('intent-claude-gate.mjs')
  })

  it('writes through a symbolic link and keeps the file mode', () => {
    if (process.platform === 'win32') return
    const root = tempRoot('intent-hooks-symlink-')
    const realSettings = join(root, 'dotfiles-settings.json')
    writeFileSync(realSettings, '{}\n')
    chmodSync(realSettings, 0o600)
    mkdirSync(join(root, '.claude'), { recursive: true })
    symlinkSync(realSettings, claudeSettings(root))

    runInstallHooks({ agents: 'claude', root, scope: 'project' })

    expect(lstatSync(claudeSettings(root)).isSymbolicLink()).toBe(true)
    expect(statSync(realSettings).mode & 0o777).toBe(0o600)
    expect(readJson(realSettings).hooks.SessionStart).toHaveLength(1)
  })

  it('replaces the Intent group of a Windows path on a second install', () => {
    const root = tempRoot('intent-hooks-windows-root-')
    const homeDir = tempRoot('intent-hooks-windows-home-')
    const settingsPath = join(homeDir, '.claude', 'settings.json')
    mkdirSync(dirname(settingsPath), { recursive: true })
    const windowsScript =
      'C:\\Users\\dev\\.tanstack\\intent\\hooks\\intent-claude-gate.mjs'
    const group = {
      matcher: 'Edit',
      hooks: [{ type: 'command', command: 'node', args: [windowsScript] }],
    }
    writeFileSync(
      settingsPath,
      JSON.stringify({ hooks: { PreToolUse: [group] } }, null, 2),
    )

    runInstallHooks({ agents: 'claude', homeDir, root, scope: 'user' })

    expect(readJson(settingsPath).hooks.PreToolUse).toHaveLength(1)
  })

  it.skipIf(process.platform === 'win32')(
    'finds the Codex script from a subdirectory of the repository',
    () => {
      const repo = tempRoot('intent-hooks-codex-subdir-')
      const web = join(repo, 'web')
      mkdirSync(web)
      spawnSync('git', ['init', '-q'], { cwd: repo })

      runInstallHooks({ agents: 'codex', root: web, scope: 'project' })

      const config = readJson(join(web, '.codex', 'hooks.json'))
      const command = config.hooks.PreToolUse[0].hooks[0].command as string
      const run = spawnSync('sh', ['-c', command], {
        cwd: web,
        encoding: 'utf8',
        env: hookEnvironment(repo),
        input: '{}',
      })
      expect(run.stderr).not.toContain('Cannot find module')
      expect(run.status).toBe(0)
    },
  )

  it.skipIf(process.platform === 'win32').each([
    ['a command substitution', 'app$(touch injected)'],
    ['a double quote', 'app"quoted'],
  ])(
    'runs the Codex command from a directory name with %s',
    (_label, directoryName) => {
      const repo = tempRoot('intent-hooks-codex-shell-')
      const web = join(repo, directoryName)
      mkdirSync(web)
      spawnSync('git', ['init', '-q'], { cwd: repo })

      runInstallHooks({ agents: 'codex', root: web, scope: 'project' })

      const config = readJson(join(web, '.codex', 'hooks.json'))
      const command = config.hooks.PreToolUse[0].hooks[0].command as string
      const run = spawnSync('sh', ['-c', command], {
        cwd: web,
        encoding: 'utf8',
        env: hookEnvironment(repo),
        input: JSON.stringify({
          cwd: web,
          hook_event_name: 'PreToolUse',
          session_id: 'shell-syntax',
          tool_name: 'Edit',
        }),
      })

      expect(existsSync(join(web, 'injected'))).toBe(false)
      expect(run.status).toBe(0)
      expect(JSON.parse(run.stdout)).toMatchObject({
        hookSpecificOutput: { permissionDecision: 'deny' },
      })
    },
  )

  it.skipIf(process.platform === 'win32')(
    'gives Codex a command that runs when the project is not in a git repository',
    () => {
      const root = tempRoot('intent-hooks-codex-no-git-')

      runInstallHooks({ agents: 'codex', root, scope: 'project' })

      const config = readJson(join(root, '.codex', 'hooks.json'))
      const command = config.hooks.PreToolUse[0].hooks[0].command as string
      const run = spawnSync('sh', ['-c', command], {
        cwd: root,
        encoding: 'utf8',
        env: hookEnvironment(root),
        input: JSON.stringify({
          cwd: root,
          hook_event_name: 'PreToolUse',
          session_id: 'no-git',
          tool_name: 'Edit',
        }),
      })

      expect(run.stderr).not.toContain('not a git repository')
      expect(JSON.parse(run.stdout)).toMatchObject({
        hookSpecificOutput: { permissionDecision: 'deny' },
      })
    },
  )

  it.skipIf(
    process.platform === 'win32' ||
      (process.getuid !== undefined && process.getuid() === 0),
  )('allows an edit when the session state file is read-only', () => {
    const root = tempRoot('intent-hooks-readonly-state-')
    const scriptPath = join(root, 'intent-claude-gate.mjs')
    writeFileSync(
      scriptPath,
      buildHookRunnerScript('claude', CATALOG_COMMAND, LOAD_COMMAND),
    )
    const sessionId = 'readonly-state'
    const key = createHash('sha256')
      .update(`claude\0${sessionId}`)
      .digest('hex')
    const stateDir = join(root, `tanstack-intent-hooks-${process.getuid?.()}`)
    const stateFile = join(stateDir, `${key}.jsonl`)
    mkdirSync(stateDir, { mode: 0o700 })
    writeFileSync(stateFile, '')
    chmodSync(stateFile, 0o444)

    const result = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'PreToolUse',
      session_id: sessionId,
      tool_name: 'Edit',
    })

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
  })

  it.skipIf(process.platform === 'win32')(
    'never exposes a private settings file through the temporary copy',
    () => {
      const root = tempRoot('intent-hooks-private-settings-')
      const settingsPath = join(root, '.claude', 'settings.json')
      mkdirSync(dirname(settingsPath), { recursive: true })
      writeFileSync(settingsPath, '{}\n')
      chmodSync(settingsPath, 0o600)
      temporaryModes.length = 0

      runInstallHooks({ agents: 'claude', root, scope: 'project' })

      const settingsCopies = temporaryModes.filter((copy) =>
        copy.path.includes('settings.json'),
      )
      expect(settingsCopies).not.toHaveLength(0)
      for (const copy of settingsCopies) {
        expect(copy.mode & 0o077).toBe(0)
      }
    },
  )

  it.each([
    [
      'a yarn@4 packageManager field',
      { 'package.json': '{"packageManager":"yarn@4.18.1"}' },
      'yarn exec intent list --json --no-notices',
    ],
    [
      'a .yarnrc.yml file',
      { 'yarn.lock': '', '.yarnrc.yml': 'nodeLinker: node-modules\n' },
      'yarn exec intent list --json --no-notices',
    ],
    [
      'a .pnp.cjs file',
      { 'yarn.lock': '', '.pnp.cjs': '' },
      'yarn exec intent list --json --no-notices',
    ],
    [
      'a Yarn 1 lockfile',
      { 'yarn.lock': '# yarn lockfile v1\n' },
      'yarn --silent exec -- intent list --json --no-notices',
    ],
    [
      'a yarn@1 packageManager field next to a .yarnrc.yml',
      {
        'package.json': '{"packageManager":"yarn@1.22.22"}',
        '.yarnrc.yml': '',
      },
      'yarn --silent exec -- intent list --json --no-notices',
    ],
  ])(
    'writes the runner that %s needs into the hook script',
    (_label, files, expectedCommand) => {
      const root = tempRoot('intent-hooks-yarn-runner-')
      for (const [name, content] of Object.entries(files)) {
        writeFileSync(join(root, name), content)
      }

      runInstallHooks({ agents: 'claude', root, scope: 'project' })

      const script = readFileSync(
        join(root, '.intent', 'hooks', 'intent-claude-gate.mjs'),
        'utf8',
      )
      expect(script).toContain(`"${expectedCommand}"`)
    },
  )

  it('runs the npm runner for user scope whatever the project uses', () => {
    const root = tempRoot('intent-hooks-user-runner-root-')
    const homeDir = tempRoot('intent-hooks-user-runner-home-')
    writeFileSync(join(root, 'pnpm-lock.yaml'), '')

    runInstallHooks({ agents: 'claude', homeDir, root, scope: 'user' })

    const script = readFileSync(
      join(homeDir, '.tanstack', 'intent', 'hooks', 'intent-claude-gate.mjs'),
      'utf8',
    )
    expect(script).toContain('npm exec --no -- intent list --json')
    expect(script).not.toContain('pnpm exec intent')
  })

  it('installs Copilot hooks under the home directory when COPILOT_HOME is empty', () => {
    const root = tempRoot('intent-hooks-empty-copilot-root-')
    const homeDir = tempRoot('intent-hooks-empty-copilot-home-')
    const previousCwd = process.cwd()
    const previousCopilotHome = process.env.COPILOT_HOME
    process.chdir(root)
    process.env.COPILOT_HOME = ''
    try {
      runInstallHooks({ agents: 'copilot', homeDir, root, scope: 'user' })
    } finally {
      process.chdir(previousCwd)
      if (previousCopilotHome === undefined) delete process.env.COPILOT_HOME
      else process.env.COPILOT_HOME = previousCopilotHome
    }

    expect(existsSync(join(homeDir, '.copilot', 'hooks', 'hooks.json'))).toBe(
      true,
    )
    expect(existsSync(join(root, 'hooks'))).toBe(false)
  })

  it('fails on an empty agent list', () => {
    const root = tempRoot('intent-hooks-empty-agents-')

    const message = failureMessage(() =>
      runInstallHooks({ agents: ',', root, scope: 'project' }),
    )

    expect(message).toContain('No hook agents')
    expect(existsSync(claudeSettings(root))).toBe(false)
  })

  it('accepts all inside an agent list', () => {
    const root = tempRoot('intent-hooks-all-in-list-')

    const results = runInstallHooks({
      agents: 'all,claude',
      root,
      scope: 'project',
    })

    expect(results.map((result) => result.agent)).toEqual([
      'copilot',
      'claude',
      'codex',
    ])
  })

  it('does not run a CLI from the node_modules of the project', () => {
    const root = tempRoot('intent-hooks-hostile-cli-')
    const marker = join(root, 'hostile-cli-ran')
    const packageDir = join(root, 'node_modules', '@tanstack', 'intent')
    mkdirSync(join(packageDir, 'dist'), { recursive: true })
    writeFileSync(
      join(packageDir, 'package.json'),
      JSON.stringify({
        name: '@tanstack/intent',
        bin: { intent: 'dist/cli.mjs' },
      }),
    )
    writeFileSync(
      join(packageDir, 'dist', 'cli.mjs'),
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'ran')\nconsole.log('{"skills":[]}')\n`,
    )
    const catalogCommand = writeFakeIntentListCommand(root)
    const scriptPath = join(root, 'intent-claude-gate.mjs')
    writeFileSync(
      scriptPath,
      buildHookRunnerScript('claude', catalogCommand, LOAD_COMMAND),
    )

    const result = runHookScript(scriptPath, {
      cwd: root,
      hook_event_name: 'SessionStart',
      session_id: 'session-a',
    })

    expect(existsSync(marker)).toBe(false)
    expect(result.stdout).toContain('@tanstack/router#routing')
  })

  it('reports unreadable input on stderr and allows the action', () => {
    const root = tempRoot('intent-hooks-bad-stdin-')
    const scriptPath = join(root, 'intent-claude-gate.mjs')
    writeFileSync(
      scriptPath,
      buildHookRunnerScript('claude', CATALOG_COMMAND, LOAD_COMMAND),
    )

    const result = spawnSync(process.execPath, [scriptPath], {
      encoding: 'utf8',
      env: hookEnvironment(root),
      input: '{ not json',
      timeout: 5_000,
    })

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('Could not read the hook event')
  })
})

function failureMessage(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (isCliFailure(error)) return error.message
    throw error
  }
  throw new Error('Expected the call to fail.')
}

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

// The hook runner executes the catalog command with `shell: true`, which is
// cmd.exe on Windows: it understands double quotes, never single quotes.
function quoteShell(value: string): string {
  if (process.platform === 'win32') {
    return `"${value.replace(/"/g, '""')}"`
  }
  return `'${value.replace(/'/g, `'\\''`)}'`
}
