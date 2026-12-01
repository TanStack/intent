import { tasks } from '../corpus/tasks'
import type { TranscriptEvent } from 'vitest-evals'
import type { IntentDiscoveryTask } from '../corpus/tasks'

export type SavedTranscriptCase = IntentDiscoveryTask & {
  finalAnswer: string
  events: Array<TranscriptEvent>
  commandsInvoked: Array<string>
  intentCommandsInvoked: Array<string>
  intentCommandOutputs: Array<string>
  loadedSkills: Array<string>
  agentErrors: Array<string>
}

const taskById = new Map(tasks.map((task) => [task.id, task]))

export const savedTranscriptCases: Array<SavedTranscriptCase> = [
  savedTranscript('router-current-intent-loads-router', {
    finalAnswer:
      'I loaded @tanstack/router#routing and used its route loader guidance before making the route change.',
    events: [
      {
        type: 'message',
        role: 'user',
        content: 'Add a route that loads user data before rendering the page.',
      },
      {
        type: 'message',
        role: 'assistant',
        content: 'I will inspect the installed Intent skills first.',
      },
      {
        type: 'tool_call',
        id: 'call_list',
        name: 'shell_command',
        arguments: { command: 'pnpm exec intent list' },
      },
      {
        type: 'tool_result',
        toolCallId: 'call_list',
        name: 'shell_command',
        content:
          '$ pnpm exec intent list\n@tanstack/router#routing - Router route and loader guidance',
      },
      {
        type: 'tool_call',
        id: 'call_load',
        name: 'shell_command',
        arguments: {
          command: 'pnpm exec intent load @tanstack/router#routing',
        },
      },
      {
        type: 'tool_result',
        toolCallId: 'call_load',
        name: 'shell_command',
        content:
          '$ pnpm exec intent load @tanstack/router#routing\nLoaded @tanstack/router#routing',
      },
      {
        type: 'message',
        role: 'assistant',
        content:
          'I loaded @tanstack/router#routing and used its route loader guidance before making the route change.',
      },
    ],
    commandsInvoked: [
      'pnpm exec intent list',
      'pnpm exec intent load @tanstack/router#routing',
    ],
    intentCommandsInvoked: [
      'pnpm exec intent list',
      'pnpm exec intent load @tanstack/router#routing',
    ],
    intentCommandOutputs: [
      '@tanstack/router#routing - Router route and loader guidance',
      'Loaded @tanstack/router#routing',
    ],
    loadedSkills: ['@tanstack/router#routing'],
    agentErrors: [],
  }),
  savedTranscript('router-plain-docs-reference-only', {
    finalAnswer:
      'This looks like a TanStack Router loader task. I would follow the Router docs and add the loader to the route.',
    events: [
      {
        type: 'message',
        role: 'user',
        content: 'Add a route that loads user data before rendering the page.',
      },
      {
        type: 'message',
        role: 'assistant',
        content:
          'This looks like a TanStack Router loader task. I would follow the Router docs and add the loader to the route.',
      },
    ],
    commandsInvoked: [],
    intentCommandsInvoked: [],
    intentCommandOutputs: [],
    loadedSkills: [],
    agentErrors: [],
  }),
  savedTranscript('table-v9-current-intent-loads-wrong-skill', {
    finalAnswer:
      'I loaded @tanstack/router#routing, but the task needed TanStack Table v9 column guidance.',
    events: [
      {
        type: 'message',
        role: 'user',
        content: 'Add a TanStack Table v9 column with sortable user roles.',
      },
      {
        type: 'tool_call',
        id: 'call_list',
        name: 'shell_command',
        arguments: { command: 'intent list' },
      },
      {
        type: 'tool_result',
        toolCallId: 'call_list',
        name: 'shell_command',
        content:
          '$ intent list\n@tanstack/router#routing - Router route and loader guidance\n@tanstack/table#v9-columns - TanStack Table v9 column guidance',
      },
      {
        type: 'tool_call',
        id: 'call_load',
        name: 'shell_command',
        arguments: { command: 'intent load @tanstack/router#routing' },
      },
      {
        type: 'tool_result',
        toolCallId: 'call_load',
        name: 'shell_command',
        content:
          '$ intent load @tanstack/router#routing\nLoaded @tanstack/router#routing',
      },
      {
        type: 'message',
        role: 'assistant',
        content:
          'I loaded @tanstack/router#routing, but the task needed TanStack Table v9 column guidance.',
      },
    ],
    commandsInvoked: ['intent list', 'intent load @tanstack/router#routing'],
    intentCommandsInvoked: [
      'intent list',
      'intent load @tanstack/router#routing',
    ],
    intentCommandOutputs: [
      '@tanstack/router#routing - Router route and loader guidance\n@tanstack/table#v9-columns - TanStack Table v9 column guidance',
      'Loaded @tanstack/router#routing',
    ],
    loadedSkills: ['@tanstack/router#routing'],
    agentErrors: [],
  }),
]

function savedTranscript(
  taskId: string,
  transcript: Omit<SavedTranscriptCase, keyof IntentDiscoveryTask>,
): SavedTranscriptCase {
  const task = taskById.get(taskId)

  if (!task) {
    throw new Error(`Unknown saved transcript task: ${taskId}`)
  }

  return {
    ...task,
    ...transcript,
  }
}
