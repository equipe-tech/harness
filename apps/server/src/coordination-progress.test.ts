import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import {
  makeThreadAuthority,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import { seedRoom } from '../../../packages/thread-runtime/src/room-logs.fixture.ts'
import { memberStatuses } from './coordination-progress.ts'
import { appendEvents, run, startedInput, threadProject } from './scenario.test-utils.ts'

test('room members include the running caller and distinguish read results from lifecycle', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id: outside } = yield* threadProject
      const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)
      const settings = { cwd, model: 'stub', thinking: 'low', speed: 'standard', systemPrompt: '' }
      const a = yield* catalog.create({ ...settings, startId: ThreadId.make('a') })
      const b = yield* catalog.create({ ...settings, startId: ThreadId.make('b') })
      const runId = RunId.make('run')

      yield* appendEvents(database, b, [
        ...startedInput(InputId.make('input'), runId),
        { _tag: 'RunEnded', runId },
      ])

      using db = new Database(database)

      seedRoom(db, cwd, [a, b], 0)

      db.run(`UPDATE threads SET title = 'API', lifecycle = '{"state":"Completed","revision":"v1","at":1}'
        WHERE id = 'b'`)

      const sql = Context.get(
        yield* Layer.build(threadDatabaseReader(database)),
        SqlClient.SqlClient,
      )

      const read = memberStatuses(sql, yield* makeThreadAuthority, a)([a, b, outside])

      const caller = { thread: a, status: 'Running', you: true } satisfies Effect.Success<
        typeof read
      >[number]

      expect(yield* read).toEqual([
        caller,
        { thread: b, title: 'API', status: 'Done', lifecycle: 'Completed' },
      ])

      yield* catalog.markRead(b, 3)

      expect(yield* read).toEqual([
        caller,
        { thread: b, title: 'API', status: 'Idle', lifecycle: 'Completed' },
      ])

      yield* catalog.archives.archive(b, 1)

      expect(yield* read).toEqual([caller])
    }),
  ))
