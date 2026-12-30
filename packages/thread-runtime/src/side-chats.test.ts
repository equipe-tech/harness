import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { privateMemory } from '@harness/contracts/memory'
import { threadReference } from '@harness/contracts/mention'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { ThreadReferences } from '@harness/tools/work-tools'
import { Context, Effect, Layer, Option } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { readThreadMemory } from './memory-reader.ts'
import { parentThreads } from './parent-threads.ts'
import { threadReferences } from './thread-references.ts'
import {
  readOpenWorkers,
  readStoredThread,
  runtimeConfiguration,
  summarizeInheritance,
  ThreadCatalog,
  threadCatalogLayer,
} from './thread-runtime.ts'
import { runScenario, startProject } from './thread-starts.fixture.ts'

const side = ThreadId.make('side')
const worker = ThreadId.make('worker')
const runId = RunId.make('run')
const toolCallId = ToolCallId.make('call')
const settings = { model: 'fixture', thinking: 'low', speed: 'standard' }

const input = (id: string, text: string): ReadonlyArray<ThreadEventData> => [
  {
    _tag: 'InputQueued',
    inputId: InputId.make(id),
    text,
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  },
  { _tag: 'InputAccepted', inputId: InputId.make(id), runId },
]

const said = (text: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make('response'),
  item: { _tag: 'AssistantText', text },
})

const ended: ThreadEventData = { _tag: 'RunEnded', runId }

const project = Effect.gen(function* () {
  const { catalog, filename, thread } = yield* startProject
  const parent = yield* catalog.create({ ...thread, systemPrompt: 'Exact prompt.\n' })
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(filename)), ThreadStore)

  const parents = yield* parentThreads(filename)

  const open = (id = side, from = parent, through = 2) =>
    catalog.sideChats.create({
      id,
      parent: from,
      through,
      access: 'ReadOnly',
      settings: { ...settings, model: 'other' },
      account: 'work',
    })

  const find = (id: ThreadId) => Effect.map(catalog.find(id), Option.getOrUndefined)

  return { catalog, filename, thread, parent, store, parents, open, find }
})

test('creates one side chat with the exact place and prompt of its parent', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, parent, open, find, thread } = yield* project

      yield* catalog.prepareWorker(worker, parent)

      expect([yield* open(), yield* open(side, parent, 9)]).toEqual([
        { created: true },
        { created: false },
      ])

      const saved = yield* find(side)

      expect(saved).toEqual({
        cwd: '/project',
        project: '/project',
        systemPrompt: 'Exact prompt.\n',
        model: 'other',
        thinking: 'low',
        speed: 'standard',
        account: 'work',
        coordinator: parent,
        archivedAt: null,
        readOnly: false,
        sideChat: { access: 'ReadOnly', finishedAt: null },
        inherited: { from: parent, through: 2 },
      })

      const second = yield* catalog.create({ ...thread, origin: InputId.make('second') })
      const refusals = [open(side, second), open(worker), open(second, parent)]
      const nested = [open(ThreadId.make('a'), side), open(ThreadId.make('b'), worker)]

      expect(
        yield* Effect.forEach(
          [...refusals, ...nested, open(ThreadId.make('c'), ThreadId.make('no'))],
          (attempt) =>
            Effect.map(Effect.flip(attempt), (error) => ('reason' in error ? error.reason : error)),
        ),
      ).toEqual([
        'IdConflict',
        'IdConflict',
        'IdConflict',
        'ParentHasCoordinator',
        'ParentHasCoordinator',
        'ParentMissing',
      ])

      yield* catalog.sideChats.setAccess(side, 'Edits')

      yield* catalog.sideChats.finish(side, 5)

      expect(yield* catalog.sideChats.list(parent)).toEqual([
        { id: side, access: 'Edits', finishedAt: 5 },
      ])

      yield* catalog.sideChats.reopen(side)

      expect((yield* find(side))?.sideChat).toEqual({ access: 'Edits', finishedAt: null })
      expect(yield* catalog.sideChats.setAccess(worker, 'Edits')).toBe(false)
    }),
  ))

test('a later side chat gets a later position', () =>
  runScenario(
    Effect.gen(function* () {
      const { filename, open } = yield* project

      yield* open(ThreadId.make('z'))

      yield* open(ThreadId.make('a'))

      using database = new Database(filename, { readonly: true })

      expect(
        database
          .query('SELECT id FROM threads WHERE side_access IS NOT NULL ORDER BY position')
          .all(),
      ).toEqual([{ id: 'z' }, { id: 'a' }])

      expect(
        database
          .query('SELECT id FROM threads WHERE side_access IS NOT NULL AND position IS NULL')
          .all(),
      ).toEqual([])
    }),
  ))

test('an older catalog reads and gains side chats', () =>
  runScenario(
    Effect.gen(function* () {
      const { filename, parent } = yield* project

      {
        using db = new Database(filename)

        db.run('DROP INDEX threads_inherited_from')

        for (const column of [
          'side_access',
          'side_finished_at',
          'inherited_from',
          'inherited_through',
        ]) {
          db.run(`ALTER TABLE threads DROP COLUMN ${column}`)
        }
      }

      const older = Option.getOrUndefined(yield* readStoredThread(filename, parent))

      expect(older).toMatchObject({ sideChat: null, inherited: null })

      const opened = yield* ThreadCatalog.use(({ sideChats }) =>
        sideChats.create({
          id: side,
          parent,
          through: 1,
          access: 'Edits',
          settings,
          account: null,
        }),
      ).pipe(Effect.provide(threadCatalogLayer(filename)))

      expect(opened).toEqual({ created: true })
    }),
  ))

test('a side chat is no worker and reads its parent, which reads it back only by mention', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, parent, store, open } = yield* project

      yield* catalog.prepareWorker(worker, parent)

      yield* store.appendBatch(parent, [...input('ask', 'Plan it.'), said('Planned.'), ended])

      yield* open()

      yield* store.appendBatch(side, [...input('side', 'Why?'), said('Because.')])

      yield* store.appendBatch(worker, input('work', 'Do it.'))

      expect(yield* readOpenWorkers(filename)).toEqual([{ worker, coordinator: parent }])

      const sql = Context.get(
        yield* Layer.build(threadDatabaseReader(filename)),
        SqlClient.SqlClient,
      )

      const { memory } = catalog
      const { version } = yield* memory.read('/project')

      yield* memory.update({
        project: '/project',
        version,
        change: {
          _tag: 'Save',
          id: null,
          note: { kind: 'Preference', topic: 'Style', text: 'Be brief.', source: null },
        },
      })

      expect(yield* readThreadMemory(sql, side)).toEqual(yield* readThreadMemory(sql, parent))
      expect(yield* readThreadMemory(sql, worker)).toBeUndefined()

      const references = yield* ThreadReferences.pipe(Effect.provide(threadReferences(filename)))

      const read = (caller: ThreadId, source: ThreadId, through = 3) =>
        store.readLog(source, { from: 3, through }, references.access(caller, runId))

      expect(yield* read(side, parent)).toMatchObject([{ item: { text: 'Planned.' } }])
      expect((yield* Effect.result(read(worker, parent)))._tag).toBe('Failure')
      expect((yield* Effect.result(read(parent, side)))._tag).toBe('Failure')

      yield* store.appendBatch(parent, input('mention', threadReference(side)))

      expect(yield* read(parent, side)).toMatchObject([{ item: { text: 'Because.' } }])
    }),
  ))

test('reads the status of a parent without its history and stops at the fork point', () =>
  runScenario(
    Effect.gen(function* () {
      const { parent, store, parents } = yield* project
      const seen = [yield* parents.status(parent)]

      const steps: ReadonlyArray<ReadonlyArray<ThreadEventData>> = [
        input('ask', 'Plan it.'),
        [
          {
            _tag: 'QuestionAsked',
            runId,
            toolCallId,
            questions: [{ question: 'Which?', field: 'ShortText', options: [] }],
          },
        ],
        [{ _tag: 'RunPaused', runId, reason: 'UsageLimitReached', message: 'Limit' }],
        [ended],
      ]

      for (const step of steps) {
        yield* store.appendBatch(parent, step)

        seen.push(yield* parents.status(parent))
      }

      expect(seen).toEqual([
        { status: 'Idle', through: 0 },
        { status: 'Running', through: 2 },
        { status: 'Waiting', through: 3 },
        { status: 'Failed', through: 4 },
        { status: 'Done', through: 5 },
      ])

      const link = { from: parent, through: 2 }
      const history = yield* parents.history(link)

      expect(history.events.map(({ _tag }) => _tag)).toEqual(['InputQueued', 'InputAccepted'])
      expect(yield* parents.history({ ...link })).toBe(history)
    }),
  ))

test('keeps a parent until each thread that reads its history has a summary', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, parent, store, parents, open, find, thread } = yield* project

      yield* store.appendBatch(parent, [...input('ask', 'Plan it.'), ended])

      yield* open()

      yield* store.appendBatch(side, [...input('side', 'Why?'), ended])

      expect(yield* catalog.sideChats.unsummarizedInheritors(parent)).toEqual([])
      expect(yield* catalog.sideChats.openAsThread(side)).toBe(true)

      const opened = yield* find(side)

      expect(opened).toMatchObject({
        coordinator: null,
        sideChat: null,
        inherited: { from: parent },
      })

      expect(
        opened && runtimeConfiguration({ ...opened, thinking: 'low', speed: 'standard' }),
      ).toMatchObject({ inherited: { from: parent, through: 2 } })

      expect(yield* catalog.sideChats.unsummarizedInheritors(parent)).toEqual([side])

      const remove = (summaries?: Parameters<typeof catalog.deletions.remove>[3]) =>
        Effect.flatMap(catalog.deletions.snapshot(parent), (members) =>
          catalog.deletions.remove(parent, members, null, summaries),
        )

      expect((yield* Effect.flip(remove()))._tag).toBe('ThreadInheritorChanged')

      const summarize = Effect.suspend(() =>
        summarizeInheritance(store, parents, () => [], side, {
          inherited: { from: parent, through: 2 },
        }),
      ).pipe(Effect.map((summary) => (summary ? [summary] : [])))

      const early = yield* summarize

      yield* store.appendBatch(side, input('again', 'And now?'))

      expect((yield* Effect.flip(remove(early)))._tag).toBe('ThreadInheritorOpenRun')

      yield* store.appendBatch(side, [ended])

      const before = yield* store.read(side)

      expect((yield* Effect.flip(remove(early)))._tag).toBe('ThreadInheritorChanged')
      expect(yield* store.read(side)).toEqual(before)
      expect(yield* remove(yield* summarize)).toEqual([parent])

      const summaries = (yield* store.read(side)).filter(
        (event) => event._tag === 'InheritedHistoryCompacted',
      )

      expect(summaries).toMatchObject([
        { firstKept: 3, summary: expect.stringContaining('- [1] Plan it.') },
      ])

      expect(yield* summarize).toEqual([])
      expect((yield* find(side))?.inherited).toEqual({ from: parent, through: 2 })

      const other = yield* catalog.create({ ...thread, origin: InputId.make('other') })
      const reused = yield* Effect.flip(open(parent, other))

      expect(reused).toMatchObject({ _tag: 'SideChatRefused', reason: 'IdConflict' })

      yield* catalog.deletions.remove(side, yield* catalog.deletions.snapshot(side), null)

      expect(yield* open(parent, other)).toEqual({ created: true })
    }),
  ))

test('a side chat of an opened thread keeps its own parent after the first thread is deleted', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, thread, parent, store, parents, open } = yield* project
      const nested = ThreadId.make('nested')

      yield* store.appendBatch(parent, [...input('ask', 'Plan it.'), said('Planned.'), ended])

      yield* open(side, parent, 4)

      yield* catalog.sideChats.openAsThread(side)

      yield* store.appendBatch(side, [...input('side', 'Work alone.'), said('Draft.'), ended])

      yield* open(nested, side, 2)

      const summary = yield* summarizeInheritance(store, parents, () => [], side, {
        inherited: { from: parent, through: 4 },
      })

      const members = yield* catalog.deletions.snapshot(parent)

      expect(
        yield* catalog.deletions.remove(parent, members, null, summary ? [summary] : []),
      ).toEqual([parent])

      const history = yield* parents.history({ from: side, through: 2 })

      expect(history.events.map(({ _tag }) => _tag)).toEqual(['InputQueued', 'InputAccepted'])
      expect(history.earlier).toBeUndefined()
      expect(history.summarized).toMatchObject({ sequence: 5, firstKept: 5 })
      expect(history.summarized?.summary).toStartWith(`# Compacted history of thread "${parent}"\n`)
      expect(history.summarized?.summary).toContain('- [1] Plan it.')
      expect(history.summarized?.summary).not.toContain('Work alone.')

      const missing = yield* Effect.flip(parents.history({ from: parent, through: 4 }))

      expect(missing).toMatchObject({
        _tag: 'ThreadStoreError',
        cause: { _tag: 'InheritedHistoryMissing', from: parent, through: 4 },
      })

      yield* catalog.sideChats.openAsThread(nested)

      yield* store.appendBatch(nested, [...input('nested', 'Go on.'), ended])

      const nestedSummary = yield* summarizeInheritance(store, parents, () => [], nested, {
        inherited: { from: side, through: 2 },
      })

      yield* catalog.deletions.remove(
        side,
        yield* catalog.deletions.snapshot(side),
        null,
        nestedSummary ? [nestedSummary] : [],
      )

      const { version } = yield* catalog.memory.read('/project')

      yield* catalog.memory.update({
        project: '/project',
        version,
        change: { _tag: 'Configure', policy: privateMemory },
      })

      const other = yield* catalog.create({ ...thread, origin: InputId.make('other') })

      expect(yield* Effect.flip(open(side, other))).toMatchObject({ reason: 'IdConflict' })
      expect(yield* open(parent, other)).toEqual({ created: true })

      yield* store.appendBatch(parent, input('later', 'Another project.'))

      const references = yield* ThreadReferences.pipe(Effect.provide(threadReferences(filename)))
      const access = references.access(nested, runId)
      const read = store.readLog(parent, { from: 1, through: 1 }, access)

      expect((yield* Effect.result(read))._tag).toBe('Failure')
    }),
  ))

test('an opened thread reads its former parent through the fork point and no further', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, parent, store, open } = yield* project

      const [pending, accepted] = input('pending', 'Harbor secret.')

      yield* store.appendBatch(parent, [
        ...input('ask', 'Plan the harbor.'),
        said('Harbor one.'),
        ...(pending ? [pending] : []),
      ])

      yield* open(side, parent, 4)

      yield* catalog.sideChats.openAsThread(side)

      yield* store.appendBatch(parent, [
        ...(accepted ? [accepted] : []),
        said('Harbor two.'),
        ended,
      ])

      const { memory } = catalog
      const { version } = yield* memory.read('/project')

      yield* memory.update({
        project: '/project',
        version,
        change: { _tag: 'Configure', policy: privateMemory },
      })

      const references = yield* ThreadReferences.pipe(Effect.provide(threadReferences(filename)))
      const access = references.access(side, runId)

      const found = yield* store.searchLog(parent, { search: 'harbor' }, () => [], access)

      expect(found.events.map(({ sequence }) => sequence).toSorted((a, b) => a - b)).toEqual([1, 3])
      expect(found.counts).toEqual({ user: 1, assistant: 1, tool: 0 })

      const read = (from: number, through = from) =>
        store.readLog(parent, { from, through }, access)

      expect(yield* read(3, 9)).toMatchObject([
        { sequence: 3, item: { text: 'Harbor one.' } },
        { sequence: 4, _tag: 'InputQueued' },
      ])

      expect((yield* read(1)).map(({ _tag }) => _tag)).toEqual(['InputQueued', 'InputAccepted'])
      expect((yield* read(4)).map(({ _tag }) => _tag)).toEqual(['InputQueued'])

      const later = yield* Effect.flip(read(5))

      expect(later.message).toBe('This thread reads the referenced thread only through sequence 4.')
    }),
  ))

test('fork points of one parent share its events while they are in use', () =>
  runScenario(
    Effect.gen(function* () {
      const { parent, store, parents } = yield* project

      yield* store.appendBatch(parent, [...input('ask', 'Plan it.'), said('Planned.'), ended])

      const early = yield* parents.history({ from: parent, through: 2 })
      const late = yield* parents.history({ from: parent, through: 4 })

      expect(late.events[0]).toBe(early.events[0])

      for (let read = 0; read < 4; read += 1) {
        yield* TestClock.adjust('4 minutes')

        expect(yield* parents.history({ from: parent, through: 2 })).toBe(early)
      }
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('reads the last run of a parent from its inputs alone', () =>
  runScenario(
    Effect.gen(function* () {
      const { filename, parent, store, parents } = yield* project

      yield* store.appendBatch(parent, [...input('ask', 'Plan it.'), said('Planned.'), ended])

      {
        using db = new Database(filename)

        db.run("UPDATE thread_events SET payload = 'broken' WHERE sequence = 3")
      }

      expect(yield* parents.lastRun({ from: parent, through: 4 })).toMatchObject({
        runId: 'run',
        events: [{ _tag: 'InputQueued' }, { _tag: 'InputAccepted' }],
      })
    }),
  ))

test('project decisions reach a coordinator but neither its side chat nor its worker', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, parent, open } = yield* project

      yield* open()

      yield* catalog.prepareWorker(worker, parent)

      yield* catalog.memory.update({
        project: '/project',
        version: 'initial',
        change: { _tag: 'Configure', policy: { ...privateMemory, workers: true } },
      })

      yield* catalog.decisions.configure({
        version: 'initial',
        observer: { enabled: true, model: 'observer', thinking: 'low' },
      })

      {
        using db = new Database(filename)

        db.run(
          "INSERT INTO project_decisions (project,number,choice,created_at) VALUES ('/project',1,'Round once.',0)",
        )
      }

      const decisions = (id: ThreadId) =>
        Effect.flatMap(SqlClient.SqlClient, (sql) => readThreadMemory(sql, id)).pipe(
          Effect.provide(threadDatabaseReader(filename)),
          Effect.map((memory) => memory?.entries.map(({ text }) => text)),
        )

      expect(yield* decisions(parent)).toEqual(['Round once.'])
      expect(yield* decisions(side)).toEqual([])
      expect(yield* decisions(worker)).toEqual([])
    }),
  ))
