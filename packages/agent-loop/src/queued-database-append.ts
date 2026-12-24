import { Clock, Effect, Exit } from 'effect'
import type { Scope } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { deserializeSqlError, lostWorkerError } from './database-protocol.ts'
import type { AppendInput, AppendResult, AppendWrite } from './database-protocol.ts'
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

export type AppendCommitted = (
  input: AppendInput,
  result: Extract<AppendResult, { _tag: 'Committed' }>,
) => void

const matchesWrite = (write: AppendInput, result: Extract<AppendResult, { _tag: 'Committed' }>) => {
  if (write.ifActive !== undefined && result.receipts.length === 0) {
    return true
  }

  const expected = result.staged?.moved ? write.staged?.conditionalFrom : undefined

  return result.receipts.length === (expected ?? write.events.length)
}

export const makeQueuedAppend = (
  lease: Effect.Effect<Writer, SqlError, Scope.Scope>,
  scope: Scope.Scope,
  committed: AppendCommitted | undefined,
) => {
  const dispatch = Effect.fnUntraced(function* (writer: Writer, members: ReadonlyArray<Member>) {
    const writes = members.map(toWrite)

    const replies = new Map<
      Member,
      Exit.Exit<Extract<AppendResult, { _tag: 'Committed' }>, SqlError>
    >()

    const results = yield* writer.append(writes)

    if (results.length !== writes.length) {
      return yield* Effect.fail(lostWorkerError())
    }

    for (const [index, member] of members.entries()) {
      const write = member.input
      const result = results[index]

      if (result?._tag === 'Committed' && matchesWrite(write, result)) {
        const reply = yield* Effect.exit(
          Effect.sync(() => {
            if (result.receipts.length > 0) {
              const input =
                result.receipts.length === write.events.length
                  ? write
                  : { ...write, events: write.events.slice(0, result.receipts.length) }

              committed?.(input, result)
            }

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

  const { submit, barrier } = makeQueuedCheckout(lease, scope, dispatch)

  const commit = (input: AppendInput) =>
    Effect.flatMap(Clock.Clock, (clock) => submit('Append', { input, clock }, input.threadId))

  const append = (input: AppendInput) =>
    Effect.flatMap(commit(input), (reply) =>
      reply.staged ? Effect.fail(lostWorkerError()) : Effect.succeed(reply.receipts),
    )

  return { commit, append: Object.assign(append, { committed }), barrier }
}
