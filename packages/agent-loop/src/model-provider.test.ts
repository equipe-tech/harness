import { expect, test } from 'bun:test'

import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, Stream } from 'effect'

import { ModelProvider, routeModels } from './model-provider.ts'
import type { ModelRequest, ProviderEvent } from './model-provider.ts'

const request: ModelRequest = {
  threadId: ThreadId.make('routing'),
  runId: RunId.make('run'),
  responseId: ResponseId.make('response'),
  model: 'sample-b',
  thinking: 'low',
  systemPrompt: 'Fixture',
  messages: [],
  tools: [],
}

const fixture = () => {
  const calls: Array<string> = []

  const providers = ['sample-a', 'sample-b'].map((id) =>
    ModelProvider.of({
      models: [{ id, name: id, thinkingLevels: ['low'], imageInput: false, contextWindow: 1024 }],
      stream: (input) => {
        calls.push(`${id}:${input.model}`)

        return Stream.make<ProviderEvent>({ _tag: 'TextDelta', text: id })
      },
    }),
  )

  const send = (input: ModelRequest) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const router = yield* routeModels(providers)

        return yield* router.stream(input).pipe(Stream.runCollect, Effect.result)
      }),
    )

  return { calls, send }
}

test('routes by the model declared by a provider', async () => {
  const { calls, send } = fixture()

  expect(await send(request)).toMatchObject({
    _tag: 'Success',
    success: [{ _tag: 'TextDelta', text: 'sample-b' }],
  })

  expect(calls).toEqual(['sample-b:sample-b'])
})

test('rejects an unknown model before reaching a provider', async () => {
  const { calls, send } = fixture()

  expect(await send({ ...request, model: 'other' })).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'InvalidRequest' },
  })

  expect(calls).toEqual([])
})

test('rejects an unsupported thinking level before reaching a provider', async () => {
  const { calls, send } = fixture()

  expect(await send({ ...request, thinking: 'max' })).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'InvalidRequest' },
  })

  expect(calls).toEqual([])
})
