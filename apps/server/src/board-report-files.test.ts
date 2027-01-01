import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ObjectiveId } from '@harness/contracts/board'
import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Option } from 'effect'
import { TestClock } from 'effect/testing'

import { decision, readyReport } from './board-report.fixture.ts'
import { makeMessageFiles } from './message-file.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { worktreeReclaimLayer } from './worktree-reclaim.ts'

const readOnly = (database: string) => `${pathToFileURL(database).href}?mode=ro`

test('the file fallback cannot open a writer or bypass another required migration', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const filename = readOnly(database)

      yield* ThreadStore.use((store) => store.read(id)).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
      )

      using db = new Database(database)

      db.run('DROP INDEX thread_events_board_report')

      const open = ThreadStore.use((store) => store.read(id)).pipe(
        Effect.provide(ThreadStore.sqlite(filename)),
      )

      expect(yield* Effect.flip(open)).toMatchObject({ operation: 'open' })

      db.run('DROP INDEX thread_events_input_receipt')

      const lookup = ThreadStore.savedAssistantReference(filename, id, ['file'], () => true)

      expect(yield* Effect.flip(lookup)).toMatchObject({ operation: 'read' })
    }),
  ))

test.each([
  { name: 'read-only legacy', legacy: true, writable: false, expectedIndexes: 0 },
  { name: 'writable legacy', legacy: true, writable: true, expectedIndexes: 1 },
  { name: 'read-only current', legacy: false, writable: false, expectedIndexes: 1 },
])(
  'message files use the latest matching reply on a $name database',
  ({ legacy, writable, expectedIndexes }) =>
    run(
      Effect.gen(function* () {
        const { database, directory, fs, id } = yield* threadProject
        const path = join(directory, 'result.txt')
        const shorter = join(directory, 'short.txt')
        const lastReport = ThreadId.make('last-report')
        const lastText = ThreadId.make('last-text')

        yield* fs.writeFileString(path, 'ok')

        yield* fs.writeFileString(shorter, 'unmentioned')

        const reply = {
          _tag: 'ItemCompleted',
          runId: RunId.make('run'),
          responseId: ResponseId.make('reply'),
          item: { _tag: 'AssistantText', text: `${path} ${shorter}.bak` },
        } as const

        const report = {
          _tag: 'BoardReportDelivered',
          objective: ObjectiveId.make('goal'),
          revision: 1,
          deliveryId: 'delivery',
          text: path,
        } as const

        yield* ThreadStore.use((store) =>
          Effect.all([
            store.append(id, reply),
            store.appendBatch(lastReport, [reply, report]),
            store.appendBatch(lastText, [report, reply]),
          ]),
        ).pipe(Effect.provide(ThreadStore.sqlite(database)))

        {
          using db = new Database(database)

          db.run('UPDATE thread_events SET recorded_at = sequence * 10')

          if (legacy) {
            db.run('DROP INDEX thread_events_board_report')
          }
        }

        const filename = writable ? database : readOnly(database)

        const read = (target: string) =>
          makeMessageFiles(filename, () => Effect.die('Unexpected reveal'), directory).pipe(
            Effect.flatMap((files) => files.getMessageFile(id, target)),
            Effect.provide(worktreeReclaimLayer()),
            Effect.provide(threadCatalogLayer(database)),
          )

        expect(yield* read(path)).toMatchObject({ base64: 'b2s=' })
        expect(yield* Effect.flip(read(shorter))).toMatchObject({ reason: 'NotFound' })

        const lookup = (thread: ThreadId) =>
          ThreadStore.savedAssistantReference(filename, thread, [path], (text) =>
            text.includes(path),
          ).pipe(
            Effect.map(Option.map(({ recordedAt }) => recordedAt)),
            Effect.map(Option.getOrUndefined),
          )

        expect(
          yield* Effect.all([lookup(lastReport), lookup(lastText), lookup(ThreadId.make('other'))]),
        ).toEqual([20, 20, undefined])

        using saved = new Database(database, { readonly: true })

        expect(
          saved.query("SELECT 1 FROM sqlite_schema WHERE name='thread_events_board_report'").all(),
        ).toHaveLength(expectedIndexes)
      }),
    ),
)

test('only a committed review reply authorizes exact safe file links in its recipient thread', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const { database, directory, source, target, seal, store, sql, call } =
        yield* readyReport.pipe(Effect.provide(TestClock.layer()))

      const desktop = join(directory, 'Desktop')
      const file = join(desktop, 'result.pdf')
      const temp = join(directory, 'summary file.txt')
      const shorter = join(directory, 'short.pdf')
      const link = join(directory, 'alias.txt')

      yield* fs.makeDirectory(desktop)

      yield* fs.writeFileString(file, '%PDF')

      yield* fs.writeFileString(temp, 'ok')

      yield* fs.writeFileString(shorter, 'unmentioned')

      yield* fs.symlink(temp, link)

      const report = `[File](<${temp.replace(' ', '%20')}>) [Result](${file}) ${shorter}.bak ${link}`
      const { catalog, deliver } = yield* seal(report)

      yield* sql`UPDATE thread_events SET payload=${JSON.stringify(call(decision(report)))}
        WHERE thread_id=${source} AND json_extract(payload,'$.item.name')='review_board'`

      const files = yield* makeMessageFiles(
        database,
        () => Effect.die('Unexpected reveal'),
        directory,
      ).pipe(Effect.provide(worktreeReclaimLayer()), Effect.provideService(ThreadCatalog, catalog))

      const read = (path: string, id = source) => files.getMessageFile(id, path)

      expect(yield* Effect.flip(read(temp))).toMatchObject({ reason: 'NotFound' })
      expect(yield* Effect.flip(read(file))).toMatchObject({ reason: 'NotFound' })

      yield* TestClock.setTime(4_000_000_000_000).pipe(
        Effect.andThen(deliver),
        Effect.provide(TestClock.layer()),
      )

      expect((yield* store.read(source)).at(-1)).toMatchObject({
        _tag: 'BoardReportDelivered',
        text: report,
      })

      const preview = (path: string) =>
        read(path).pipe(
          Effect.match({ onFailure: (error) => error.reason, onSuccess: (file) => file.base64 }),
        )

      expect(yield* Effect.all([preview(temp), preview(file)])).toEqual(['b2s=', 'JVBERg=='])
      expect(yield* Effect.flip(read(temp, target))).toMatchObject({ reason: 'NotFound' })
      expect(yield* Effect.flip(read(shorter))).toMatchObject({ reason: 'NotFound' })
      expect(yield* Effect.flip(read(link))).toMatchObject({ reason: 'NotFound' })

      const later = new Date(4_100_000_000_000)

      yield* fs.utimes(file, later, later)

      expect(yield* Effect.flip(read(file))).toMatchObject({ reason: 'NotFound' })
    }),
  ))
