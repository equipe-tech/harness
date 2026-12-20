import { BunServices } from '@effect/platform-bun'
import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { Context, Duration, Effect, Layer } from 'effect'

const onDemand = <I, S>(key: Context.Key<I, S>, layer: Layer.Layer<I>) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    const context = yield* Effect.context<never>()

    const ready = yield* Layer.buildWithScope(layer, scope).pipe(
      Effect.updateContext<never, never>(() => context),
      Effect.map(Context.get(key)),
      Effect.cachedWithTTL((exit) => (exit._tag === 'Success' ? Duration.infinity : 0)),
    )

    return <A, E>(use: (service: S) => Effect.Effect<A, E>) => Effect.flatMap(ready, use)
  })

export const runStorage = (filename: string) => {
  const openAttachments = onDemand(
    AttachmentStore,
    AttachmentStore.sqlite(filename).pipe(Layer.provide(BunServices.layer)),
  )

  const openQuota = onDemand(
    QuotaLedger,
    QuotaLedger.sqlite(filename).pipe(
      Layer.catch(() =>
        QuotaLedger.discard.pipe(Layer.tap(() => Effect.logWarning('Quota ledger unavailable.'))),
      ),
    ),
  )

  return Layer.effectContext(
    Effect.gen(function* () {
      const attachments = yield* openAttachments
      const quota = yield* openQuota

      return Context.make(AttachmentStore, {
        upload: (input) => attachments((store) => store.upload(input)),
        saveCellImage: (input) => attachments((store) => store.saveCellImage(input)),
        find: (id) => attachments((store) => store.find(id)),
        read: (image) => attachments((store) => store.read(image)),
      }).pipe(
        Context.add(QuotaLedger, {
          observe: (observation) => quota((ledger) => ledger.observe(observation)),
          limited: (provider, model) => quota((ledger) => ledger.limited(provider, model)),
        }),
      )
    }),
  )
}
