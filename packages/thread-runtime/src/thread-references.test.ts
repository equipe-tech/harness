import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId } from '@harness/contracts/ids'
import { privateMemory } from '@harness/contracts/memory'
import { threadReference } from '@harness/contracts/mention'
import { ThreadReferences } from '@harness/tools/work-tools'
import { Effect, Layer } from 'effect'

import { threadReferences } from './thread-references.ts'
import { startProject } from './thread-starts.fixture.ts'

const runId = RunId.make('route')

const queued = (id: string, text: string) => ({
  _tag: 'InputQueued' as const,
  inputId: InputId.make(id),
  delivery: 'FollowUp' as const,
  text,
  attachments: [],
  mentions: [],
})

const accepted = (id: string) => ({
  _tag: 'InputAccepted' as const,
  inputId: InputId.make(id),
  runId,
})

const ended = { _tag: 'RunEnded' as const, runId }

const denied = {
  _tag: 'Failure',
  failure: { message: 'Referenced thread is unavailable for this request.' },
}

const project = Effect.gen(function* () {
  const { catalog, thread, filename } = yield* startProject
  const caller = yield* catalog.create(thread)
  const source = yield* catalog.create({ ...thread, origin: InputId.make('destination') })

  const store = yield* ThreadStore.pipe(
    Effect.provide(yield* Layer.build(ThreadStore.sqlite(filename))),
  )

  const references = yield* ThreadReferences.pipe(Effect.provide(threadReferences(filename)))

  yield* store.appendBatch(source, [queued('address', 'Warehouse 5'), accepted('address'), ended])

  const reference = threadReference(source)
  const read = store.readLog(source, { from: 1, through: 1 }, references.access(caller, runId))

  return { catalog, store, caller, source, reference, read, filename }
})

test('requires acceptance of the exact human input that references the thread', async () => {
  await Effect.gen(function* () {
    const { store, caller, reference, read } = yield* project

    yield* store.appendBatch(caller, [
      queued('ordinary', 'Plan the route'),
      queued('destination', reference),
      accepted('ordinary'),
      queued('message:worker', reference),
      accepted('message:worker'),
      { ...queued('continued', reference), continuation: true },
      accepted('continued'),
    ])

    expect(yield* Effect.result(read)).toMatchObject(denied)

    yield* store.append(caller, accepted('destination'))

    expect(yield* read).toMatchObject([{ text: 'Warehouse 5' }, { _tag: 'InputAccepted' }])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('an accepted reference stays readable when saved memory is off', async () => {
  await Effect.gen(function* () {
    const { catalog, caller, store, reference, read } = yield* project
    const { memory } = catalog
    const { version } = yield* memory.read('/project')

    yield* store.appendBatch(caller, [queued('address', reference), accepted('address')])

    yield* memory.update({
      project: '/project',
      version,
      change: { _tag: 'Configure', policy: { ...privateMemory, enabled: false } },
    })

    expect(yield* read).toMatchObject([{ text: 'Warehouse 5' }, { _tag: 'InputAccepted' }])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('revokes a saved reference when its project is removed', async () => {
  await Effect.gen(function* () {
    const { catalog, caller, store, reference, read } = yield* project

    yield* store.appendBatch(caller, [queued('address', reference), accepted('address'), ended])

    expect(yield* read).toMatchObject([{ text: 'Warehouse 5' }, { _tag: 'InputAccepted' }])

    yield* catalog.removeProject('/project', 1)

    expect(yield* Effect.result(read)).toMatchObject(denied)
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('opens an accepted source event without decoding unrelated inputs in either thread', async () => {
  await Effect.gen(function* () {
    const { caller, store, reference, read, source, filename } = yield* project

    yield* store.appendBatch(caller, [queued('address', reference), accepted('address')])

    using db = new Database(filename)

    for (const id of [caller, source]) {
      db.run(
        `INSERT INTO thread_events (thread_id, sequence, payload) VALUES (?, 4, '{"_tag":"InputQueued"}')`,
        [id],
      )
    }

    expect(yield* read).toMatchObject([
      { sequence: 1, text: 'Warehouse 5' },
      { sequence: 2, inputId: 'address' },
    ])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})
