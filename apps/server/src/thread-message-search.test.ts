import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem } from 'effect'

import { workspaceCatalogTables } from '../../../packages/agent-loop/src/workspace-catalog.fixture.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const runId = RunId.make('run')

const asked = (text: string, inputId = 'input'): ReadonlyArray<ThreadEventData> => [
  {
    _tag: 'InputQueued',
    inputId: InputId.make(inputId),
    text,
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  },
  { _tag: 'InputAccepted', runId, inputId: InputId.make(inputId) },
]

const said = (text: string): ReadonlyArray<ThreadEventData> => [
  {
    _tag: 'ItemCompleted',
    runId,
    responseId: ResponseId.make('response'),
    item: { _tag: 'AssistantText', text },
  },
]

const searching = (
  threads: Readonly<Record<string, ReadonlyArray<ThreadEventData>>>,
  use: (
    search: (query: string) => Effect.Effect<ReadonlyArray<string>, unknown>,
    reader: WorkspaceReader['Service'],
    db: Database,
  ) => Effect.Effect<void, unknown>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    using db = new Database(filename)

    db.exec(`PRAGMA journal_mode = WAL; ${workspaceCatalogTables}`)

    yield* Effect.gen(function* () {
      const store = yield* ThreadStore
      const reader = yield* WorkspaceReader

      for (const [id, events] of Object.entries(threads)) {
        db.query(
          "INSERT INTO threads (id, cwd, model, thinking) VALUES (?, '/a', 'stub', 'low')",
        ).run(id)

        yield* store.appendBatch(ThreadId.make(id), events)
      }

      yield* use(
        (query) =>
          Effect.map(reader.SearchMessages({ query }), (found) =>
            found.map(({ thread }) => thread),
          ),
        reader,
        db,
      )
    }).pipe(
      Effect.provide(localWorkspace(filename, yield* makeThreadAuthority)),
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('finds user messages at their timeline entry and assistant answers, never tool output', () =>
  searching(
    {
      asked: asked('Where is the osprey nest?'),
      answered: [
        ...asked('Hello'),
        ...said('The **osprey** nest is [here](https://x.test/falcon)'),
      ],
      tool: [
        ...asked('Look'),
        {
          _tag: 'ToolCallFinished',
          runId,
          toolCallId: ToolCallId.make('call'),
          outcome: { _tag: 'Completed', content: 'osprey' },
        },
      ],
    },
    (search, reader) =>
      Effect.gen(function* () {
        expect(yield* reader.SearchMessages({ query: 'osprey nest' })).toMatchObject([
          {
            thread: 'asked',
            sequence: 2,
            source: 'User',
            snippet: 'Where is the osprey nest?',
            quality: 1.25,
            hits: 1,
          },
          {
            thread: 'answered',
            sequence: 3,
            source: 'Assistant',
            snippet: 'The osprey nest is here',
          },
        ])

        expect(yield* search('falcon')).toEqual([])
      }),
  ))

test('leaves out archived threads, workers, side chats, removed projects and unsent messages', () =>
  searching(
    {
      open: asked('osprey'),
      completed: asked('osprey'),
      archived: asked('osprey'),
      worker: asked('osprey'),
      side: asked('osprey'),
      removed: asked('osprey'),
      queued: asked('osprey').slice(0, 1),
      resumed: asked('osprey', 'task:call'),
    },
    (search, _, db) =>
      Effect.gen(function* () {
        db.exec(`
          UPDATE threads SET archived_at = 1 WHERE id = 'archived';
          UPDATE threads SET coordinator = 'open' WHERE id IN ('worker', 'side');
          UPDATE threads SET side_access = 'ReadOnly' WHERE id = 'side';
          UPDATE threads SET project = '/gone' WHERE id = 'removed';
          INSERT INTO projects VALUES ('/gone', 'gone', 1);
          UPDATE threads SET lifecycle = '{"state":"Completed","revision":"a","at":1}' WHERE id = 'completed';
        `)

        expect(yield* search('osprey')).toEqual(['open', 'completed'])
      }),
  ))

test('matches accents, other scripts and letter case, and short words only at a word start', () =>
  searching(
    {
      scripts: [
        ...asked('검색 기능을 고쳐 주세요'),
        ...said('がんばって検索します'),
        ...said('明天部署到生产环境'),
        ...said('Configure enableFTS today'),
      ],
      accented: asked('Review Résumé indexing'),
      decomposed: asked('Review re\u0301sume\u0301 outline'),
      drafts: asked('saved two drafts and shifts'),
      cyrillic: asked('Обновить ПОИСК ΟΔΥΣΣΕΑΣ'),
      strokes: asked('Łódź điện'),
    },
    (search) =>
      Effect.gen(function* () {
        for (const query of ['검색 기능', 'がんばって', '部署', 'fts', 'enable']) {
          expect([query, yield* search(query)]).toEqual([query, ['scripts']])
        }

        for (const query of ['RESUME', 'résumé']) {
          expect(new Set(yield* search(query))).toEqual(new Set(['accented', 'decomposed']))
        }

        for (const query of ['обновить поиск', 'οδυσσεας']) {
          expect([query, yield* search(query)]).toEqual([query, ['cyrillic']])
        }

        expect(yield* search('lodz')).toEqual(['strokes'])
        expect(yield* search('dien')).toEqual(['strokes'])
      }),
  ))

test('reads SQL, FTS and pattern syntax as text and survives the longest query', () =>
  searching(
    {
      syntax: asked(`It's 100%_done: a*b "NEAR(x)" foo[1] OR bar'; DROP TABLE threads; --`),
      other: asked('Nothing of note, 100 done'),
    },
    (search) =>
      Effect.gen(function* () {
        for (const query of [
          '100%_done',
          'a*b',
          'NEAR(x)',
          'foo[1]',
          "bar'; DROP TABLE",
          '"NEAR(x)',
        ]) {
          expect([query, yield* search(query)]).toEqual([query, ['syntax']])
        }

        expect(yield* search('*' + '?'.repeat(198))).toEqual([])
        expect(yield* search(Array.from({ length: 66 }, () => 'zz').join(' '))).toEqual([])
        expect(yield* search('é '.repeat(99).trim())).toEqual([])
        expect(yield* search('note')).toEqual(['other'])
      }),
  ))

test('ranks whole words above word parts, and quotes ask for the words together', () =>
  searching(
    {
      rust: said('Rust rewrite notes'),
      trust: asked('We trust the build'),
      apart: asked('missing the osprey files'),
      together: said('the missing osprey files'),
    },
    (search) =>
      Effect.gen(function* () {
        expect(yield* search('rust')).toEqual(['rust', 'trust'])
        expect(yield* search('missing osprey files')).toEqual(['together', 'apart'])
        expect(yield* search('"missing osprey files"')).toEqual(['together'])
      }),
  ))

test('finds a match older than the newest page of a long thread', () =>
  searching(
    {
      long: [
        ...asked('The first osprey'),
        ...Array.from({ length: 9000 }, () => said('ok')).flat(),
      ],
    },
    (_, reader) =>
      Effect.gen(function* () {
        expect(yield* reader.SearchMessages({ query: 'osprey' })).toMatchObject([
          { thread: 'long', sequence: 2, source: 'User' },
        ])
      }),
  ))
