import { submittedInput } from '@harness/agent-loop/thread-projections'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Exit, Option, Semaphore } from 'effect'

import type { PublishFetch } from './checkout-fetch.ts'
import { admissionDenied, authorizePeer, peerAdmission } from './peer-admission.ts'
import { isRemoteWorktree } from './peer-repository.ts'
import type { Delivery, DeliveryServices } from './request-delivery.ts'
import type { Policy } from './request-intent.ts'

const concurrentFetches = 8

export const requestPlacement = (
  store: ThreadStore['Service'],
  policy: Policy,
  services: DeliveryServices,
) => {
  const { changes, place, fetchBase } = services

  const fetches = Semaphore.makeUnsafe(concurrentFetches)

  const authorizeStart = (delivery: Delivery, create: CreateThread) => {
    const {
      source,
      intent: { request, target, invitation },
    } = delivery

    if (request !== create.inputId) {
      return Effect.fail(admissionDenied())
    }

    return invitation
      ? authorizePeer(services.invitationReader, delivery)
      : policy.checkStartAudience(source, target, create)
  }

  const prefetch = Effect.fnUntraced(function* (delivery: Delivery) {
    const {
      base,
      ended,
      gate,
      intent: { target, create },
    } = delivery

    if (
      !create ||
      !isRemoteWorktree(create.checkout) ||
      delivery.placed ||
      delivery.closed ||
      (base && Exit.isSuccess(base))
    ) {
      return
    }

    const authorize = authorizeStart(delivery, create)

    const publish: PublishFetch = (update) =>
      gate.withPermit(
        Effect.gen(function* () {
          if (delivery.closed || (yield* authorize) === true) {
            return yield* admissionDenied()
          }

          return yield* update
        }),
      )

    const fetch = authorize.pipe(
      Effect.flatMap((grant) =>
        grant === true
          ? Effect.succeed(Option.none<string>())
          : fetchBase(target, create, publish, grant ? grant.repository : undefined),
      ),
      Effect.exit,
      Effect.flatMap((fetched) =>
        Effect.sync(() => {
          delivery.base = fetched
        }),
      ),
    )

    yield* Effect.raceFirst(fetches.withPermit(fetch), Deferred.await(ended))
  })

  const placeStart = Effect.fnUntraced(function* (delivery: Delivery, create: CreateThread) {
    const {
      source,
      base,
      intent: { target, title, invitation },
    } = delivery

    const grant = yield* authorizeStart(delivery, create)

    const ready =
      typeof grant === 'object'
        ? Effect.asVoid(base ?? Effect.fail(admissionDenied()))
        : Effect.void

    const admission = invitation ? peerAdmission(delivery) : undefined

    yield* ready.pipe(
      Effect.andThen(() => place(target, create, title, source, base, admission)),
      Effect.tapError(({ reason }) =>
        reason === 'InvalidSettings' || reason === 'Unavailable'
          ? authorizeStart(delivery, create)
          : Effect.void,
      ),
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (error.reason === 'Unavailable') {
            delivery.placementFailures++
          }
        }),
      ),
    )
  })

  const prepare = Effect.fnUntraced(function* (delivery: Delivery) {
    const {
      source,
      intent: { target, request, create },
    } = delivery

    if (!delivery.placed && submittedInput(yield* store.read(target), request)) {
      delivery.placed = true
    }

    if (!delivery.placed && create) {
      yield* placeStart(delivery, create)

      delivery.placed = true

      changes.publish(source, 'Interactive')

      changes.publish(target, 'Interactive')

      if (delivery.intent.invitation) {
        changes.publishBoard({ objective: delivery.intent.invitation })
      }
    }

    return yield* policy.access(source, target)
  })

  return { prepare, prefetch }
}
