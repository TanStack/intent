import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { detectIntentRunner } from '../discovery/package-manager.js'
import { createReview, recordReview } from '../review/review.js'
import { fail, isCliFailure } from '../shared/cli-error.js'
import { errorMessage, isRecord } from '../shared/guards.js'
import { writeStaleReviewWorkflowFiles } from '../staleness/workflow-review.js'

export interface ReviewCommandOptions {
  base?: string
  json?: boolean
  record?: string
  check?: boolean
  githubReview?: boolean
  packageLabel?: string
}

const reviewItemTypes = {
  skill: 'source-review',
  planning: 'planning-review',
  source: 'unmapped-change',
}

const reviewItemLabels = {
  skill: 'Skill',
  planning: 'Planning records',
  source: 'Unmapped change',
}

export function runReviewCommand(
  dir: string | undefined,
  options: ReviewCommandOptions,
): void {
  try {
    const cwd = resolve(dir ?? process.cwd())
    if (
      options.githubReview &&
      (options.json || options.record || options.check)
    )
      throw new Error(
        '--github-review cannot be combined with --json, --record or --check.',
      )
    if (options.packageLabel !== undefined && !options.githubReview)
      throw new Error('--package-label requires --github-review.')
    if (options.record) {
      if (options.base || options.json || options.check)
        throw new Error(
          '--record cannot be combined with --base, --json or --check.',
        )
      const recordPath = resolve(options.record)
      const recordText = readFileSync(recordPath, 'utf8')
      let input: unknown
      try {
        input = JSON.parse(recordText)
      } catch (error) {
        throw new Error(
          `${options.record} is not valid JSON: ${errorMessage(error)}`,
        )
      }
      const items: Array<unknown> | null =
        isRecord(input) && Array.isArray(input.items) ? input.items : null
      if (items) {
        const annotated = items.filter(
          (item) =>
            isRecord(item) &&
            item.outcome !== undefined &&
            item.outcome !== 'unresolved',
        )
        if (items.length > 0 && annotated.length === 0)
          throw new Error(
            `${options.record} annotates none of its ${items.length} review item(s). Set outcome (updated, no-change, or out-of-scope), reason, and a non-empty evidence array on each completed item, or use intent maintainer review --interactive in a terminal.`,
          )
      }
      const count = recordReview(cwd, input)
      console.log(`Recorded ${count} review outcome(s).`)
      return
    }
    const report = createReview(cwd, options.base)
    if (options.githubReview) {
      const items = report.items.map((item) => ({
        type: reviewItemTypes[item.kind],
        library: options.packageLabel ?? 'workspace',
        subject: item.path,
        reasons: item.problems.length
          ? item.problems
          : [
              item.changedFiles.length
                ? `Unreviewed changes: ${item.changedFiles.join(', ')}`
                : 'No recorded review for this guidance.',
            ],
      }))
      writeStaleReviewWorkflowFiles(items, {
        packageManager: detectIntentRunner(dir),
      })
      console.log(`Wrote ${report.items.length} source review item(s).`)
      return
    }
    if (options.json) console.log(JSON.stringify(report, null, 2))
    else {
      console.log(`${report.items.length} item(s) need skill review.`)
      for (const item of report.items.slice(0, 20)) {
        console.log(
          `  ${reviewItemLabels[item.kind]}: ${JSON.stringify(item.path)}`,
        )
        for (const problem of item.problems)
          console.log(`    Unknown: ${problem}`)
        if (item.changedFiles.length)
          console.log(
            `    Changed: ${item.changedFiles.map((path) => JSON.stringify(path)).join(', ')}`,
          )
      }
      if (report.items.length > 20)
        console.log('  Use --json for all review items.')
      if (report.items.length)
        console.log(
          'Next: run intent maintainer meta generate-skill in your coding agent. Review the evidence, run task checks, and record justified outcomes with intent maintainer review --interactive, or annotate intent maintainer review --json output and pass it to intent maintainer review --record <report.json>.',
        )
      else
        console.log(
          'No unreviewed changes detected. Recorded outcomes are review evidence, not a guarantee of semantic correctness.',
        )
    }
    if (options.check && report.items.length > 0)
      fail(`${report.items.length} item(s) need skill review.`)
  } catch (error) {
    if (isCliFailure(error)) throw error
    if (
      options.githubReview &&
      !options.json &&
      !options.record &&
      !options.check
    ) {
      writeStaleReviewWorkflowFiles(
        [
          {
            type: 'review-check-failed',
            library: options.packageLabel ?? 'workspace',
            subject: 'intent review',
            reasons: [errorMessage(error)],
          },
        ],
        { packageManager: detectIntentRunner(dir) },
      )
      console.log(
        'Source review failed; wrote a review reminder with the missing evidence.',
      )
      return
    }
    fail(errorMessage(error))
  }
}
