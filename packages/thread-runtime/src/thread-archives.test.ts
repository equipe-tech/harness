import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { pendingInput } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId } from '@harness/contracts/ids'
import { Effect, FileSystem, Layer, Option } from 'effect'

import { ThreadCatalog, threadCatalogLayer } from './thread-runtime.ts'

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const cwd = yield* fs.makeTempDirectoryScoped()
  const filename = join(cwd, 'threads.sqlite')

  const context = yield* Layer.build(
    Layer.merge(threadCatalogLayer(filename), ThreadStore.sqlite(filename)),
  )

  const catalog = yield* ThreadCatalog.pipe(Effect.provide(context))
  const store = yield* ThreadStore.pipe(Effect.provide(context))

  const id = yield* catalog.create({
    cwd,
    systemPrompt: '',
    model: 'fixture',
    thinking: 'low',
    speed: 'standard',
  })

  return { catalog, store, id, filename }
})

const followUp = {
  _tag: 'InputQueued',
  delivery: 'FollowUp',
  text: '',
  mentions: [],
  attachments: [],
} as const

const background = {
  ...followUp,
  continuation: true,
  inputId: InputId.make('background'),
  background: [{ id: 1, status: 'completed', exitCode: 0 }],
} as const

test('archive withdraws only pending background follow-ups before immediate unarchive', async () => {
  const events = await Effect.gen(function* () {
    const { catalog, store, id } = yield* fixture
    const runId = RunId.make('finished')
    const accepted = InputId.make('accepted')
    const withdrawn = InputId.make('withdrawn')

    yield* store.appendBatch(id, [
      { ...background, inputId: accepted },
      { _tag: 'InputAccepted', inputId: accepted, runId },
      { _tag: 'RunEnded', runId },
      { ...background, inputId: withdrawn },
      { _tag: 'InputWithdrawn', inputId: withdrawn },
      background,
      { ...background, inputId: InputId.make('legacy'), background: true },
      { ...followUp, inputId: InputId.make('continue'), continuation: true },
      { ...followUp, inputId: InputId.make('message'), text: 'Next task' },
    ])

    yield* catalog.archives.archive(id, 1)

    yield* catalog.archives.unarchive(id)

    return yield* store.read(id)
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(pendingInput(events)).toMatchObject([{ inputId: 'continue' }, { inputId: 'message' }])

  expect(events.filter((event) => event._tag === 'InputWithdrawn')).toMatchObject([
    { inputId: 'withdrawn' },
    { inputId: 'background' },
    { inputId: 'legacy' },
  ])
})

test('archive rolls back when a background withdrawal fails', async () => {
  const result = await Effect.gen(function* () {
    const { catalog, store, id, filename } = yield* fixture

    yield* store.append(id, background)

    using db = new Database(filename)

    db.run(`CREATE TRIGGER reject_withdrawal BEFORE INSERT ON thread_events
      WHEN json_extract(NEW.payload, '$._tag') = 'InputWithdrawn'
      BEGIN SELECT RAISE(ABORT, 'rejected'); END`)

    const refused = yield* Effect.result(catalog.archives.archive(id, 1))
    const thread = Option.getOrThrow(yield* catalog.find(id))

    return { refused, archivedAt: thread.archivedAt, pending: pendingInput(yield* store.read(id)) }
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(result.refused).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ThreadCatalogError', operation: 'update' },
  })

  expect(result.archivedAt).toBeNull()
  expect(result.pending).toMatchObject([{ inputId: 'background' }])
})
