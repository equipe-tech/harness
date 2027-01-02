import type { CompactionId, RunId, ThreadId } from '@harness/contracts/ids'
import type { CompactionReceipt } from '@harness/contracts/thread-compaction'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import type { Option } from 'effect'

import type { MemoryReader } from './context-memory.ts'
import { estimateContext } from './history-compaction.ts'
import { appendHistory } from './history-lineage.ts'
import type { ModelCapability, ModelSettings } from './model-provider.ts'
import { pendingCompaction } from './pending-compaction.ts'
import type { RequestInheritance } from './request-inheritance.ts'
import { requestMemory } from './request-memory.ts'
import type { responseTools } from './response-tools.ts'
import { loadParent, parentToolOwner, planCompactions } from './run-request.ts'
import { modelContext } from './thread-projections.ts'
import { projectPendingQuestion, projectThreadRun } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'

type History = ReadonlyArray<ThreadEvent>

type Planned = ReadonlyArray<ThreadEventData>

const withPlanned = (history: History, planned: Planned) => {
  const last = history.at(-1)?.sequence ?? 0

  return appendHistory(
    history,
    planned.map((event, index): ThreadEvent => ({
      ...event,
      sequence: last + index + 1,
      recordedAt: null,
    })),
  )
}

const savedOutcome = (history: History, compaction: CompactionId) => {
  const ended = history.findLast(
    (event) => event._tag === 'CompactionEnded' && event.compaction === compaction,
  )

  return ended?._tag === 'CompactionEnded' ? ended.status : undefined
}

const runIsOpen = (history: History) => {
  const { runId, failure } = projectThreadRun(history)

  return runId !== undefined && failure === undefined
}

export const makeRequestedCompactions = (
  store: ThreadStore['Service'],
  { systemPrompt }: ModelSettings['Service'],
  model: Option.Option<ModelCapability>,
  {
    select,
    fileOperations,
    hasRecall,
  }: Pick<
    Effect.Success<ReturnType<typeof responseTools>>,
    'select' | 'fileOperations' | 'hasRecall'
  >,
  readMemory: MemoryReader['Service'] | undefined,
  inheritance: RequestInheritance | undefined,
) => {
  const plan = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId, history: History) {
    const parent = yield* loadParent(inheritance, history)
    const owner = yield* parentToolOwner(inheritance, parent)
    const { tools } = yield* select(threadId, runId, history, owner)
    const { characters } = yield* requestMemory(threadId, model, readMemory, hasRecall)

    const source = {
      systemPrompt,
      tools,
      fileOperations,
      hasRecall,
      memoryCharacters: characters,
      reason: 'Requested' as const,
      runId,
    }

    const planned = planCompactions(
      model,
      { ...source, events: history },
      modelContext(history),
      inheritance,
      parent,
    )

    if (planned.length === 0 || model._tag === 'None') {
      return undefined
    }

    const tokens = (events: History) => {
      const estimate = { ...source, events, model: model.value }

      return (inheritance?.measure(parent, estimate) ?? estimateContext(estimate)).tokens
    }

    return { planned, before: tokens(history), after: tokens(withPlanned(history, planned)) }
  })

  const settled = (
    threadId: ThreadId,
    runId: RunId | undefined,
    history: History,
    compaction: CompactionId,
  ) =>
    (runId === undefined ? Effect.succeed(undefined) : plan(threadId, runId, history)).pipe(
      Effect.map((result) => {
        if (result === undefined) {
          return { status: 'NothingToCompact' as const, events: [] }
        }

        const { planned, before, after } = result

        return {
          status: 'Compacted' as const,
          events: planned,
          ...(after < before && { tokens: { before, after } }),
        }
      }),
      Effect.catchTag('ThreadStoreError', (error) =>
        Effect.logWarning('Could not compact the thread history.', error).pipe(
          Effect.as({ status: 'Failed' as const, events: [] }),
        ),
      ),
      Effect.map(({ events, ...ended }) => ({
        status: ended.status,
        events: [...events, { _tag: 'CompactionEnded', compaction, ...ended }] satisfies Planned,
      })),
    )

  const atRunEnd = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    history: History,
  ) {
    const compaction = pendingCompaction(history)

    if (compaction === undefined) {
      return []
    }

    const closed = withPlanned(history, [{ _tag: 'RunEnded', runId }])
    const { events } = yield* settled(threadId, runId, closed, compaction)

    return events
  })

  const request = Effect.fnUntraced(function* (
    threadId: ThreadId,
    compaction: CompactionId,
    streaming: boolean,
  ) {
    const history = yield* store.readForRun(threadId)
    const saved = savedOutcome(history, compaction)

    if (saved !== undefined) {
      return saved satisfies CompactionReceipt
    }

    const pending = pendingCompaction(history)
    const requested = { _tag: 'CompactionRequested', compaction } as const

    if (projectPendingQuestion(history) !== undefined) {
      return pending === undefined ? 'WaitingForAnswer' : 'Queued'
    }

    if (streaming || runIsOpen(history)) {
      if (pending === undefined) {
        yield* store.append(threadId, requested)
      }

      return 'Queued'
    }

    const opening = pending === undefined ? [requested] : []
    const { lastRunId } = projectThreadRun(history)

    const { status, events } = yield* settled(
      threadId,
      lastRunId,
      withPlanned(history, opening),
      pending ?? compaction,
    )

    yield* store.appendBatch(threadId, [...opening, ...events])

    return status
  })

  return { atRunEnd, request }
}

export type RequestedCompactions = ReturnType<typeof makeRequestedCompactions>
