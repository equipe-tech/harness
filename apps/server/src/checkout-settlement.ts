import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadAuthority, ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option, RcMap } from 'effect'
import type { Semaphore } from 'effect'

import type { CheckoutAccess } from './checkout-access.ts'
import type { PlacedThread } from './checkout-registration.ts'
import type { RemoteCommands } from './remote-commands.ts'
import type { ThreadChanges } from './thread-changes.ts'
import type { WorktreeCommands } from './worktree-commands.ts'
import { inMainCheckout } from './worktree-following.ts'
import type { WorktreeFollowing } from './worktree-following.ts'

type Settlement = {
  readonly catalog: ThreadCatalog['Service']
  readonly authority: ThreadAuthority
  readonly turns: RcMap.RcMap<ThreadId, Semaphore.Semaphore>
  readonly following: WorktreeFollowing | undefined
  readonly commands: WorktreeCommands
  readonly checkout: CheckoutAccess
  readonly changes: ThreadChanges
  readonly remoteCommands: RemoteCommands
}

export const makeCheckoutSettlement = ({
  catalog,
  authority,
  turns,
  following,
  commands,
  checkout,
  changes,
  remoteCommands,
}: Settlement) => {
  const coordinatorOf = Effect.fnUntraced(function* (id: ThreadId) {
    const found = Option.getOrUndefined(yield* catalog.find(id))
    const owner = found?.coordinator ?? id
    const thread = owner === id ? found : Option.getOrUndefined(yield* catalog.find(owner))

    return thread?.archivedAt === null ? { ...thread, id: owner } : undefined
  })

  const whileIdle = <A, E>(ids: ReadonlyArray<ThreadId>, work: Effect.Effect<A, E>) =>
    ids.reduceRight<Effect.Effect<Option.Option<A>, E>>(
      (inner, id) =>
        RcMap.get(turns, id).pipe(
          Effect.flatMap((turn) =>
            turn.withPermitsIfAvailable(1)(authority.withOwnership(id, () => inner)),
          ),
          Effect.map(Option.flatten),
          Effect.catchTag('ThreadLockError', () => Effect.succeedNone),
          Effect.scoped,
        ),
      Effect.asSome(work),
    )

  const needsMove = (service: WorktreeFollowing, thread: PlacedThread) =>
    inMainCheckout(thread)
      ? Effect.succeed(commands.succeeded(thread.id).length > 0)
      : service.isLost(thread)

  const follow = Effect.fnUntraced(function* (service: WorktreeFollowing, thread: PlacedThread) {
    const succeeded = [...commands.succeeded(thread.id)]
    const followed = yield* service.follow(thread, succeeded, checkout.use)

    if (followed._tag === 'Unmatched') {
      commands.retire(thread.id, succeeded)
    }

    return followed._tag === 'Moved' ? followed.path : undefined
  })

  const move = Effect.fnUntraced(function* (
    service: WorktreeFollowing,
    id: ThreadId,
    members: ReadonlyArray<ThreadId>,
  ) {
    const thread = yield* coordinatorOf(id)

    if (!thread) {
      return
    }

    const cwd = inMainCheckout(thread)
      ? yield* follow(service, thread)
      : yield* service.leave(thread)

    if (cwd === undefined) {
      return
    }

    commands.forget(id)

    for (const member of members) {
      changes.publish(member, 'Interactive')
    }

    remoteCommands.ended({ thread: id, cwd, reach: 'Checkout' })
  }, Effect.uninterruptible)

  return (id: ThreadId) =>
    Effect.gen(function* () {
      const thread = following && (yield* coordinatorOf(id))

      if (!following || !thread || !(yield* needsMove(following, thread))) {
        return
      }

      const members = yield* catalog.archives.withWorkers(thread.id)

      yield* following.exclusive(whileIdle(members, move(following, thread.id, members)))
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning('Could not match a thread to the worktree of its agent.', { id }, cause),
      ),
    )
}
