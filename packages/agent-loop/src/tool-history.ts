import type { RunId, ToolCallId } from '@harness/contracts/ids'
import type { CellDelivery, ThreadEvent } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'

import { callKey } from './cell-collection.ts'
import { latestResponseSequence, projectThreadRun } from './thread-status.ts'
import type { OpenTask, WorkerCall } from './thread-status.ts'

type CallProgress = Extract<ThreadEvent, { _tag: 'ToolCallStarted' | 'ToolCallFinished' }>

const isCallProgress = (event: ThreadEvent | undefined): event is CallProgress =>
  event?._tag === 'ToolCallStarted' || event?._tag === 'ToolCallFinished'

export const toolProgress = (
  events: ReadonlyArray<ThreadEvent>,
): ReadonlyMap<string, CallProgress> => {
  const calls = new Map<string, CallProgress>()

  for (const event of events) {
    if (isCallProgress(event)) {
      calls.set(callKey(event.runId, event.toolCallId, event.nested?.cellId), event)
    }
  }

  return calls
}

type CallReference = { readonly runId: RunId; readonly toolCallId: ToolCallId }

type ProgressSearch = {
  readonly wanted: Map<ToolCallId, Map<RunId, string>>
  remaining: number
}

const searchFor = (
  progress: Map<string, CallProgress | undefined>,
  calls: Iterable<CallReference>,
): ProgressSearch => {
  const search: ProgressSearch = { wanted: new Map(), remaining: 0 }

  for (const { runId, toolCallId } of calls) {
    const key = callKey(runId, toolCallId)

    if (progress.has(key)) {
      continue
    }

    const runs = search.wanted.get(toolCallId) ?? new Map<RunId, string>()

    progress.set(key, undefined)

    runs.set(runId, key)

    search.wanted.set(toolCallId, runs)

    search.remaining += 1
  }

  return search
}

const searchBefore = (
  events: ReadonlyArray<ThreadEvent>,
  start: number,
  progress: Map<string, CallProgress | undefined>,
  search: ProgressSearch,
) => {
  for (let index = start - 1; index >= 0 && search.remaining > 0; index -= 1) {
    const event = events[index]

    if (!isCallProgress(event) || event.nested !== undefined) {
      continue
    }

    const runs = search.wanted.get(event.toolCallId)
    const key = runs?.get(event.runId)

    if (key !== undefined) {
      progress.set(key, event)

      runs?.delete(event.runId)

      search.remaining -= 1
    }
  }
}

export const callProgress = (events: ReadonlyArray<ThreadEvent>, start: number) => {
  const progress = new Map<string, CallProgress | undefined>()

  for (let index = start; index < events.length; index += 1) {
    const event = events[index]

    if (isCallProgress(event) && event.nested === undefined) {
      progress.set(callKey(event.runId, event.toolCallId), event)
    }
  }

  return {
    resolve: (calls: Iterable<CallReference>) =>
      searchBefore(events, start, progress, searchFor(progress, calls)),
    get: (key: string) => progress.get(key),
  }
}

type CallProgressIndex = ReturnType<typeof callProgress>

export type ModelToolResult = {
  readonly outcome: ToolOutcome
  readonly deliveredAt?: number
  readonly attachments?: NonNullable<CellDelivery['images']>
}

export type ModelToolHistory = {
  readonly result: (key: string) => ModelToolResult | undefined
  readonly held: ReadonlyMap<string, ToolCallId>
  readonly notice: { readonly sequence: number; readonly text: string } | undefined
}

const working = ({ worker }: WorkerCall): ToolOutcome => ({
  _tag: 'Completed',
  content: `Worker ${worker} is still working. Do not message it. Its result will update automatically. Answer waiting workers now with message_worker, or ask the user first if needed. To stop or redirect it, call stop_worker. If you have nothing else to do, end your response, and its reply resumes you.`,
})

const unseenReplies = (
  tasks: ReadonlyArray<OpenTask>,
  progress: Pick<CallProgressIndex, 'get'>,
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
      ? [
          {
            key,
            toolCallId: call.toolCallId,
            sequence: result.sequence,
            late: call.sequence < since && result.outcome._tag !== 'Cancelled',
          },
        ]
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

export const modelToolHistory = (
  events: ReadonlyArray<ThreadEvent>,
  runTasks: { readonly open: ReadonlyArray<OpenTask>; readonly closed: ReadonlyArray<OpenTask> },
  progress: CallProgressIndex,
): ModelToolHistory => {
  const held = new Map<string, ToolCallId>()
  const pending = new Map<string, WorkerCall>()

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

  const { open, closed } = runTasks

  const runId =
    open.length === 0 && closed.length === 0 ? undefined : projectThreadRun(events).runId

  if (runId === undefined) {
    return { result, held, notice: undefined }
  }

  for (const task of open) {
    const current = task.calls.at(-1)

    if (current) {
      held.set(callKey(runId, current.toolCallId), current.toolCallId)
    }

    if (task.pending) {
      pending.set(callKey(runId, task.pending.toolCallId), task.pending)
    }
  }

  const tasks = [...open, ...closed]

  progress.resolve(tasks.flatMap(({ calls }) => calls.slice(-1)))

  const replies = unseenReplies(tasks, progress, latestResponseSequence(events, runId))

  for (const reply of replies) {
    held.set(reply.key, reply.toolCallId)
  }

  return { result, held, notice: returnNotice(replies) }
}
