import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { readSavedHistory, ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Console, Effect, FileSystem } from 'effect'
import type { Scope } from 'effect'

import { eventCharacters } from '../../../packages/agent-loop/src/stored-tool-output.ts'
import { localWorkspace, WorkspaceReader } from '../src/workspace.ts'
import {
  measureSaturation,
  saturationScenarioNames,
  saturationThreads,
} from './history-cache-saturation.ts'
import { distribution, elapsed, retainedMemory, round } from './thread-history-measures.ts'
import { historyOf, seedDatabase, sourceHistories, turnCommits } from './thread-history-workload.ts'
import type { SeededPayload } from './thread-history-workload.ts'
import { measureTabs } from './thread-watch-tabs.ts'
import type { AgentHistory } from './thread-watch-tabs.ts'

const option = (name: string) => {
  const index = Bun.argv.indexOf(name)

  return index === -1 ? undefined : Bun.argv[index + 1]
}

const sizes = (option('--sizes') ?? '2000,8000,16000').split(',').map(Number)
const agentCount = Number(option('--agents') ?? '8')
const turnCount = Number(option('--turns') ?? '40')
const agentEvents = Number(option('--agent-events') ?? '2000')
const saturationEvents = Number(option('--saturation-events') ?? '4500')
const saturationRounds = Number(option('--saturation-rounds') ?? '6')
const tabCounts = (option('--tabs') ?? '1,4,8').split(',').map(Number)
const tabEvents = Number(option('--tab-events') ?? '8000')
const tabSeconds = Number(option('--tab-seconds') ?? '5')
const source = option('--from')

const allPhases = ['reads', 'memory', 'agents', 'saturation', 'tabs', 'triggers'] as const
const phases = new Set<string>((option('--phases') ?? allPhases.join(',')).split(','))

if ([...phases].some((phase) => !allPhases.some((known) => known === phase))) {
  throw new Error(`--phases accepts ${allPhases.join(', ')}`)
}

const sourceThreads = Bun.argv.flatMap((value, index) =>
  Bun.argv[index - 1] === '--thread' ? [value] : [],
)

const copies = ['a', 'b', 'c']
const modes = ['plain', 'cached', 'verified'] as const
const heapProbe = ThreadId.make('heap-probe')
const agentHistories: ReadonlyArray<AgentHistory> = ['unheld', 'held']

const tabScenarios = tabCounts.flatMap((tabs, index) =>
  agentHistories.map((history) => ({
    id: ThreadId.make(`tabs-${index}-${history}`),
    tabs,
    history,
    seconds: tabSeconds,
  })),
)

type ThreadGroup = {
  readonly label: string
  readonly events: number
  readonly megabytes: number
  readonly ids: readonly [ThreadId, ...Array<ThreadId>]
}

const megabytes = (payloads: ReadonlyArray<SeededPayload>) => {
  const characters = payloads.reduce(
    (total, row) => total + (typeof row === 'string' ? row.length : eventCharacters(row)),
    0,
  )

  return round(characters / 1_048_576)
}

const repeat = <E, R>(measure: Effect.Effect<number, E, R>, times: number) =>
  Effect.forEach(Array.from({ length: times }), () => measure)

const readers = Effect.fnUntraced(function* (filename: string) {
  const database = yield* serverDatabase(filename)

  if (database === undefined) {
    return yield* Effect.die('Missing server database')
  }

  return { store: yield* ThreadStore, plain: readSavedHistory(database.reader) }
})

const retainedHeapMegabytes = Effect.fnUntraced(function* (filename: string) {
  const { plain } = yield* readers(filename)

  return (yield* retainedMemory(plain(heapProbe))).heapMB
})

const sameHistory = Effect.fnUntraced(function* (filename: string, id: ThreadId) {
  const { store, plain } = yield* readers(filename)

  if (!Bun.deepEquals(yield* store.read(id), yield* plain(id))) {
    return yield* Effect.die(`Cached history of ${id} differs from SQLite`)
  }
})

const externalConnection = (filename: string) => {
  const database = new Database(filename)

  database.run('PRAGMA busy_timeout = 5000')

  return database
}

const measureReads = Effect.fnUntraced(function* (filename: string, group: ThreadGroup) {
  const { store, plain } = yield* readers(filename)
  const workspace = yield* WorkspaceReader
  const [id] = group.ids
  using external = externalConnection(filename)

  yield* plain(id)

  const plainMs = distribution(yield* repeat(elapsed(plain(id)), 10))
  const readThreadUnheldMs = distribution(yield* repeat(elapsed(workspace.readThread(id)), 5))

  const coldMs = distribution(
    yield* Effect.forEach([...group.ids.slice(1), id], (thread) => elapsed(store.read(thread))),
  )

  const warmMs = distribution(yield* repeat(elapsed(store.read(id)), 20))

  const turnMs = distribution(
    yield* Effect.forEach(
      Array.from({ length: 10 }, (_, turn) => 1_000_000 + turn),
      (turn) =>
        Effect.andThen(
          Effect.forEach(turnCommits(turn), ({ events }) => store.appendBatch(id, events)),
          elapsed(store.read(id)),
        ),
    ),
  )

  const invalidatedMs = distribution(
    yield* repeat(
      Effect.suspend(() => {
        external.run(
          'UPDATE thread_events SET recorded_at = recorded_at WHERE thread_id = ? AND sequence = 1',
          [id],
        )

        return elapsed(store.read(id))
      }),
      3,
    ),
  )

  const readThreadHeldMs = distribution(yield* repeat(elapsed(workspace.readThread(id)), 5))

  yield* sameHistory(filename, id)

  yield* Console.log(
    JSON.stringify({
      phase: 'reads',
      thread: group.label,
      events: group.events,
      payloadMB: group.megabytes,
      plainMs,
      coldMs,
      warmMs,
      afterTurnMs: turnMs,
      afterExternalWriteMs: invalidatedMs,
      readThreadUnheldMs,
      readThreadHeldMs,
    }),
  )
})

const measureMemory = Effect.fnUntraced(function* (
  filename: string,
  groups: ReadonlyArray<ThreadGroup>,
) {
  const { store } = yield* readers(filename)
  const before = yield* retainedHeapMegabytes(filename)
  let payloadMB = 0

  for (const group of groups) {
    yield* store.read(group.ids[0])

    payloadMB += group.megabytes

    yield* Console.log(
      JSON.stringify({
        phase: 'memory',
        thread: group.label,
        events: group.events,
        cachedPayloadMB: round(payloadMB),
        heapGrowthMB: round((yield* retainedHeapMegabytes(filename)) - before),
      }),
    )
  }

  const all = groups.flatMap(({ ids }) => ids)

  yield* Effect.forEach(all, (id) => store.read(id), { discard: true })

  yield* Console.log(
    JSON.stringify({
      phase: 'memory-budget',
      threads: all.length,
      readPayloadMB: round(
        groups.reduce((total, group) => total + group.megabytes * group.ids.length, 0),
      ),
      heapGrowthMB: round((yield* retainedHeapMegabytes(filename)) - before),
    }),
  )
})

const runAgents = Effect.fnUntraced(function* (
  filename: string,
  mode: (typeof modes)[number],
  ids: ReadonlyArray<ThreadId>,
) {
  const { store, plain } = yield* readers(filename)

  const read: (id: ThreadId) => Effect.Effect<unknown, unknown> =
    mode === 'plain' ? plain : store.read

  using external = externalConnection(filename)

  const edit = external.prepare(
    "UPDATE thread_events SET payload = json_set(payload, '$.item.text', ?) WHERE thread_id = ? AND sequence = 3",
  )

  const readMs: Array<number> = []
  const turnMs: Array<number> = []
  let checks = 0

  const agent = Effect.fnUntraced(function* (own: ThreadId, worker: ThreadId, index: number) {
    for (let turn = 0; turn < turnCount; turn++) {
      const start = performance.now()

      for (const { events, reads } of turnCommits(index * 100_000 + turn)) {
        yield* store.appendBatch(own, events)

        for (let count = 0; count < reads; count++) {
          readMs.push(yield* elapsed(read(own)))
        }
      }

      readMs.push(yield* elapsed(read(worker)))

      turnMs.push(performance.now() - start)

      if (turn % 7 === 3) {
        edit.run(`external edit ${turn}`, own)
      }

      if (mode === 'verified') {
        yield* sameHistory(filename, own)

        checks++
      }
    }
  })

  const before = yield* retainedHeapMegabytes(filename)
  const start = performance.now()

  yield* Effect.forEach(
    ids,
    (own, index) => agent(own, ids[(index + 1) % ids.length] ?? own, index),
    { concurrency: 'unbounded', discard: true },
  )

  const wallMs = performance.now() - start
  const heapGrowthMB = round((yield* retainedHeapMegabytes(filename)) - before)

  yield* Effect.forEach(ids, (id) => sameHistory(filename, id), { discard: true })

  yield* Console.log(
    JSON.stringify({
      phase: 'agents',
      mode,
      agents: ids.length,
      turns: turnCount,
      startEvents: agentEvents,
      readMs: distribution(readMs),
      turnMs: distribution(turnMs),
      wallMs: round(wallMs),
      heapGrowthMB,
      consistencyChecks: checks + ids.length,
    }),
  )
})

const measureTriggers = (filename: string) => {
  using database = externalConnection(filename)

  const definitions = database
    .query<{ readonly name: string; readonly sql: string }, []>(
      "SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name GLOB 'history_revision_*'",
    )
    .all()

  const payloads = historyOf(13, 99)

  const insert = database.prepare(
    'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, ?, ?, ?)',
  )

  const commitTurns = (id: string) =>
    Array.from({ length: 300 }, (_, turn) => {
      const start = performance.now()

      database.transaction(() => {
        payloads.forEach((payload, index) => {
          insert.run(id, turn * payloads.length + index + 1, payload, 1)
        })
      })()

      return performance.now() - start
    })

  const removeThread = (id: string) => {
    const start = performance.now()

    database.run('DELETE FROM thread_events WHERE thread_id = ?', [id])

    return round(performance.now() - start)
  }

  return Array.from({ length: 3 }, (_, attempt) => {
    const covered = commitTurns(`triggers-on-${attempt}`)
    const coveredDelete = removeThread(`triggers-on-${attempt}`)

    for (const { name } of definitions) {
      database.run(`DROP TRIGGER ${name}`)
    }

    const bare = commitTurns(`triggers-off-${attempt}`)
    const bareDelete = removeThread(`triggers-off-${attempt}`)

    for (const { sql } of definitions) {
      database.run(sql)
    }

    return {
      commitOf13Ms: { with: distribution(covered).p50, without: distribution(bare).p50 },
      deleteOf3900Ms: { with: coveredDelete, without: bareDelete },
    }
  })
}

const agentIds = (mode: (typeof modes)[number]) =>
  Array.from({ length: agentCount }, (_, index) => ThreadId.make(`agent-${mode}-${index}`))

const phaseThreads = {
  agents: () =>
    modes.flatMap((mode) =>
      agentIds(mode).map((id, index) => ({ id, payloads: historyOf(agentEvents, 50_000 + index) })),
    ),
  saturation: () => saturationThreads(saturationEvents),
  tabs: () => {
    const payloads = historyOf(tabEvents, 90_000)

    return tabScenarios.map(({ id }) => ({ id, payloads }))
  },
}

const seededFor = (phase: keyof typeof phaseThreads) =>
  phases.has(phase) ? phaseThreads[phase]() : []

const syntheticThreads = () =>
  phases.has('reads') || phases.has('memory')
    ? sizes.flatMap((events) =>
        copies.map((copy, index) => ({
          id: `size-${events}-${copy}`,
          payloads: historyOf(events, events + index),
        })),
      )
    : []

const benchmark = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-history-bench-' })
  const filename = join(directory, 'threads.sqlite')

  const synthetic = syntheticThreads()
  const sourced = source === undefined ? [] : sourceHistories(source, sourceThreads)
  const saturated = seededFor('saturation')

  seedDatabase(filename, directory, [
    ...synthetic,
    ...sourced,
    ...seededFor('agents'),
    ...saturated,
    ...seededFor('tabs'),
    { id: heapProbe, payloads: historyOf(20, 1) },
  ])

  const groups: Array<ThreadGroup> = [
    ...sizes.map((events) => ({
      label: `synthetic-${events}`,
      events,
      megabytes: megabytes(synthetic.find(({ id }) => id === `size-${events}-a`)?.payloads ?? []),
      ids: [
        ThreadId.make(`size-${events}-a`),
        ...copies.slice(1).map((copy) => ThreadId.make(`size-${events}-${copy}`)),
      ] as const,
    })),
    ...sourced.map(({ id, payloads }) => ({
      label: id,
      events: payloads.length,
      megabytes: megabytes(payloads),
      ids: [ThreadId.make(id)] as const,
    })),
  ]

  const server = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | ThreadStore | WorkspaceReader>) =>
    Effect.flatMap(makeThreadAuthority, (authority) =>
      effect.pipe(
        Effect.provide(localWorkspace(filename, authority)),
        Effect.provide(ThreadStore.sqlite(filename)),
        Effect.provide(threadDatabaseWorkers(filename)),
      ),
    ).pipe(Effect.scoped)

  const runs: Record<(typeof allPhases)[number], Effect.Effect<unknown, unknown>> = {
    reads: server(Effect.forEach(groups, (group) => measureReads(filename, group))),
    memory: server(measureMemory(filename, groups)),
    agents: Effect.forEach(modes, (mode) => server(runAgents(filename, mode, agentIds(mode)))),
    saturation: Effect.forEach(saturationScenarioNames, (name) =>
      server(measureSaturation(filename, name, saturated, saturationRounds, heapProbe)),
    ),
    tabs: Effect.forEach(tabScenarios, (scenario) =>
      server(measureTabs(filename, scenario.id, scenario, heapProbe)),
    ),
    triggers: Effect.suspend(() =>
      Console.log(JSON.stringify({ phase: 'triggers', rounds: measureTriggers(filename) })),
    ),
  }

  yield* Console.log(
    JSON.stringify({ phase: 'open', migrationMs: round(yield* elapsed(server(Effect.void))) }),
  )

  yield* Effect.forEach(
    allPhases.filter((phase) => phases.has(phase)),
    (phase) => runs[phase],
    { discard: true },
  )
})

await benchmark.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)
