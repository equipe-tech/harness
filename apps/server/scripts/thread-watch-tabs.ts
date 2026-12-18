import { serverDatabase } from '@harness/agent-loop/thread-database'
import { readSavedHistory, ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import { Console, Deferred, Effect, Fiber, Stream } from 'effect'
import { Statement } from 'effect/sql'

import { makeThreadChanges } from '../src/thread-changes.ts'
import { watchThread } from '../src/thread-watch.ts'
import { WorkspaceReader } from '../src/workspace.ts'
import { makeHistoryStatementCounter } from './history-statement-counter.ts'
import {
  distribution,
  elapsed,
  processUsage,
  retainedMemory,
  round,
} from './thread-history-measures.ts'
import { turnCommits } from './thread-history-workload.ts'

export type AgentHistory = 'held' | 'unheld'

export const measureTabs = Effect.fnUntraced(function* (
  filename: string,
  id: ThreadId,
  scenario: { readonly tabs: number; readonly history: AgentHistory; readonly seconds: number },
  flushProbe: ThreadId,
) {
  const database = yield* serverDatabase(filename)

  if (database === undefined) {
    return yield* Effect.die('Missing server database')
  }

  const store = yield* ThreadStore
  const workspace = yield* WorkspaceReader
  const plain = readSavedHistory(database.reader)
  const agentStatements = makeHistoryStatementCounter()
  const interfaceStatements = makeHistoryStatementCounter()
  const flush = plain(flushProbe)
  const changes = makeThreadChanges(Date.now(), database.subscribeHistory)

  const agentRead: (thread: ThreadId) => Effect.Effect<ReadonlyArray<unknown>, unknown> =
    scenario.history === 'held' ? store.read : plain

  const readThreadMs: Array<number> = []
  const agentReadMs: Array<number> = []
  const commitMs: Array<number> = []
  const lagMs: Array<number> = []
  const committedAt = new Map<number, number>()
  const frames = Array.from({ length: scenario.tabs }, () => 0)
  let failures = 0
  let measuring = false

  const reader = {
    revision: workspace.revision,
    readThread: (thread: ThreadId) =>
      Effect.gen(function* () {
        const start = performance.now()
        const read = yield* workspace.readThread(thread)

        if (measuring) {
          readThreadMs.push(performance.now() - start)
        }

        return read
      }),
  }

  const events = (yield* agentRead(id)).length
  const baseline = yield* retainedMemory(flush)
  const ready = yield* Effect.forEach(frames, () => Deferred.make<void>())

  const tab = (index: number) =>
    watchThread(reader, { changes, tail: () => undefined }, id).pipe(
      Stream.runForEach((frame) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(ready[index] ?? (yield* Deferred.make<void>()), undefined)

          if (!measuring) {
            return
          }

          frames[index] = (frames[index] ?? 0) + 1

          const at = frame._tag === 'Detail' ? committedAt.get(frame.thread.sequence) : undefined

          if (at !== undefined) {
            lagMs.push(performance.now() - at)
          }
        }),
      ),
      Effect.catch(() => Effect.sync(() => failures++)),
      Effect.forever,
      Effect.provideService(Statement.CurrentTransformer, interfaceStatements.transformer),
    )

  const watchers = yield* Effect.forEach(frames, (_, index) =>
    Effect.forkChild(tab(index), { startImmediately: true }),
  )

  yield* Effect.forEach(ready, Deferred.await, { discard: true })

  measuring = true

  const initialInterface = interfaceStatements.snapshot()
  const usage = processUsage()
  const deadline = performance.now() + scenario.seconds * 1000

  const agent = Effect.gen(function* () {
    for (let turn = 4_000_000; performance.now() < deadline; turn++) {
      for (const { events: batch, reads } of turnCommits(turn)) {
        const start = performance.now()
        const saved = yield* store.appendBatch(id, batch)

        commitMs.push(performance.now() - start)

        committedAt.set(saved.at(-1)?.sequence ?? 0, performance.now())

        for (let count = 0; count < reads; count++) {
          agentReadMs.push(yield* elapsed(agentRead(id)))
        }

        yield* Effect.sleep('100 millis')
      }
    }
  })

  yield* agent.pipe(
    Effect.provideService(Statement.CurrentTransformer, agentStatements.transformer),
  )

  const { wallMs, cpuMs } = usage()
  const interfaceCounts = interfaceStatements.snapshot()

  measuring = false

  yield* Fiber.interruptAll(watchers)

  const after = yield* retainedMemory(flush)

  yield* Console.log(
    JSON.stringify({
      phase: 'tabs',
      tabs: scenario.tabs,
      agentHistory: scenario.history,
      events,
      seconds: round(wallMs / 1000),
      framesPerTab: distribution(frames),
      readThreadCalls: readThreadMs.length,
      readThreadPerSecond: round(readThreadMs.length / (wallMs / 1000)),
      readThreadMs: distribution(readThreadMs),
      frameLagMs: distribution(lagMs),
      agentReadMs: distribution(agentReadMs),
      commitMs: distribution(commitMs),
      agentStatements: agentStatements.snapshot(),
      interfaceStatements: {
        load: interfaceCounts.load - initialInterface.load,
        tail: interfaceCounts.tail - initialInterface.tail,
        full: interfaceCounts.full - initialInterface.full,
      },
      failures,
      cpuMsPerSecond: round(cpuMs / (wallMs / 1000)),
      heapGrowthMB: round(after.heapMB - baseline.heapMB),
      rssMB: after.rssMB,
      peakRssMB: after.peakRssMB,
    }),
  )
})
