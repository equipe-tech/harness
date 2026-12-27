import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { privateMemory } from '@harness/contracts/memory'
import { threadReference } from '@harness/contracts/mention'
import { makeWorkTools, ThreadReferences } from '@harness/tools/work-tools'
import { Effect, Layer, Option, Schema } from 'effect'

import { workToolServices } from './runtime-tools.ts'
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

  const source = yield* catalog.create({
    ...thread,
    origin: InputId.make('destination'),
    startId: ThreadId.make('order/Q1'),
  })

  const store = yield* ThreadStore.pipe(
    Effect.provide(yield* Layer.build(ThreadStore.sqlite(filename))),
  )

  const references = yield* ThreadReferences.pipe(Effect.provide(threadReferences(filename)))

  yield* store.appendBatch(source, [queued('address', 'Warehouse 5'), accepted('address'), ended])

  const reference = threadReference(source)
  const read = store.readLog(source, { from: 1, through: 1 }, references.access(caller, runId))

  return { catalog, store, caller, source, reference, read, filename, thread, references }
})

test('requires acceptance of the exact human input that references the thread', async () => {
  await Effect.gen(function* () {
    const { store, caller, source, reference, read } = yield* project

    yield* store.appendBatch(caller, [
      queued('ordinary', 'Plan the route'),
      queued('destination', reference),
      accepted('ordinary'),
      queued('message:worker', reference),
      accepted('message:worker'),
      { ...queued('continued', reference), continuation: true },
      accepted('continued'),
      {
        ...queued('agent', reference),
        origin: { thread: source, request: InputId.make('delivery'), kind: 'Request' },
      },
      accepted('agent'),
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

test('keeps a reference for the run that a pause interrupts, not for the next run', async () => {
  await Effect.gen(function* () {
    const { caller, store, source, reference, read, references } = yield* project

    yield* store.appendBatch(caller, [
      queued('address', reference),
      accepted('address'),
      { _tag: 'RunPaused', runId, reason: 'UsageLimitReached', message: 'Limit reached' },
    ])

    expect(yield* read).toMatchObject([{ text: 'Warehouse 5' }, { _tag: 'InputAccepted' }])

    const later = references.access(caller, RunId.make('later'))

    expect(yield* Effect.result(store.readLog(source, {}, later))).toMatchObject(denied)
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

const groupInput = (id: string) => ({
  ...queued(id, '@Purchasing'),
  mentions: [{ start: 0, end: 11, target: { _tag: 'Group' as const, group: 'team/%2F' } }],
})

test('checks exact thread targets and ignores markers embedded in labels', () =>
  Effect.gen(function* () {
    const { store, caller, source, read, reference, references } = yield* project
    const label = '@' + reference

    yield* store.appendBatch(caller, [
      {
        ...queued('labels', label + ' @Worker [[thread:order%2FQ10]]'),
        mentions: [
          {
            start: 0,
            end: label.length,
            target: { _tag: 'Thread', thread: ThreadId.make('order/Q10') },
          },
          {
            start: label.length + 1,
            end: label.length + 8,
            target: { _tag: 'Worker', thread: source },
          },
        ],
      },
      accepted('labels'),
      {
        ...queued('link', '@Orders'),
        mentions: [{ start: 0, end: 7, target: { _tag: 'Thread', thread: source } }],
      },
    ])

    expect(yield* Effect.result(read)).toMatchObject(denied)

    yield* store.appendBatch(caller, [
      accepted('link'),
      ...Array.from({ length: 25 }, (_, index) => {
        const id = `follow-up-${index}`

        return [queued(id, '[[thread:order%2FQ10]]'), accepted(id)]
      }).flat(),
    ])

    expect(yield* read).toMatchObject([{ text: 'Warehouse 5' }, { _tag: 'InputAccepted' }])

    expect(
      yield* Effect.result(
        store.readLog(source, {}, references.access(caller, RunId.make('other'))),
      ),
    ).toMatchObject(denied)
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('a group mention follows current membership and archive state only after human acceptance', () =>
  Effect.gen(function* () {
    const { store, caller, source, read, filename, catalog } = yield* project
    using db = new Database(filename)

    const place = (id: string) =>
      db.run("UPDATE threads SET thread_group=json_object('id',?,'name','Orders') WHERE id=?", [
        id,
        source,
      ])

    place('team/%2F')

    yield* store.appendBatch(caller, [
      {
        ...groupInput('agent'),
        origin: { thread: source, request: InputId.make('request'), kind: 'Request' },
      },
      accepted('agent'),
      { ...groupInput('cont'), continuation: true },
      accepted('cont'),
      groupInput('task:delegated'),
      accepted('task:delegated'),
      groupInput('human'),
    ])

    expect(yield* Effect.result(read)).toMatchObject(denied)

    yield* store.append(caller, accepted('human'))

    expect(yield* read).toMatchObject([{ text: 'Warehouse 5' }, { _tag: 'InputAccepted' }])

    place('team/%2')

    expect(yield* Effect.result(read)).toMatchObject(denied)

    place('team/%2F')

    expect(yield* read).toMatchObject([{ text: 'Warehouse 5' }, { _tag: 'InputAccepted' }])

    yield* catalog.archives.archive(source, 1)

    expect(yield* Effect.result(read)).toMatchObject(denied)
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('a group marker outside a label grants only the named group', () =>
  Effect.gen(function* () {
    const { store, caller, source, read, filename } = yield* project
    using db = new Database(filename)

    db.run(
      "UPDATE threads SET thread_group=json_object('id','hidden','name','Orders') WHERE id=?",
      [source],
    )

    yield* store.appendBatch(caller, [
      {
        ...queued('links', '@[[group:hidden]] [[group:team%2f%252F]]'),
        mentions: [{ start: 0, end: 17, target: { _tag: 'File', path: '[[group:hidden]]' } }],
      },
      accepted('links'),
    ])

    expect(yield* Effect.result(read)).toMatchObject(denied)

    db.run(
      "UPDATE threads SET thread_group=json_object('id','team/%2F','name','Orders') WHERE id=?",
      [source],
    )

    expect(yield* read).toMatchObject([{ text: 'Warehouse 5' }, { _tag: 'InputAccepted' }])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

const recallProject = Effect.gen(function* () {
  const { catalog, thread, store, caller, filename } = yield* project

  yield* catalog.create({ ...thread, startId: ThreadId.make('zz'), origin: InputId.make('zz') })

  yield* catalog.create({
    ...thread,
    startId: ThreadId.make('foreign'),
    origin: InputId.make('other'),
    project: '/other',
    cwd: '/other',
  })

  using db = new Database(filename)

  db.run(
    "UPDATE threads SET thread_group=json_object('id','team/%2F','name','Team'),title='Private'",
  )

  db.run('UPDATE thread_events SET recorded_at=0')

  const tools = yield* makeWorkTools().pipe(
    Effect.provideService(ThreadStore, store),
    Effect.provide(workToolServices(filename)),
  )

  const tool = Option.getOrThrow(tools.get('recall'))

  const recall = (args: Schema.Json, run = runId) =>
    tool.prepare(args, true).pipe(
      Effect.flatMap((call) =>
        call.run({
          runId: run,
          threadId: caller,
          toolCallId: ToolCallId.make('open'),
          workingDirectory: '/project',
        }),
      ),
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))),
    )

  yield* store.appendBatch(caller, [groupInput('group'), accepted('group')])

  return { recall, catalog, filename, store, caller }
})

test('pages and searches current project members, preserving the encoded group but not access', () =>
  Effect.gen(function* () {
    const { recall, catalog, filename } = yield* recallProject
    const group = 'team%2F%252F'
    const first = { group, limit: 1 }
    const next = { sessions: { ...first, before: { at: 0, thread: 'zz' } } }

    expect(yield* recall({ sessions: first })).toEqual({
      sessions: [{ thread: 'zz', at: 0 }],
      next,
    })

    expect(yield* recall(next)).toEqual({ sessions: [{ thread: 'order%2FQ1', at: 0 }] })

    expect(yield* recall({ sessions: { group, before: { at: 0, thread: 'order%2FQ1' } } })).toEqual(
      { sessions: [] },
    )

    expect(yield* Effect.result(recall(next, RunId.make('later')))).toMatchObject(denied)
    expect(yield* Effect.result(recall({ sessions: {} }))).toMatchObject(denied)
    expect(yield* Effect.result(recall({ log: { thread: 'foreign' } }))).toMatchObject(denied)

    expect(yield* recall({ sessions: { group, search: 'warehouse' } })).toMatchObject({
      sessions: [{ thread: 'order%2FQ1', events: [{ sequence: 1, text: 'Warehouse 5' }] }],
    })

    expect(yield* recall({ log: { thread: 'order%2FQ1' } })).toMatchObject({
      events: [{ sequence: 1, text: 'Warehouse 5' }],
    })

    const { version } = yield* catalog.memory.read('/project')

    yield* catalog.memory.update({
      project: '/project',
      version,
      change: { _tag: 'Configure', policy: { ...privateMemory, history: 'All' } },
    })

    expect(yield* recall(next, RunId.make('later'))).toEqual({
      sessions: [{ thread: 'order%2FQ1', at: 0, title: 'Private' }],
    })

    using db = new Database(filename)

    db.run("UPDATE threads SET thread_group=NULL WHERE id IN ('zz','order/Q1')")

    expect(yield* Effect.result(recall(next))).toMatchObject(denied)
    expect(yield* Effect.result(recall({ sessions: { group: 'missing' } }))).toMatchObject(denied)
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('a thread reference cannot list its group or keep a departed member in a group search', () =>
  Effect.gen(function* () {
    const { store, caller, recall, filename } = yield* recallProject
    const run = RunId.make('later')
    const group = 'team%2F%252F'
    const order = { log: { thread: 'order%2FQ1' } }

    yield* store.appendBatch(caller, [
      queued('direct', '[[thread:order%2FQ1]]'),
      { ...accepted('direct'), runId: run },
    ])

    expect(yield* recall(order, run)).toMatchObject({ events: [{ sequence: 1 }] })
    expect(yield* Effect.result(recall({ sessions: { group } }, run))).toMatchObject(denied)

    using db = new Database(filename)

    db.run("UPDATE threads SET thread_group=NULL WHERE id='order/Q1'")

    expect(yield* recall({ sessions: { group, search: 'warehouse' } })).toEqual({ sessions: [] })
    expect(yield* Effect.result(recall(order))).toMatchObject(denied)
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('a worker with access to saved notes cannot use its own references in private history', () =>
  Effect.gen(function* () {
    const { catalog, caller, source, store, references, reference, filename } = yield* project
    const worker = ThreadId.make('worker')
    const { version } = yield* catalog.memory.read('/project')

    yield* catalog.memory.update({
      project: '/project',
      version,
      change: { _tag: 'Configure', policy: { ...privateMemory, workers: true } },
    })

    yield* catalog.prepareWorker(worker, caller)

    using db = new Database(filename)

    db.run(
      "UPDATE threads SET thread_group=json_object('id','team/%2F','name','Team') WHERE id=?",
      [source],
    )

    yield* store.appendBatch(worker, [
      queued('direct', reference),
      accepted('direct'),
      groupInput('group'),
      accepted('group'),
    ])

    const read = store.readLog(source, {}, references.access(worker, runId))
    const list = references.list(worker, 5, undefined, { group: 'team/%2F', run: runId })

    expect([yield* Effect.result(read), yield* Effect.result(list)]).toMatchObject([denied, denied])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

test('a page access check rechecks live membership, not just the accepted group', () =>
  Effect.gen(function* () {
    const { store, caller, source, filename, references } = yield* project
    using db = new Database(filename)

    db.run(
      "UPDATE threads SET thread_group=json_object('id','team/%2F','name','Team') WHERE id=?",
      [source],
    )

    yield* store.appendBatch(caller, [groupInput('group'), accepted('group')])

    const { access } = yield* references.list(caller, 5, undefined, {
      group: 'team/%2F',
      run: runId,
    })

    const read = store.readLog(source, {}, access)

    expect(yield* read).toMatchObject([{ text: 'Warehouse 5' }, { _tag: 'InputAccepted' }])

    db.run('UPDATE threads SET thread_group=NULL WHERE id=?', [source])

    expect(yield* Effect.result(read)).toMatchObject(denied)
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))
