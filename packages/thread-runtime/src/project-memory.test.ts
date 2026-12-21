import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { privateMemory } from '@harness/contracts/memory'
import type { MemoryNote, MemoryPolicy, MemoryChange, MemoryView } from '@harness/contracts/memory'
import { makeWorkTools } from '@harness/tools/work-tools'
import { Context, Effect, Layer, Option, Schema } from 'effect'

import { workToolServices } from './runtime-tools.ts'
import { threadCatalogLayer, ThreadCatalog } from './thread-runtime.ts'
import { startProject } from './thread-starts.fixture.ts'

const project = '/project'
const caller = ThreadId.make('caller')
const source = ThreadId.make('order/Q1')
const worker = ThreadId.make('worker')
const other = ThreadId.make('other')
const inputId = InputId.make('address')
const runId = RunId.make('plan')
const toolCallId = ToolCallId.make('check')

const preference: MemoryNote = {
  kind: 'Preference',
  topic: 'Locale',
  text: 'Use Portuguese',
  source: null,
}

const full: MemoryPolicy = { ...privateMemory, history: 'All' }
const sourceId = 'order%2FQ1'

const setup = Effect.gen(function* () {
  const { catalog, filename, thread } = yield* startProject

  yield* catalog.create({ ...thread, startId: caller })

  yield* catalog.create({
    ...thread,
    startId: source,
    cwd: '/project/tree',
    origin: InputId.make('source'),
  })

  yield* catalog.prepareWorker(worker, caller)

  yield* catalog.create({
    ...thread,
    project: '/other',
    cwd: '/other',
    startId: other,
    origin: InputId.make('other'),
  })

  const context = yield* Layer.build(
    Layer.merge(ThreadStore.sqlite(filename), workToolServices(filename)),
  )

  const store = Context.get(context, ThreadStore)
  const registry = yield* makeWorkTools().pipe(Effect.provide(context))
  const tool = Option.getOrThrow(registry.get('recall'))

  const recall = (args: Schema.Json, threadId = caller) =>
    tool
      .prepare(args, true)
      .pipe(
        Effect.flatMap((call) =>
          call.run({ threadId, runId, toolCallId, workingDirectory: project }),
        ),
      )

  const lookup = (args: Schema.Json, threadId = caller) =>
    recall(args, threadId).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))),
    )

  yield* store.appendBatch(source, [
    {
      _tag: 'InputQueued',
      inputId,
      attachments: [],
      mentions: [],
      text: 'Café order, use dock six.',
      delivery: 'Interrupt',
    },
    { _tag: 'InputAccepted', inputId, runId },
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('first'),
      item: { _tag: 'AssistantText', text: 'Order accepted' },
    },
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('check'),
      item: { _tag: 'ToolCall', toolCallId, name: 'read', arguments: { path: 'invoice.txt' } },
    },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: 'Invoice Saffron 562' },
    },
    { _tag: 'RunEnded', runId },
  ])

  const { memory } = catalog

  const update = ({ project, version }: MemoryView, change: MemoryChange) =>
    memory.update({ project, version, change })

  const save = (current: MemoryView, note: MemoryNote, id: string | null = null) =>
    update(current, { _tag: 'Save', note, id })

  const configure = (policy: MemoryPolicy) =>
    memory
      .read(project)
      .pipe(Effect.flatMap((current) => update(current, { _tag: 'Configure', policy })))

  return { catalog, filename, memory, store, recall, lookup, save, configure, update, thread }
})

const order = { log: { thread: sourceId } }
const openInvoice = { ...order, sequence: 5 }
const sessions = { sessions: {} }

test('shared history stays in the active project, with separate user, tool and worker permissions rechecked on every call', () =>
  Effect.gen(function* () {
    const { catalog, lookup, recall, configure } = yield* setup

    const denied = (args: Schema.Json, id = caller) =>
      recall(args, id).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      )

    const inaccessible = 'Referenced thread is unavailable for this request.'

    expect(yield* denied(sessions)).toBe(inaccessible)
    expect(yield* denied(order)).toBe(inaccessible)

    yield* configure({ ...privateMemory, history: 'User' })

    expect(yield* lookup(sessions)).toMatchObject({ sessions: [{ thread: sourceId }] })

    expect(yield* lookup(order)).toMatchObject({
      counts: { user: 1, assistant: 0, tool: 0 },
      events: [{ sequence: 1, text: 'Café order, use dock six.' }],
    })

    const related = { log: { thread: sourceId, relatedTo: 5, source: 'user' } }

    expect(yield* lookup(related)).toMatchObject({ events: [] })
    expect(yield* denied(openInvoice)).toBe('Event 5 has no text to recall.')
    expect(yield* denied({ log: { thread: sourceId, source: 'assistant' } })).toBe(inaccessible)

    yield* configure(full)

    const query = { sessions: { search: 'saffron', source: 'tool', file: 'invoice.txt' } }

    expect(yield* lookup(query)).toMatchObject({
      sessions: [{ thread: sourceId, events: [{ sequence: 5, label: 'tool result of read' }] }],
    })

    expect(yield* lookup(related)).toMatchObject({ events: [{ sequence: 1 }] })

    expect(yield* lookup({ log: { ...related.log, search: 'Café' } })).toMatchObject({
      events: [{ sequence: 1 }],
    })

    expect(yield* recall(openInvoice)).toContain('Invoice Saffron 562')
    expect(yield* recall(openInvoice)).toContain('invoice.txt')
    expect(yield* recall({ ...order, sequence: 3 })).toContain('Order accepted')

    for (const thread of [other, worker, caller]) {
      expect(yield* denied({ log: { thread } })).toBe(inaccessible)
    }

    expect(yield* denied(query, worker)).toBe(inaccessible)

    yield* configure({ ...full, workers: true })

    expect(yield* lookup(query, worker)).toMatchObject({ sessions: [{ thread: sourceId }] })
    expect(yield* denied({ log: { thread: caller } }, worker)).toBe(inaccessible)

    yield* catalog.archives.archive(source, 1)

    expect(yield* denied(openInvoice)).toBe(inaccessible)
    expect(yield* lookup(sessions)).toEqual({ sessions: [] })

    yield* catalog.archives.unarchive(source)

    yield* configure(privateMemory)

    expect(yield* denied({ log: { thread: sourceId, search: 'Saffron' } })).toBe(inaccessible)
    expect(yield* denied(sessions, worker)).toBe(inaccessible)
  }).pipe(Effect.scoped, Effect.runPromise))

test('session pagination makes progress across a page with no results and tied event times', () =>
  Effect.gen(function* () {
    const { catalog, lookup, configure, filename, thread } = yield* setup

    yield* catalog.create({
      ...thread,
      startId: ThreadId.make('zz'),
      origin: InputId.make('later'),
    })

    using db = new Database(filename)

    db.run('UPDATE thread_events SET recorded_at=0')

    yield* configure(full)

    const first = { search: 'cafe', limit: 1 }
    const next = { sessions: { ...first, before: { at: 0, thread: 'zz' } } }

    expect(yield* lookup({ sessions: first })).toEqual({ sessions: [], next })

    expect(yield* lookup(next)).toMatchObject({
      sessions: [{ thread: sourceId, events: [{ sequence: 1 }] }],
    })

    yield* catalog.removeProject(project, 1)

    expect((yield* Effect.result(lookup(next)))._tag).toBe('Failure')

    yield* catalog.addProject(project)

    expect((yield* Effect.result(lookup(next)))._tag).toBe('Failure')
  }).pipe(Effect.scoped, Effect.runPromise))

test('approved notes survive reopening, honor project overrides and reject stale or duplicate writes', () =>
  Effect.gen(function* () {
    const { memory, save, update, filename, lookup, configure, recall } = yield* setup
    const personal = yield* save(yield* memory.read(null), preference)
    const initial = yield* memory.read(project)
    const local = yield* save(initial, { ...preference, topic: 'LOCALE', text: 'Use English here' })

    expect(yield* Effect.flip(save(initial, preference))).toMatchObject({ reason: 'Changed' })
    expect(yield* Effect.flip(save(local, preference))).toMatchObject({ reason: 'Duplicate' })
    expect((yield* memory.read(project)).version).toBe(local.version)

    const notes = { memory: { query: 'locále' } }

    expect(yield* lookup(notes)).toMatchObject({
      notes: [{ text: 'Use English here', scope: 'project' }],
    })

    expect(yield* lookup(notes, other)).toMatchObject({
      notes: [{ text: 'Use Portuguese', scope: 'personal' }],
    })

    expect((yield* Effect.result(recall(notes, worker)))._tag).toBe('Failure')

    const [first] = local.entries

    if (!first) {
      return yield* Effect.die('Missing note')
    }

    const edited = yield* save(local, { ...preference, text: 'Use Italian here' }, first.id)
    const reopened = Context.get(yield* Layer.build(threadCatalogLayer(filename)), ThreadCatalog)

    expect((yield* reopened.memory.read(project)).entries).toMatchObject([
      { text: 'Use Italian here' },
    ])

    yield* update(edited, { _tag: 'Forget', id: first.id })

    expect(yield* lookup(notes)).toMatchObject({ notes: [{ text: 'Use Portuguese' }] })

    yield* configure({ ...privateMemory, enabled: false })

    expect((yield* Effect.result(recall(notes)))._tag).toBe('Failure')

    const cleared = yield* update(yield* memory.read(project), { _tag: 'Clear' })

    expect(cleared.policy).toEqual({ enabled: false, history: 'Private', workers: false })
    expect((yield* Effect.result(recall(notes)))._tag).toBe('Failure')

    yield* update(personal, { _tag: 'Clear' })

    expect(yield* lookup(notes, other)).toEqual({ notes: [] })
  }).pipe(Effect.scoped, Effect.runPromise))

test('a decision needs a visible source and disappears on source change, archive or deletion', () =>
  Effect.gen(function* () {
    const { memory, save, filename, catalog, lookup } = yield* setup
    const initial = yield* memory.read(project)

    const decision: MemoryNote = {
      kind: 'Decision',
      topic: 'Delivery',
      text: 'Use dock six because bay three is closed.',
      source: null,
    }

    expect(yield* Effect.flip(save(initial, decision))).toMatchObject({ reason: 'MissingSource' })

    const evidence = yield* memory.evidence({ project, thread: source })

    expect(evidence.events).toMatchObject([
      { source: { sequence: 5 }, label: 'tool result of read' },
      { source: { sequence: 3 }, excerpt: 'Order accepted' },
      { source: { sequence: 1 }, excerpt: 'Café order, use dock six.' },
    ])

    const anchor = { thread: source, sequence: 1, revision: 0 }

    for (const ref of [
      { ...anchor, sequence: 2 },
      { ...anchor, thread: other },
      { ...anchor, thread: worker },
      { ...anchor, revision: 7 },
    ]) {
      expect(yield* Effect.flip(save(initial, { ...decision, source: ref }))).toMatchObject({
        reason: 'MissingSource',
      })
    }

    const saved = yield* save(initial, { ...decision, source: anchor })
    const query = { memory: { kind: 'Decision', query: 'delivery' } }

    expect(yield* lookup(query)).toMatchObject({
      notes: [{ source: { thread: sourceId, sequence: 1 }, scope: 'project' }],
    })

    yield* catalog.archives.archive(source, 3)

    expect(yield* lookup(query)).toEqual({ notes: [] })

    yield* catalog.archives.unarchive(source)

    expect(yield* lookup(query)).toMatchObject({ notes: [{ topic: 'Delivery' }] })

    using db = new Database(filename)

    db.run(
      "UPDATE thread_events SET payload=json_set(payload,'$.text','Use dock nine') WHERE thread_id=? AND sequence=1",
      [source],
    )

    expect(yield* lookup(query)).toEqual({ notes: [] })
    expect((yield* memory.read(project)).entries).toMatchObject([{ available: false }])

    expect(
      yield* Effect.flip(save(saved, { ...decision, topic: 'Old', source: anchor })),
    ).toMatchObject({ reason: 'MissingSource' })

    yield* catalog.deletions.remove(source, yield* catalog.deletions.snapshot(source), null)

    const cleared = yield* memory.read(project)

    expect(cleared.entries).toEqual([])
    expect(cleared.version).not.toBe(saved.version)
  }).pipe(Effect.scoped, Effect.runPromise))
