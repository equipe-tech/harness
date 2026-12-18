import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem } from 'effect'
import { Statement } from 'effect/sql'

import { localWorkspace, WorkspaceReader } from './workspace.ts'

const runId = RunId.make('run-1')

const answer = (text: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make('response-1'),
  item: { _tag: 'AssistantText', text },
})

const finishedTurn: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'InputQueued',
    inputId: InputId.make('input-1'),
    text: 'Start',
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  },
  { _tag: 'InputAccepted', inputId: InputId.make('input-1'), runId },
  answer('first'),
]

const label = (event: ThreadEvent) =>
  event._tag === 'ItemCompleted' && event.item._tag === 'AssistantText'
    ? `${event.sequence}:${event.item.text}`
    : `${event.sequence}:${event._tag}`

const historyReads: Array<string> = []

const classify: Statement.Transformer = (statement) =>
  Effect.sync(() => {
    const [text, params] = statement.compile()
    const query = text.replaceAll(/\s+/gu, ' ')

    if (query.includes('CASE WHEN sequence >')) {
      historyReads.push(params.find((value) => typeof value === 'number') === 0 ? 'load' : 'tail')
    } else if (query.includes('FROM thread_events WHERE thread_id = ? ORDER BY sequence')) {
      historyReads.push('full')
    }

    return statement
  })

const observed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    historyReads.length = 0

    return effect.pipe(
      Effect.provideService(Statement.CurrentTransformer, classify),
      Effect.map((value) => ({ value, reads: [...historyReads] })),
    )
  })

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-thread-history-' })
  const database = join(directory, 'threads.sqlite')

  const [agent, idle] = yield* Effect.flatMap(ThreadCatalog, (catalog) =>
    Effect.forEach(['agent', 'idle'], (name) =>
      catalog.create({
        cwd: directory,
        systemPrompt: name,
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
      }),
    ),
  ).pipe(Effect.provide(threadCatalogLayer(database)))

  if (agent === undefined || idle === undefined) {
    return yield* Effect.die('Missing threads')
  }

  return yield* Effect.gen(function* () {
    const store = yield* ThreadStore
    const reader = yield* WorkspaceReader
    using external = new Database(database)

    external.run('PRAGMA busy_timeout = 5000')

    const detail = (id: ThreadId) =>
      observed(Effect.map(reader.readThread(id), ({ events }) => events.map(label)))

    yield* Effect.forEach([agent, idle], (id) => store.appendBatch(id, finishedTurn))

    const agentLoad = yield* observed(store.read(agent))

    yield* store.append(agent, { _tag: 'RunEnded', runId })

    const reused = yield* detail(agent)
    const uncached = yield* detail(idle)
    const firstAgentRead = yield* observed(store.read(idle))

    external.run('UPDATE thread_events SET payload = ? WHERE thread_id = ? AND sequence = 3', [
      JSON.stringify(answer('edited')),
      agent,
    ])

    const rewritten = yield* detail(agent)

    return {
      agentLoad: agentLoad.reads,
      reused,
      uncached,
      firstAgentRead: firstAgentRead.reads,
      rewritten,
    }
  }).pipe(
    Effect.provide(localWorkspace(database)),
    Effect.provide(ThreadStore.sqlite(database)),
    Effect.provide(threadDatabaseWorkers(database)),
  )
}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds'))

let result: Effect.Success<typeof scenario>

beforeAll(async () => {
  result = await Effect.runPromise(scenario)
})

test('a thread detail reads only the rows after an agent history that the server already holds', () => {
  expect(result.agentLoad).toEqual(['load'])

  expect(result.reused).toEqual({
    value: ['1:InputQueued', '2:InputAccepted', '3:first', '4:RunEnded'],
    reads: ['tail'],
  })
})

test('a thread detail reads an unheld history in full and never adds it to the agent histories', () => {
  expect(result.uncached).toEqual({
    value: ['1:InputQueued', '2:InputAccepted', '3:first'],
    reads: ['full'],
  })

  expect(result.firstAgentRead).toEqual(['load'])
})

test('a thread detail reads the full history after another connection rewrites a held event', () => {
  expect(result.rewritten).toEqual({
    value: ['1:InputQueued', '2:InputAccepted', '3:edited', '4:RunEnded'],
    reads: ['tail', 'full'],
  })
})
