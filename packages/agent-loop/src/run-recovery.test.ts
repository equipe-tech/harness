import { expect, test } from 'bun:test'

import { NoticeId, ThreadId } from '@harness/contracts/ids'
import { Effect, Layer, Stream } from 'effect'

import {
  answer,
  responseEnded,
  runWithDelegation,
  scriptedProvider,
  stubModel,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { TaskDelegation } from './task-delegation.ts'
import { ThreadStore } from './thread-store.ts'

test('a parked run asks the model nothing when the read of its notice is refused', async () => {
  const provider = scriptedProvider(
    [
      () =>
        Stream.make(
          toolCall('delegate', 'files', { task: 'Count the files.' }),
          responseEnded('ToolUse'),
        ),
      answer('The worker goes on.'),
    ],
    [{ ...stubModel, contextWindow: 200_000 }],
  )

  let refuse = true

  const guarded = Layer.effect(
    ThreadStore,
    Effect.map(ThreadStore, (store) => ({
      ...store,
      appendBatch: (id, events, output, guard) =>
        guard && refuse ? Effect.succeed([]) : store.appendBatch(id, events, output),
    })),
  ).pipe(Layer.provide(ThreadStore.sqlite(':memory:')))

  await runWithDelegation(
    provider,
    TaskDelegation.layer(),
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Do the work.', 'Interrupt')

      yield* loop.run(thread)

      yield* store.append(thread, {
        _tag: 'ThreadNoticeQueued',
        notice: NoticeId.make('hold'),
        source: ThreadId.make('lead'),
        text: 'hold',
      })

      const parked = yield* store.read(thread)

      yield* loop.run(thread)

      expect(provider.requests).toHaveLength(1)
      expect(yield* store.read(thread)).toEqual(parked)

      refuse = false

      yield* loop.run(thread)

      expect(provider.requests).toHaveLength(2)
    }),
    [],
    guarded,
  )
})
