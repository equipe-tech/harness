import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import type { WorkspaceSnapshotData } from './thread-database.ts'
import { readOpenTaskRuns, ThreadStore } from './thread-store.ts'

const firstRow = (snapshot: WorkspaceSnapshotData | null) => {
  const row = snapshot?.rows[0]

  if (row === undefined) {
    throw new Error('Missing thread row')
  }

  return row
}

test('workspace state projection tracks backfill, live appends, external writes, and deletes', async () => {
  const observed = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-ws-state-' })
    const filename = join(directory, 'threads.sqlite')

    {
      using seed = new Database(filename)

      seed.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE threads (
          id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, read_sequence INTEGER NOT NULL DEFAULT 0
        ) WITHOUT ROWID;
        CREATE TABLE thread_events (
          thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY (thread_id, sequence)
        ) WITHOUT ROWID;
      `)

      seed.run("INSERT INTO threads VALUES ('t1', '/proj', 'gpt-6.2-sol', 'medium', 0)")

      seed.run("INSERT INTO threads VALUES ('t2', '/proj', 'gpt-6.2-sol', 'medium', 0)")

      seed.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        't2',
        1,
        JSON.stringify({ _tag: 'InputAccepted', runId: 'run-bad' }),
        100,
      ])

      seed.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        't2',
        2,
        JSON.stringify({ _tag: 'RunEnded', runId: 'run-bad' }),
        110,
      ])

      seed.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        't1',
        1,
        JSON.stringify({
          _tag: 'InputQueued',
          inputId: 'in-1',
          text: 'Initial prompt',
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
        }),
        100,
      ])

      seed.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        't1',
        2,
        JSON.stringify({ _tag: 'InputAccepted', inputId: 'in-1', runId: 'run-1' }),
        110,
      ])

      seed.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        't1',
        3,
        JSON.stringify({ _tag: 'RunEnded', runId: 'run-1' }),
        120,
      ])
    }

    return yield* Effect.gen(function* () {
      const store = yield* ThreadStore
      const database = yield* serverDatabase(filename)

      if (database === undefined) {
        return yield* Effect.die('Missing server database')
      }

      const initial = yield* database.workspaceSnapshot()
      const cached = yield* database.workspaceSnapshot()

      yield* store.appendBatch(ThreadId.make('t1'), [
        { _tag: 'InputAccepted', inputId: InputId.make('in-2'), runId: RunId.make('run-2') },
      ])

      const whileActive = firstRow(yield* database.workspaceSnapshot())

      yield* store.append(ThreadId.make('t1'), { _tag: 'RunEnded', runId: RunId.make('run-2') })

      const afterEnd = firstRow(yield* database.workspaceSnapshot())

      yield* store.appendBatch(ThreadId.make('t1'), [
        { _tag: 'InputAccepted', inputId: InputId.make('in-3'), runId: RunId.make('run-3') },
        {
          _tag: 'RunEnded',
          runId: RunId.make('run-3'),
          failure: { reason: 'ProviderFailed', message: 'boom' },
        },
      ])

      const afterFailedEnd = firstRow(yield* database.workspaceSnapshot())

      yield* store.appendBatch(ThreadId.make('t1'), [
        { _tag: 'InputAccepted', inputId: InputId.make('in-4'), runId: RunId.make('run-4') },
        { _tag: 'RunEnded', runId: RunId.make('run-4') },
      ])

      const afterRecoveredEnd = firstRow(yield* database.workspaceSnapshot())

      using external = new Database(filename)

      external.run("UPDATE threads SET read_sequence = 9 WHERE id = 't1'")

      const afterExternal = firstRow(yield* database.workspaceSnapshot())

      external.run("DELETE FROM thread_events WHERE thread_id = 't1' AND sequence = 9")

      const afterDelete = firstRow(yield* database.workspaceSnapshot())
      const openTasks = yield* readOpenTaskRuns(filename)

      return {
        sameReference: initial === cached,
        initial: firstRow(initial),
        missingFieldKind: initial?.rows.find((row) => row.id === 't2')?.settledKind,
        whileActive: whileActive.settledKind,
        afterEnd: {
          settledKind: afterEnd.settledKind,
          completedSequence: afterEnd.completedSequence,
          title: afterEnd.title,
        },
        afterFailedEndKind: afterFailedEnd.settledKind,
        afterRecoveredEnd: {
          settledKind: afterRecoveredEnd.settledKind,
          completedSequence: afterRecoveredEnd.completedSequence,
          runStartedAt: afterRecoveredEnd.runStartedAt,
        },
        afterExternalReadSeq: afterExternal.readSequence,
        afterDeleteKind: afterDelete.settledKind,
        openTasks,
      }
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(observed.sameReference).toBe(true)

  expect(observed.missingFieldKind).toBe('Active')

  expect(observed.initial).toMatchObject({
    id: 't1',
    title: 'Initial prompt',
    lastActivityAt: 120,
    settledKind: 'Done',
    completedSequence: 3,
    runStartedAt: 110,
  })

  expect(observed.whileActive).toBe('Active')

  expect(observed.afterEnd).toEqual({
    settledKind: 'Done',
    completedSequence: 5,
    title: 'Initial prompt',
  })

  expect(observed.afterFailedEndKind).toBe('Active')

  expect(observed.afterRecoveredEnd).toEqual({
    settledKind: 'Done',
    completedSequence: 9,
    runStartedAt: expect.any(Number),
  })

  expect(observed.afterExternalReadSeq).toBe(9)

  expect(observed.afterDeleteKind).toBe('Active')

  expect(observed.openTasks).toEqual([])
})
