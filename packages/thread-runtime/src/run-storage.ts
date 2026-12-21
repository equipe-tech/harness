import { BunServices } from '@effect/platform-bun'
import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { Context, Duration, Effect, Layer } from 'effect'

const onDemand = <I, S, E>(key: Context.Key<I, S>, layer: Layer.Layer<I, E>) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    const context = yield* Effect.context<never>()

    return yield* Layer.buildWithScope(layer, scope).pipe(
      Effect.updateContext<never, never>(() => context),
      Effect.map(Context.get(key)),
      Effect.cachedWithTTL((exit) => (exit._tag === 'Success' ? Duration.infinity : 0)),
    )
  })

export const runStorage = (filename: string) => {
  const openAttachments = onDemand(
    AttachmentStore,
    AttachmentStore.sqlite(filename).pipe(Layer.provide(BunServices.layer)),
  )

  const openQuota = onDemand(QuotaLedger, QuotaLedger.sqlite(filename))

  return Layer.effectContext(
    Effect.gen(function* () {
      const attachments = yield* openAttachments
      const ready = yield* openQuota

      const quota = ready.pipe(
        Effect.catch(() =>
          QuotaLedger.pipe(
            Effect.provide(QuotaLedger.discard),
            Effect.tap(() => Effect.logWarning('Quota ledger unavailable.')),
          ),
        ),
      )

      return Context.make(AttachmentStore, {
        upload: (input) => Effect.flatMap(attachments, (store) => store.upload(input)),
        saveCellImage: (input) =>
          Effect.flatMap(attachments, (store) => store.saveCellImage(input)),
        find: (id) => Effect.flatMap(attachments, (store) => store.find(id)),
        read: (image) => Effect.flatMap(attachments, (store) => store.read(image)),
      }).pipe(
        Context.add(QuotaLedger, {
          observe: (observation) => Effect.flatMap(quota, (ledger) => ledger.observe(observation)),
          limited: (provider, model) =>
            Effect.flatMap(quota, (ledger) => ledger.limited(provider, model)),
        }),
      )
    }),
  )
}
