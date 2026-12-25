import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { pendingInput } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem, Layer, Option } from 'effect'

import { makeThreadLifecycle } from './thread-lifecycle.ts'
import { makeThreadAuthority, ThreadCatalog, threadCatalogLayer } from './thread-runtime.ts'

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

test('archive closes a paused worker with its failure only after the coordinator ends', async () => {
  const result = await Effect.gen(function* () {
    const { catalog, store, id } = yield* fixture
    const worker = ThreadId.make('worker')
    const runId = RunId.make('worker-run')
    const coordinatorRun = RunId.make('coordinator-run')
    const failure = { reason: 'StreamFailed', message: 'Stream interrupted.' } as const

    yield* catalog.prepareWorker(worker, id)

    yield* store.appendBatch(worker, [
      { _tag: 'InputAccepted', inputId: InputId.make('task'), runId },
      { _tag: 'RunPaused', runId, ...failure },
    ])

    yield* store.appendBatch(id, [
      { _tag: 'InputAccepted', inputId: InputId.make('request'), runId: coordinatorRun },
      { _tag: 'RunPaused', runId: coordinatorRun, ...failure },
    ])

    const refused = yield* catalog.archives.archive(id, 1).pipe(Effect.flip)
    const before = (yield* store.read(worker)).at(-1)

    yield* store.append(id, { _tag: 'RunEnded', runId: coordinatorRun })

    yield* catalog.archives.archive(id, 2)

    const archived = [yield* catalog.find(id), yield* catalog.find(worker)]

    yield* catalog.archives.unarchive(id)

    const restored = [yield* catalog.find(id), yield* catalog.find(worker)]

    return { refused, before, archived, restored, events: yield* store.read(worker) }
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(result.refused).toMatchObject({ _tag: 'ThreadSettingsOpenRun' })
  expect(result.before).toMatchObject({ _tag: 'RunPaused' })

  expect(result.archived).toMatchObject([
    { _tag: 'Some', value: { archivedAt: 2 } },
    { _tag: 'Some', value: { archivedAt: 2 } },
  ])

  expect(result.restored).toMatchObject([
    { _tag: 'Some', value: { archivedAt: null } },
    { _tag: 'Some', value: { archivedAt: null } },
  ])

  expect(result.events).toMatchObject([
    { _tag: 'InputAccepted' },
    { _tag: 'RunPaused' },
    {
      _tag: 'RunEnded',
      runId: 'worker-run',
      failure: { reason: 'StreamFailed', message: 'Stream interrupted.' },
    },
  ])
})

test('archive rolls back a paused worker end when a later worker is still running', async () => {
  const result = await Effect.gen(function* () {
    const { catalog, store, id } = yield* fixture
    const paused = ThreadId.make('a-paused')
    const running = ThreadId.make('b-running')
    const runId = RunId.make('paused-run')
    const blocker = RunId.make('running-run')

    yield* catalog.prepareWorker(paused, id)

    yield* catalog.prepareWorker(running, id)

    yield* store.appendBatch(paused, [
      { _tag: 'InputAccepted', inputId: InputId.make('first'), runId },
      { _tag: 'RunPaused', runId, reason: 'StreamFailed', message: 'Lost.' },
    ])

    yield* store.append(running, {
      _tag: 'InputAccepted',
      inputId: InputId.make('second'),
      runId: blocker,
    })

    const snapshot = Effect.gen(function* () {
      const flags = yield* Effect.forEach([id, paused, running], (member) =>
        catalog.find(member).pipe(Effect.map((row) => Option.getOrThrow(row).archivedAt)),
      )

      return { flags, history: (yield* store.read(paused)).map((event) => event._tag) }
    })

    const refused = yield* catalog.archives.archive(id, 1).pipe(Effect.flip)
    const before = yield* snapshot

    yield* store.append(running, { _tag: 'RunEnded', runId: blocker })

    yield* catalog.archives.archive(id, 2)

    return { refused, before, after: yield* snapshot }
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(result.refused).toMatchObject({ _tag: 'ThreadSettingsOpenRun' })

  expect(result.before).toEqual({
    flags: [null, null, null],
    history: ['InputAccepted', 'RunPaused'],
  })

  expect(result.after).toEqual({
    flags: [2, 2, 2],
    history: ['InputAccepted', 'RunPaused', 'RunEnded'],
  })
})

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
      { ...background, inputId: InputId.make('second') },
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
    { inputId: 'second' },
  ])
})

test('archiving a reviewed completion refuses a thread that was reopened or completed again', async () => {
  const result = await Effect.gen(function* () {
    const { catalog, id, filename } = yield* fixture
    const { change } = makeThreadLifecycle(filename, yield* makeThreadAuthority)

    const set = (revision: string | null, _tag: 'Complete' | 'Reopen') =>
      change({ id, sequence: 0, revision, change: { _tag } })

    const archive = (completedRevision: string) =>
      catalog.archives.archive(id, 5, null, { completedRevision })

    const archivedAt = catalog.find(id).pipe(Effect.map((row) => Option.getOrThrow(row).archivedAt))

    const reviewed = yield* set(null, 'Complete')
    const reopened = yield* set(reviewed.revision, 'Reopen')

    const refused = [
      yield* Effect.flip(archive(reviewed.revision)),
      yield* Effect.flip(archive(reopened.revision)),
    ]

    const again = yield* set(reopened.revision, 'Complete')

    refused.push(yield* Effect.flip(archive(reviewed.revision)))

    const kept = yield* archivedAt

    yield* archive(again.revision)

    return { refused, kept, archived: yield* archivedAt }
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(result.refused.map(({ _tag }) => _tag)).toEqual([
    'ThreadDeletionChanged',
    'ThreadDeletionChanged',
    'ThreadDeletionChanged',
  ])

  expect(result.kept).toBeNull()
  expect(result.archived).toBe(5)
})
