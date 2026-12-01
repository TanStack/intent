import { dirname, relative, resolve } from 'node:path'
import { isCI } from 'std-env'
import { resolveProjectContext } from '../core/project-context.js'
import { createIntentFsCache } from '../discovery/fs-cache.js'
import { fail } from '../shared/cli-error.js'
import { errorMessage } from '../shared/guards.js'
import {
  planSetupRecords,
  readRecord,
  resolveMaintainerProject,
} from '../maintainer/project.js'
import { addSkill, planAddSkills } from '../maintainer/add.js'
import { findExistingSkills } from '../maintainer/existing.js'
import { retireSkill } from '../maintainer/remove.js'
import { planMaintainerSync } from '../maintainer/sync.js'
import { withMaintainerLock, writeChanges } from '../maintainer/files.js'
import { createReview, recordPendingReview } from '../review/review.js'
import {
  planDistributionChoice,
  readDistribution,
} from '../maintainer/distribution.js'
import { planSetupGithubActions } from '../setup/index.js'
import { detectPackageManager } from '../discovery/package-manager.js'
import { appendGithubSummary, getMetaDir } from './support.js'
import {
  buildMaintainerGuidanceBlock,
  planIntentSkillsBlock,
} from './install/guidance.js'
import type { DistributionOptions } from '../maintainer/distribution.js'
import type { ReviewPrompts } from '../review/interactive.js'

export interface MaintainerCommandRuntime {
  isTTY?: boolean
  isCI?: boolean
  reviewPrompts?: ReviewPrompts
}

const optionHelp = {
  artifacts: [
    '--artifacts <directory>',
    'Planning record directory, relative to the repository root',
  ],
  package: [
    '--package <directory>',
    'Owning package directory, relative to the repository root (default: the package that owns the current directory)',
  ],
  path: ['--path <path>', 'Skill path relative to the owning package'],
  domain: ['--domain <slug>', 'Task domain for the skill'],
  distribution: [
    '--distribution <mode>',
    'repo to distribute selected skills from the repository, none to opt out',
  ],
  repository: [
    '--repository <owner/repo>',
    'GitHub repository for distribution',
  ],
  pluginName: ['--plugin-name <name>', 'Name for the generated skill plugin'],
  skill: ['--skill <name>', 'Skill to distribute; repeat to select more'],
  description: [
    '--description <text>',
    'Activation description for a new skill',
  ],
  source: ['--source <path>', 'Source evidence path; repeat for more'],
  requires: ['--requires <name>', 'Prerequisite skill; repeat for more'],
  task: ['--task <text>', 'Developer task the skill covers; repeat for more'],
  base: ['--base <ref>', 'Git revision to review against'],
  interactive: ['--interactive', 'Inspect and record outcomes in a terminal'],
  unchanged: [
    '--unchanged <reason>',
    'Record every pending item as reviewed with no guidance change',
  ],
  updated: [
    '--updated <reason>',
    'Record every pending item as reviewed with updated guidance',
  ],
  json: ['--json', 'Print JSON instead of text'],
  record: ['--record <file>', 'Record outcomes from an annotated JSON report'],
  githubSummary: [
    '--github-summary',
    'Write a GitHub Actions step summary when GITHUB_STEP_SUMMARY is set',
  ],
} satisfies Record<string, [flag: string, description: string]>

type MaintainerOption = keyof typeof optionHelp

interface MaintainerAction {
  usage: string
  summary: string
  writes: string
  options: Array<MaintainerOption>
}

// Ordered as a maintainer runs them. `maintainer --help` prints this table and
// `maintainer <action> --help` prints one entry.
export const maintainerActions: Record<string, MaintainerAction> = {
  setup: {
    usage: 'maintainer setup [--distribution repo|none] [options]',
    summary:
      'Initialize planning records, register existing skills, install agent instructions and CI.',
    writes:
      'skill_tree.yaml, domain_map.yaml, skill_spec.md (registering any SKILL.md under skills/ that is not yet recorded), the intent-maintainer block in AGENTS.md (or the existing agent instruction file), and .github/workflows/check-skills.yml when it does not exist.',
    options: ['artifacts', 'distribution', 'repository', 'pluginName', 'skill'],
  },
  add: {
    usage:
      'maintainer add <name> --domain <slug> [--description <text> --source <path>...] [options]',
    summary: 'Create a skill skeleton or register an existing SKILL.md.',
    writes:
      'skills/<name>/SKILL.md beside the owning package, plus its entries in skill_tree.yaml, domain_map.yaml, and skill_spec.md.',
    options: [
      'artifacts',
      'package',
      'path',
      'domain',
      'description',
      'source',
      'requires',
      'task',
    ],
  },
  remove: {
    usage: 'maintainer remove <name> [--package <directory>]',
    summary: 'Retire a registered skill without deleting its guidance.',
    writes:
      'The entry status in skill_tree.yaml and a note in skill_spec.md. Delete the SKILL.md yourself once its guidance is no longer needed.',
    options: ['artifacts', 'package'],
  },
  status: {
    usage: 'maintainer status [--json] [--base <ref>]',
    summary: 'Report authoring gaps, files to sync, and pending reviews.',
    writes: 'Nothing.',
    options: ['artifacts', 'base', 'json'],
  },
  sync: {
    usage: 'maintainer sync',
    summary:
      'Align the skill tree and package metadata with SKILL.md frontmatter.',
    writes:
      'skill_tree.yaml, package.json keywords and files, and generated distribution files when repository distribution is selected.',
    options: ['artifacts'],
  },
  review: {
    usage:
      'maintainer review [--unchanged <reason> | --updated <reason> | --json | --interactive | --record <report.json>] [--base <ref>]',
    summary: 'Find guidance affected by Git changes and record outcomes.',
    writes: '.intent/review-state.json when recording; nothing otherwise.',
    options: ['base', 'unchanged', 'updated', 'json', 'record', 'interactive'],
  },
  check: {
    usage: 'maintainer check [--base <ref>] [--github-summary]',
    summary:
      'Fail when authoring issues, stale generated files, or pending reviews remain.',
    writes: 'Nothing. Use it as the CI gate.',
    options: ['artifacts', 'base', 'githubSummary'],
  },
}

export function maintainerHelp(action?: string): string {
  const lines: Array<string> = []
  const entries = action
    ? [[action, maintainerActions[action]!] as const]
    : Object.entries(maintainerActions)
  if (!action) {
    lines.push(
      'Usage: intent maintainer <action> [options]',
      '',
      'Run the actions in this order. Each one is safe to rerun.',
      '',
    )
  }
  for (const [name, entry] of entries) {
    lines.push(`${action ? 'Usage: intent ' : `${name}: `}${entry.usage}`)
    lines.push(`  ${entry.summary}`)
    lines.push(`  Writes: ${entry.writes}`)
    if (action) {
      lines.push('', 'Options:')
      for (const key of entry.options) {
        const [flag, description] = optionHelp[key]
        lines.push(`  ${flag.padEnd(28)} ${description}`)
      }
    } else lines.push('')
  }
  if (!action)
    lines.push(
      'Run intent maintainer <action> --help for the options of one action.',
    )
  return lines.join('\n')
}

const reviewItemLabels = {
  skill: 'Review skill',
  planning: 'Review planning records',
  source: 'Review unmapped change',
}

function kebab(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
}

export interface MaintainerCommandOptions extends DistributionOptions {
  artifacts?: string
  package?: string
  path?: string
  domain?: string
  description?: string
  source?: string | Array<string>
  requires?: string | Array<string>
  task?: string | Array<string>
  base?: string
  json?: boolean
  record?: string
  interactive?: boolean
  unchanged?: string
  updated?: string
  githubSummary?: boolean
}

const repeatableOptions: ReadonlyArray<string> = [
  'source',
  'requires',
  'task',
  'skill',
]

// Shell completion appends a slash and people type `./`; both spellings name
// the same repository-relative directory. Only one of each is removed, so
// `packages/b//` stays an unsafe path.
function directoryOption(value: string): string {
  return value.replace(/(.)\/$/, '$1').replace(/^\.\/(?=.)/, '')
}

// An explicit --package is repository-relative. Without one, a command run from
// inside a workspace member registers the skill with that member instead of
// silently placing it at the repository root.
function inferOwningPackage(
  root: string,
  explicit: string | undefined,
): string | undefined {
  if (explicit !== undefined) return explicit
  const { packageRoot } = resolveProjectContext({ cwd: process.cwd() })
  if (!packageRoot || packageRoot === root) return undefined
  const owner = relative(root, packageRoot).replaceAll('\\', '/')
  if (!owner || owner === '..' || owner.startsWith('../')) return undefined
  return owner
}

export async function runMaintainerCommand(
  action: string,
  name: string | undefined,
  options: MaintainerCommandOptions,
  runtime: MaintainerCommandRuntime = {},
): Promise<void> {
  const allowed: ReadonlyArray<string> | undefined =
    maintainerActions[action]?.options
  if (!allowed) {
    const actions = Object.keys(maintainerActions)
    fail(
      `Unknown maintainer action: ${action}. Expected ${actions.slice(0, -1).join(', ')}, or ${actions.at(-1)}.`,
    )
  }
  if (name !== undefined && action !== 'add' && action !== 'remove')
    fail(`maintainer ${action} does not take a skill name.`)
  for (const key of Object.keys(options)) {
    if (key !== '--' && !allowed.includes(key))
      fail(
        `--${kebab(key)} is not supported by maintainer ${action}. Run intent maintainer ${action} --help for its options.`,
      )
  }
  // The parser collects a repeated flag into an array, which the code below
  // would read as one string.
  for (const [key, value] of Object.entries(options)) {
    if (key === '--' || repeatableOptions.includes(key)) continue
    if (Array.isArray(value))
      fail(`--${kebab(key)} takes one value, but it was given more than once.`)
  }
  if (action === 'review') {
    const oneShot =
      options.unchanged !== undefined
        ? ('no-change' as const)
        : options.updated !== undefined
          ? ('updated' as const)
          : undefined
    if (oneShot) {
      if (
        (options.unchanged !== undefined && options.updated !== undefined) ||
        options.interactive ||
        options.json ||
        options.record
      )
        fail(
          '--unchanged and --updated record every pending item at once and cannot be combined with each other, --interactive, --json, or --record.',
        )
      const reason = options.unchanged ?? options.updated
      if (typeof reason !== 'string' || !reason.trim())
        fail(
          `--${oneShot === 'no-change' ? 'unchanged' : 'updated'} needs a reason.`,
        )
      const count = recordPendingReview(
        process.cwd(),
        options.base,
        oneShot,
        reason,
      )
      console.log(`Recorded ${count} review outcome(s) as ${oneShot}.`)
      return
    }
    if (options.interactive) {
      if (options.json || options.record)
        fail('--interactive cannot be combined with --json or --record.')
      if (
        (runtime.isCI ?? isCI) ||
        !(runtime.isTTY ?? (process.stdin.isTTY && process.stdout.isTTY))
      )
        fail(
          'Interactive review requires a human terminal outside CI. Use --json for a report or maintainer check for a CI gate.',
        )
      const { runInteractiveReview } = await import('../review/interactive.js')
      const prompts =
        runtime.reviewPrompts ??
        (await import('../review/prompts.js')).createReviewPrompts()
      await runInteractiveReview(process.cwd(), options.base, prompts)
      return
    }
    const { runReviewCommand } = await import('./review.js')
    runReviewCommand(undefined, options)
    return
  }
  const artifacts =
    options.artifacts === undefined
      ? undefined
      : directoryOption(options.artifacts)
  const explicitPackage =
    options.package === undefined ? undefined : directoryOption(options.package)
  const project = resolveMaintainerProject(process.cwd(), artifacts)
  if (['setup', 'add', 'remove', 'sync'].includes(action)) {
    await withMaintainerLock(project.root, () => {
      if (action === 'setup') {
        const fsCache = createIntentFsCache()
        const checked = new Set<string>()
        const created = planSetupRecords(project, fsCache, checked)
        const existing = findExistingSkills(project, created, fsCache, checked)
        const candidates = existing.filter((skill) => !skill.problems.length)
        const registered = planAddSkills(
          project,
          candidates.map((skill) => ({
            name: skill.name,
            frontmatter: skill.frontmatter,
            options: {
              package: skill.package || undefined,
              path: skill.path,
              domain: skill.domain,
            },
          })),
          created,
          (index, error) => {
            const candidate = candidates[index]!
            // A blank domain only comes from a domain_map.yaml entry, and
            // setup has no --domain flag to point the maintainer at.
            candidate.problems.push(
              candidate.domain.trim()
                ? errorMessage(error)
                : `Set a non-empty domain for ${candidate.name} in ${project.artifacts}/domain_map.yaml, then run intent maintainer setup again.`,
            )
          },
          fsCache,
          checked,
        )
        const distributionChange = planDistributionChoice(
          project,
          options,
          registered.changes,
        )
        const workflow = planSetupGithubActions(
          project.root,
          getMetaDir(),
          project.artifacts,
        )
        const guidance = planIntentSkillsBlock({
          ...buildMaintainerGuidanceBlock(detectPackageManager(project.root)),
          root: project.root,
          namespace: 'intent-maintainer',
          skipWhenEmpty: false,
        })
        const changes = [
          ...registered.changes,
          distributionChange,
          ...workflow.changes,
          guidance.change,
        ].filter((change) => change !== undefined)
        writeChanges(project.root, [
          ...new Map(changes.map((change) => [change.path, change])).values(),
        ])
        for (const message of workflow.messages) console.log(message)
        console.log(
          `Maintainer records: ${project.artifacts} (${created.length} created).`,
        )
        console.log(
          'Next: intent maintainer add <name> --domain <domain> --description <activation> --source <path>. Use --package <directory> for a workspace package. Use intent meta generate-skill for the authoring procedure.',
        )
        for (const skill of existing)
          console.log(
            skill.problems.length
              ? `Skipped ${skill.id}: ${skill.problems.join(' ')}`
              : `Registered ${skill.id} (domain ${skill.domain}).`,
          )
        if (existing.some((skill) => skill.domain === 'uncategorized'))
          console.log(
            `Set a domain for uncategorized skills in ${project.artifacts}/skill_tree.yaml and domain_map.yaml.`,
          )
        const distribution = readDistribution(
          readRecord(project, 'skill_tree.yaml'),
        )
        console.log(
          distribution
            ? `Repository distribution: ${distribution.mode}. Run maintainer sync after authoring to update export metadata.`
            : 'Repository distribution: none (default). To also offer selected skills from the repository, run maintainer setup --distribution repo --skill <name> after authoring.',
        )
      } else if (action === 'add') {
        const owner = inferOwningPackage(project.root, explicitPackage)
        const added = addSkill(project, name, { ...options, package: owner })
        console.log(`Registered ${added.path}.`)
        console.log(`Updated: ${added.files.join(', ')}`)
        console.log(
          `Next: author the guidance with intent meta generate-skill, record its developer tasks in ${project.artifacts}/domain_map.yaml, then run intent maintainer sync, intent maintainer review, and intent maintainer check.`,
        )
      } else if (action === 'remove') {
        const retired = retireSkill(project, name, explicitPackage)
        console.log(`Retired ${name}.`)
        console.log(`Updated: ${retired.files.join(', ')}`)
        console.log(
          retired.exists
            ? `Delete ${retired.path} when its guidance is no longer needed, then run intent maintainer sync and intent maintainer review.`
            : 'Run intent maintainer sync and intent maintainer review.',
        )
      } else {
        const plan = planMaintainerSync(project)
        failWhenDistributionNotReady(plan.distribution.problems)
        writeChanges(project.root, plan.changes)
        if (plan.changes.length === 0) console.log('Nothing to synchronize.')
        for (const change of plan.changes)
          console.log(
            `Synchronized ${relative(project.root, change.path).replaceAll('\\', '/')}`,
          )
        for (const problem of plan.problems)
          console.log(`Remaining: ${problem}`)
        if (plan.distribution.commands.length)
          console.log('Consumers install the selected repository skills with:')
        for (const command of plan.distribution.commands)
          console.log(`  ${command}`)
      }
    })
    return
  }
  const plan = planMaintainerSync(project)
  const review = createReview(project.root, options.base)
  const status = {
    schemaVersion: 1,
    root: project.root,
    artifacts: project.artifacts,
    skills: plan.skills.map((path) =>
      relative(project.root, path).replaceAll('\\', '/'),
    ),
    staleFiles: plan.changes.map((change) =>
      relative(project.root, change.path).replaceAll('\\', '/'),
    ),
    problems: plan.problems,
    distribution: {
      mode: plan.distribution.mode,
      commands: plan.distribution.commands,
    },
    review,
  }
  if (options.json) {
    console.log(JSON.stringify(status, null, 2))
    failWhenDistributionNotReady(plan.distribution.problems)
    return
  }
  const validatedExamples = new Map<string, string>()
  let validation: unknown
  if (action === 'check') {
    const { runValidateCommand } = await import('./validate.js')
    // Include default workspace skills and any custom registered roots. Their errors land in
    // one report and one summary section, and the failure is rethrown after
    // the check summary below so the two sections keep their order.
    try {
      await runValidateCommand(
        undefined,
        { githubSummary: options.githubSummary },
        plan.skills.map((path) => dirname(dirname(path))),
        validatedExamples,
      )
    } catch (err) {
      validation = err
    }
  }
  const headline = `${status.skills.length} skill(s), ${status.staleFiles.length} file(s) to sync, ${status.problems.length} authoring issue(s), ${review.items.length} pending review item(s).`
  const examples =
    action === 'check'
      ? validatedExamples
      : await (
          await import('../validate/blocks.js')
        ).describeSkillExamples(
          project.root,
          review.items
            .filter((item) => item.kind === 'skill' && !item.problems.length)
            .map((item) => item.path),
        )
  const lines = [
    ...status.problems,
    ...status.staleFiles.map((path) => `Run intent maintainer sync: ${path}`),
    ...review.items.map((item) => {
      const detail = item.problems.length
        ? item.problems.join('; ')
        : item.changedFiles.length
          ? `changed ${item.changedFiles.join(', ')}`
          : 'no recorded review'
      const example = examples.get(
        action === 'check' ? resolve(project.root, item.path) : item.path,
      )
      return `${reviewItemLabels[item.kind]} ${item.path}: ${detail}${example ? `; ${example}` : ''}`
    }),
  ]
  console.log(headline)
  for (const line of lines) console.log(`  ${line}`)
  if (action === 'check') {
    if (options.githubSummary)
      writeGithubCheckSummary({
        headline,
        lines,
        validationFailed: validation !== undefined,
      })
    if (validation !== undefined) throw validation
    if (lines.length)
      fail(
        'Maintainer check failed. Resolve the authoring issues, run intent maintainer sync, and record review outcomes with intent maintainer review --unchanged <reason> or --updated <reason>, with --interactive, or by annotating a --json report and passing it to --record <report.json>.',
      )
    console.log(
      'Maintainer checks passed. Recorded conclusions still depend on the supplied review evidence.',
    )
    return
  }
  failWhenDistributionNotReady(plan.distribution.problems)
}

// The report lists every problem, but a distribution skill that is not ready
// still ends the command with a failure, as it did when planning threw.
function failWhenDistributionNotReady(problems: ReadonlyArray<string>): void {
  if (problems.length) fail(problems.join('\n'))
}

// The step summary repeats the console report, so a failing gate is readable
// from the PR checks tab without opening the job log. Validation writes its
// own section first when it runs with the same flag.
function writeGithubCheckSummary({
  headline,
  lines,
  validationFailed,
}: {
  headline: string
  lines: Array<string>
  validationFailed: boolean
}): void {
  const ok = lines.length === 0 && !validationFailed
  appendGithubSummary([
    '### Intent maintainer check',
    '',
    ok ? 'Maintainer check passed.' : 'Maintainer check failed.',
    '',
    '```text',
    headline,
    ...lines.map((line) => `  ${line}`),
    ...(validationFailed
      ? ['Skill validation failed; see the validation summary above.']
      : []),
    '```',
    '',
  ])
}
