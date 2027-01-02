import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { confirmWorkspaceFrame } from '@harness/contracts/workspace-sync'
import type { WireWorkspace } from '@harness/contracts/workspace-sync'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Stream } from 'effect'

import { imageUpload } from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { run } from './scenario.test-utils.ts'
import { threadAttachments } from './thread-attachments.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { workspaceFrames } from './workspace-stream.ts'
import { makeWorkspaceFeed } from './workspace-watch.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const withDatabase = <A, E, R>(filename: string, effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(makeThreadAuthority, (authority) =>
    effect.pipe(
      Effect.scoped,
      Effect.provide(localWorkspace(filename, authority)),
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadCatalogLayer(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    ),
  )

const subscribe = Effect.gen(function* () {
  const reader = yield* WorkspaceReader
  const feed = yield* makeWorkspaceFeed(reader, makeThreadChanges())

  return (cursor?: string) =>
    Effect.gen(function* () {
      const pull = yield* Stream.toPull(workspaceFrames(feed, reader.journal, cursor))

      return (yield* pull)[0]
    })
})

const seed = Effect.gen(function* () {
  const catalog = yield* ThreadCatalog

  for (const id of ['one', 'two', 'three']) {
    yield* catalog.create({
      startId: ThreadId.make(id),
      cwd: '/project',
      systemPrompt: '',
      model: 'gpt-6.2-sol',
      thinking: 'medium',
      speed: 'standard',
    })
  }

  return yield* (yield* subscribe)()
})

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const file = join(yield* fs.makeTempDirectoryScoped(), 'workspace.sqlite')
  const initial = yield* withDatabase(file, seed)

  return { file, initial }
})

const header = (frame: WireWorkspace) => JSON.stringify(frame.sync?.cursor)

test('journal replay proves lifecycle-only edits and advances on non-run events', () =>
  run(
    Effect.gen(function* () {
      const { file, initial } = yield* fixture
      using external = new Database(file)

      const lifecycle = {
        state: 'Snoozed',
        revision: 'saved',
        at: 11,
        until: 42,
        wakeOnResult: true,
      } as const

      yield* withDatabase(
        file,
        Effect.gen(function* () {
          const watch = yield* subscribe
          const held = yield* confirmWorkspaceFrame(undefined, initial, false)

          external.run("UPDATE threads SET lifecycle = ? WHERE id = 'two'", [
            JSON.stringify(lifecycle),
          ])

          const edit = yield* watch(header(initial))

          expect(edit.sync?._tag).toBe('Delta')
          expect(edit.threads).toMatchObject([{ id: 'two', lifecycle, lifecycleSequence: 0 }])

          const applied = yield* confirmWorkspaceFrame(held, edit, true)

          const altered = {
            ...edit,
            threads: edit.threads.map((row) => ({
              ...row,
              lifecycle: { ...lifecycle, until: 43 },
            })),
          }

          expect(applied?.workspace.threads.find(({ id }) => id === 'two')?.lifecycle).toEqual(
            lifecycle,
          )

          expect(yield* confirmWorkspaceFrame(held, altered, true)).toBeUndefined()

          external.run(`INSERT INTO thread_events (thread_id, sequence, payload) VALUES
            ('two', 8, '{"_tag":"ItemCompleted","runId":"run","responseId":"reply","item":{"_tag":"AssistantText","text":"ok"}}')`)

          const append = yield* watch(header(edit))

          expect(append.sync?._tag).toBe('Delta')
          expect(append.threads).toMatchObject([{ id: 'two', lifecycle, lifecycleSequence: 8 }])
        }),
      )
    }),
  ))

test('journal replay carries a group rename to a chat that is still starting in that group', () =>
  run(
    Effect.gen(function* () {
      const { file } = yield* fixture

      yield* withDatabase(
        file,
        Effect.gen(function* () {
          const catalog = yield* ThreadCatalog
          const coordination = makeCoordination(file)
          const project = '/project'
          const threads = [ThreadId.make('one')]

          const { groups } = yield* coordination.group({
            project,
            action: 'create',
            name: 'API',
            threads,
          })

          const group = groups[0]?.id ?? 'missing'

          const { id } = yield* catalog.starts
            .reserve({
              inputId: InputId.make('start'),
              text: 'Fix login',
              project,
              group,
              checkout: { _tag: 'Current' },
              model: 'gpt-6.2-sol',
              thinking: 'medium',
              speed: 'standard',
            })
            .pipe(Effect.filterOrFail((result) => result._tag === 'Start'))

          const watch = yield* subscribe
          const initial = yield* watch()
          const held = yield* confirmWorkspaceFrame(undefined, initial, false)

          yield* coordination.group({ project, action: 'rename', group, name: 'Server' })

          const renamed = yield* watch(header(initial))
          const recovered = yield* confirmWorkspaceFrame(held, renamed, true)
          const starting = recovered?.workspace.threads.find((thread) => thread.id === id)

          expect(renamed.sync?._tag).toBe('Delta')
          expect(starting).toMatchObject({ starting: true, group: { id: group, name: 'Server' } })
        }),
      )
    }),
  ))

test('cancelling the last watch replays the thread as finished without a thread event', () =>
  run(
    Effect.gen(function* () {
      const { file } = yield* fixture
      using external = new Database(file)

      external.run(`INSERT INTO thread_events (thread_id, sequence, payload) VALUES
        ('two', 1, '{"_tag":"InputAccepted","inputId":"input","runId":"run"}'),
        ('two', 2, '{"_tag":"RunEnded","runId":"run"}')`)

      external.run(`INSERT INTO background_waits (thread_id, id, run_id, name, ready)
        VALUES ('two', 900100, 'run', 'Deploy', 1)`)

      yield* withDatabase(
        file,
        Effect.gen(function* () {
          const watch = yield* subscribe
          const waiting = yield* watch()
          const held = yield* confirmWorkspaceFrame(undefined, waiting, false)
          const before = waiting.threads.find(({ id }) => id === 'two')

          expect(before).toMatchObject({ status: 'Running', waitingFor: ['Deploy'] })

          external.run("DELETE FROM background_waits WHERE thread_id = 'two'")

          const edit = yield* watch(header(waiting))

          expect(edit.sync?._tag).toBe('Delta')

          expect(edit.threads).toMatchObject([
            { id: 'two', status: 'Done', lifecycleSequence: before?.lifecycleSequence },
          ])

          expect(edit.threads[0]).not.toHaveProperty('waitingFor')

          const applied = yield* confirmWorkspaceFrame(held, edit, true)

          expect(applied?.workspace.threads.find(({ id }) => id === 'two')?.status).toBe('Done')
        }),
      )
    }),
  ))

test('a restarted reader confirms an unchanged list and consolidates offline edits beyond a stale shared replay', () =>
  run(
    Effect.gen(function* () {
      const { file, initial } = yield* fixture
      using external = new Database(file)

      yield* withDatabase(
        file,
        Effect.gen(function* () {
          const watch = yield* subscribe
          const same = yield* watch(header(initial))

          expect(same.sync?._tag).toBe('Synchronized')
          expect(same.threads).toEqual([])

          external.exec(
            "UPDATE threads SET title = 'First' WHERE id = 'two'; UPDATE threads SET title = 'Final' WHERE id = 'two'",
          )

          const delta = yield* watch(header(initial))
          const held = yield* confirmWorkspaceFrame(undefined, initial, false)
          const recovered = yield* confirmWorkspaceFrame(held, delta, true)
          const actual = yield* WorkspaceReader.use((reader) => reader.readWorkspace())

          expect(delta.sync?._tag).toBe('Delta')
          expect(delta.threads.map(({ id, title }) => [id, title])).toEqual([['two', 'Final']])
          expect(recovered?.workspace).toEqual(actual)
          expect(recovered?.workspace.threads[0]).toBe(held?.workspace.threads[0])
          expect((yield* watch(header(delta))).sync?._tag).toBe('Synchronized')
        }),
      )
    }),
  ))

test('the first upload keeps the cursor of a disconnected client valid and replays a later edit once', () =>
  run(
    Effect.gen(function* () {
      const { file, initial } = yield* fixture
      const fs = yield* FileSystem.FileSystem
      using external = new Database(file)

      yield* withDatabase(
        file,
        Effect.gen(function* () {
          const watch = yield* subscribe

          yield* threadAttachments(file, fs).uploadAttachment(imageUpload)

          expect(external.query('SELECT name FROM attachment_uploads').values()).toEqual([
            [imageUpload.name],
          ])

          for (const attempt of ['first', 'second']) {
            const same = yield* watch(header(initial))

            expect([attempt, same.sync?._tag, same.threads]).toEqual([attempt, 'Synchronized', []])
          }

          external.run("UPDATE threads SET title = 'Edited' WHERE id = 'two'")

          const edit = yield* watch(header(initial))

          expect(edit.sync?._tag).toBe('Delta')
          expect(edit.threads.map(({ id, title }) => [id, title])).toEqual([['two', 'Edited']])
          expect((yield* watch(header(edit))).sync?._tag).toBe('Synchronized')

          external.exec('CREATE TABLE unknown_change (id INTEGER PRIMARY KEY)')

          expect((yield* watch(header(edit))).sync?._tag).toBe('Snapshot')
        }),
      )
    }),
  ))

test('missing coverage, expired history, malformed and foreign cursors send authoritative snapshots', () =>
  run(
    Effect.gen(function* () {
      const { file, initial } = yield* fixture
      using external = new Database(file)

      yield* withDatabase(
        file,
        Effect.gen(function* () {
          const watch = yield* subscribe
          const from = initial.sync?.cursor

          const foreign = JSON.stringify({
            ...from,
            checkpoint: { sequence: 0, epoch: '0'.repeat(32) },
          })

          for (const cursor of ['{invalid', foreign, 'x'.repeat(513)]) {
            expect((yield* watch(cursor)).sync?._tag).toBe('Snapshot')
          }

          external.exec(
            "UPDATE threads SET title = 'Offline' WHERE id = 'one'; DELETE FROM workspace_changes",
          )

          const gap = yield* watch(header(initial))

          expect(gap.sync?._tag).toBe('Snapshot')
          expect(gap.threads[0]?.title).toBe('Offline')

          external.exec(
            "DROP TRIGGER workspace_change_threads_update; UPDATE threads SET title = 'After' WHERE id = 'one'",
          )

          const reset = yield* watch(header(gap))

          expect(reset.sync?._tag).toBe('Snapshot')
          expect(reset.threads[0]?.title).toBe('After')
        }),
      )
    }),
  ))
