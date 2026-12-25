import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'

import type { TraceRecord } from '@harness/contracts/server-trace'
import { Deferred, Effect } from 'effect'

import { watchServerVitals } from './server-vitals.ts'

const stallMs = 300

test('writes a server stall when the event loop stays blocked past the threshold', async () => {
  const stall = await Effect.gen(function* () {
    const sampled = yield* Deferred.make<TraceRecord>()
    const stalled = yield* Deferred.make<TraceRecord>()

    const write = (record: TraceRecord) => {
      Deferred.doneUnsafe(record._tag === 'Vitals' ? sampled : stalled, Effect.succeed(record))
    }

    yield* Effect.forkScoped(
      watchServerVitals({ write, openSpans: () => [] }, tmpdir(), {
        interval: 10,
        tickMs: 5,
        stallMs,
      }),
    )

    yield* Deferred.await(sampled)

    while (!Deferred.isDoneUnsafe(stalled)) {
      Bun.sleepSync(stallMs * 2)

      yield* Effect.yieldNow
    }

    return yield* Deferred.await(stalled)
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)

  expect(stall).toMatchObject({ _tag: 'Span', name: 'Server.stall', status: 'Ok' })

  expect(stall._tag === 'Span' && stall.attributes.lagMs).toBeGreaterThan(stallMs)
})
