import { Effect, Fiber } from 'effect'
import type { Exit, Scope } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { lostWorkerError } from './database-protocol.ts'

type Group<Member> = {
  readonly waiting: Map<string | Member, Member>
  dispatched: boolean
}

type Replies<Member, A> = ReadonlyMap<Member, Exit.Exit<A, SqlError>>

type Checkout<Member, A> = {
  readonly group: Group<Member>
  readonly fiber: Fiber.Fiber<Replies<Member, A>, SqlError>
}

const maxMembers = 16

export const makeQueuedCheckout = <Worker, Member extends object, A>(
  lease: Effect.Effect<Worker, SqlError, Scope.Scope>,
  scope: Scope.Scope,
  dispatch: (
    worker: Worker,
    members: ReadonlyArray<Member>,
  ) => Effect.Effect<Replies<Member, A>, SqlError>,
  { writer = false }: { readonly writer?: boolean } = {},
) => {
  const acquire = writer ? Effect.interruptible(lease) : lease
  const collecting = new Map<string, Checkout<Member, A>>()

  const close = (queue: string, group: Group<Member>) => {
    if (collecting.get(queue)?.group === group) {
      collecting.delete(queue)
    }
  }

  const send = (queue: string, group: Group<Member>, worker: Worker) =>
    Effect.suspend(() => {
      close(queue, group)

      if (writer && scope.state._tag === 'Closed') {
        return Effect.interrupt
      }

      group.dispatched = true

      return group.waiting.size === 0
        ? Effect.succeed<Replies<Member, A>>(new Map())
        : dispatch(worker, Array.from(group.waiting.values()))
    })

  const checkout = Effect.fnUntraced(function* (
    queue: string,
    key: string | Member,
    member: Member,
  ) {
    const active = collecting.get(queue)

    if (active && active.group.waiting.size < maxMembers && !active.group.waiting.has(key)) {
      active.group.waiting.set(key, member)

      return active
    }

    collecting.delete(queue)

    const group: Group<Member> = { waiting: new Map([[key, member]]), dispatched: false }

    const work = Effect.scoped(
      Effect.flatMap(acquire, (worker) => Effect.uninterruptible(send(queue, group, worker))),
    ).pipe(Effect.ensuring(Effect.sync(() => close(queue, group))))

    const fiber = yield* Effect.forkIn(work, scope, {
      startImmediately: true,
      uninterruptible: writer,
    })

    const current = { group, fiber }

    if (!group.dispatched && !fiber.pollUnsafe()) {
      collecting.set(queue, current)
    }

    return current
  })

  const cancel = (queue: string, { group, fiber }: Checkout<Member, A>, key: string | Member) => {
    if (group.dispatched) {
      return Fiber.await(fiber)
    }

    group.waiting.delete(key)

    if (group.waiting.size === 0) {
      close(queue, group)

      return Fiber.interrupt(fiber)
    }

    return Effect.void
  }

  const submit = (queue: string, member: Member, key: string | Member = member) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const current = yield* checkout(queue, key, member)

        const replies = yield* restore(Fiber.join(current.fiber)).pipe(
          Effect.onInterrupt(() => cancel(queue, current, key)),
        )

        return yield* replies.get(member) ?? Effect.fail(lostWorkerError())
      }),
    )

  return { submit, barrier: Effect.sync(() => collecting.clear()) }
}
