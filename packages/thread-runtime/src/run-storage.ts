import { BunServices } from '@effect/platform-bun'
import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import type { AttachmentError } from '@harness/agent-loop/attachment-store'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { ReaderPriority, ThreadReadPolicy } from '@harness/agent-loop/thread-database'
import { Context, Duration, Effect, Layer, RcRef, Scope, Tracer } from 'effect'
import type { FileSystem } from 'effect'

const sharedStorage = Effect.fnUntraced(function* <I, S, E>(
  key: Context.Key<I, S>,
  layer: Layer.Layer<I, E, FileSystem.FileSystem>,
) {
  const environment = Context.omit(Tracer.ParentSpan)(
    yield* Effect.context<FileSystem.FileSystem>(),
  )

  return yield* RcRef.make({
    acquire: Layer.build(layer).pipe(
      Effect.updateContext((caller: Context.Context<Scope.Scope>) =>
        environment.pipe(
          Context.add(Scope.Scope, Context.get(caller, Scope.Scope)),
          Context.add(ReaderPriority, Context.get(caller, ReaderPriority)),
          Context.add(ThreadReadPolicy, Context.get(caller, ThreadReadPolicy)),
        ),
      ),
      Effect.map(Context.get(key)),
    ),
    idleTimeToLive: Duration.infinity,
  })
})

export const onDemand = <I, S, E>(
  key: Context.Key<I, S>,
  layer: Layer.Layer<I, E, FileSystem.FileSystem>,
) => Effect.map(sharedStorage(key, layer), (storage) => Effect.scoped(RcRef.get(storage)))

export const attachmentStorage = (filename: string) =>
  Layer.effect(
    AttachmentStore,
    Effect.gen(function* () {
      const attachments = yield* sharedStorage(
        AttachmentStore,
        AttachmentStore.sqlite(filename).pipe(Layer.provide(BunServices.layer)),
      )

      const retired = new WeakSet<AttachmentStore['Service']>()

      const retire = (store: AttachmentStore['Service']) =>
        Effect.suspend(() => {
          if (retired.has(store)) {
            return Effect.void
          }

          retired.add(store)

          return RcRef.invalidate(attachments)
        }).pipe(Effect.uninterruptible)

      const withStore = <A>(
        operation: (store: AttachmentStore['Service']) => Effect.Effect<A, AttachmentError>,
      ) =>
        RcRef.get(attachments).pipe(
          Effect.flatMap((store) =>
            operation(store).pipe(
              Effect.tapError(({ reason }) =>
                reason === 'AttachmentStoreUnavailable' ? retire(store) : Effect.void,
              ),
            ),
          ),
          Effect.scoped,
        )

      return AttachmentStore.of({
        upload: (input) => withStore((store) => store.upload(input)),
        saveCellImage: (input) => withStore((store) => store.saveCellImage(input)),
        find: (id) => withStore((store) => store.find(id)),
        read: (image) => withStore((store) => store.read(image)),
      })
    }),
  )

export const quotaStorage = (filename: string) =>
  Layer.effect(
    QuotaLedger,
    Effect.map(onDemand(QuotaLedger, QuotaLedger.sqlite(filename)), (ready) => {
      const quota = ready.pipe(
        Effect.catch(() =>
          QuotaLedger.pipe(
            Effect.provide(QuotaLedger.discard),
            Effect.tap(() => Effect.logWarning('Quota ledger unavailable.')),
          ),
        ),
      )

      return QuotaLedger.of({
        observe: (observation) => Effect.flatMap(quota, (ledger) => ledger.observe(observation)),
        limited: (provider, model) =>
          Effect.flatMap(quota, (ledger) => ledger.limited(provider, model)),
      })
    }),
  )
