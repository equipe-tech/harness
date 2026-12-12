import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId, ResponseId, RunId } from '@harness/contracts/ids'
import type { Delivery, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, FileSystem } from 'effect'

import { loopScenario, scriptedProvider, stop, thread } from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { ThreadStore } from './thread-store.ts'

const runId = RunId.make('original')
const initial = InputId.make('initial')

const queued = (inputId: InputId, text: string, delivery: Delivery): ThreadEventData => ({
  _tag: 'InputQueued',
  inputId,
  text,
  delivery,
  attachments: [],
  mentions: [],
})

const savedResponse = {
  _tag: 'ResponseEnded',
  runId,
  responseId: ResponseId.make('saved'),
  model: 'stub',
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  promptCharacters: 10,
} as const

const runAndRead = Effect.gen(function* () {
  const loop = yield* AgentLoop
  const store = yield* ThreadStore
  const result = yield* Effect.result(loop.run(thread))

  return { result, events: yield* store.read(thread) }
})

const restart = (tail: ReadonlyArray<ThreadEventData>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const database = join(yield* fs.makeTempDirectoryScoped(), 'thread.sqlite')

    yield* ThreadStore.use((store) =>
      store.appendBatch(thread, [
        queued(initial, 'first input', 'Interrupt'),
        { _tag: 'InputAccepted', inputId: initial, runId },
        ...tail,
      ]),
    ).pipe(Effect.provide(ThreadStore.sqlite(database)))

    const provider = scriptedProvider([stop])
    const observed = yield* loopScenario(provider.layer, [], runAndRead, database)

    return { ...observed, provider }
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('restarts the same run with an interrupt accepted after a committed End', async () => {
  const interrupt = InputId.make('interrupt')

  const { provider, result } = await restart([
    { ...savedResponse, decision: 'End' },
    queued(interrupt, 'change course', 'Interrupt'),
    { _tag: 'InputAccepted', inputId: interrupt, runId },
  ])

  expect(result._tag).toBe('Success')

  expect(provider.requests).toMatchObject([
    {
      runId,
      messages: [
        { _tag: 'UserMessage', text: 'first input' },
        { _tag: 'UserMessage', text: 'change course' },
      ],
    },
  ])
})
