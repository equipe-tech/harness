import { serverDatabase } from '@harness/agent-loop/thread-database'
import { readSavedHistory, ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { Console, Effect } from 'effect'
import { Statement } from 'effect/sql'

import { retainedCharacters } from '../../../packages/agent-loop/src/thread-history-cache.ts'
import { makeHistoryStatementCounter } from './history-statement-counter.ts'
import {
  distribution,
  elapsed,
  megabytes,
  processUsage,
  retainedMemory,
  round,
} from './thread-history-measures.ts'
import { historyOf, turnCommits } from './thread-history-workload.ts'

type InterfaceRead = 'none' | 'peek' | 'admit'

const scenarios: ReadonlyArray<{
  readonly name: string
  readonly agents: number
  readonly reader: InterfaceRead
}> = [
  { name: 'below-budget-admitting', agents: 7, reader: 'admit' },
  { name: 'at-budget-peeking', agents: 8, reader: 'peek' },
  { name: 'at-budget-admitting', agents: 8, reader: 'admit' },
  { name: 'above-budget-agents', agents: 9, reader: 'none' },
]

export const saturationScenarioNames = scenarios.map(({ name }) => name)

const interfaceThread = 'saturation-interface'

const agentThread = (index: number) => `saturation-agent-${index}`

export const saturationThreads = (events: number) => [
  ...Array.from({ length: 9 }, (_, index) => ({
    id: agentThread(index),
    payloads: historyOf(events, 70_000 + index),
  })),
  { id: interfaceThread, payloads: historyOf(events, 79_999) },
]

const characters = (threads: ReadonlyArray<{ readonly payloads: ReadonlyArray<string> }>) =>
  threads.reduce(
    (total, { payloads }) => total + payloads.reduce((sum, payload) => sum + payload.length, 0),
    0,
  )

export const measureSaturation = Effect.fnUntraced(function* (
  filename: string,
  name: string,
  seeded: ReturnType<typeof saturationThreads>,
  rounds: number,
  flushProbe: ThreadId,
) {
  const scenario = scenarios.find((candidate) => candidate.name === name)
  const database = yield* serverDatabase(filename)

  if (scenario === undefined || database === undefined) {
    return yield* Effect.die(`Missing saturation scenario ${name} or server database`)
  }

  const store = yield* ThreadStore
  const counter = makeHistoryStatementCounter()
  const plain = readSavedHistory(database.reader)
  const flush = plain(flushProbe)

  const agents = Array.from({ length: scenario.agents }, (_, index) =>
    ThreadId.make(agentThread(index)),
  )

  const interfaceId = ThreadId.make(interfaceThread)

  const interfaceRead = {
    none: undefined,
    peek: (id: ThreadId) =>
      Effect.flatMap(database.history.peek(id), (held) =>
        held === undefined ? plain(id) : Effect.succeed(held),
      ),
    admit: database.history.read,
  }[scenario.reader]

  const workingSet = seeded.filter(
    ({ id }) =>
      agents.some((agent) => agent === id) ||
      (scenario.reader === 'admit' && id === interfaceThread),
  )

  const plainUsage = processUsage()

  const plainMs = yield* Effect.forEach(Array.from({ length: 5 }), () =>
    elapsed(plain(interfaceId)),
  )

  const plainCpu = plainUsage()
  const baseline = yield* retainedMemory(flush)

  yield* Effect.forEach(agents, (id) => store.read(id), { discard: true })

  if (interfaceRead !== undefined) {
    yield* interfaceRead(interfaceId)
  }

  const agentMs: Array<number> = []
  const interfaceMs: Array<number> = []
  let reused = 0
  const usage = processUsage()

  const measured = Effect.gen(function* () {
    for (let round = 0; round < rounds; round++) {
      if (interfaceRead !== undefined) {
        interfaceMs.push(yield* elapsed(interfaceRead(interfaceId)))
      }

      for (const [index, id] of agents.entries()) {
        const [opening] = turnCommits(3_000_000 + round * 100 + index)

        yield* store.appendBatch(id, opening?.events ?? [])

        const loads = counter.counts.load

        agentMs.push(yield* elapsed(store.read(id)))

        if (counter.counts.load === loads) {
          reused++
        }
      }
    }
  }).pipe(Effect.provideService(Statement.CurrentTransformer, counter.transformer))

  yield* measured

  const { wallMs, cpuMs } = usage()
  const after = yield* retainedMemory(flush)

  yield* Console.log(
    JSON.stringify({
      phase: 'saturation',
      scenario: scenario.name,
      agents: scenario.agents,
      interfaceRead: scenario.reader,
      eventsPerThread: seeded[0]?.payloads.length,
      workingSetMB: megabytes(characters(workingSet)),
      budgetMB: megabytes(retainedCharacters),
      rounds,
      agentReads: { reused, total: rounds * agents.length },
      agentReadMs: distribution(agentMs),
      plainReadMs: distribution(plainMs),
      plainCpuMsPerRead: round(plainCpu.cpuMs / plainMs.length),
      interfaceReadMs: interfaceMs.length === 0 ? null : distribution(interfaceMs),
      statements: counter.snapshot(),
      wallMs,
      cpuMs,
      cpuMsPerAgentRead: round(cpuMs / (rounds * agents.length)),
      heapGrowthMB: round(after.heapMB - baseline.heapMB),
      memoryMetric: after.memoryMetric,
      rssMB: after.rssMB,
      peakRssMB: after.peakRssMB,
    }),
  )
})
