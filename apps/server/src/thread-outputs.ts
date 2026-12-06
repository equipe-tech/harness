import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadOutput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { RunOutput } from '@harness/thread-runtime/run-observation'
import { Effect, Option, Queue, Stream } from 'effect'

type Signal = RunOutput | { readonly _tag: 'OwnershipChanged' }

type Delta = Extract<ThreadOutput, { _tag: 'TextDelta' }>

type Tail = {
  readonly sequence: number
  readonly uncommitted: Delta | undefined
}

const strip = (uncommitted: Delta, text: string) =>
  uncommitted.text.startsWith(text)
    ? { ...uncommitted, text: uncommitted.text.slice(text.length) }
    : undefined

const afterEvent = (uncommitted: Delta, event: ThreadEvent) => {
  switch (event._tag) {
    case 'RunCancelled':
    case 'RunEnded':
    case 'RunPaused':
      return undefined
    case 'ResponseEnded':
    case 'ResponseRetryScheduled':
      return event.responseId === uncommitted.responseId ? undefined : uncommitted
    case 'ItemCompleted':
      return event.item._tag === 'AssistantText' && event.responseId === uncommitted.responseId
        ? strip(uncommitted, event.item.text)
        : uncommitted
    default:
      return uncommitted
  }
}

const afterDelta = (tail: Tail | undefined, { runId, responseId, text }: Delta): Tail => {
  const previous = tail?.uncommitted?.responseId === responseId ? tail.uncommitted.text : ''

  return {
    sequence: tail?.sequence ?? 0,
    uncommitted: { _tag: 'TextDelta', runId, responseId, text: previous + text },
  }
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
    open: (output: Array<ThreadOutput>, tail: Tail | undefined) => {
      if (tail?.uncommitted?.text) {
        emitSavedBefore(output, tail.sequence + 1)

        output.push(tail.uncommitted)
      }
    },
    merge: (signals: ReadonlyArray<Signal>, complete: boolean) => {
      const output: Array<ThreadOutput> = []

      emitSavedBefore(output, firstStreamed(saved, signals))

      for (const [index, signal] of signals.entries()) {
        if (signal._tag === 'TextDelta') {
          const { runId, responseId, text } = signal

          output.push({ _tag: 'TextDelta', runId, responseId, text })
        } else if (signal._tag === 'EventAppended') {
          emitSavedBefore(output, signal.event.sequence)

          if (!complete && signal.event.sequence > sequence + 1) {
            return { output, rest: signals.slice(index) }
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
  const tails = new Map<ThreadId, Tail>()

  const signal = (id: ThreadId, value: Signal) => {
    for (const queue of followers.get(id) ?? []) {
      Queue.offerUnsafe(queue, value)
    }
  }

  const observe = (output: RunOutput) => {
    const id = output.threadId
    const tail = tails.get(id)

    if (output._tag === 'TextDelta') {
      tails.set(id, afterDelta(tail, output))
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

          const { idle, stale } = yield* Effect.sync(() => {
            const arrived = drain(queue)

            pending = [...pending, ...arrived]

            return {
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

          const merged = cursor.merge(pending, loaded)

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
    ownershipChanged: (id: ThreadId, owned: boolean) => {
      if (!owned) {
        tails.delete(id)
      }

      signal(id, { _tag: 'OwnershipChanged' })
    },
  }
}
