import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { privateMemory } from '@harness/contracts/memory'
import type { MemoryNote, MemoryPolicy, MemoryChange, MemoryView } from '@harness/contracts/memory'
import { makeWorkTools, ThreadReferences } from '@harness/tools/work-tools'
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

  yield* Effect.sync(() => {
    using db = new Database(filename)

    db.run("UPDATE threads SET title = 'Private title' WHERE id = ?", [source])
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

  return {
    context,
    catalog,
    filename,
    memory,
    store,
    recall,
    lookup,
    save,
    configure,
    update,
    thread,
  }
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

    const [session] = yield* lookup(sessions).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.Struct({ sessions: Schema.Array(Schema.Json) })),
      ),
      Effect.map((page) => page.sessions),
    )

    expect(session).toEqual({ thread: sourceId, at: expect.any(Number) })

    expect(yield* lookup(order)).toMatchObject({
      counts: { user: 1, assistant: 0, tool: 0 },
      events: [{ sequence: 1, text: 'Café order, use dock six.' }],
    })

    const related = { log: { thread: sourceId, relatedTo: 5, source: 'user' } }

    expect(yield* lookup(related)).toMatchObject({ events: [] })
    expect(yield* denied(openInvoice)).toBe('Event 5 has no text to recall.')

    expect(yield* denied({ log: { thread: sourceId, source: 'assistant' } })).toBe(
      'Only user messages are shared for this thread.',
    )

    expect(yield* denied({ log: { thread: sourceId, source: 'tool' } })).toBe(
      'Only user messages are shared for this thread.',
    )

    expect(yield* denied({ log: { thread: other, source: 'tool' } })).toBe(inaccessible)
    expect(yield* denied({ log: { thread: 'missing', source: 'assistant' } })).toBe(inaccessible)

    yield* configure(full)

    const query = { sessions: { search: 'saffron', source: 'tool', file: 'invoice.txt' } }

    expect(yield* lookup(query)).toMatchObject({
      sessions: [
        {
          thread: sourceId,
          title: 'Private title',
          events: [{ sequence: 5, label: 'tool result of read' }],
        },
      ],
    })

    expect(yield* lookup(related)).toMatchObject({ events: [{ sequence: 1 }] })

    expect(yield* lookup({ log: { ...related.log, search: 'Café' } })).toMatchObject({
      events: [{ sequence: 1 }],
    })

    expect(yield* recall(openInvoice)).toContain('Invoice Saffron 562')
    expect(yield* recall(openInvoice)).toContain('invoice.txt')

    const anyText = { log: { thread: sourceId, search: 'order' } }

    expect(yield* lookup(anyText)).toMatchObject({ counts: { user: 1, assistant: 1, tool: 1 } })

    yield* configure({ ...full, history: 'User' })

    expect(yield* lookup(anyText)).toMatchObject({
      counts: { user: 1, assistant: 0, tool: 0 },
      events: [{ sequence: 1 }],
      more: false,
    })

    yield* configure(full)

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
    const { catalog, lookup, configure, filename, thread, memory, update } = yield* setup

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

    const pending = yield* memory.read('/other')

    yield* catalog.removeProject('/other', 1)

    yield* catalog.addProject('/other')

    expect(yield* Effect.flip(update(pending, { _tag: 'Configure', policy: full }))).toMatchObject({
      reason: 'Changed',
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

    const active = yield* configure({ ...full, workers: true })

    expect((yield* update(active, { _tag: 'Clear' })).policy).toEqual({
      enabled: true,
      history: 'Private',
      workers: false,
    })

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

test('a decision survives an edit after its source and disappears when the edit removes it', () =>
  Effect.gen(function* () {
    const { memory, save, store, lookup } = yield* setup
    const query = { memory: { kind: 'Decision', query: 'delivery' } }

    const decision: MemoryNote = {
      kind: 'Decision',
      topic: 'Delivery',
      text: 'Use dock six.',
      source: { thread: source, sequence: 1, revision: 0 },
    }

    yield* save(yield* memory.read(project), decision)

    yield* store.append(source, { _tag: 'HistoryRewound', first: 3, inputId })

    expect(yield* lookup(query)).toMatchObject({ notes: [{ topic: 'Delivery' }] })

    yield* store.append(source, { _tag: 'HistoryRewound', first: 1, inputId })

    expect(yield* lookup(query)).toEqual({ notes: [] })
  }).pipe(Effect.scoped, Effect.runPromise))

test('a filtered session page keeps the other results when one thread cannot be read', () =>
  Effect.gen(function* () {
    const { catalog, lookup, configure, filename, thread } = yield* setup
    const damaged = ThreadId.make('zz')

    yield* catalog.create({ ...thread, startId: damaged, origin: InputId.make('later') })

    using db = new Database(filename)

    db.run(
      `INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, 1, '{"_tag":"InputQueued"}', 1)`,
      [damaged],
    )

    yield* configure(full)

    expect(yield* lookup({ sessions: { search: 'cafe' } })).toMatchObject({
      sessions: expect.arrayContaining([
        expect.objectContaining({ thread: sourceId, events: [expect.anything()] }),
        { thread: damaged, at: 1, error: 'Could not read the thread events.' },
      ]),
    })
  }).pipe(Effect.scoped, Effect.runPromise))

test('a session search omits the title when sharing narrows after the threads are listed', () =>
  Effect.gen(function* () {
    const { configure, context } = yield* setup
    const references = Context.get(context, ThreadReferences)

    const tools = yield* makeWorkTools().pipe(
      Effect.provide(
        Context.add(context, ThreadReferences, {
          ...references,
          list: (...args) =>
            references
              .list(...args)
              .pipe(Effect.tap(() => Effect.orDie(configure({ ...full, history: 'User' })))),
        }),
      ),
    )

    yield* configure(full)

    const call = yield* Option.getOrThrow(tools.get('recall')).prepare(
      { sessions: { search: 'cafe' } },
      true,
    )

    const page = yield* call.run({ threadId: caller, runId, toolCallId, workingDirectory: project })

    expect(page).toContain('Café order')
    expect(page).not.toContain('"title"')
  }).pipe(Effect.scoped, Effect.runPromise))

test('a shared decision filter ignores wording that appears only in an attachment name', () =>
  Effect.gen(function* () {
    const { store, lookup, configure, filename } = yield* setup

    yield* store.append(source, {
      _tag: 'InputQueued',
      inputId: InputId.make('photo'),
      text: 'Harbor map',
      delivery: 'Interrupt',
      mentions: [],
      attachments: [
        {
          id: AttachmentId.make('a'.repeat(64)),
          name: 'we decided.png',
          mediaType: 'image/png',
          size: 1,
          sha256: 'a'.repeat(64),
        },
      ],
    })

    yield* store.append(source, {
      _tag: 'InputAccepted',
      inputId: InputId.make('photo'),
      runId,
    })

    yield* configure(full)

    const log = { thread: sourceId, search: 'harbor' }

    expect(yield* lookup({ log })).toMatchObject({ events: [{ sequence: 7, text: 'Harbor map' }] })

    const hidden = { events: [], counts: { user: 0, assistant: 0, tool: 0 } }

    expect(yield* lookup({ log: { ...log, signal: 'decision' } })).toMatchObject(hidden)

    using db = new Database(filename)

    db.run('UPDATE thread_search_records SET signals = 7 WHERE sequence = 7')

    db.run('UPDATE thread_search_state SET format = 2')

    expect(
      yield* lookup({ log: { thread: sourceId, search: 'invoice', signal: 'decision' } }),
    ).toMatchObject(hidden)
  }).pipe(Effect.scoped, Effect.runPromise))

const answer = (text: string) => ({
  _tag: 'ItemCompleted' as const,
  runId,
  responseId: ResponseId.make('long'),
  item: { _tag: 'AssistantText' as const, text },
})

test('evidence pages continue past an oversized window and a window without records', () =>
  Effect.gen(function* () {
    const { memory, store } = yield* setup

    yield* store.appendBatch(source, [
      ...['7', '8', '9'].map((digit) => answer(digit.repeat(3 * 1024 * 1024))),
      answer('Dock confirmed'),
    ])

    const pages: Array<ReadonlyArray<number>> = []

    const read = (before?: number): Effect.Effect<void, unknown> =>
      memory.evidence({ project, thread: source, ...(before && { before }) }).pipe(
        Effect.flatMap((page) => {
          pages.push(page.events.map((entry) => entry.source.sequence))

          return page.before ? read(page.before) : Effect.void
        }),
      )

    yield* read()

    expect(pages.flat()).toEqual([10, 9, 8, 7, 5, 3, 1])

    pages.length = 0

    yield* store.appendBatch(
      source,
      Array.from({ length: 128 }, () => ({ _tag: 'RunEnded' as const, runId })),
    )

    yield* read()

    expect(pages[0]).toEqual([])
    expect(pages.flat()).toEqual([10, 9, 8, 7, 5, 3, 1])
  }).pipe(Effect.scoped, Effect.runPromise))

test('a receipt keeps its exact source when its output exceeds the log text limit and names a failed command', () =>
  Effect.gen(function* () {
    const { memory, store } = yield* setup
    const command = ToolCallId.make('tests')

    yield* store.appendBatch(source, [
      {
        _tag: 'ItemCompleted',
        runId,
        responseId: ResponseId.make('tests'),
        item: { _tag: 'ToolCall', toolCallId: command, name: 'exec_command', arguments: {} },
      },
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId: command,
        outcome: {
          _tag: 'Completed',
          content: { exit_code: 1, output: '7'.repeat(9 * 1024 * 1024) },
        },
      },
    ])

    const page = yield* memory.evidence({ project, thread: source })
    const [receipt] = page.events

    expect(receipt).toMatchObject({
      label: 'tool result of exec_command',
      excerpt: 'Call failed',
    })

    const { sequence } = receipt!.source

    expect((yield* memory.evidence({ project, thread: source, sequence })).events).toEqual([
      receipt!,
    ])
  }).pipe(Effect.scoped, Effect.runPromise))
