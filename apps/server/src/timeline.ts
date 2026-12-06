import { projectAttachmentWithholdings } from '@harness/agent-loop/thread-projections'
import type { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

type Entry = ThreadDetail['timeline'][number]

type Tool = Extract<Entry, { _tag: 'Tool' }>

type ToolEvent = Extract<
  ThreadEvent,
  { _tag: 'ToolCallStarted' | 'ToolCallFinished' | 'QuestionAsked' | 'TaskDelegated' }
>

const toolKey = (event: ToolEvent) =>
  JSON.stringify([
    event.runId,
    event.toolCallId,
    'nested' in event ? event.nested?.cellId : undefined,
  ])

const messages = (history: ReadonlyArray<ThreadEvent>) => {
  const pending = new Map<InputId, Extract<ThreadEvent, { _tag: 'InputQueued' }>>()
  const entries: Array<Entry> = []

  for (const event of history) {
    if (event._tag === 'InputQueued') {
      pending.set(event.inputId, event)
    }

    if (event._tag === 'InputAccepted') {
      const input = pending.get(event.inputId)

      if (input) {
        const { text, attachments } = input

        const message = { _tag: 'Message', sequence: event.sequence, role: 'User', text } as const

        entries.push(attachments.length > 0 ? { ...message, attachments } : message)

        pending.delete(event.inputId)
      }
    }

    if (event._tag === 'QuestionAnswered') {
      entries.push({ _tag: 'Message', sequence: event.sequence, role: 'User', text: event.text })
    }

    if (event._tag === 'ItemCompleted' && event.item._tag === 'AssistantText') {
      entries.push({
        _tag: 'Message',
        sequence: event.sequence,
        role: 'Assistant',
        text: event.item.text,
      })
    }
  }

  return entries
}

const toolNames = (history: ReadonlyArray<ThreadEvent>) => {
  const names = new Map<RunId, Map<ToolCallId, string>>()

  for (const event of history) {
    if (event._tag === 'ItemCompleted' && event.item._tag === 'ToolCall') {
      const map = names.get(event.runId) ?? new Map<ToolCallId, string>()

      map.set(event.item.toolCallId, event.item.name)

      names.set(event.runId, map)
    }
  }

  return names
}

const toolName = (names: ReturnType<typeof toolNames>, { runId, toolCallId }: ToolEvent) =>
  names.get(runId)?.get(toolCallId) ?? 'Tool call'

const parkedCall = (event: Extract<ToolEvent, { _tag: 'QuestionAsked' | 'TaskDelegated' }>) => {
  if (event._tag === 'TaskDelegated') {
    return { detail: event.task, result: 'Started' } as const
  }

  return {
    detail:
      event.options.length === 0
        ? event.question
        : `${event.question} ${event.options.join(' / ')}`,
    result: 'Waiting',
  } as const
}

const toolCalls = (history: ReadonlyArray<ThreadEvent>) => {
  const names = toolNames(history)
  const tools = new Map<string, Tool>()

  for (const event of history) {
    if (event._tag === 'ToolCallStarted') {
      const name = event.nested?.name ?? toolName(names, event)

      tools.set(toolKey(event), {
        _tag: 'Tool',
        sequence: event.sequence,
        name,
        detail: '',
        result: 'Started',
        succeeded: false,
        startedAt: event.recordedAt,
        finishedAt: null,
      })
    }

    if (event._tag === 'QuestionAsked' || event._tag === 'TaskDelegated') {
      const key = toolKey(event)
      const started = tools.get(key)

      tools.set(key, {
        _tag: 'Tool',
        sequence: event.sequence,
        name: toolName(names, event),
        ...parkedCall(event),
        succeeded: false,
        startedAt: started === undefined ? event.recordedAt : started.startedAt,
        finishedAt: null,
      })
    }

    if (event._tag === 'ToolCallFinished') {
      const key = toolKey(event)

      const tool = tools.get(key) ?? {
        _tag: 'Tool' as const,
        sequence: event.sequence,
        name: toolName(names, event),
        detail: '',
        startedAt: null,
      }

      tools.set(key, {
        ...tool,
        result: event.outcome._tag,
        succeeded: event.outcome._tag === 'Completed',
        finishedAt: event.recordedAt,
      })
    }
  }

  return tools.values()
}

const withholdingNotices = (history: ReadonlyArray<ThreadEvent>) =>
  Array.from(projectAttachmentWithholdings(history), ([sequence, names]) => ({
    _tag: 'AttachmentsWithheld' as const,
    sequence,
    names,
  }))

export const projectTimeline = (history: ReadonlyArray<ThreadEvent>): ThreadDetail['timeline'] =>
  [...messages(history), ...toolCalls(history), ...withholdingNotices(history)].sort(
    (left, right) => left.sequence - right.sequence,
  )
