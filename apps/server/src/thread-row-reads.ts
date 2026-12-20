import { ReaderPriority, ThreadReadPolicy } from '@harness/agent-loop/thread-database'
import type { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Equal, Option, RcMap } from 'effect'
import { SqlClient, Statement } from 'effect/sql'

type Member = { readonly id: ThreadId }

const newGroup = () => Equal.byReferenceUnsafe(new Set<Member>())

export const makeThreadRowReads = Effect.fnUntraced(function* <A>(
  sql: SqlClient.SqlClient,
  read: (ids: ReadonlyArray<ThreadId>) => Effect.Effect<(id: ThreadId) => A, WorkspaceError>,
) {
  let collecting = newGroup()

  const batches = yield* RcMap.make({
    lookup: (group: Set<Member>) =>
      Effect.gen(function* () {
        yield* Effect.yieldNow

        if (group === collecting) {
          collecting = newGroup()
        }

        const ids = Array.from(group, ({ id }) => id)
        const rows = read(ids)

        return yield* ids.length === 1 ? rows : rows.pipe(Effect.orElseSucceed(() => undefined))
      }),
  })

  const single = (id: ThreadId) => Effect.map(read([id]), (select) => select(id))

  const join = Effect.fnUntraced(function* (id: ThreadId) {
    const member = { id }

    const group = yield* Effect.acquireRelease(
      Effect.sync(() => collecting.add(member)),
      (group) => Effect.sync(() => group.delete(member)),
    )

    return yield* RcMap.get(batches, group)
  })

  return Effect.fnUntraced(function* (id: ThreadId) {
    if (
      (yield* ThreadReadPolicy)() !== 'Wait' ||
      (yield* ReaderPriority) !== 'Thread' ||
      (yield* SqlClient.SafeIntegers) ||
      (yield* Statement.CurrentTransformer) ||
      Option.isSome(yield* Effect.serviceOption(sql.transactionService))
    ) {
      return yield* single(id)
    }

    const select = yield* Effect.scoped(join(id))

    return select ? select(id) : yield* single(id)
  })
})
