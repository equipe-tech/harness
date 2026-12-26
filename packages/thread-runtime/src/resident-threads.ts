import type { ThreadId } from '@harness/contracts/ids'
import { Context, Effect, Exit, Option } from 'effect'
import type { Scope } from 'effect'
import type { SqlClient } from 'effect/sql'
import { isSqlError } from 'effect/sql/SqlError'

import type { SavedThread } from './saved-thread.ts'
import { ThreadCatalogError } from './thread-catalog-error.ts'

const threadLimit = 256
const characterLimit = 4 * 1024 * 1024

type ResidentThreads = {
  readonly find: <E, R>(
    id: ThreadId,
    load: Effect.Effect<Option.Option<SavedThread>, E, R>,
    writerRead?: boolean,
  ) => Effect.Effect<Option.Option<SavedThread>, E, R>
  readonly change: <A, E, R>(write: Effect.Effect<A, E, R>, id?: ThreadId) => Effect.Effect<A, E, R>
}

const weight = (id: ThreadId, thread: SavedThread) =>
  Object.values(thread).reduce<number>(
    (total, value) => total + (typeof value === 'string' ? value.length : 0),
    id.length,
  )

const lostWriter = (error: unknown) =>
  error instanceof ThreadCatalogError &&
  isSqlError(error.cause) &&
  error.cause.reason._tag === 'ConnectionError'

const uncertain = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.some(
    (reason) => reason._tag === 'Die' || (reason._tag === 'Fail' && lostWriter(reason.error)),
  )

type Clients = { readonly reader: SqlClient.SqlClient; readonly writer: SqlClient.SqlClient }

const inTransaction = (context: Context.Context<never>, clients: Clients | undefined) =>
  clients &&
  (Context.getOrUndefined(context, clients.writer.transactionService) ||
    Context.getOrUndefined(context, clients.reader.transactionService))

export const makeResidentThreads = (
  clients?: Clients,
): Effect.Effect<ResidentThreads, never, Scope.Scope> =>
  Effect.gen(function* () {
    const residents = new Map<ThreadId, SavedThread>()
    let characters = 0
    let changes = 0
    let pending: symbol | undefined
    let changing = 0
    let durableOnly = false

    const forget = (id: ThreadId) => {
      const saved = residents.get(id)

      if (saved) {
        residents.delete(id)

        characters -= weight(id, saved)
      }
    }

    const clear = () => {
      residents.clear()

      characters = 0
    }

    const useDurable = () => {
      durableOnly = true

      clear()
    }

    const retain = (id: ThreadId, saved: SavedThread) => {
      const size = weight(id, saved)

      if (size > characterLimit) {
        return
      }

      forget(id)

      residents.set(id, Object.freeze(saved))

      characters += size

      for (const oldest of residents.keys()) {
        if (residents.size <= threadLimit && characters <= characterLimit) {
          return
        }

        forget(oldest)
      }
    }

    const forgetFamily = (id: ThreadId) => {
      for (const [member, { coordinator }] of residents) {
        if (member === id || coordinator === id) {
          forget(member)
        }
      }
    }

    yield* Effect.addFinalizer(() => Effect.sync(useDurable))

    const settle = (ticket: symbol, id: ThreadId) =>
      Effect.sync(() => {
        forgetFamily(id)

        if (pending === ticket) {
          pending = undefined
        }
      })

    const find: ResidentThreads['find'] = (id, load, writerRead) =>
      Effect.withFiber((fiber) => {
        if (durableOnly || changing || inTransaction(fiber.context, clients)) {
          return load
        }

        const seen = changes
        const ticket = pending

        if (ticket && !writerRead) {
          return load
        }

        const saved = !ticket && residents.get(id)

        if (saved) {
          residents.delete(id)

          residents.set(id, saved)

          return Effect.succeed(Option.some(saved))
        }

        return Effect.tap(load, (found) =>
          Effect.sync(() => {
            if (durableOnly || changing || changes !== seen) {
              return
            }

            if (ticket && ticket === pending) {
              clear()

              pending = undefined
            }

            if (Option.isSome(found)) {
              retain(id, found.value)
            }
          }),
        )
      })

    const change: ResidentThreads['change'] = (write, id) =>
      Effect.acquireUseRelease(
        Effect.withFiber((fiber) => {
          changing++

          if (
            !clients ||
            !id ||
            !Context.getOrUndefined(fiber.context, clients.writer.transactionService)
          ) {
            return Effect.succeed(undefined)
          }

          const ticket = Symbol()

          pending = ticket

          return Effect.succeed(clients.writer.afterCommit(settle(ticket, id)))
        }),
        (onCommit) => (onCommit ? Effect.tap(write, () => onCommit) : write),
        (onCommit, exit) =>
          Effect.sync(() => {
            changing--

            changes++

            if (uncertain(exit)) {
              useDurable()
            } else if (
              id &&
              !onCommit &&
              (Exit.isSuccess(exit) ||
                exit.cause.reasons.some((reason) => reason._tag === 'Interrupt'))
            ) {
              forgetFamily(id)
            }
          }),
      )

    return { find, change }
  })
