import type { ThreadId } from '@harness/contracts/ids'
import { Clock, Effect, Exit, Fiber } from 'effect'
import type { Scope } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { deserializeSqlError, lostWorkerError } from './database-protocol.ts'
import type { AppendInput, AppendReceipt, AppendResult, AppendWrite } from './database-protocol.ts'

type Writer = {
  readonly append: (
    group: ReadonlyArray<AppendWrite>,
  ) => Effect.Effect<ReadonlyArray<AppendResult>, SqlError>
}

type Replies = Map<ThreadId, Exit.Exit<ReadonlyArray<AppendReceipt>, SqlError>>

type Member = { readonly input: AppendInput; readonly clock: Clock.Clock }

type Group = {
  readonly waiting: Map<ThreadId, Member>
  dispatched: boolean
}

type Checkout = { readonly group: Group; readonly fiber: Fiber.Fiber<Replies, SqlError> }

const maxMembers = 16

const toWrite = ({ input, clock }: Member): AppendWrite => ({
  threadId: input.threadId,
  events: input.events,
  recordedAt: clock.currentTimeMillisUnsafe(),
})

export const makeQueuedAppend = (
  lease: Effect.Effect<Writer, SqlError, Scope.Scope>,
  scope: Scope.Scope,
  committed: ((request: AppendInput) => void) | undefined,
) => {
  let collecting: Checkout | undefined

  const close = (group: Group) => {
    if (collecting?.group === group) {
      collecting = undefined
    }
  }

  const dispatch = Effect.fnUntraced(function* (group: Group, writer: Writer) {
    close(group)

    group.dispatched = true

    const writes = Array.from(group.waiting.values(), toWrite)
    const replies: Replies = new Map()

    if (writes.length === 0) {
      return replies
    }

    const results = yield* writer.append(writes)

    if (results.length !== writes.length) {
      return yield* Effect.fail(lostWorkerError())
    }

    for (const [index, write] of writes.entries()) {
      const result = results[index]

      if (result?._tag === 'Committed' && result.receipts.length === write.events.length) {
        const reply = yield* Effect.exit(
          Effect.sync(() => {
            committed?.(write)

            return result.receipts
          }),
        )

        replies.set(write.threadId, reply)
      } else {
        const error =
          result?._tag === 'Rejected' ? deserializeSqlError(result.error) : lostWorkerError()

        replies.set(write.threadId, Exit.fail(error))
      }
    }

    return replies
  })

  const checkout = Effect.fnUntraced(function* (member: Member) {
    const id = member.input.threadId
    const waiting = collecting?.group.waiting

    if (collecting && waiting && waiting.size < maxMembers && !waiting.has(id)) {
      waiting.set(id, member)

      return collecting
    }

    collecting = undefined

    const group: Group = { waiting: new Map([[id, member]]), dispatched: false }

    const work = Effect.scoped(
      Effect.flatMap(lease, (writer) => Effect.uninterruptible(dispatch(group, writer))),
    ).pipe(Effect.ensuring(Effect.sync(() => close(group))))

    const fiber = yield* Effect.forkIn(work, scope, { startImmediately: true })
    const current = { group, fiber }

    if (!group.dispatched && !fiber.pollUnsafe()) {
      collecting = current
    }

    return current
  })

  const cancel = ({ group, fiber }: Checkout, id: ThreadId) => {
    if (group.dispatched) {
      return Fiber.await(fiber)
    }

    group.waiting.delete(id)

    if (group.waiting.size === 0) {
      close(group)

      return Fiber.interrupt(fiber)
    }

    return Effect.void
  }

  const append = (input: AppendInput) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const current = yield* checkout({ input, clock: yield* Clock.Clock })

        const replies = yield* restore(Fiber.join(current.fiber)).pipe(
          Effect.onInterrupt(() => cancel(current, input.threadId)),
        )

        return yield* replies.get(input.threadId) ?? Effect.fail(lostWorkerError())
      }),
    )

  return {
    append,
    barrier: Effect.sync(() => {
      collecting = undefined
    }),
  }
}
