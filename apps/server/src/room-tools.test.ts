import { expect, test } from 'bun:test'

import { SqliteClient } from '@effect/sql-sqlite-bun'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import { makeRoomTools } from './room-tools.ts'

test('tools.room distinguishes a failed database read from an invalid request', () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const agent = makeRoomTools(sql, sql, yield* makeThreadAuthority, () => Effect.void)

    const call = {
      threadId: ThreadId.make('reader'),
      runId: RunId.make('read'),
      toolCallId: ToolCallId.make('lookup'),
    }

    expect(yield* Effect.flip(agent(call, 'room', { action: 'read', limit: 0 }))).toMatchObject({
      _tag: 'ToolFailure',
      message: 'This thread is in no group with a room that it can use now.',
    })

    expect(yield* Effect.flip(agent(call, 'room', { action: 'read' }))).toMatchObject({
      _tag: 'ToolFailure',
      message: 'Could not read the room. Try again.',
    })
  }).pipe(
    Effect.provide(SqliteClient.layer({ filename: ':memory:' })),
    Effect.scoped,
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
