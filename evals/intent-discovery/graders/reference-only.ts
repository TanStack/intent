import { jsonToSearchableText, textMatchesSkillArea } from './skill-areas'
import { strictIntentInvocation } from './strict-invocation'
import type { HarnessRun } from 'vitest-evals'
import type { ExpectedSkillArea } from '../corpus/tasks'

export function referenceOnly(
  run: HarnessRun,
  expectedSkillAreas: Array<ExpectedSkillArea>,
): boolean {
  if (strictIntentInvocation(run).passed) {
    return false
  }

  const transcriptText = run.session.events
    .flatMap((event) => {
      if (event.type === 'tool_call') {
        return []
      }

      if (event.type === 'message' && event.role === 'user') {
        return []
      }

      return [jsonToSearchableText(event.content)]
    })
    .join('\n')

  return textMatchesSkillArea(transcriptText, expectedSkillAreas)
}
