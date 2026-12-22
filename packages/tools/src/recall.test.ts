import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, FileSystem, Layer } from 'effect'
import { Schema } from 'effect'

import { makeRecall } from './recall.ts'

const threadId = ThreadId.make('trip')
const runId = RunId.make('booking')
const toolCallId = ToolCallId.make('lookup')

const history = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const workingDirectory = yield* fs.makeTempDirectoryScoped()
  const filename = join(workingDirectory, 'threads.sqlite')
  const context = yield* Layer.build(ThreadStore.sqlite(filename))
  const tool = yield* makeRecall.pipe(Effect.provide(context))
  const store = yield* ThreadStore.pipe(Effect.provide(context))

  const save = (...events: ReadonlyArray<Schema.Json>) => {
    using db = new Database(filename)

    for (const [index, event] of events.entries()) {
      db.run('INSERT INTO thread_events (thread_id, sequence, payload) VALUES (?, ?, ?)', [
        threadId,
        index + 1,
        JSON.stringify(event),
      ])
    }
  }

  const recall = (request: Schema.Json) =>
    tool
      .prepare(request, true)
      .pipe(Effect.flatMap((call) => call.run({ threadId, runId, toolCallId, workingDirectory })))

  const lookup = (log: Schema.Json) =>
    recall({ log }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))),
    )

  return { filename, store, save, lookup, recall }
}).pipe(Effect.provide(BunFileSystem.layer))

const completed = (item: Schema.Json) => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: 'reply',
  item,
})

const answer = completed({ _tag: 'AssistantText', text: 'Arriving at noon' })
const invalid = { _tag: 'InputQueued' }

const queued = (inputId: string, text: string) => ({
  _tag: 'InputQueued',
  inputId,
  text,
  delivery: 'Interrupt',
})

const accepted = (inputId: string) => ({ _tag: 'InputAccepted', inputId, runId })

const preview = (call: string) => ({
  _tag: 'ToolCallFinished',
  runId,
  toolCallId: call,
  outcome: { _tag: 'Completed', content: '[Output truncated. Could not save the full output.]' },
})

const retained = (call: string, bytes: Uint8Array) =>
  [
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: ToolCallId.make(call),
      outcome: {
        _tag: 'Completed',
        content: '[Output truncated. Could not save the full output.]',
      },
    },
    { bytes, partial: false },
  ] as const

test('a search of user messages does not read retained tool output', () =>
  Effect.gen(function* () {
    const { filename, save, recall } = yield* history

    save(queued('seat', 'Window'), accepted('seat'), preview('lookup'))

    using db = new Database(filename)

    db.run('DROP TABLE thread_output_refs')

    expect(yield* recall({ userQuery: 'window' })).toBe(
      '{"events":[{"sequence":1,"label":"user input","text":"Window"}]}',
    )
  }).pipe(Effect.scoped, Effect.runPromise))

test('a snapshot range ignores retained output that arrived after the snapshot', () =>
  Effect.gen(function* () {
    const { store, recall } = yield* history

    yield* store.append(threadId, ...retained('inside', Buffer.from('Gate A6')))

    yield* store.append(threadId, ...retained('later', Buffer.alloc(32 * 1024 * 1024, 'x')))

    expect(yield* recall({ sequence: 1, through: 2, asOf: 1 })).toContain('Gate A6')
  }).pipe(Effect.scoped, Effect.runPromise))

test('a log reads the saved previews when the retained output exceeds its text limit', () =>
  Effect.gen(function* () {
    const { store, lookup } = yield* history

    yield* Effect.forEach(Array.from({ length: 9 }).keys(), (call) =>
      store.append(threadId, ...retained(`call-${call}`, Buffer.alloc(1_000_000, String(call)))),
    )

    expect(yield* lookup({ limit: 1 })).toMatchObject({
      counts: { user: 0, assistant: 0, tool: 9 },
      events: [{ sequence: 9, text: expect.stringContaining('[Output truncated.') }],
      more: true,
    })
  }).pipe(Effect.scoped, Effect.runPromise))

test('a log search reads the newest retained output that fits its text limit', () =>
  Effect.gen(function* () {
    const { store, lookup } = yield* history

    yield* Effect.forEach(Array.from({ length: 9 }).keys(), (call) =>
      store.append(
        threadId,
        ...retained(`call-${call}`, Buffer.from(`gate${call} `.padEnd(1_000_000, 'x '))),
      ),
    )

    expect(yield* lookup({ search: 'gate8' })).toMatchObject({
      counts: { user: 0, assistant: 0, tool: 9 },
      events: [{ sequence: 9, text: expect.stringContaining('gate8') }],
    })

    expect(yield* lookup({ search: 'gate0' })).toMatchObject({ events: [] })

    expect(yield* lookup({ search: 'gate0', through: 1 })).toMatchObject({
      events: [{ sequence: 1, text: expect.stringContaining('gate0') }],
    })
  }).pipe(Effect.scoped, Effect.runPromise))

test('recalls one message without decoding an unrelated invalid event', async () => {
  await Effect.gen(function* () {
    const { save, recall } = yield* history

    save(
      invalid,
      queued('seat', 'Window'),
      accepted('seat'),
      answer,
      { _tag: 'QuestionAnswered', inputId: 'gate', runId, toolCallId, text: 'A6' },
      invalid,
      { ...queued('resume', 'Continue'), continuation: true },
      accepted('resume'),
    )

    expect(yield* recall({ sequence: 2, offset: 3 })).toBe(
      '[2] user input\nCharacters 3-6 of 6. End of the event.\n\ndow',
    )

    expect(yield* recall({ sequence: 4 })).toBe(
      '[4] assistant text\nCharacters 0-16 of 16. End of the event.\n\nArriving at noon',
    )

    expect(yield* recall({ sequence: 5 })).toBe(
      '[5] user answer\nCharacters 0-2 of 2. End of the event.\n\nA6',
    )

    expect(yield* recall({ sequence: 7 })).toStartWith('[7] run note\n')

    expect(yield* Effect.flip(recall({ sequence: 9 }))).toMatchObject({
      message: 'Event 9 has no text to recall.',
    })
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('finds delayed acceptance by input ID and keeps the rest of a requested range', async () => {
  await Effect.gen(function* () {
    const { save, recall } = yield* history

    save(
      queued('seat', 'Window'),
      queued('meal', 'Pasta'),
      accepted('seat'),
      queued('bag', 'Carry-on'),
      accepted('meal'),
      answer,
      answer,
    )

    expect(yield* recall({ sequence: 1 })).toBe(
      '[1] user input\nCharacters 0-6 of 6. End of the event.\n\nWindow',
    )

    expect(yield* recall({ sequence: 2 })).toBe(
      '[2] user input\nCharacters 0-5 of 5. End of the event.\n\nPasta',
    )

    expect(yield* Effect.flip(recall({ sequence: 4 }))).toMatchObject({
      message: 'Event 4 has no text to recall.',
    })

    const range = yield* recall({ sequence: 6, through: 7 }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))),
    )

    expect(range).toEqual({
      events: [
        { sequence: 6, label: 'assistant text', text: 'Arriving at noon' },
        { sequence: 7, label: 'assistant text', text: 'Arriving at noon' },
      ],
    })
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('loads only the requested log sources and sequence interval before decoding', async () => {
  await Effect.gen(function* () {
    const { save, lookup } = yield* history

    save(invalid, answer, invalid, completed({ _tag: 'AssistantText', text: 'Late' }))

    const result = {
      counts: { user: 0, assistant: 1, tool: 0 },
      events: [
        { sequence: 2, label: 'assistant text', text: 'Arriving at noon', recordedAt: null },
      ],
      more: false,
    }

    expect(yield* lookup({ source: 'assistant', through: 3 })).toEqual(result)
    expect(yield* lookup({ from: 2, through: 2 })).toEqual(result)
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

const finished = (id: string, content: string) => ({
  _tag: 'ToolCallFinished',
  toolCallId: id,
  runId,
  outcome: { _tag: 'Completed', content },
})

test('a single tool result still includes its arguments and excludes recall echoes', async () => {
  await Effect.gen(function* () {
    const { save, recall } = yield* history

    save(
      completed({
        _tag: 'ToolCall',
        name: 'read',
        toolCallId: 'file',
        arguments: { path: 'gate' },
      }),
      finished('file', 'A6'),
      completed({
        _tag: 'ToolCall',
        name: 'recall',
        toolCallId: 'search',
        arguments: { topic: 'gate' },
      }),
      finished('search', 'echo'),
    )

    expect(yield* recall({ sequence: 2 })).toContain('Arguments:\n{"path":"gate"}')

    expect(yield* Effect.flip(recall({ sequence: 4 }))).toMatchObject({
      message: 'Event 4 has no text to recall.',
    })
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})

test('keeps call arguments and excludes nested recall echoes outside a tool result range', async () => {
  await Effect.gen(function* () {
    const { save, lookup } = yield* history
    const nested = { cellId: 'trip', line: 2 }

    save(
      completed({
        _tag: 'ToolCall',
        name: 'read',
        toolCallId: 'read',
        arguments: { path: 'gate' },
      }),
      { _tag: 'CellStarted', runId, toolCallId: 'exec', cellId: 'trip' },
      {
        _tag: 'ToolCallStarted',
        runId,
        toolCallId: 'inside',
        nested: { ...nested, name: 'recall', arguments: { topic: 'gate' } },
      },
      completed({
        _tag: 'ToolCall',
        name: 'wait',
        toolCallId: 'wait',
        arguments: { cell_id: 'trip' },
      }),
      { _tag: 'ToolCallStarted', runId, toolCallId: 'inside', nested: { cellId: 'elsewhere' } },
      finished('read', 'A6'),
      { ...finished('inside', 'echo'), nested },
      finished('exec', 'echo'),
      finished('wait', 'echo'),
    )

    const entry = {
      sequence: 6,
      label: 'tool result of read',
      text: 'Arguments:\n{"path":"gate"}\n\nOutcome: completed\n\nA6',
      recordedAt: null,
    }

    expect(yield* lookup({ source: 'tool', from: 6 })).toEqual({
      counts: { user: 0, assistant: 0, tool: 1 },
      events: [entry],
      more: false,
    })

    expect(yield* lookup({ source: 'tool', from: 8 })).toEqual({
      counts: { user: 0, assistant: 0, tool: 0 },
      events: [],
      more: false,
    })
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})
