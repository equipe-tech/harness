import { serverDatabase } from '@harness/agent-loop/thread-database'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Fiber, Stream } from 'effect'
import { Statement } from 'effect/sql'

import { makeThreadChanges } from '../src/thread-changes.ts'
import { makeThreadWatchReads, watchThread } from '../src/thread-watch.ts'
import { makeTimelineBases } from '../src/timeline-bases.ts'
import { WorkspaceReader } from '../src/workspace.ts'
import { makeHistoryStatementCounter } from './history-statement-counter.ts'
import { distribution } from './thread-history-measures.ts'

export const openTabs = Effect.fnUntraced(function* (
  filename: string,
  id: ThreadId,
  count: number,
) {
  const database = yield* serverDatabase(filename)

  if (database === undefined) {
    return yield* Effect.die('Missing server database')
  }

  const workspace = yield* WorkspaceReader
  const changes = makeThreadChanges(Date.now(), database.subscribeHistory)
  const accepts = { metadata: true, patches: makeTimelineBases() }
  const counter = makeHistoryStatementCounter()
  const sequences = Array.from({ length: count }, () => 0)
  let samples: Array<number> = []
  let previousLength = 0
  let previousFirst: WeakRef<ThreadEvent> | undefined
  let previousLast: WeakRef<ThreadEvent> | undefined
  let reads = 0
  let firstReplaced = 0
  let lastReplaced = 0

  const compare = (events: ReadonlyArray<ThreadEvent>) => {
    const [first] = events
    const last = events.at(-1)

    if (previousLength > 0 && events.length >= previousLength) {
      firstReplaced += first === previousFirst?.deref() ? 0 : 1

      lastReplaced += events[previousLength - 1] === previousLast?.deref() ? 0 : 1
    }

    previousLength = events.length

    previousFirst = first && new WeakRef(first)

    previousLast = last && new WeakRef(last)
  }

  const reader = yield* makeThreadWatchReads({
    ...workspace,
    readThread: (thread) =>
      Effect.gen(function* () {
        const started = performance.now()
        const result = yield* workspace.readThread(thread)

        samples.push(performance.now() - started)

        reads++

        compare(result.events)

        return result
      }),
  })

  const tabs = yield* Effect.forEach(sequences, (_, index) =>
    watchThread(reader, { changes, tail: () => undefined }, id, accepts).pipe(
      Stream.runForEach((frame) =>
        Effect.sync(() => {
          if (frame._tag === 'Detail' || frame._tag === 'Patch') {
            sequences[index] = frame.thread.sequence
          }
        }),
      ),
      Effect.provideService(Statement.CurrentTransformer, counter.transformer),
      Effect.forkScoped({ startImmediately: true }),
    ),
  )

  const latestSequence = database.reader<{ readonly sequence: number | null }>`
    SELECT MAX(sequence) AS sequence FROM thread_events WHERE thread_id = ${id}
  `.pipe(Effect.map(([row]) => row?.sequence ?? 0))

  const settled = (sequence: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (tabs.some((tab) => tab.pollUnsafe() !== undefined)) {
        yield* Effect.forEach(tabs, (tab) => (tab.pollUnsafe() ? Fiber.join(tab) : Effect.void))

        return yield* Effect.die('A tab stopped watching')
      }

      if (sequences.some((seen) => seen < sequence)) {
        yield* Effect.sleep('10 millis')

        yield* settled(sequence)
      }
    }).pipe(Effect.orDie)

  return {
    settle: () => latestSequence.pipe(Effect.flatMap(settled), Effect.timeout('10 seconds')),
    snapshot: () => {
      const result = {
        tabs: count,
        detail_reads: reads,
        detail_read_ms: distribution(samples),
        detail_statements: counter.snapshot(),
        first_event_replaced: firstReplaced,
        last_event_replaced: lastReplaced,
      }

      samples = []

      return result
    },
  }
})
