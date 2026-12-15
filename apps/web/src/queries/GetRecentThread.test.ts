import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Cache, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { Query } from 'effect/ui'

import { threadDetail } from '../app-scene.test-utils.ts'
import { GetRecentThread, RecentThreads } from './GetRecentThread.ts'

const session = GetRecentThread.layer.pipe(
  Layer.provideMerge(RecentThreads.layer),
  Layer.merge(Query.layer()),
)

const lookup = (name: string, navigation: number) =>
  GetRecentThread.get({ id: ThreadId.make(name), navigation })

test('keeps at most twelve conversations in the session and expires them after thirty minutes', async () => {
  await Effect.gen(function* () {
    const recent = yield* RecentThreads

    for (let index = 1; index <= 13; index++) {
      const id = ThreadId.make(String(index))

      yield* Cache.set(
        recent,
        id,
        threadDetail({
          id,
          provider: 'Codex',
          status: 'Idle',
          project: '/work',
          projectName: 'work',
          title: 'Conversation',
          lastActivityAt: null,
        }),
      )
    }

    expect(yield* lookup('1', 1)).toBeNull()
    expect((yield* lookup('2', 2))?.id).toBe(ThreadId.make('2'))
    expect((yield* lookup('13', 3))?.id).toBe(ThreadId.make('13'))

    yield* TestClock.adjust('30 minutes')

    expect(yield* lookup('13', 4)).toBeNull()
  }).pipe(Effect.provide(session), Effect.provide(TestClock.layer()), Effect.runPromise)
})
