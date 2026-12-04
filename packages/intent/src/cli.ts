#!/usr/bin/env node

import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { cac } from 'cac'
import { fail, isCliFailure } from './shared/cli-error.js'
import type { CAC } from 'cac'
import type { ExcludeCommandOptions } from './commands/exclude.js'
import type { HooksInstallCommandOptions } from './commands/hooks/command.js'
import type {
  InstallCommandOptions,
  InstallCommandRuntime,
} from './commands/install/command.js'
import type { ListCommandOptions } from './commands/list.js'
import type { LoadCommandOptions } from './commands/load.js'
import type {
  MaintainerCommandOptions,
  MaintainerCommandRuntime,
} from './commands/maintainer.js'
import type { RepairCommandOptions } from './commands/repair.js'
import type { ReviewCommandOptions } from './commands/review.js'
import type { StaleCommandOptions } from './commands/stale.js'
import type { ValidateCommandOptions } from './commands/validate.js'

function createCli(
  runtime: InstallCommandRuntime & MaintainerCommandRuntime,
): CAC {
  const cli = cac('intent')
  cli.usage('<command> [options]\n  $ intent --version')

  cli
    .command(
      'list',
      'Discover intent-enabled packages from the project or workspace',
    )
    .usage(
      'list [--json] [--debug] [--global] [--global-only] [--show-hidden] [--why] [--no-notices]',
    )
    .option('--json', 'Output JSON')
    .option('--debug', 'Print discovery debug details to stderr')
    .option('--global', 'Include global packages after project packages')
    .option('--global-only', 'List global packages only')
    .option(
      '--show-hidden',
      'Show hidden skill sources not listed in intent.skills',
    )
    .option('--why', 'Explain why each skill is available or blocked')
    .option('--no-notices', 'Suppress non-critical notices on stderr')
    .example('list')
    .example('list --json')
    .example('list --global')
    .example('list --why --show-hidden')
    .action(async (options: ListCommandOptions) => {
      const { runListCommand } = await import('./commands/list.js')
      await runListCommand(options)
    })

  cli
    .command(
      'exclude [action] [pattern]',
      'Manage package.json intent.exclude entries',
    )
    .usage('exclude [list|add|remove] [pattern] [--json]')
    .option('--json', 'Output JSON list of configured exclude patterns')
    .example('exclude')
    .example('exclude list --json')
    .example('exclude add @tanstack/router#experimental-*')
    .example('exclude remove @tanstack/router#experimental-*')
    .action(
      async (
        action: string | undefined,
        pattern: string | undefined,
        options: ExcludeCommandOptions,
      ) => {
        const { runExcludeCommand } = await import('./commands/exclude.js')
        await runExcludeCommand(action, pattern, options)
      },
    )

  cli
    .command('load [use]', 'Load a compact skill use and print its SKILL.md')
    .usage('load <use> [--path] [--json] [--debug] [--global] [--global-only]')
    .option('--path', 'Print the resolved skill path instead of file content')
    .option('--json', 'Output JSON')
    .option('--debug', 'Print resolution debug details to stderr')
    .option('--global', 'Load from project packages, then global packages')
    .option('--global-only', 'Load from global packages only')
    .example('load @tanstack/query#core')
    .example('load @tanstack/query#core --path')
    .action(async (use: string | undefined, options: LoadCommandOptions) => {
      const { runLoadCommand } = await import('./commands/load.js')
      await runLoadCommand(use, options)
    })

  cli
    .command('meta [name]', 'List meta-skills, or print one by name')
    .usage('maintainer meta [name]')
    .example('maintainer meta')
    .example('maintainer meta generate-skill')
    .action(async (name?: string) => {
      const [{ getMetaDir }, { runMetaCommand }] = await Promise.all([
        import('./commands/support.js'),
        import('./commands/meta.js'),
      ])
      runMetaCommand(name, getMetaDir())
    })

  cli
    .command(
      'repair [dir]',
      'Plan conservative skill repairs without full validation',
    )
    .usage('maintainer repair [dir] [--write | --patch | --json]')
    .option('--write', 'Apply unambiguous frontmatter repairs')
    .option('--json', 'Output the repair report as JSON')
    .option('--patch', 'Print a reviewable patch without editing skill files')
    .action(async (dir: string | undefined, options: RepairCommandOptions) => {
      const { runRepairCommand } = await import('./commands/repair.js')
      await runRepairCommand(dir, options)
    })

  cli
    .command('validate [dir]', 'Validate skill files')
    .usage(
      'maintainer validate [dir] [--github-summary] [--fix] [--check] [--patch] [--set-version <version>]',
    )
    .option('--github-summary', 'Write a GitHub Actions step summary')
    .option('--fix', 'Rewrite fixable SKILL.md frontmatter issues')
    .option(
      '--patch',
      'Print a reviewable patch of repairs and example splits without validating',
    )
    .option(
      '--check',
      'Fail if fixable SKILL.md frontmatter issues would be rewritten',
    )
    .option(
      '--set-version <version>',
      'Set metadata.library_version on matched skills, then validate',
    )
    .example('maintainer validate')
    .example('maintainer validate packages/query/skills')
    .example('maintainer validate packages/query/skills --set-version 5.62.0')
    .example('maintainer validate --patch > intent-repairs.patch')
    .action(
      async (dir: string | undefined, options: ValidateCommandOptions) => {
        const { runValidateCommand } = await import('./commands/validate.js')
        await runValidateCommand(dir, options)
      },
    )

  cli
    .command(
      'install',
      'Create or update skill loading guidance in an agent config file',
    )
    .usage(
      'install [--maintainer] [--review] [--map] [--dry-run] [--print-prompt] [--global] [--global-only] [--no-notices]',
    )
    .option(
      '--maintainer',
      'Enable library skill authoring and maintenance in agent instructions',
    )
    .option('--review', 'Review and change skill permissions interactively')
    .option('--map', 'Write explicit skill-to-task mappings')
    .option('--dry-run', 'Print the generated block without writing')
    .option(
      '--print-prompt',
      'Print the legacy agent setup prompt instead of writing',
    )
    .option(
      '--global',
      'With --map, include global packages after project packages',
    )
    .option(
      '--global-only',
      'With --map, install mappings from global packages only',
    )
    .option('--no-notices', 'Suppress non-critical notices on stderr')
    .example('install')
    .example('install --maintainer')
    .example('install --review')
    .example('install --map')
    .example('install --dry-run')
    .example('install --print-prompt')
    .example('install --map --global')
    .action(async (options: InstallCommandOptions) => {
      const [{ scanIntentsOrFail }, { runInstallCommand }] = await Promise.all([
        import('./commands/support.js'),
        import('./commands/install/command.js'),
      ])
      await runInstallCommand(options, scanIntentsOrFail, runtime)
    })

  cli
    .command(
      'hooks [action]',
      'Manage agent hooks that surface and enforce skill loading',
    )
    .usage(
      'hooks install [--scope project|user] [--agents copilot,claude,codex|all]',
    )
    .option('--scope <scope>', 'Hook install scope: project or user')
    .option('--agents <agents>', 'Hook agents: copilot,claude,codex, or all')
    .example('hooks install')
    .example('hooks install --scope user --agents copilot')
    .action(
      async (
        action: string | undefined,
        options: HooksInstallCommandOptions,
      ) => {
        if (action !== 'install') {
          fail('Unknown hooks action: expected install.')
        }

        const { runHooksInstallCommand } =
          await import('./commands/hooks/command.js')
        runHooksInstallCommand(options)
      },
    )

  cli
    .command(
      'maintainer <action> [name]',
      'Set up, author, synchronize, and check library skills',
    )
    .usage(
      'maintainer <setup|add|meta|validate|remove|status|sync|review|check|stale> [name] [options]',
    )
    .option(
      '--artifacts <directory>',
      'Established planning directory, relative to the repository root',
    )
    .option(
      '--package <directory>',
      'Owning package directory, relative to the repository root',
    )
    .option('--path <path>', 'Skill path relative to the owning package')
    .option('--domain <slug>', 'Domain for a new skill')
    .option(
      '--distribution <mode>',
      'Repository distribution: repo for selected public skills, none to opt out',
    )
    .option(
      '--repository <owner/repo>',
      'GitHub repository for skill distribution',
    )
    .option('--plugin-name <name>', 'Name for the generated skill plugin')
    .option(
      '--skill <name>',
      'Skill to distribute from the repository; repeat to select more',
    )
    .option('--description <text>', 'Activation description for a new skill')
    .option(
      '--source <path>',
      'Source evidence path; repeat for multiple paths',
    )
    .option(
      '--requires <name>',
      'Prerequisite skill; repeat for multiple skills',
    )
    .option(
      '--task <text>',
      'Developer task a new skill covers; repeat for multiple tasks',
    )
    .option('--base <ref>', 'Git revision to review against')
    .option(
      '--interactive',
      'Inspect and record maintainer review outcomes in a terminal',
    )
    .option(
      '--unchanged <reason>',
      'Record every pending review item as reviewed with no guidance change',
    )
    .option(
      '--updated <reason>',
      'Record every pending review item as reviewed with updated guidance',
    )
    .option('--json', 'Output status or review as JSON')
    .option(
      '--record <file>',
      'Record outcomes from an annotated review report',
    )
    .option('--check', 'Exit nonzero if any review items remain')
    .option('--github-review', 'Write GitHub Actions review reminder files')
    .option('--package-label <label>', 'Package label for the review reminder')
    .option('--github-summary', 'Write a GitHub Actions step summary for check')
    .example('maintainer setup')
    .example(
      'maintainer add caching --domain queries --description "Use when caching queries." --source "src/**"',
    )
    .example('maintainer remove caching')
    .example('maintainer status --json')
    .example('maintainer sync')
    .example('maintainer review --json')
    .example(
      'maintainer review --unchanged "internal refactor, public API unchanged"',
    )
    .example('maintainer review --interactive')
    .example('maintainer check --base origin/main')
    .example('maintainer check --base origin/main --github-summary')
    .action(
      async (
        action: string,
        name: string | undefined,
        options: MaintainerCommandOptions,
      ) => {
        const { runMaintainerCommand } =
          await import('./commands/maintainer.js')
        await runMaintainerCommand(action, name, options, runtime)
      },
    )

  cli
    .command(
      'review [dir]',
      'Review first-party skills against actual Git source changes',
    )
    .usage(
      'review [dir] [--base <ref>] [--json] [--check] [--record <file>] [--github-review]',
    )
    .option(
      '--base <ref>',
      'Compare against this commit instead of the recorded baseline or HEAD',
    )
    .option('--json', 'Print revision-bound review evidence as JSON')
    .option('--check', 'Exit nonzero if any review items remain')
    .option(
      '--record <file>',
      'Record justified outcomes from an annotated JSON report',
    )
    .option('--github-review', 'Write GitHub Actions review reminder files')
    .option('--package-label <label>', 'Package label for the review reminder')
    .example('review')
    .example('review --base origin/main --json')
    .example('review --record review.json')
    .action(async (dir: string | undefined, options: ReviewCommandOptions) => {
      const { runReviewCommand } = await import('./commands/review.js')
      runReviewCommand(dir, options)
    })

  cli
    .command(
      'stale [dir]',
      'Check skills for staleness in the current package or workspace',
    )
    .usage('maintainer stale [dir] [--json] [--check] [--github-review]')
    .option('--json', 'Output JSON')
    .option('--check', 'Exit 1 when any skill needs review')
    .option('--github-review', 'Write GitHub Actions review PR files')
    .option('--package-label <label>', 'Fallback package label for review PRs')
    .example('maintainer stale')
    .example('maintainer stale packages/query')
    .example('maintainer stale --json')
    .example('maintainer stale --check')
    .action(
      async (targetDir: string | undefined, options: StaleCommandOptions) => {
        const [{ resolveStaleTargets }, { runStaleCommand }] =
          await Promise.all([
            import('./commands/support.js'),
            import('./commands/stale.js'),
          ])
        await runStaleCommand(targetDir, options, resolveStaleTargets)
      },
    )

  cli
    .command(
      'edit-package-json',
      'Update package.json files so skills are published',
    )
    .usage('edit-package-json')
    .action(async () => {
      const { runEditPackageJsonAll } = await import('./setup/index.js')
      runEditPackageJsonAll(process.cwd())
    })

  cli
    .command(
      'setup',
      'Copy Intent CI workflow templates into .github/workflows/',
    )
    .usage('setup')
    .action(async () => {
      const [{ getMetaDir }, { runSetupGithubActions }] = await Promise.all([
        import('./commands/support.js'),
        import('./setup/index.js'),
      ])
      runSetupGithubActions(process.cwd(), getMetaDir())
    })

  cli
    .command(
      'setup-github-actions',
      'Copy Intent CI workflow templates into .github/workflows/',
    )
    .usage('setup-github-actions')
    .action(async () => {
      const [{ getMetaDir }, { runSetupGithubActions }] = await Promise.all([
        import('./commands/support.js'),
        import('./setup/index.js'),
      ])
      runSetupGithubActions(process.cwd(), getMetaDir())
    })

  cli
    .command('help [command]', 'Display help for a command')
    .action((commandName?: string) => {
      if (!commandName) {
        // cli.outputHelp() prints the matched command, which here is `help`.
        cli.globalCommand.outputHelp()
        return
      }

      const command = cli.commands.find((candidate) =>
        candidate.isMatched(commandName),
      )

      if (!command) {
        fail(`Unknown command: ${commandName}`)
      }

      command.outputHelp()
    })

  cli.help()

  return cli
}

// cac turns numeric-looking values into numbers, which drops the leading zeros
// of an abbreviated commit id and the form of a version such as 1.10. Both
// options name text, so read their original strings from the argument list.
const textOptionFlags = { base: '--base', setVersion: '--set-version' }

function restoreTextOptions(
  options: Record<string, unknown>,
  argv: Array<string>,
): void {
  const terminator = argv.indexOf('--')
  const optionArgs = terminator === -1 ? argv : argv.slice(0, terminator)
  for (const [key, flag] of Object.entries(textOptionFlags)) {
    const parsed = options[key]
    if (typeof parsed !== 'number') continue
    for (const [index, arg] of optionArgs.entries()) {
      const original =
        arg === flag
          ? optionArgs[index + 1]
          : arg.startsWith(`${flag}=`)
            ? arg.slice(flag.length + 1)
            : undefined
      if (original === undefined || Number(original) !== parsed) continue
      options[key] = original
      break
    }
  }
}

// These maintainer actions are the top-level commands of the same name, so
// `maintainer validate` runs exactly what `validate` ran.
const topLevelMaintainerActions = new Set([
  'meta',
  'validate',
  'repair',
  'stale',
])

const legacyCommands = new Set([
  ...topLevelMaintainerActions,
  'review',
  'setup-github-actions',
])

export async function main(
  argv: Array<string> = process.argv.slice(2),
  runtime: InstallCommandRuntime & MaintainerCommandRuntime = {},
) {
  try {
    if (argv[0] === '--version') {
      console.log(
        JSON.parse(
          readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
        ).version,
      )
      return 0
    }

    const cli = createCli(runtime)

    if (argv[0] === 'maintainer') {
      const { maintainerActions, maintainerHelp } =
        await import('./commands/maintainer-help.js')
      const action = argv[1]
      const wantsHelp = argv
        .slice(1)
        .some((arg) => arg === '--help' || arg === '-h')
      if (action === undefined) {
        console.log(maintainerHelp())
        return 1
      }
      if (wantsHelp) {
        // `in` also matches inherited names such as `toString`.
        const knownAction = Object.hasOwn(maintainerActions, action)
          ? action
          : undefined
        const help = maintainerHelp(knownAction)
        console.log(help)
        return 0
      }
      if (topLevelMaintainerActions.has(action)) argv = argv.slice(1)
    }

    // Old names still run but stay out of help: the reusable workflows call
    // the maintainer commands on whatever Intent version a repository pins,
    // and setup-github-actions is the old name of setup.
    if (!legacyCommands.has(argv[0] ?? ''))
      cli.commands = cli.commands.filter(
        (command) => !legacyCommands.has(command.name),
      )

    if (argv.length === 0) {
      cli.outputHelp()
      return 0
    }

    // cac parses argv once per registered command, so give it only the one being run
    const { commands } = cli
    const matched = commands.filter((command) => command.isMatched(argv[0]!))
    if (matched.length > 0) cli.commands = matched
    // cac expects process.argv format: first two entries (binary + script) are ignored
    cli.parse(['intent', 'intent', ...argv], { run: false })
    cli.commands = commands
    restoreTextOptions(cli.options, argv)

    if (cli.options.help) {
      return 0
    }

    if (!cli.matchedCommand) {
      const unknownCommand = cli.args[0]
      if (unknownCommand !== undefined) {
        console.error(`Unknown command: ${unknownCommand}`)
      }
      cli.outputHelp()
      return 1
    }

    await cli.runMatchedCommand()
    return 0
  } catch (err) {
    if (isCliFailure(err) || err instanceof Error) {
      console.error(err.message)
      return 1
    }

    throw err
  }
}

export function isMainModule(
  metaUrl: string,
  argvPath: string | undefined,
  realpath: (path: string) => string = realpathSync,
): boolean {
  if (argvPath === undefined) {
    return false
  }
  try {
    return fileURLToPath(metaUrl) === realpath(argvPath)
  } catch {
    return false
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const exitCode = await main()
  // process.exit() drops output still queued on a pipe, so let the process end
  // by itself. A command may have set a failing process.exitCode: keep it.
  if (exitCode !== 0) process.exitCode = exitCode
}
