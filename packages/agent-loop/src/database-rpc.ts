import { ThreadId } from '@harness/contracts/ids'
import { ThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { SqlError } from 'effect/sql/SqlError'

import { TaskProgress } from './open-task-runs.ts'

export const DatabaseLocation = Schema.Struct({
  filename: Schema.NonEmptyString,
  readonly: Schema.Boolean,
})

const statement = {
  text: Schema.String,
  params: Schema.Array(Schema.Unknown),
  safeIntegers: Schema.Boolean,
}

export const DatabaseRpc = RpcGroup.make(
  Rpc.make('Query', {
    payload: statement,
    success: Schema.Array(Schema.ObjectKeyword),
    error: SqlError,
  }),
  Rpc.make('Values', {
    payload: statement,
    success: Schema.Array(Schema.Array(Schema.Unknown)),
    error: SqlError,
  }),
  Rpc.make('TaskProgress', {
    payload: { threads: Schema.NullOr(Schema.Array(ThreadId)) },
    success: Schema.NullOr(Schema.Array(TaskProgress)),
    error: SqlError,
  }),
  Rpc.make('Append', {
    payload: { threadId: ThreadId, events: Schema.Array(ThreadEventData) },
    success: Schema.Array(Schema.Struct({ sequence: ThreadSequence, recordedAt: Schema.Natural })),
    error: SqlError,
  }),
)
