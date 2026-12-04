import { resolve } from 'node:path'
import {
  compileExcludePatterns,
  getEffectiveExcludePatterns,
  isSkillExcluded,
} from '../core/excludes.js'
import { resolveProjectContext } from '../core/project-context.js'
import {
  compileSkillSourcePolicy,
  readSkillSourcesConfig,
} from '../core/source-policy.js'
import { createIntentFsCache } from '../discovery/fs-cache.js'
import { detectIntentRunner } from '../discovery/package-manager.js'
import { fail } from '../shared/cli-error.js'
import { formatIntentCommand } from '../shared/command-runner.js'
import { failureMessage } from './support.js'
import type { StalenessReport } from '../shared/types.js'
import type { resolveStaleTargets } from './support.js'

export interface StaleCommandOptions {
  json?: boolean
  check?: boolean
  githubReview?: boolean
  packageLabel?: string
}

type StaleTargetResolver = typeof resolveStaleTargets

export async function runStaleCommand(
  targetDir: string | undefined,
  options: StaleCommandOptions,
  resolveStaleTargets: StaleTargetResolver,
): Promise<void> {
  if (options.githubReview && (options.json || options.check))
    fail('--github-review cannot be combined with --json or --check.')
  if (options.packageLabel !== undefined && !options.githubReview)
    fail('--package-label requires --github-review.')

  if (options.githubReview) {
    await runGithubReview(targetDir, options, resolveStaleTargets)
    return
  }

  const { reports, workflowAdvisories } = await resolveFilteredReports(
    targetDir,
    resolveStaleTargets,
  )

  if (options.json) {
    console.log(JSON.stringify(reports, null, 2))
    if (options.check) failWhenReviewNeeded(reports)
    return
  }

  for (const advisory of workflowAdvisories) {
    console.log(advisory)
  }
  if (workflowAdvisories.length > 0) {
    console.log()
  }

  if (reports.length === 0) {
    console.log('No intent-enabled packages found.')
    return
  }

  let needsReview = false
  for (const report of reports) {
    const driftLabel = report.versionDrift
      ? ` [${report.versionDrift} drift]`
      : ''
    const vLabel =
      report.skillVersion && report.currentVersion
        ? ` (${report.skillVersion} → ${report.currentVersion})`
        : ''
    console.log(`${report.library}${vLabel}${driftLabel}`)

    const stale = report.skills.filter((skill) => skill.needsReview)
    const signals = report.signals.filter((signal) => signal.needsReview)
    if (stale.length === 0 && signals.length === 0) {
      console.log('  All skills up-to-date')
    } else {
      needsReview = true
      for (const skill of stale) {
        console.log(`  ⚠ ${skill.name}: ${skill.reasons.join(', ')}`)
      }
      const printed = new Set<string>()
      for (const signal of signals) {
        const subject =
          signal.packageName ??
          signal.packageRoot ??
          signal.skill ??
          signal.artifactPath ??
          signal.subject ??
          report.library
        const line = `  ⚠ ${subject}: ${signal.reasons.join(', ')}`
        if (printed.has(line)) continue
        printed.add(line)
        console.log(line)
      }
    }

    console.log()
  }

  if (needsReview) {
    const command = formatIntentCommand(
      detectIntentRunner(targetDir),
      'maintainer meta generate-skill',
    )
    console.log(
      `Next: ask your coding agent to run \`${command}\` and follow it with this report and the relevant code/docs change.`,
    )
  }
  if (options.check) failWhenReviewNeeded(reports)
}

function failWhenReviewNeeded(reports: Array<StalenessReport>): void {
  const flagged = reports.filter(
    (report) =>
      report.skills.some((skill) => skill.needsReview) ||
      report.signals.some((signal) => signal.needsReview),
  )
  if (flagged.length)
    fail(`${flagged.length} package(s) have skills that need review.`)
}

async function runGithubReview(
  targetDir: string | undefined,
  options: StaleCommandOptions,
  resolveStaleTargets: StaleTargetResolver,
): Promise<void> {
  const {
    collectStaleReviewItems,
    createFailedStaleReviewItem,
    createWorkflowAdvisoryReviewItems,
    writeStaleReviewWorkflowFiles,
  } = await import('../staleness/workflow-review.js')
  const packageLabel = options.packageLabel ?? 'workspace'
  const packageManager = detectIntentRunner(targetDir)

  try {
    const { reports, workflowAdvisories } = await resolveFilteredReports(
      targetDir,
      resolveStaleTargets,
    )
    const items = [
      ...collectStaleReviewItems(reports),
      ...createWorkflowAdvisoryReviewItems(packageLabel, workflowAdvisories),
    ]
    writeStaleReviewWorkflowFiles(items, { packageManager })
    if (items.length === 0) {
      console.log('No stale skills or coverage gaps found.')
    } else {
      console.log(`Wrote ${items.length} intent skill review item(s).`)
    }
  } catch (err) {
    const item = createFailedStaleReviewItem(packageLabel)
    writeStaleReviewWorkflowFiles([item], { packageManager })
    console.log(`Intent stale check failed: ${failureMessage(err)}`)
    console.log('Wrote a review PR body so maintainers can inspect the logs.')
  }
}

async function resolveFilteredReports(
  targetDir: string | undefined,
  resolveStaleTargets: StaleTargetResolver,
) {
  const fsCache = createIntentFsCache()
  const {
    reports,
    workflowAdvisories = [],
    fromInstalledDependencies,
  } = await resolveStaleTargets(targetDir, fsCache)
  const cwd = resolve(process.cwd(), targetDir ?? process.cwd())
  const context = resolveProjectContext({ cwd, fsCache })
  const sourcePolicy = compileSkillSourcePolicy(
    readSkillSourcesConfig(cwd, context, fsCache),
  )
  const excludeMatchers = compileExcludePatterns(
    getEffectiveExcludePatterns({}, context, fsCache),
  )

  // intent.skills and intent.exclude choose which installed dependencies a
  // consumer trusts. The repository's own skills are always checked.
  if (!fromInstalledDependencies) return { reports, workflowAdvisories }

  return {
    reports: reports.map((report) => {
      const skillNames = report.skills.map((skill) => skill.name)
      return {
        ...report,
        skills: report.skills.filter(
          (skill) =>
            sourcePolicy.permits(report.library, undefined, skill.name) &&
            !isSkillExcluded(
              report.library,
              skill.name,
              excludeMatchers,
              skillNames,
            ),
        ),
      }
    }),
    workflowAdvisories,
  }
}
