import { NoticeId, ThreadId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'

import { scriptedProvider, stubModel, thread } from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import type { ModelRequest } from './model-provider.ts'
import { ThreadStore } from './thread-store.ts'

const lead = ThreadId.make('lead')

export const unguarded = Layer.effect(
  ThreadStore,
  Effect.map(ThreadStore, (store) => ({
    ...store,
    appendBatch: (id, events, output) => store.appendBatch(id, events, output),
  })),
).pipe(Layer.provide(ThreadStore.sqlite(':memory:')))

export const provide = (scripts: Parameters<typeof scriptedProvider>[0]) =>
  scriptedProvider(scripts, [{ ...stubModel, contextWindow: 200_000 }])

export const notifyOnce = (text: string) =>
  Effect.flatMap(AgentLoop, (loop) =>
    loop.queueNotice(
      thread,
      { notice: NoticeId.make(text), source: lead, text },
      { coordination: { source: lead, target: thread } },
    ),
  )

export const notify = (text: string) =>
  notifyOnce(text).pipe(
    Effect.tap(() => Effect.yieldNow),
    Effect.repeat({ until: (receipt) => receipt !== 'busy' }),
  )

export const start = Effect.gen(function* () {
  const loop = yield* AgentLoop

  yield* loop.submit(thread, 'Do the work.', 'Interrupt')

  return yield* Effect.forkChild(loop.run(thread))
})

export const history = Effect.flatMap(ThreadStore, (store) => store.read(thread))

export const heard = (request: ModelRequest, text: string) =>
  request.messages.filter(
    (message) => message._tag === 'RunNote' && message.text.endsWith(`: "${text}"`),
  ).length
