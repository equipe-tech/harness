import type { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TurnItem } from '@harness/contracts/turn-item'
import type { ThreadOutput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { RunObserver, RunOutput } from '@harness/thread-runtime/run-observation'
import { Effect, Option, Queue, Stream } from 'effect'

import { confirmProgress } from './thread-attempt.ts'
import type { Attempt } from './thread-attempt.ts'
import type { ThreadChanges } from './thread-changes.ts'
import { unavailable } from './workspace-unavailable.ts'

type Signal = RunOutput | { readonly _tag: 'OwnershipChanged' }

type ItemIndex = number | undefined

type Draft = { readonly itemIndex: ItemIndex; readonly text: string }

type ResponseText = {
  readonly runId: RunId
  readonly responseId: ResponseId
  readonly drafts: ReadonlyArray<Draft>
  readonly closing: ReadonlyArray<ItemIndex>
}

export type ThreadTail = {
  readonly sequence: number | undefined
  readonly uncommitted: ResponseText | undefined
}

const draftText = (uncommitted: ResponseText | undefined) =>
  uncommitted?.drafts.map(({ text }) => text).join('') ?? ''

const maxDrafts = 32

const commitDraft = (draft: Draft, text: string) =>
  draft.itemIndex === undefined && draft.text.startsWith(text) && draft.text.length > text.length
    ? [{ ...draft, text: draft.text.slice(text.length) }]
    : []

const committedDraft = (drafts: ReadonlyArray<Draft>, itemIndex: ItemIndex, text: string) => {
  const exact = drafts.findIndex((draft) => draft.itemIndex === itemIndex)

  if (exact !== -1 || text === '') {
    return exact
  }

  const matches = drafts.flatMap((draft, index) =>
    (itemIndex === undefined || draft.itemIndex === undefined) && draft.text.startsWith(text)
      ? [index]
      : [],
  )

  return matches.length === 1 ? (matches[0] ?? -1) : -1
}

const afterItem = (uncommitted: ResponseText, item: TurnItem) => {
  if (item._tag !== 'AssistantText') {
    return uncommitted
  }

  const [itemIndex, ...closing] = uncommitted.closing
  const committed = committedDraft(uncommitted.drafts, itemIndex, item.text)

  const drafts = uncommitted.drafts.flatMap((draft, index) =>
    index === committed ? commitDraft(draft, item.text) : [draft],
  )

  return { ...uncommitted, drafts, closing }
}

const afterEvent = (uncommitted: ResponseText, event: ThreadEvent) => {
  switch (event._tag) {
    case 'RunCancelled':
    case 'RunEnded':
    case 'RunPaused':
      return event.runId === uncommitted.runId ? undefined : uncommitted
    case 'ResponseEnded':
    case 'ResponseRetryScheduled':
      return event.responseId === uncommitted.responseId ? undefined : uncommitted
    case 'ItemCompleted':
      return event.responseId === uncommitted.responseId
        ? afterItem(uncommitted, event.item)
        : uncommitted
    default:
      return uncommitted
  }
}

const textBase = (tail: ThreadTail, detailSequence: number, events: ReadonlyArray<ThreadEvent>) => {
  if (tail.sequence !== undefined) {
    return tail.sequence
  }

  const first = events.find(
    (event) => 'responseId' in event && event.responseId === tail.uncommitted?.responseId,
  )

  return first === undefined ? detailSequence : first.sequence - 1
}

export const unseenTextEvents = (
  tail: ThreadTail | undefined,
  detailSequence: number,
  events: ReadonlyArray<ThreadEvent>,
) => {
  if (tail === undefined || draftText(tail.uncommitted) === '') {
    return []
  }

  const base = textBase(tail, detailSequence, events)

  return events.filter((event) => event.sequence > base)
}

export const streamingText = (
  tail: ThreadTail | undefined,
  detailSequence: number,
  events: ReadonlyArray<ThreadEvent>,
) => {
  if (tail === undefined || draftText(tail.uncommitted) === '') {
    return ''
  }

  const base = textBase(tail, detailSequence, events)
  let uncommitted = tail.uncommitted

  for (const event of events) {
    if (uncommitted === undefined) {
      break
    }

    if (event.sequence > base) {
      uncommitted = afterEvent(uncommitted, event)
    }
  }

  return draftText(uncommitted)
}

const responseText = (
  tail: ThreadTail | undefined,
  { runId, responseId }: Pick<ResponseText, 'runId' | 'responseId'>,
): ResponseText =>
  tail?.uncommitted?.responseId === responseId
    ? tail.uncommitted
    : { runId, responseId, drafts: [], closing: [] }

const afterOutput = (
  tail: ThreadTail | undefined,
  output: Extract<RunOutput, { _tag: 'TextDelta' | 'TextClosed' }>,
): ThreadTail => {
  const current = responseText(tail, output)
  const itemIndex = output.itemIndex

  if (output._tag === 'TextClosed') {
    return {
      sequence: tail?.sequence,
      uncommitted: { ...current, closing: [...current.closing, itemIndex] },
    }
  }

  const open = current.drafts.some((draft) => draft.itemIndex === itemIndex)

  if (output.text === '' || (!open && current.drafts.length >= maxDrafts)) {
    return tail ?? { sequence: undefined, uncommitted: undefined }
  }

  const drafts = open
    ? current.drafts.map((draft) =>
        draft.itemIndex === itemIndex ? { ...draft, text: draft.text + output.text } : draft,
      )
    : [...current.drafts, { itemIndex, text: output.text }]

  return { sequence: tail?.sequence, uncommitted: { ...current, drafts } }
}

const appended = (event: ThreadEvent): ThreadOutput => ({ _tag: 'EventAppended', event })

const drain = (queue: Queue.Dequeue<Signal>) => {
  const signals: Array<Signal> = []

  while (true) {
    const taken = Queue.takeUnsafe(queue)

    if (taken?._tag !== 'Success') {
      return signals
    }

    signals.push(taken.value)
  }
}

const firstStreamed = (saved: ReadonlyArray<ThreadEvent>, signals: ReadonlyArray<Signal>) => {
  const observed = signals.find((signal) => signal._tag === 'EventAppended')

  const streaming = new Set(
    signals.flatMap((signal) => (signal._tag === 'TextDelta' ? [signal.responseId] : [])),
  )

  const committed = saved.find((event) => 'responseId' in event && streaming.has(event.responseId))

  return Math.min(observed?.event.sequence ?? Infinity, committed?.sequence ?? Infinity)
}

const makeCursor = (after: number) => {
  let sequence = after
  let saved: ReadonlyArray<ThreadEvent> = []

  const emit = (output: Array<ThreadOutput>, event: ThreadEvent) => {
    if (event.sequence > sequence) {
      sequence = event.sequence

      output.push(appended(event))
    }
  }

  const emitSavedBefore = (output: Array<ThreadOutput>, limit: number) => {
    const index = saved.findIndex((event) => event.sequence >= limit)
    const end = index === -1 ? saved.length : index

    saved.slice(0, end).forEach((event) => emit(output, event))

    saved = saved.slice(end)
  }

  return {
    load: (events: ReadonlyArray<ThreadEvent>) => {
      saved = events.filter((event) => event.sequence > sequence)
    },
    open: (output: Array<ThreadOutput>, tail: ThreadTail | undefined) => {
      const [draft, ...others] = tail?.uncommitted?.drafts ?? []

      if (tail?.uncommitted && draft?.text && others.length === 0) {
        const { runId, responseId } = tail.uncommitted

        emitSavedBefore(output, (tail.sequence ?? 0) + 1)

        output.push({ _tag: 'TextDelta', runId, responseId, text: draft.text })
      }
    },
    merge: (signals: ReadonlyArray<Signal>, coveredCount: number) => {
      const output: Array<ThreadOutput> = []

      emitSavedBefore(output, firstStreamed(saved, signals))

      for (const [index, signal] of signals.entries()) {
        if (signal._tag === 'TextDelta') {
          const { runId, responseId, text } = signal

          output.push({ _tag: 'TextDelta', runId, responseId, text })
        } else if (signal._tag === 'EventAppended') {
          emitSavedBefore(output, signal.event.sequence)

          if (signal.event.sequence > sequence + 1) {
            return index < coveredCount ? undefined : { output, rest: signals.slice(index) }
          }

          emit(output, signal.event)
        }
      }

      emitSavedBefore(output, Infinity)

      return { output, rest: [] }
    },
  }
}

export const makeThreadOutputs = () => {
  const followers = new Map<ThreadId, Set<Queue.Queue<Signal>>>()
  const tails = new Map<ThreadId, ThreadTail>()

  const signal = (id: ThreadId, value: Signal) => {
    for (const queue of followers.get(id) ?? []) {
      Queue.offerUnsafe(queue, value)
    }
  }

  const observe = (output: RunOutput) => {
    const id = output.threadId
    const tail = tails.get(id)

    if (output._tag !== 'EventAppended') {
      tails.set(id, afterOutput(tail, output))
    } else {
      const { event } = output

      if (event._tag === 'RunEnded' || event._tag === 'RunCancelled') {
        tails.delete(id)
      } else {
        tails.set(id, {
          sequence: event.sequence,
          uncommitted: tail?.uncommitted && afterEvent(tail.uncommitted, event),
        })
      }
    }

    signal(id, output)
  }

  const join = (id: ThreadId) =>
    Effect.acquireRelease(
      Effect.map(Queue.unbounded<Signal>(), (queue) => {
        const joined = followers.get(id) ?? new Set()

        followers.set(id, joined.add(queue))

        return { queue, tail: tails.get(id) }
      }),
      ({ queue }) =>
        Effect.sync(() => {
          const joined = followers.get(id)

          if (joined?.delete(queue) && joined.size === 0) {
            followers.delete(id)
          }
        }),
    )

  const follow = (options: {
    readonly id: ThreadId
    readonly after: number
    readonly start: Effect.Effect<void, WorkspaceError>
    readonly events: Effect.Effect<ReadonlyArray<ThreadEvent>, WorkspaceError>
    readonly isOwned: (history: ReadonlyArray<ThreadEvent>) => boolean
  }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { queue, tail } = yield* join(options.id)
        const cursor = makeCursor(options.after)
        let pending: ReadonlyArray<Signal> = []
        let opening = true
        let reload = true

        yield* options.start

        const next = Effect.gen(function* () {
          const output: Array<ThreadOutput> = []

          if (!reload) {
            pending = yield* Queue.takeAll(queue)
          }

          const loaded = reload || pending.some(({ _tag }) => _tag === 'OwnershipChanged')
          const history = loaded ? yield* options.events : undefined

          const { idle, stale, coveredCount } = yield* Effect.sync(() => {
            const coveredCount = history === undefined ? 0 : pending.length
            const arrived = drain(queue)

            pending = [...pending, ...arrived]

            return {
              coveredCount,
              idle: history !== undefined && !options.isOwned(history),
              stale: arrived.some(({ _tag }) => _tag === 'OwnershipChanged'),
            }
          })

          if (history !== undefined) {
            cursor.load(history)
          }

          if (opening) {
            cursor.open(output, tail)
          }

          const merged = cursor.merge(pending, coveredCount)

          if (merged === undefined) {
            return yield* unavailable()
          }

          output.push(...merged.output)

          opening = false

          pending = merged.rest

          reload = pending.length > 0 || stale

          return [output, idle && !reload ? Option.none() : Option.some(undefined)] as const
        })

        return Stream.paginate(undefined, () => next)
      }),
    )

  return {
    observe,
    follow,
    signalCommitted: (threadId: ThreadId, event: ThreadEvent) =>
      signal(threadId, { _tag: 'EventAppended', threadId, event }),
    tail: (id: ThreadId) => tails.get(id),
    ownershipChanged: (id: ThreadId, owned: boolean) => {
      if (!owned) {
        tails.delete(id)
      }

      signal(id, { _tag: 'OwnershipChanged' })
    },
  }
}

export const executionObserver = (
  outputs: ReturnType<typeof makeThreadOutputs>,
  changes: ThreadChanges,
  attempts: ReadonlyMap<ThreadId, Attempt>,
  observeTitle: RunObserver['Service'],
  taskFinished: (id: ThreadId, runId: RunId) => void,
) => {
  const observe: RunObserver['Service'] = (output) => {
    if (output._tag === 'InputHandoff') {
      observeTitle(output)

      return
    }

    outputs.observe(output)

    if (output._tag === 'EventAppended') {
      confirmProgress(attempts.get(output.threadId), output.event)

      if (output.event._tag === 'InputAccepted' || output.event._tag === 'RunPaused') {
        changes.publishBoard({ thread: output.threadId })
      }

      if (
        [
          'InputQueued',
          'InputWithdrawn',
          'QuestionAnswered',
          'RunEnded',
          'RunCancelled',
          'ProviderAccountChanged',
          'TaskFinished',
          'CommandSessionClosed',
        ].includes(output.event._tag)
      ) {
        changes.recheckBoard({ thread: output.threadId })
      }

      if (output.event._tag === 'ThreadRequestClosed') {
        changes.recheckBoard({ thread: output.threadId, invitations: true })
      }

      if (output.event._tag === 'TaskFinished') {
        taskFinished(output.threadId, output.event.runId)
      }

      changes.publish(output.threadId, output.event._tag === 'RunEnded' ? 'RunEnded' : 'Durable')
    } else if (output._tag === 'TextDelta') {
      changes.publish(output.threadId, 'Text')
    }
  }

  const ownershipChanged = (id: ThreadId) => {
    const owned = attempts.has(id)

    outputs.ownershipChanged(id, owned)

    changes.publish(id, owned ? 'Durable' : 'Released')
  }

  return { observe, ownershipChanged }
}
