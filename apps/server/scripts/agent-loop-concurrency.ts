import { join } from 'node:path'

import { serverDatabase } from '@harness/agent-loop/thread-database'
import { ThreadId } from '@harness/contracts/ids'
import type { RunObserver } from '@harness/thread-runtime/run-observation'
import { Effect, FileSystem } from 'effect'
import { Statement } from 'effect/sql'

import type { AppendCounter } from './agent-loop-counter.ts'
import type { SavedThreadState } from './agent-loop-database.ts'
import { agentMemory, makeTurnTimeline, round, summarizeWindow } from './agent-loop-turn-metrics.ts'
import type { TurnRecord } from './agent-loop-turn-metrics.ts'
import {
  makeScriptedModel,
  settlementNotes,
  settlementNotesPath,
  turnPrompt,
} from './agent-loop-workload.ts'
import { makeHistoryStatementCounter } from './history-statement-counter.ts'

const makeActor = (id: ThreadId, cwd: string) => {
  const timeline = makeTurnTimeline()
  const prompt = (turn: number) => turnPrompt(turn, id)
  let appended = 0

  const observe: RunObserver['Service'] = (output) => {
    if (output._tag === 'EventAppended') {
      appended += 1
    }

    timeline.observe(output)
  }

  const model = makeScriptedModel(1, {
    request: (index, { threadId, messages }, turn) => {
      const last = messages.findLast((message) => message._tag === 'UserMessage')

      if (threadId !== id || last?.text !== prompt(turn)) {
        throw new Error(`Unexpected thread or prompt for ${id} at turn ${turn}`)
      }

      timeline.mark(`request_${index}`)
    },
    failed: timeline.failed,
  })

  return { id, cwd, timeline, model, prompt, calls: undefined, observe, appended: () => appended }
}

type Actor = ReturnType<typeof makeActor>

const lookup = (actors: ReadonlyMap<string, Actor>, key: string) => {
  const actor = actors.get(key)

  if (actor === undefined) {
    throw new Error(`Unknown benchmark thread or directory ${key}`)
  }

  return actor
}

export const concurrentThreads = Effect.fnUntraced(function* (
  project: string,
  source: ThreadId,
  count: number,
) {
  const fs = yield* FileSystem.FileSystem
  const actors = [makeActor(source, project)]

  for (let index = 1; index < count; index++) {
    const cwd = `${project}-${index}`
    const id = ThreadId.make(`0b3f7c1e-5a2d-4e8f-9c61-${String(index).padStart(12, '0')}`)

    yield* fs.makeDirectory(join(cwd, 'docs'), { recursive: true })

    yield* fs.writeFileString(join(cwd, settlementNotesPath), settlementNotes)

    actors.push(makeActor(id, cwd))
  }

  const byId = new Map(actors.map((actor) => [actor.id, actor]))
  const byDirectory = new Map(actors.map((actor) => [actor.cwd, actor]))
  const providers = (cwd: string) => lookup(byDirectory, cwd).model.layer
  const observe: RunObserver['Service'] = (output) => lookup(byId, output.threadId).observe(output)

  return { source, actors, providers, observe }
})

export type Group = Effect.Success<ReturnType<typeof concurrentThreads>>

const seedThreads = Effect.fnUntraced(function* (
  database: string,
  { source, actors }: Group,
  saved: SavedThreadState,
) {
  const server = yield* serverDatabase(database)

  if (server === undefined) {
    return yield* Effect.die(new Error('The database workers are not running'))
  }

  const { sql } = server.writer

  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('thread_events') WHERE name <> 'thread_id'
  `

  const copied = sql.literal(columns.map(({ name }) => name).join(', '))

  if (saved.threads <= 1 && actors.length > 1) {
    yield* sql.withTransaction(
      Effect.forEach(
        actors.slice(1),
        ({ id, cwd }) =>
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed)
              SELECT ${id}, ${cwd}, system_prompt, model, thinking, speed FROM threads WHERE id = ${source}
            `

            yield* sql`
              INSERT INTO thread_events (thread_id, ${copied})
              SELECT ${id}, ${copied}
              FROM thread_events WHERE thread_id = ${source} ORDER BY sequence
            `
          }),
        { discard: true },
      ),
    )
  }

  const [seed] = yield* server.reader<{ readonly events: number; readonly bytes: number }>`
    SELECT COUNT(*) AS events, COALESCE(SUM(
      COALESCE(json_extract(payload, '$.outcome.zstd.bytes'), octet_length(payload))), 0) AS bytes
    FROM thread_events
  `

  const verify = Effect.fnUntraced(function* (initial: number) {
    const counts = yield* server.reader<{ readonly id: string; readonly events: number }>`
      SELECT thread_id AS id, COUNT(*) AS events FROM thread_events GROUP BY thread_id
    `

    const totals = new Map(counts.map(({ id, events }) => [id, events]))

    for (const actor of actors) {
      if (totals.get(actor.id) !== initial + actor.appended()) {
        return yield* Effect.die(new Error(`Unexpected committed event count for ${actor.id}`))
      }
    }
  })

  return { seed, verify }
})

type Measure<E, R> = (actor: Actor, turn: number) => Effect.Effect<TurnRecord, E, R>

const runTurns =
  <E, R>(measure: Measure<E, R>, first: number, count: number) =>
  (actor: Actor) =>
    Effect.gen(function* () {
      const records: Array<TurnRecord> = []

      for (let offset = 0; offset < count; offset++) {
        records.push(yield* measure(actor, first + offset))
      }

      return records
    })

const measureBatch = <E, R>(
  actors: ReadonlyArray<Actor>,
  first: number,
  count: number,
  appends: AppendCounter,
  measure: Measure<E, R>,
) =>
  Effect.gen(function* () {
    const counter = makeHistoryStatementCounter()
    const finishAppends = appends.begin()
    const historyReads = appends.measureReads()

    const cpu = process.cpuUsage()
    const started = performance.now()

    const results = yield* Effect.forEach(actors, runTurns(measure, first, count), {
      concurrency: 'unbounded',
    }).pipe(Effect.provideService(Statement.CurrentTransformer, counter.transformer))

    const wall = performance.now() - started
    const used = process.cpuUsage(cpu)
    const records = results.flat()
    const commits = finishAppends(records.reduce((sum, record) => sum + record.events, 0))
    const digests = actors.map(({ id, model }) => ({ id, ...model.digest() }))

    Bun.gc(true)

    return {
      ...summarizeWindow(records, commits),
      cpu_ms_per_turn: round((used.user + used.system) / 1000 / records.length),
      wall_ms: round(wall),
      turns_per_second: round((1000 * records.length) / wall),
      history_statements: counter.snapshot(),
      admission_statements: counter.admissionSnapshot(),
      ...historyReads(),
      ...agentMemory(),
      request_digests: digests,
    }
  })

export const measureThreads = <E, R>(
  database: string,
  group: Group,
  saved: SavedThreadState,
  turns: number,
  appends: AppendCounter,
  measure: Measure<E, R>,
) =>
  Effect.gen(function* () {
    const { seed, verify } = yield* seedThreads(database, group, saved)

    if (seed?.events !== saved.events * group.actors.length) {
      return yield* Effect.die(new Error('Unexpected initial event count in the shared database'))
    }

    const afterSeed = agentMemory()
    const cold = yield* measureBatch(group.actors, saved.turns + 1, 1, appends, measure)
    const warm = yield* measureBatch(group.actors, saved.turns + 2, turns, appends, measure)

    yield* verify(saved.events)

    return [
      { phase: 'cold', seed, after_seed: afterSeed, ...cold },
      { phase: 'warm', ...warm },
    ]
  })
