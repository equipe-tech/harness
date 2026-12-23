import { Clock, Effect, Exit } from 'effect'
import type { Scope } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { deserializeSqlError, lostWorkerError } from './database-protocol.ts'
import type { AppendInput, AppendReceipt, AppendResult, AppendWrite } from './database-protocol.ts'
import { makeQueuedCheckout } from './queued-database-checkout.ts'

type Writer = {
  readonly append: (
    group: ReadonlyArray<AppendWrite>,
  ) => Effect.Effect<ReadonlyArray<AppendResult>, SqlError>
}

type Member = { readonly input: AppendInput; readonly clock: Clock.Clock }

const toWrite = ({ input, clock }: Member): AppendWrite => ({
  ...input,
  recordedAt: clock.currentTimeMillisUnsafe(),
})

export const makeQueuedAppend = (
  lease: Effect.Effect<Writer, SqlError, Scope.Scope>,
  scope: Scope.Scope,
  committed: ((request: AppendInput) => void) | undefined,
) => {
  const dispatch = Effect.fnUntraced(function* (writer: Writer, members: ReadonlyArray<Member>) {
    const writes = members.map(toWrite)
    const replies = new Map<Member, Exit.Exit<ReadonlyArray<AppendReceipt>, SqlError>>()
    const results = yield* writer.append(writes)

    if (results.length !== writes.length) {
      return yield* Effect.fail(lostWorkerError())
    }

    for (const [index, member] of members.entries()) {
      const write = member.input
      const result = results[index]

      if (result?._tag === 'Superseded') {
        replies.set(member, Exit.succeed([]))
      } else if (result?._tag === 'Committed' && result.receipts.length === write.events.length) {
        const reply = yield* Effect.exit(
          Effect.sync(() => {
            committed?.(write)

            return result.receipts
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

  const { submit, barrier } = makeQueuedCheckout(lease, scope, dispatch)

  return {
    append: (input: AppendInput) =>
      Effect.flatMap(Clock.Clock, (clock) => submit('Append', { input, clock }, input.threadId)),
    barrier,
  }
}
