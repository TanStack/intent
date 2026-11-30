import { stripVTControlCharacters } from 'node:util'
import { confirm, isCancel, select, text } from '@clack/prompts'
import type { ReviewDecision, ReviewPrompts } from './interactive.js'

export interface ClackReviewRuntime {
  confirm: typeof confirm
  isCancel: typeof isCancel
  select: typeof select
  text: typeof text
}

export function createReviewPrompts(
  runtime: ClackReviewRuntime = { confirm, isCancel, select, text },
): ReviewPrompts {
  const required = (message: string) => (value: string | undefined) =>
    value?.trim() ? undefined : message
  return {
    async reviewItem(item, inspect) {
      console.log(`\n${item.kind}: ${JSON.stringify(item.path)}`)
      for (const problem of item.problems)
        console.log(`  Unresolved: ${stripVTControlCharacters(problem)}`)
      for (const path of item.changedFiles)
        console.log(`  Changed: ${JSON.stringify(path)}`)
      for (;;) {
        const action = await runtime.select({
          message: `Review ${JSON.stringify(item.path)}`,
          initialValue: 'changes',
          options: [
            { value: 'changes', label: 'View source and guidance changes' },
            {
              value: 'guidance',
              label: 'View current guidance',
              disabled: item.kind === 'source',
            },
            {
              value: 'updated',
              label: 'Record updated guidance',
              disabled: item.problems.length > 0,
            },
            {
              value: 'no-change',
              label: 'Record justified no change',
              disabled: item.problems.length > 0,
            },
            ...(item.kind === 'planning'
              ? []
              : [
                  {
                    value: 'out-of-scope',
                    label: 'Record justified out of scope',
                    disabled: item.problems.length > 0,
                  },
                ]),
            { value: 'unresolved', label: 'Leave pending' },
          ],
        })
        if (runtime.isCancel(action)) return null
        if (action === 'changes' || action === 'guidance') {
          console.log(stripVTControlCharacters(inspect(action)))
          continue
        }
        if (action === 'unresolved') return { outcome: 'unresolved' }
        const reason = await runtime.text({
          message: 'Reason for this outcome',
          validate: required('Enter the reason for this outcome.'),
        })
        if (runtime.isCancel(reason)) return null
        const evidence = await runtime.text({
          message: 'Evidence (source or command and actual result)',
          validate: required('Enter the review evidence.'),
        })
        if (runtime.isCancel(evidence)) return null
        return {
          outcome: action as Exclude<ReviewDecision['outcome'], 'unresolved'>,
          reason: reason.trim(),
          evidence: [evidence.trim()],
        }
      }
    },
    async confirm(report) {
      const resolved = report.items.filter(
        (item) => item.outcome !== 'unresolved',
      )
      for (const item of resolved) {
        console.log(`\n${JSON.stringify(item.path)}: ${item.outcome}`)
        console.log(`  ${stripVTControlCharacters(item.reason ?? '')}`)
        for (const evidence of item.evidence ?? [])
          console.log(`  Evidence: ${stripVTControlCharacters(evidence)}`)
      }
      const answer = await runtime.confirm({
        message: `Record ${resolved.length} outcome(s), leaving ${report.items.length - resolved.length} pending?`,
        initialValue: false,
      })
      return !runtime.isCancel(answer) && answer
    },
  }
}
