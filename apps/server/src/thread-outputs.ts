import type { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TurnItem } from '@harness/contracts/turn-item'
import type { ThreadOutput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { RunOutput } from '@harness/thread-runtime/run-observation'
import { Effect, Option, Queue, Stream } from 'effect'

import { unavailable } from './workspace-unavailable.ts'

type TextOutput = Extract<RunOutput, { _tag: 'TextDelta' | 'TextClosed' }>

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

type Interrupted = {
  readonly runId: RunId
  readonly responseId: ResponseId | undefined
  readonly pending: boolean
}

type ObservedTail = ThreadTail & { readonly interrupted: Interrupted | undefined }

const empty: ObservedTail = { sequence: undefined, uncommitted: undefined, interrupted: undefined }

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

const inputRun = (event: ThreadEvent): RunId | undefined => {
  if (event._tag === 'InputQueued' && event.delivery === 'Interrupt') {
    return event.steerRunId
  }

  return event._tag === 'InputAccepted' ? event.runId : undefined
}

const blockingInput = (events: ReadonlyArray<ThreadEvent>, observed: number | undefined) => {
  const input = events.findLast((event) => inputRun(event) !== undefined)

  if (
    input &&
    (input._tag === 'InputQueued' || (observed !== undefined && input.sequence > observed))
  ) {
    return input
  }
}

const interruption = (tail: ObservedTail, event: ThreadEvent) => {
  const runId = inputRun(event)

  if (runId === undefined) {
    return tail.interrupted
  }

  const previous = tail.uncommitted?.runId === runId ? tail.uncommitted : tail.interrupted
  const responseId = previous?.runId === runId ? previous.responseId : undefined

  return { runId, responseId, pending: event._tag === 'InputQueued' }
}

const afterEvent = (uncommitted: ResponseText, event: ThreadEvent) => {
  if (
    'responseId' in event &&
    event._tag !== 'ResponseStarted' &&
    event.responseId === uncommitted.responseId
  ) {
    return event._tag === 'ItemCompleted' ? afterItem(uncommitted, event.item) : undefined
  }

  const runId =
    event._tag === 'RunCancelled' || event._tag === 'RunEnded' || event._tag === 'RunPaused'
      ? event.runId
      : inputRun(event)

  return runId === uncommitted.runId ? undefined : uncommitted
}

const pendingSteer = (tail: ThreadTail, detailSequence: number, input: ThreadEvent | undefined) =>
  input?._tag === 'InputQueued' &&
  inputRun(input) === tail.uncommitted?.runId &&
  (tail.sequence ?? 0) <= detailSequence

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
  const input = blockingInput(events, tail?.sequence)

  if (!tail?.uncommitted?.drafts.length || pendingSteer(tail, detailSequence, input)) {
    return input ? [input] : []
  }

  const base = textBase(tail, detailSequence, events)

  return events.filter((event) => event.sequence > base)
}

export const streamingText = (
  tail: ThreadTail | undefined,
  detailSequence: number,
  events: ReadonlyArray<ThreadEvent>,
) => {
  if (
    !tail?.uncommitted?.drafts.length ||
    pendingSteer(tail, detailSequence, blockingInput(events, tail.sequence))
  ) {
    return ''
  }

  const base = textBase(tail, detailSequence, events)
  let uncommitted: ResponseText | undefined = tail.uncommitted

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

const responseText = (tail: ThreadTail, { runId, responseId }: TextOutput): ResponseText =>
  tail.uncommitted?.responseId === responseId
    ? tail.uncommitted
    : { runId, responseId, drafts: [], closing: [] }

const afterOutput = (tail: ObservedTail, output: TextOutput): ObservedTail => {
  const current = responseText(tail, output)
  const itemIndex = output.itemIndex

  if (output._tag === 'TextClosed') {
    return { ...tail, uncommitted: { ...current, closing: [...current.closing, itemIndex] } }
  }

  const open = current.drafts.some((draft) => draft.itemIndex === itemIndex)

  if (output.text === '' || (!open && current.drafts.length >= maxDrafts)) {
    return tail
  }

  const drafts = open
    ? current.drafts.map((draft) =>
        draft.itemIndex === itemIndex ? { ...draft, text: draft.text + output.text } : draft,
      )
    : [...current.drafts, { itemIndex, text: output.text }]

  return { ...tail, uncommitted: { ...current, drafts } }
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

  const committed = saved.find(
    (event) =>
      'responseId' in event && event._tag !== 'ResponseStarted' && streaming.has(event.responseId),
  )

  return Math.min(observed?.event.sequence ?? Infinity, committed?.sequence ?? Infinity)
}

const makeCursor = (after: number, observedThrough: number | undefined) => {
  let sequence = after
  let observed = observedThrough
  let saved: ReadonlyArray<ThreadEvent> = []
  let blocked: ThreadEvent | undefined

  const superseded = (runId: RunId) => blocked !== undefined && inputRun(blocked) === runId

  const advance = (event: ThreadEvent) => {
    observed = event.sequence

    if (
      blocked &&
      event._tag === 'InputAccepted' &&
      event.sequence >= blocked.sequence &&
      superseded(event.runId)
    ) {
      blocked = undefined
    }
  }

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
      blocked = blockingInput(events, observed)

      saved = events.filter((event) => event.sequence > sequence)
    },
    open: (output: Array<ThreadOutput>, tail: ThreadTail | undefined) => {
      if (!tail?.uncommitted || tail.uncommitted.drafts.length !== 1) {
        return
      }

      const { runId, responseId, drafts } = tail.uncommitted
      const text = drafts[0]?.text

      if (text && !superseded(runId)) {
        emitSavedBefore(output, (tail.sequence ?? 0) + 1)

        output.push({ _tag: 'TextDelta', runId, responseId, text })
      }
    },
    merge: (signals: ReadonlyArray<Signal>, coveredCount: number) => {
      const output: Array<ThreadOutput> = []

      emitSavedBefore(output, firstStreamed(saved, signals))

      for (const [index, signal] of signals.entries()) {
        if (signal._tag === 'TextDelta' && !superseded(signal.runId)) {
          const { runId, responseId, text } = signal

          output.push({ _tag: 'TextDelta', runId, responseId, text })
        } else if (signal._tag === 'EventAppended') {
          emitSavedBefore(output, signal.event.sequence)

          if (signal.event.sequence > sequence + 1) {
            return index < coveredCount ? undefined : { output, rest: signals.slice(index) }
          }

          advance(signal.event)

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
  const tails = new Map<ThreadId, ObservedTail>()

  const signal = (id: ThreadId, value: Signal) => {
    for (const queue of followers.get(id) ?? []) {
      Queue.offerUnsafe(queue, value)
    }
  }

  const observeText = (output: TextOutput, tail: ObservedTail) => {
    const id = output.threadId
    const blocked = tail.interrupted

    if (
      blocked?.runId === output.runId &&
      (blocked.pending || blocked.responseId === output.responseId)
    ) {
      if (blocked.responseId === undefined) {
        tails.set(id, { ...tail, interrupted: { ...blocked, responseId: output.responseId } })
      }

      return
    }

    tails.set(id, afterOutput(tail, output))

    if (output._tag === 'TextDelta') {
      signal(id, output)
    }
  }

  const observe = (output: RunOutput) => {
    const id = output.threadId
    const tail = tails.get(id) ?? empty

    if (output._tag !== 'EventAppended') {
      return observeText(output, tail)
    }

    const { event } = output

    if (tail.sequence !== undefined && event.sequence <= tail.sequence) {
      return
    }

    if (event._tag === 'RunEnded' || event._tag === 'RunCancelled') {
      tails.delete(id)
    } else {
      tails.set(id, {
        sequence: event.sequence,
        uncommitted: tail.uncommitted && afterEvent(tail.uncommitted, event),
        interrupted: interruption(tail, event),
      })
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
        const cursor = makeCursor(options.after, tail?.sequence)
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
    tail: (id: ThreadId) => tails.get(id),
    ownershipChanged: (id: ThreadId, owned: boolean) => {
      if (!owned) {
        tails.delete(id)
      }

      signal(id, { _tag: 'OwnershipChanged' })
    },
  }
}
