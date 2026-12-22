import { Database } from 'bun:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Console, Effect, Result, Schema } from 'effect'
import { Statement } from 'effect/sql'

import { distribution, round } from '../../apps/server/scripts/thread-history-measures.ts'
import { threadDatabaseWorkers } from '../../packages/agent-loop/src/thread-database.ts'
import { makeThreadLog } from '../../packages/agent-loop/src/thread-log.ts'
import { searchEvents } from '../../packages/agent-loop/src/thread-recall.ts'
import { ThreadStore } from '../../packages/agent-loop/src/thread-store.ts'
import { InputId, RunId, ThreadId } from '../../packages/contracts/src/ids.ts'
import type { ThreadEventData } from '../../packages/contracts/src/thread-event.ts'
import { searchTerms } from './memory-retrieval.ts'

const profiles = ['alex', 'morgan', 'riley'] as const

const SessionId = Schema.Union([Schema.NonEmptyString, Schema.Natural])

const identifier = (value: typeof SessionId.Type) =>
  /^\d+$/.test(String(value)) ? String(value).padStart(6, '0') : String(value)

const probe = `indexwarmup${crypto.randomUUID().replaceAll('-', '')}`

const decodeSessions = Schema.decodeUnknownSync(
  Schema.Struct({
    sessions: Schema.NonEmptyArray(
      Schema.Struct({
        id: SessionId,
        messages: Schema.NonEmptyArray(Schema.String),
      }),
    ),
  }),
)

const decodeFacts = Schema.decodeUnknownSync(
  Schema.Struct({
    facts: Schema.NonEmptyArray(
      Schema.Struct({
        id: Schema.Int,
        source_session_ids: Schema.NonEmptyArray(SessionId),
      }),
    ),
  }),
)

const decodeTask = Schema.decodeUnknownSync(
  Schema.Struct({
    test: Schema.NonEmptyString,
    load_bearing_facts: Schema.NonEmptyArray(Schema.Int),
  }),
)

const yaml = <A>(path: string, decode: (value: unknown) => A) =>
  Effect.promise(async () => decode(Bun.YAML.parse(await Bun.file(path).text())))

const corpus = ({ sessions }: ReturnType<typeof decodeSessions>) => {
  const events: Array<ThreadEventData> = []
  const sources = new Map<number, string>()
  const identifiers = new Set<string>()

  for (const session of sessions) {
    const id = identifier(session.id)
    const { messages } = session

    if (identifiers.has(id)) {
      throw new Error('Duplicate session')
    }

    identifiers.add(id)

    const runId = RunId.make(id)

    for (const text of messages) {
      const inputId = InputId.make(String(events.length + 1))

      sources.set(events.length + 1, id)

      events.push(
        {
          _tag: 'InputQueued',
          inputId,
          text,
          delivery: 'Interrupt',
          mentions: [],
          attachments: [],
        },
        { _tag: 'InputAccepted', inputId, runId },
      )
    }

    events.push({ _tag: 'RunEnded', runId })
  }

  return { events, sources, identifiers }
}

type Corpus = ReturnType<typeof corpus>

export const factLinks = (data: unknown, known: ReadonlySet<string>) => {
  const { facts } = decodeFacts(data)
  const links = new Map(facts.map(({ id, source_session_ids }) => [id, source_session_ids]))

  if (links.size !== facts.length) {
    throw new Error('Duplicate fact')
  }

  return (required: ReadonlyArray<number>) =>
    Array.from(new Set(required), (fact) => {
      const sessions = links.get(fact)?.map(identifier)

      if (!sessions || sessions.some((id) => !known.has(id))) {
        throw new Error(`Missing source for fact ${fact}`)
      }

      return sessions
    })
}

const loadTasks = Effect.fnUntraced(function* (root: string, persona: string, source: Corpus) {
  const evidenceFor = yield* yaml(
    join(root, 'registry', 'personas', persona, 'facts.yaml'),
    (data) => factLinks(data, source.identifiers),
  )

  return yield* Effect.forEach(
    Array.from({ length: 200 }, (_, i) => i + 1),
    (n) =>
      Effect.gen(function* () {
        const file = String(n).padStart(3, '0') + '.yaml'
        const task = yield* yaml(join(root, 'tests', persona, file), decodeTask)

        return { search: searchTerms(task.test), evidence: evidenceFor(task.load_bearing_facts) }
      }),
  )
})

export const evidenceSummary = () => {
  const elapsed: Array<number> = []
  let any = 0
  let all = 0
  let found = 0
  let total = 0

  const add = (
    ms: number,
    positions: ReadonlyArray<number>,
    evidence: ReadonlyArray<ReadonlyArray<string>>,
    sources: ReadonlyMap<number, string>,
  ) => {
    const matches = new Set(
      positions.map((sequence) => {
        const session = sources.get(sequence)

        if (!session) {
          throw new Error('Unmapped event in retrieval results.')
        }

        return session
      }),
    )

    const covered = evidence.filter((alternatives) =>
      alternatives.some((session) => matches.has(session)),
    ).length

    elapsed.push(ms)

    total += evidence.length

    found += covered

    any += Number(covered > 0)

    all += Number(covered === evidence.length)
  }

  const report = () => ({
    tasks: elapsed.length,
    any,
    all,
    found,
    total,
    lookupMs: distribution(elapsed),
  })

  return { add, report }
}

const counters = () => ({
  scan: evidenceSummary(),
  memory: evidenceSummary(),
  persisted: evidenceSummary(),
})

const report = (results: ReturnType<typeof counters>) => ({
  scan: results.scan.report(),
  memory: results.memory.report(),
  persisted: results.persisted.report(),
})

const open = <A, E>(filename: string, program: Effect.Effect<A, E, ThreadStore>) =>
  program.pipe(
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadDatabaseWorkers(filename)),
  )

const seed = Effect.fnUntraced(function* (filename: string, thread: ThreadId, source: Corpus) {
  const store = yield* ThreadStore

  for (let i = 0; i < source.events.length; i += 384) {
    yield* store.appendBatch(thread, source.events.slice(i, i + 384))
  }

  using db = new Database(filename, { readonly: true })

  const size = db.query<{ bytes: number }, []>(
    'SELECT page_size*page_count AS bytes FROM pragma_page_count, pragma_page_size',
  )

  const before = size.get()?.bytes
  const start = performance.now()

  yield* store.searchLog(thread, { search: probe }, () => [])

  const buildMs = round(performance.now() - start)
  const after = size.get()?.bytes

  const row = db
    .query<{ records: number; through: number }, [string]>(
      'SELECT through,records FROM thread_search_state WHERE thread_id=?',
    )
    .get(thread)

  if (
    !before ||
    !after ||
    row?.through !== source.events.length ||
    row.records !== source.sources.size
  ) {
    throw new Error('Could not confirm the persisted search cursor.')
  }

  return { buildMs, originalBytes: before, indexBytes: after - before, records: row.records }
})

const verifyLookup = Effect.fnUntraced(function* (store: ThreadStore['Service'], thread: ThreadId) {
  let indexed = false
  let loaded = false

  const check: Statement.Transformer = (statement) =>
    Effect.sync(() => {
      const [sql] = statement.compile()

      if (sql.includes('CROSS JOIN thread_search_records')) {
        indexed = true
      }

      if (sql.includes('e.payload')) {
        loaded = true
      }

      return statement
    })

  const result = yield* store
    .searchLog(thread, { search: probe }, () => [])
    .pipe(Effect.provideService(Statement.CurrentTransformer, check))

  if (!indexed || loaded || result.events.length) {
    throw new Error('Expected a persisted posting lookup without event replay.')
  }
})

const evaluate = Effect.fnUntraced(function* (
  root: string,
  persona: string,
  totals: ReturnType<typeof counters>,
) {
  const directory = yield* Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), 'harness-retrieval-'))),
    (path) => Effect.promise(() => rm(path, { recursive: true })),
  )

  const filename = join(directory, 'threads.sqlite')

  const sessions = yield* yaml(
    join(root, 'registry', 'personas', persona, 'life_sim.yaml'),
    decodeSessions,
  )

  const source = corpus(sessions)
  const thread = ThreadId.make(persona)
  const storage = yield* open(filename, seed(filename, thread, source))
  const tasks = yield* loadTasks(root, persona, source)
  const results = counters()
  const memory = yield* makeThreadLog

  yield* open(
    filename,
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const events = yield* store.read(thread)

      for (const [i, { search, evidence }] of tasks.entries()) {
        const modes = ['scan', 'memory', 'persisted'] as const

        for (const mode of [...modes.slice(i % 3), ...modes.slice(0, i % 3)]) {
          const start = performance.now()

          const positions =
            mode === 'scan'
              ? Result.getOrThrow(searchEvents(events, search, 1)).sequences
              : (yield* mode === 'memory'
                  ? memory(thread, events, { search, limit: 5 })
                  : store.searchLog(thread, { search, limit: 5 }, () => [])).events.map(
                  ({ sequence }) => sequence,
                )

          const duration = performance.now() - start

          results[mode].add(duration, positions, evidence, source.sources)

          totals[mode].add(duration, positions, evidence, source.sources)
        }
      }

      yield* verifyLookup(store, thread)
    }),
  )

  yield* Console.log(
    JSON.stringify({
      persona,
      sessions: source.identifiers.size,
      ...storage,
      ...report(results),
    }),
  )
})

const run = Effect.gen(function* () {
  const root = Bun.argv[2]

  if (!root) {
    throw new Error('Supply the directory of a DolphinBench checkout.')
  }

  const totals = counters()

  for (const persona of profiles) {
    yield* Effect.scoped(evaluate(root, persona, totals))
  }

  yield* Console.log(JSON.stringify({ top: 5, ...report(totals) }))
})

if (import.meta.main) {
  await Effect.runPromise(run)
}
