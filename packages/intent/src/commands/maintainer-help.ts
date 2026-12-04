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
  fix: ['--fix', 'Rewrite fixable SKILL.md frontmatter issues'],
  check: ['--check', 'Exit 1 when fixes or review items remain'],
  setVersion: [
    '--set-version <version>',
    'Set metadata.library_version on matched skills, then validate',
  ],
  write: ['--write', 'Apply unambiguous frontmatter repairs'],
  patch: ['--patch', 'Print a reviewable patch without editing skill files'],
  githubReview: ['--github-review', 'Write GitHub Actions review files'],
  packageLabel: [
    '--package-label <label>',
    'Package label for the GitHub Actions review files',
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
  meta: {
    usage: 'maintainer meta [name]',
    summary: 'List meta-skills, or print one by name.',
    writes: 'Nothing.',
    options: [],
  },
  validate: {
    usage:
      'maintainer validate [dir] [--fix | --check] [--set-version <version>] [--github-summary]',
    summary: 'Validate skill files and their code examples.',
    writes:
      'SKILL.md frontmatter with --fix or --set-version; nothing otherwise.',
    options: ['fix', 'check', 'setVersion', 'githubSummary'],
  },
  repair: {
    usage: 'maintainer repair [dir] [--write | --patch | --json]',
    summary: 'Plan conservative skill repairs without full validation.',
    writes: 'SKILL.md frontmatter with --write; nothing otherwise.',
    options: ['write', 'patch', 'json'],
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
      'maintainer review [dir] [--unchanged <reason> | --updated <reason> | --json | --interactive | --record <report.json> | --check | --github-review] [--base <ref>]',
    summary: 'Find guidance affected by Git changes and record outcomes.',
    writes:
      '.intent/review-state.json when recording, GitHub Actions review files with --github-review; nothing otherwise.',
    options: [
      'base',
      'unchanged',
      'updated',
      'json',
      'record',
      'interactive',
      'check',
      'githubReview',
      'packageLabel',
    ],
  },
  check: {
    usage: 'maintainer check [--base <ref>] [--github-summary]',
    summary:
      'Fail when authoring issues, stale generated files, or pending reviews remain.',
    writes: 'Nothing. Use it as the CI gate.',
    options: ['artifacts', 'base', 'githubSummary'],
  },
  stale: {
    usage: 'maintainer stale [dir] [--json] [--check] [--github-review]',
    summary: 'Check skills for staleness in the current package or workspace.',
    writes:
      'GitHub Actions review files with --github-review; nothing otherwise.',
    options: ['json', 'check', 'githubReview', 'packageLabel'],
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
