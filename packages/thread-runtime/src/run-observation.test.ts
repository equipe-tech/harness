import { expect, test } from 'bun:test'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { Context, Effect, Layer, Stream } from 'effect'

import { observeRun, RunObserver } from './run-observation.ts'

const provider = Layer.succeed(ModelProvider, {
  models: [],
  stream: () => Stream.empty,
})

test('keeps the guard of an append in the observed store', () =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      observeRun.pipe(
        Layer.provide([ThreadStore.sqlite(':memory:'), provider, RunObserver.silent]),
      ),
    )

    const store = Context.get(context, ThreadStore)
    const other = ThreadId.make('other')
    const ended = { _tag: 'RunEnded', runId: RunId.make('run') } as const

    yield* store.append(other, ended)

    expect(
      yield* store.appendBatch(ThreadId.make('thread'), [ended], undefined, {
        threadId: other,
        after: 0,
        tags: ['RunEnded'],
      }),
    ).toEqual([])
  }).pipe(Effect.scoped, Effect.runPromise))
