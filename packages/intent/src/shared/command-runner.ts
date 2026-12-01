import type { PackageManager } from './types.js'

/** A package manager, with Yarn 2 and later told apart from Yarn 1. */
export type IntentRunner = PackageManager | 'yarn-berry'

const runnerByPackageManager: Record<IntentRunner, string> = {
  bun: 'bunx --no-install --package @tanstack/intent intent',
  npm: 'npm exec --no -- intent',
  pnpm: 'pnpm exec intent',
  unknown: 'npm exec --no -- intent',
  // Yarn 1 prints a banner and a "Done" line on stdout unless --silent is set,
  // and takes --json for itself unless the arguments follow `--`.
  yarn: 'yarn --silent exec -- intent',
  // Yarn 2 and later reject --silent for exec, print no banner, and pass the
  // arguments after the command name to the program.
  'yarn-berry': 'yarn exec intent',
}

/** Use argument arrays for discovered identifiers; strings are trusted templates. */
export function formatIntentCommand(
  packageManager: IntentRunner,
  args: string | ReadonlyArray<string>,
): string {
  const command = runnerByPackageManager[packageManager]
  const trimmedArgs =
    typeof args === 'string'
      ? args.trim()
      : args
          .map((arg) => {
            if (
              arg === '' ||
              arg.startsWith('#') ||
              /[^a-zA-Z0-9_./@#-]/.test(arg)
            ) {
              // JSON.stringify escapes control characters, so the refused
              // identifier cannot rewrite the terminal line that reports it.
              const refused = JSON.stringify(arg)
              throw new Error(
                `Cannot generate an Intent command for ${refused}: identifiers must contain only letters, numbers, underscores, dots, slashes, @, #, and hyphens, and cannot start with #.`,
              )
            }
            return arg
          })
          .join(' ')
  return trimmedArgs ? `${command} ${trimmedArgs}` : command
}
