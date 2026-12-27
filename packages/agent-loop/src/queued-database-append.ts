import { Clock, Effect, Exit } from 'effect'
import type { Scope } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { deserializeSqlError, lostWorkerError } from './database-protocol.ts'
import type {
  AppendInput,
  AppendResult,
  AppendSettlement,
  AppendWrite,
} from './database-protocol.ts'
import { makeQueuedCheckout } from './queued-database-checkout.ts'

type Writer = {
  readonly append: (
    group: ReadonlyArray<AppendWrite>,
  ) => Effect.Effect<ReadonlyArray<AppendResult>, SqlError>
}

type Member = {
  readonly input: AppendInput
  readonly clock: Clock.Clock
  readonly returnRows: boolean
}

const toWrite = ({ input, clock, returnRows }: Member): AppendWrite => ({
  ...input,
  returnRows,
  recordedAt: clock.currentTimeMillisUnsafe(),
})

export const makeQueuedAppend = (
  lease: Effect.Effect<Writer, SqlError, Scope.Scope>,
  scope: Scope.Scope,
  committed: ((request: AppendInput) => void) | undefined,
) => {
  const dispatch = Effect.fnUntraced(function* (writer: Writer, members: ReadonlyArray<Member>) {
    const writes = members.map(toWrite)
    const replies = new Map<Member, Exit.Exit<AppendSettlement, SqlError>>()
    const results = yield* writer.append(writes)

    for (const [index, member] of members.entries()) {
      const write = member.input
      const result = results[index]

      if (result?._tag === 'Superseded') {
        replies.set(member, Exit.succeed(result))
      } else if (result?._tag === 'Committed' && result.receipts.length === write.events.length) {
        const reply = yield* Effect.exit(
          Effect.sync(() => {
            committed?.(write)

            return result
          }),
        )

        replies.set(member, reply)
      } else {
        const error =
          result?._tag === 'Rejected' ? deserializeSqlError(result.error) : lostWorkerError()

        replies.set(member, Exit.fail(error))
      }
    }

    return replies
  })

  const { submit, barrier } = makeQueuedCheckout(lease, scope, dispatch, { writer: true })

  return {
    append: (input: AppendInput, returnRows = false) =>
      Effect.flatMap(Clock.Clock, (clock) =>
        submit('Append', { input, clock, returnRows }, input.threadId),
      ),
    barrier,
  }
}
