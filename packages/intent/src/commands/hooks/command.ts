import { fail } from '../../shared/cli-error.js'
import {
  formatHookInstallResult,
  namesAgentsExplicitly,
  runInstallHooks,
} from '../../hooks/install.js'

export interface HooksInstallCommandOptions {
  agents?: string
  scope?: string
}

export function runHooksInstallCommand(
  options: HooksInstallCommandOptions,
): void {
  const results = runInstallHooks({
    agents: options.agents,
    root: process.cwd(),
    scope: options.scope,
  })

  for (const result of results) {
    console.log(formatHookInstallResult(result))
  }

  // With --agents all a skip is expected: not every agent supports every scope.
  if (!namesAgentsExplicitly(options.agents)) return

  const notInstalled: Array<string> = []
  for (const result of results) {
    if (result.status === 'skipped') notInstalled.push(result.agent)
  }
  if (notInstalled.length > 0) {
    fail(`Intent hooks were not installed for: ${notInstalled.join(', ')}.`)
  }
}
