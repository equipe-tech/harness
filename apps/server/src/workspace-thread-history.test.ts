import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem } from 'effect'
import { Statement } from 'effect/sql'

import { makeThreadChanges } from './thread-changes.ts'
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

  const [agent, idle, watched] = yield* Effect.flatMap(ThreadCatalog, (catalog) =>
    Effect.forEach(['agent', 'idle', 'watched'], (name) =>
      catalog.create({
        cwd: directory,
        systemPrompt: name,
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
      }),
    ),
  ).pipe(Effect.provide(threadCatalogLayer(database)))

  if (agent === undefined || idle === undefined || watched === undefined) {
    return yield* Effect.die('Missing threads')
  }

  return yield* Effect.gen(function* () {
    const store = yield* ThreadStore
    const reader = yield* WorkspaceReader
    const server = yield* serverDatabase(database)

    if (!server) {
      return yield* Effect.die('Missing database workers')
    }

    const changes = makeThreadChanges(0, server.subscribeHistory)
    using external = new Database(database)

    external.run('PRAGMA busy_timeout = 5000')

    const detail = (id: ThreadId) =>
      observed(Effect.map(reader.readThread(id), ({ events }) => events.map(label)))

    yield* Effect.forEach([agent, idle, watched], (id) => store.appendBatch(id, finishedTurn))

    const agentLoad = yield* observed(store.read(agent))

    yield* store.append(agent, { _tag: 'RunEnded', runId })

    const reused = yield* detail(agent)

    const extension = yield* Effect.gen(function* () {
      yield* changes.subscribe(agent)

      const first = yield* reader.readThread(agent)
      const second = yield* reader.readThread(agent)
      const caughtUp = yield* store.read(agent)
      const current = yield* reader.readThread(agent)

      return {
        sequences: second.events.map(({ sequence }) => sequence),
        sameHistory: first.events === second.events,
        sameTimeline: first.detail.timeline === second.detail.timeline,
        usesAgent: current.events === caughtUp,
      }
    }).pipe(Effect.scoped)

    const uncached = yield* detail(idle)
    const toolCallId = ToolCallId.make('lookup')

    yield* store.appendBatch(idle, [
      {
        _tag: 'ItemCompleted',
        runId,
        responseId: ResponseId.make('response-2'),
        item: { _tag: 'ToolCall', name: 'exec', toolCallId, arguments: {} },
      },
      { _tag: 'ToolCallStarted', runId, toolCallId },
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId,
        outcome: { _tag: 'Completed', content: 'lookup result'.repeat(128) },
      },
    ])

    const latest = yield* observed(reader.readThread(idle))

    const stored = external
      .query('SELECT sequence FROM thread_events WHERE thread_id = ? AND output_zstd IS NOT NULL')
      .values(idle)

    const firstAgentRead = yield* observed(store.read(idle))

    const subscribed = yield* Effect.gen(function* () {
      yield* changes.subscribe(watched)

      const first = yield* observed(reader.readThread(watched))

      const second = yield* changes
        .subscribe(watched)
        .pipe(Effect.andThen(observed(reader.readThread(watched))), Effect.scoped)

      yield* store.append(watched, { _tag: 'RunEnded', runId })

      const appended = yield* detail(watched)

      external.run('UPDATE thread_events SET payload = ? WHERE thread_id = ? AND sequence = 3', [
        JSON.stringify(answer('corrected')),
        watched,
      ])

      return {
        initial: first.reads,
        shared: second.reads,
        sameTimeline: first.value.detail.timeline === second.value.detail.timeline,
        appended,
        corrected: yield* detail(watched),
      }
    }).pipe(Effect.scoped)

    const reopened = yield* changes
      .subscribe(watched)
      .pipe(Effect.andThen(detail(watched)), Effect.scoped)

    external.run('UPDATE thread_events SET payload = ? WHERE thread_id = ? AND sequence = 3', [
      JSON.stringify(answer('edited')),
      agent,
    ])

    const rewritten = yield* detail(agent)

    yield* changes.subscribe(watched)

    yield* detail(watched)

    external.run('ALTER TABLE thread_events RENAME COLUMN recorded_at TO legacy_time')

    const legacy = yield* detail(watched)

    external.run('ALTER TABLE thread_events RENAME COLUMN legacy_time TO recorded_at')

    external.run('DROP TRIGGER history_revision_update')

    external.run('UPDATE thread_events SET payload = ? WHERE thread_id = ? AND sequence = 3', [
      JSON.stringify(answer('external')),
      watched,
    ])

    const uncovered = yield* detail(watched)

    return {
      agentLoad: agentLoad.reads,
      reused,
      extension,
      uncached,
      latest: { reads: latest.reads, stored, result: latest.value.events.at(-1) },
      subscribed,
      reopened,
      firstAgentRead: firstAgentRead.reads,
      rewritten,
      legacy,
      uncovered,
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

test('a watch shares the appended detail until the agent catches up', () => {
  expect(result.extension).toEqual({
    sequences: [1, 2, 3, 4],
    sameHistory: true,
    sameTimeline: true,
    usesAgent: true,
  })
})

test('a thread detail reads an unheld history in full and never adds it to the agent histories', () => {
  expect(result.uncached).toEqual({
    value: ['1:InputQueued', '2:InputAccepted', '3:first'],
    reads: ['full'],
  })

  expect(result.firstAgentRead).toEqual(['load'])
})

test('a cold thread detail restores a compressed tool result in the same history query', () => {
  expect(result.latest).toMatchObject({
    reads: ['full'],
    stored: [[6]],
    result: { sequence: 6, outcome: { _tag: 'Completed', content: 'lookup result'.repeat(128) } },
  })
})

test('two subscribers share the timeline and the remaining one sees appends and edits', () => {
  expect(result.subscribed).toEqual({
    initial: ['load'],
    shared: ['tail'],
    sameTimeline: true,
    appended: {
      reads: ['tail'],
      value: ['1:InputQueued', '2:InputAccepted', '3:first', '4:RunEnded'],
    },
    corrected: {
      reads: ['tail', 'load'],
      value: ['1:InputQueued', '2:InputAccepted', '3:corrected', '4:RunEnded'],
    },
  })
})

test('the last subscriber drops the detail history before a later subscription', () => {
  expect(result.reopened).toEqual({
    reads: ['load'],
    value: ['1:InputQueued', '2:InputAccepted', '3:corrected', '4:RunEnded'],
  })
})

test('an edit without a revision trigger invalidates a subscribed detail', () => {
  expect(result.uncovered).toEqual({
    reads: ['tail', 'full'],
    value: ['1:InputQueued', '2:InputAccepted', '3:external', '4:RunEnded'],
  })
})

test('a subscriber can read a historical schema without event timestamps', () => {
  expect(result.legacy).toEqual({
    reads: ['full'],
    value: ['1:InputQueued', '2:InputAccepted', '3:corrected', '4:RunEnded'],
  })
})

test('a thread detail reads the full history after another connection rewrites a held event', () => {
  expect(result.rewritten).toEqual({
    value: ['1:InputQueued', '2:InputAccepted', '3:edited', '4:RunEnded'],
    reads: ['tail', 'full'],
  })
})
