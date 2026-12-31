import { StandingOrders } from '@harness/contracts/captain'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Option, Schema } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Command, Component } from 'effect/ui'

import { GetStandingOrders } from '../queries/GetStandingOrders.ts'
import { standingOrdersDraftPrefix } from '../workspace/saved-drafts.ts'
import { requireServerSupport, WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'
import { withStorageLock } from './storage-lock.ts'

export const OrdersDraft = Schema.Struct({
  text: Schema.String,
  revision: StandingOrders.fields.revision,
})

export type OrdersDraft = typeof OrdersDraft.Type

const { project } = GetStandingOrders.args.fields

const StoredOrdersDraft = Schema.Struct({ ...OrdersDraft.fields, version: Schema.String })

const openOrdersDrafts = Effect.map(KeyValueStore.KeyValueStore, (store) => {
  const drafts = KeyValueStore.toSchemaStore(
    KeyValueStore.prefix(store, standingOrdersDraftPrefix),
    StoredOrdersDraft,
  )

  const owned = new Map<string, string>()

  const stored = (project: string) =>
    drafts.get(project).pipe(
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    )

  const write = (project: string, draft: OrdersDraft) => {
    const version = crypto.randomUUID()

    return Effect.andThen(
      drafts.set(project, { ...draft, version }),
      Effect.sync(() => {
        owned.set(project, version)
      }),
    )
  }

  return {
    load: (project: string) =>
      Effect.map(stored(project), (found) => {
        if (found === null) {
          return null
        }

        const { version, ...draft } = found

        owned.set(project, version)

        return draft
      }),
    keep: (project: string, draft: OrdersDraft | null): Effect.Effect<void, 'Unsaved'> =>
      Effect.flatMap(stored(project), (found) => {
        if (found !== null && owned.get(project) !== found.version) {
          return draft === null ? Effect.void : Effect.fail('Unsaved' as const)
        }

        return Effect.mapError(
          draft === null ? drafts.remove(project) : write(project, draft),
          () => 'Unsaved' as const,
        )
      }).pipe(withStorageLock(standingOrdersDraftPrefix + project)),
  }
})

export class OrdersDrafts extends Context.Service<
  OrdersDrafts,
  Effect.Success<typeof openOrdersDrafts>
>()('settings/OrdersDrafts') {
  static readonly layer = Layer.effect(OrdersDrafts, openOrdersDrafts)
}

export class LoadOrdersDraft extends Command.Service<LoadOrdersDraft>()(
  'settings/LoadOrdersDraft',
  { args: { project }, success: Schema.NullOr(OrdersDraft) },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      OrdersDrafts,
      (drafts) =>
        ({ project }) =>
          drafts.load(project),
    ),
  )
}

export class KeepOrdersDraft extends Command.Service<KeepOrdersDraft>()(
  'settings/KeepOrdersDraft',
  {
    args: { project, draft: Schema.NullOr(OrdersDraft) },
    error: Schema.Literal('Unsaved'),
    mode: 'queue',
    group: ['project'],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      OrdersDrafts,
      (drafts) =>
        ({ project, draft }) =>
          drafts.keep(project, draft),
    ),
  )
}

export const RefreshStandingOrders = Command.make(
  'settings/RefreshStandingOrders',
  { args: { project } },
  (entry) => Effect.as(GetStandingOrders.invalidate(entry), Component.noop),
)

export class SaveStandingOrders extends Command.Service<SaveStandingOrders>()(
  'settings/SaveStandingOrders',
  {
    args: { project, ...StandingOrders.fields },
    success: StandingOrders,
    error: WorkspaceError,
    invalidates: ({ project }) => [GetStandingOrders.entry({ project })],
    writes: (orders, { project }) => [GetStandingOrders.set({ project }, orders)],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireServerSupport(client.SaveStandingOrders(request)),
    ),
  )
}
