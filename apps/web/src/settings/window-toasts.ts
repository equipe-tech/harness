import { Context, Effect, Layer, Option, Schema, Stream, SubscriptionRef } from 'effect'
import { Toaster } from 'effect/ui/kit'
import type { ToastData, ToastRequest } from 'effect/ui/kit'

type Toasts = ReadonlyMap<string, ToastData>

export const WindowToasts = Context.Reference<Toaster['Service'] | undefined>(
  'settings/WindowToasts',
  { defaultValue: () => undefined },
)

const prefix = 'environment:'
const Address = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]))
const readAddress = Schema.decodeUnknownOption(Address)

export const windowAlertKey = (environment: string, key: string) =>
  prefix + JSON.stringify([environment, key])

export const isWindowAlert = (key: string) => key.startsWith(prefix)

export const windowAlert = (address: string) =>
  isWindowAlert(address)
    ? Option.map(readAddress(address.slice(prefix.length)), ([environment, key]) => ({
        environment,
        key,
      }))
    : Option.none()

const changedToasts = (previous: Toasts, next: Toasts): ReadonlyArray<ToastRequest> => [
  ...Array.from(previous.keys())
    .filter((id) => !next.has(id))
    .map((id) => ({ _tag: 'RequestedClose' as const, id })),
  ...Array.from(next.values()).flatMap((toast): ReadonlyArray<ToastRequest> => {
    const shown = previous.get(toast.id)

    if (shown === undefined) {
      return [{ _tag: 'RequestedAdd', toast }]
    }

    return shown === toast ? [] : [{ ...toast, _tag: 'RequestedUpdate' }]
  }),
]

const noToasts: Toasts = new Map()

export const windowToasts = Effect.map(SubscriptionRef.make(noToasts), (open) => {
  const requests = SubscriptionRef.changes(open).pipe(
    Stream.mapAccum(
      () => noToasts,
      (previous, next) => [next, changedToasts(previous, next)] as const,
    ),
  )

  const change = (edit: (toasts: Map<string, ToastData>) => void) =>
    SubscriptionRef.update(open, (current): Toasts => {
      const next = new Map(current)

      edit(next)

      return next
    })

  return (environment: string) => {
    const address = (key: string) => windowAlertKey(environment, key)

    return Toaster.of({
      requests,
      add: (toast) =>
        change((toasts) => {
          const id = address(toast.id)

          toasts.set(id, { ...toast, id })
        }),
      update: (changes) =>
        change((toasts) => {
          const id = address(changes.id)
          const shown = toasts.get(id)

          if (shown) {
            toasts.set(id, { ...shown, ...changes, id })
          }
        }),
      close: (key) =>
        change((toasts) => {
          toasts.delete(address(key))
        }),
    })
  }
})

export const alertToaster = Effect.gen(function* () {
  return (yield* WindowToasts) ?? (yield* Toaster)
})

export const toasterLayer = Layer.effect(
  Toaster,
  Effect.gen(function* () {
    const own = yield* Toaster
    const shared = yield* WindowToasts

    return shared
      ? Toaster.of({ ...own, requests: Stream.merge(own.requests, shared.requests) })
      : own
  }),
).pipe(Layer.provide(Toaster.layer))
