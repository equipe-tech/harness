import { serverDatabase } from '@harness/agent-loop/thread-database'
import { readSavedHistory, ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import { Console, Deferred, Effect, Fiber, Stream } from 'effect'
import { Statement } from 'effect/sql'

import { makeThreadChanges } from '../src/thread-changes.ts'
import { makeThreadWatchReads, watchThread } from '../src/thread-watch.ts'
import { WorkspaceReader } from '../src/workspace.ts'
import { makeHistoryStatementCounter } from './history-statement-counter.ts'
import { makeThreadFrameLag } from './thread-frame-lag.ts'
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
  const tabReadWaitMs: Array<number> = []
  const agentReadMs: Array<number> = []
  const commitMs: Array<number> = []
  const lag = makeThreadFrameLag(scenario.tabs)
  const drained = yield* Deferred.make<void>()
  let finishing = false
  const frames = Array.from({ length: scenario.tabs }, () => 0)
  let failures = 0
  let measuring = false

  const measureRead =
    (read: typeof workspace.readThread, samples: Array<number>) => (thread: ThreadId) =>
      Effect.gen(function* () {
        const start = performance.now()
        const result = yield* read(thread)

        if (measuring) {
          samples.push(performance.now() - start)
        }

        return result
      })

  const shared = yield* makeThreadWatchReads({
    ...workspace,
    readThread: measureRead(workspace.readThread, readThreadMs),
  })

  const reader = {
    ...shared,
    readThread: measureRead(shared.readThread, tabReadWaitMs),
  }

  if (!reader.idleThread) {
    return yield* Effect.die('Missing shared thread monitor')
  }

  const events = (yield* agentRead(id)).length
  const baseline = yield* retainedMemory(flush)
  const ready = yield* Effect.forEach(frames, () => Deferred.make<void>())

  const tab = (opened: Deferred.Deferred<void>, index: number) =>
    watchThread(reader, { changes, tail: () => undefined }, id).pipe(
      Stream.runForEach((frame) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(opened, undefined)

          if (!measuring) {
            return
          }

          frames[index] = (frames[index] ?? 0) + 1

          if (frame._tag === 'Detail') {
            lag.detail(index, frame.thread.sequence, performance.now())

            if (finishing && lag.caughtUp()) {
              yield* Deferred.succeed(drained, undefined)
            }
          }
        }),
      ),
      Effect.catch(() => Effect.sync(() => failures++)),
      Effect.forever,
      Effect.provideService(Statement.CurrentTransformer, interfaceStatements.transformer),
    )

  const watchers = yield* Effect.forEach(ready, (opened, index) =>
    Effect.forkChild(tab(opened, index), { startImmediately: true }),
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

        const last = saved.at(-1)

        if (last === undefined) {
          return yield* Effect.die('Missing committed thread events')
        }

        lag.commit(last.sequence, performance.now())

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

  finishing = true

  if (!lag.caughtUp()) {
    yield* Deferred.await(drained).pipe(Effect.timeout('10 seconds'))
  }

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
      tabReadWaitMs: distribution(tabReadWaitMs),
      frameLagMs: distribution(lag.samples),
      agentReadMs: distribution(agentReadMs),
      commitMs: distribution(commitMs),
      agentStatements: agentStatements.snapshot(),
      interfaceStatements: {
        load: interfaceCounts.load - initialInterface.load,
        restore: interfaceCounts.restore - initialInterface.restore,
        tail: interfaceCounts.tail - initialInterface.tail,
        full: interfaceCounts.full - initialInterface.full,
      },
      failures,
      cpuMsPerSecond: round(cpuMs / (wallMs / 1000)),
      heapGrowthMB: round(after.heapMB - baseline.heapMB),
      memoryMetric: after.memoryMetric,
      rssMB: after.rssMB,
      peakRssMB: after.peakRssMB,
    }),
  )
})
