import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Layer } from 'effect'

import { loopLayer, scriptedProvider, signal, stop, thread } from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { RequestLimit } from './request-limit.ts'
import { ThreadStore } from './thread-store.ts'

const reached = { percent: 80, account: 'work', window: 300, resetsAt: 9000 }

test('a message that arrives while the limit refuses a request is answered instead of held', async () => {
  const provider = scriptedProvider([stop])
  const checking = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  let checks = 0

  const limit = Layer.succeed(RequestLimit, () =>
    Effect.gen(function* () {
      checks += 1

      if (checks > 1) {
        return undefined
      }

      yield* signal(checking)

      yield* Deferred.await(release)

      return reached
    }),
  )

  const events = await Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore

    yield* loop.submit(thread, 'News of a colleague', 'Interrupt')

    const running = yield* Effect.forkScoped(loop.run(thread))

    yield* Deferred.await(checking)

    yield* loop.steer(thread, {
      text: 'Answer me',
      delivery: 'Interrupt',
      inputId: InputId.make('mine'),
      attachmentIds: [],
      mentions: [],
      account: undefined,
    })

    yield* signal(release)

    yield* Fiber.join(running)

    return yield* store.read(thread)
  }).pipe(
    Effect.scoped,
    Effect.provide(loopLayer(provider.layer, []).pipe(Layer.provide(limit))),
    Effect.timeout('10 seconds'),
    Effect.runPromise,
  )

  const tags = events.map(({ _tag }) => _tag)

  expect(tags.filter((tag) => tag === 'InputAccepted')).toHaveLength(2)
  expect(tags).not.toContain('RunPaused')
  expect(tags.at(-1)).toBe('RunEnded')
  expect(provider.requests).toHaveLength(1)
})
