import type { CellDelivery, ThreadEvent } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'

import { callKey } from './cell-collection.ts'
import { latestResponseSequence, projectRunTasks, projectThreadRun } from './thread-status.ts'
import type { OpenTask, WorkerCall } from './thread-status.ts'

type CallProgress = Extract<ThreadEvent, { _tag: 'ToolCallStarted' | 'ToolCallFinished' }>

export const toolProgress = (
  events: ReadonlyArray<ThreadEvent>,
): ReadonlyMap<string, CallProgress> => {
  const calls = new Map<string, CallProgress>()

  for (const event of events) {
    if (event._tag === 'ToolCallStarted' || event._tag === 'ToolCallFinished') {
      calls.set(callKey(event.runId, event.toolCallId, event.nested?.cellId), event)
    }
  }

  return calls
}

export type ModelToolResult = {
  readonly outcome: ToolOutcome
  readonly deliveredAt?: number
  readonly attachments?: NonNullable<CellDelivery['images']>
}

export type ModelToolHistory = {
  readonly result: (key: string) => ModelToolResult | undefined
  readonly held: ReadonlySet<string>
  readonly notice: { readonly sequence: number; readonly text: string } | undefined
}

const working = ({ worker }: WorkerCall): ToolOutcome => ({
  _tag: 'Completed',
  content: `Worker ${worker} is still working. Do not message it. Its result will update automatically. Answer waiting workers now with message_worker, or ask the user first if needed.`,
})

const unseenReplies = (
  tasks: ReadonlyArray<OpenTask>,
  progress: ReadonlyMap<string, CallProgress>,
  since: number,
) =>
  tasks.flatMap(({ calls }) => {
    const call = calls.at(-1)

    if (!call) {
      return []
    }

    const key = callKey(call.runId, call.toolCallId)
    const result = progress.get(key)

    return result?._tag === 'ToolCallFinished' && result.sequence > since
      ? [{ key, sequence: result.sequence, late: call.sequence < since }]
      : []
  })

const returnNotice = (replies: ReturnType<typeof unseenReplies>) => {
  const late = replies.filter((reply) => reply.late)

  if (late.length === 0) {
    return undefined
  }

  const subject =
    late.length === 1 ? 'A previous worker call has' : `${late.length} previous worker calls have`

  return {
    sequence: Math.max(...late.map(({ sequence }) => sequence)),
    text: `${subject} now returned. Check the updated tool results at the original calls for new replies.`,
  }
}

export const modelToolHistory = (events: ReadonlyArray<ThreadEvent>): ModelToolHistory => {
  const progress = toolProgress(events)
  const held = new Set<string>()
  const pending = new Map<string, WorkerCall>()
  const runId = projectThreadRun(events).runId

  const result = (key: string): ModelToolResult | undefined => {
    const event = progress.get(key)

    if (event?._tag === 'ToolCallFinished') {
      const attachments = event.cellDelivery?.images

      return {
        outcome: event.outcome,
        ...(attachments && { attachments, deliveredAt: event.sequence }),
      }
    }

    const call = pending.get(key)

    return call && { outcome: working(call) }
  }

  if (runId === undefined) {
    return { result, held, notice: undefined }
  }

  const { open, closed } = projectRunTasks(events, runId)

  for (const task of open) {
    const current = task.calls.at(-1)

    if (current) {
      held.add(callKey(runId, current.toolCallId))
    }

    if (task.pending) {
      pending.set(callKey(runId, task.pending.toolCallId), task.pending)
    }
  }

  const replies = unseenReplies(
    [...open, ...closed],
    progress,
    latestResponseSequence(events, runId),
  )

  for (const reply of replies) {
    held.add(reply.key)
  }

  return { result, held, notice: returnNotice(replies) }
}
