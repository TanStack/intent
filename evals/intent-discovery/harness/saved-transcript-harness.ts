import { createHarness } from 'vitest-evals'
import type { SavedTranscriptCase } from '../fixtures/saved-transcripts'

export type IntentDiscoveryOutput = {
  finalAnswer: string
  runId: string
}

export const savedTranscriptHarness = createHarness<
  SavedTranscriptCase,
  IntentDiscoveryOutput
>({
  name: 'intent-discovery-saved-transcript',
  run: ({ input, setArtifact }) => {
    const runId = `saved:${input.id}`

    setArtifact('runId', runId)
    setArtifact('taskId', input.id)
    setArtifact('condition', input.condition)
    setArtifact('fixture', input.fixture)
    setArtifact('prompt', input.prompt)
    setArtifact('expectedSkillAreas', input.expectedSkillAreas)
    setArtifact(
      'transcriptPath',
      'evals/intent-discovery/fixtures/saved-transcripts.ts',
    )
    setArtifact('commandsInvoked', input.commandsInvoked)
    setArtifact('intentCommandsInvoked', input.intentCommandsInvoked)
    setArtifact('intentCommandOutputs', input.intentCommandOutputs)
    setArtifact('loadedSkills', input.loadedSkills)
    setArtifact('agentErrors', input.agentErrors)

    return {
      output: {
        finalAnswer: input.finalAnswer,
        runId,
      },
      events: input.events,
      usage: {
        provider: 'saved-transcript',
        model: 'synthetic',
      },
      artifacts: {
        runKind: 'saved-transcript',
      },
      traces: [
        {
          id: runId,
          name: 'saved transcript grading',
          spans: [
            {
              id: `${runId}:load`,
              name: 'load saved transcript',
              kind: 'custom',
              status: 'ok',
              attributes: {
                taskId: input.id,
                fixture: input.fixture,
                condition: input.condition,
              },
            },
          ],
        },
      ],
      errors: input.agentErrors,
    }
  },
})
