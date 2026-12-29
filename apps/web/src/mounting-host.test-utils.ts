import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { TestHost } from 'effect/ui/testing'

const ignoredEvents = { addEventListener: () => {}, removeEventListener: () => {} }

export const mountingHost = Layer.effect(
  TestHost.TestHost,
  Effect.map(TestHost.TestHost, (service) => ({
    ...service,
    host: {
      ...service.host,
      runsMounts: true,
      createElement: (...element: Parameters<typeof service.host.createElement>) =>
        Object.assign(service.host.createElement(...element), ignoredEvents),
    },
  })),
).pipe(Layer.provideMerge(TestHost.layer()), Layer.provideMerge(TestClock.layer()))
