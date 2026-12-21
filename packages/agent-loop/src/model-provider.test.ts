import { expect, test } from 'bun:test'

import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, Layer, Option, Stream } from 'effect'

import { imageAttachment, imageBase64, imageUpload } from './attachment.fixture.ts'
import { appendContext } from './context-prefix.ts'
import {
  matchAccount,
  ModelProvider,
  modelRouterLayer,
  readRequestImages,
} from './model-provider.ts'
import type { ModelRequest, ProviderAccount, ProviderEvent } from './model-provider.ts'
import { contextMessages } from './thread-projections.ts'
import type { ModelContext } from './thread-projections.ts'

type ModelProviderAccounts = Effect.Effect<ReadonlyArray<ProviderAccount>>

const request: ModelRequest = {
  threadId: ThreadId.make('routing'),
  runId: RunId.make('run'),
  responseId: ResponseId.make('response'),
  account: Option.none(),
  model: 'sample-b',
  thinking: 'low',
  speed: 'standard',
  systemPrompt: 'Fixture',
  messages: [],
  tools: [],
}

const prompt = (sequence: number, image: boolean): ModelContext => ({
  summary: Option.none(),
  held: [],
  tail: [
    {
      _tag: 'Message',
      sequence,
      runId: request.runId,
      message: {
        _tag: 'UserMessage',
        text: 'Inspect',
        mentions: [],
        attachments: image ? [imageAttachment] : [],
      },
    },
  ],
})

test('a text-only request can grow to include an image in the next message', () => {
  const earlier = prompt(1, false)

  const send = (recent: ModelContext) =>
    Effect.runSync(
      readRequestImages({
        ...request,
        messages: contextMessages(appendContext(earlier, recent)),
        readAttachment: () => Effect.succeed(imageUpload.bytes),
      }),
    )

  const text = send(prompt(2, false))

  expect(() => text(imageAttachment)).toThrow()
  expect(send(prompt(2, true))(imageAttachment)).toBe(imageBase64)
})

test('a provider sending only the new text still checks earlier files without encoding them', () => {
  const recent = prompt(2, false)
  const input = { ...request, messages: contextMessages(appendContext(prompt(1, true), recent)) }
  const encode = contextMessages(recent)
  const missing = Effect.runSync(Effect.result(readRequestImages(input, encode)))

  expect(missing).toMatchObject({ _tag: 'Failure', failure: { reason: 'AttachmentMissing' } })

  const text = Effect.runSync(
    readRequestImages(
      { ...input, readAttachment: () => Effect.succeed(imageUpload.bytes) },
      encode,
    ),
  )

  expect(() => text(imageAttachment)).toThrow()
})

const fixture = (models = ['sample-a', 'sample-b']) => {
  const calls: Array<string> = []

  const providers = models.map((id) =>
    Layer.succeed(ModelProvider, {
      models: [
        {
          id,
          name: id,
          thinkingLevels: ['low'],
          speeds: ['standard', 'fast'],
          provider: 'Codex',
          imageInput: false,
          contextWindow: 1024,
        },
      ],
      stream: (input) => {
        calls.push(`${id}:${input.model}`)

        return Stream.make({ _tag: 'TextDelta', text: id } satisfies ProviderEvent)
      },
    }),
  )

  const layer = modelRouterLayer(providers)

  const send = (input: ModelRequest) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const router = yield* ModelProvider

        return yield* router.stream(input).pipe(Stream.runCollect, Effect.result)
      }).pipe(Effect.provide(layer)),
    )

  return { calls, layer, send }
}

test('routes by the model declared by a provider', async () => {
  const { calls, send } = fixture()

  expect(await send(request)).toMatchObject({
    _tag: 'Success',
    success: [{ _tag: 'TextDelta', text: 'sample-b' }],
  })

  expect(calls).toEqual(['sample-b:sample-b'])
})

test('fails router composition when two providers declare the same model', async () => {
  const { layer } = fixture(['shared', 'shared'])

  expect(
    await Effect.runPromise(Layer.build(layer).pipe(Effect.scoped, Effect.result)),
  ).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'DuplicateModelDeclaration', modelId: 'shared' },
  })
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

test('rejects an unsupported speed before reaching a provider', async () => {
  const { calls, send } = fixture()

  expect(await send({ ...request, speed: 'ultrafast' })).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'InvalidRequest' },
  })

  expect(calls).toEqual([])
})

const accountProvider = (id: string, accounts: ModelProviderAccounts) =>
  Layer.succeed(ModelProvider, {
    models: [
      {
        id,
        name: id,
        thinkingLevels: ['low'],
        speeds: ['standard'],
        provider: 'Codex',
        imageInput: false,
        contextWindow: 1024,
      },
    ],
    stream: () => Stream.empty,
    accounts: () => accounts,
  })

test('lists the accounts of the provider that serves a model without waiting for the others', async () => {
  const listed = await Effect.runPromise(
    Effect.gen(function* () {
      const router = yield* ModelProvider

      return yield* router.accounts?.('fast-model') ?? Effect.succeed([])
    }).pipe(
      Effect.provide(
        modelRouterLayer([
          accountProvider('slow-model', Effect.never),
          accountProvider(
            'fast-model',
            Effect.succeed([{ provider: 'Codex', id: 'fast-account', label: 'fast@example.com' }]),
          ),
        ]),
      ),
      Effect.timeout('1 second'),
    ),
  )

  expect(listed).toEqual([{ provider: 'Codex', id: 'fast-account', label: 'fast@example.com' }])
})

test('matches an account by its exact key or by one label and reports a shared label', () => {
  const first = { id: 'org-a', label: 'me@example.com' }
  const second = { id: 'org-b', label: 'ME@example.com' }
  const solo = { id: 'solo', label: 'solo@example.com' }
  const accounts = [first, second, solo]

  expect(
    ['org-b', ' Solo@Example.com ', 'me@example.com', 'nobody@example.com'].map((reference) =>
      matchAccount(accounts, reference),
    ),
  ).toEqual([
    { _tag: 'Found', account: second },
    { _tag: 'Found', account: solo },
    { _tag: 'Ambiguous', accounts: [first, second] },
    { _tag: 'Missing' },
  ])
})
