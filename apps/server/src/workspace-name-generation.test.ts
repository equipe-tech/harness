import { expect, test } from 'bun:test'

import { ModelProvider, retiredModel } from '@harness/agent-loop/model-provider'
import type { ProviderAccount } from '@harness/agent-loop/model-provider'
import { Deferred, Effect, Fiber, Layer, Logger, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import {
  assistantText,
  hold,
  responseEnded,
  scriptedProvider,
  toolCall,
  withOtherProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeWorkspaceNaming } from './workspace-name-generation.ts'

const request = {
  kind: 'title',
  account: 'default',
  model: 'stub',
  cwd: '/project',
  text: 'Fix login',
} as const

const answer = (name: string) => assistantText(JSON.stringify({ name }))

const accounts: ReadonlyArray<ProviderAccount> = [
  { provider: 'Claude', id: 'other-provider', label: 'Claude' },
  { provider: 'Codex', id: 'default', label: 'Default Codex' },
  { provider: 'Codex', id: 'work', label: 'Work Codex' },
]

const namingWith = (provider: ReturnType<typeof scriptedProvider>, listed = accounts) =>
  makeWorkspaceNaming(() =>
    Layer.effect(
      ModelProvider,
      Effect.map(ModelProvider, (service) => ({
        ...service,
        accounts: () => Effect.succeed(listed),
      })),
    ).pipe(Layer.provide(provider.layer)),
  )

test('sends only a bounded excerpt with no tools and returns the selected model’s title', async () => {
  const provider = scriptedProvider([
    () => Stream.make(answer('Réparer la connexion'), responseEnded()),
  ])

  const suggest = namingWith(provider)
  const excerpt = 'x'.repeat(4096)

  const name = await Effect.runPromise(suggest({ ...request, text: excerpt + 'private tail' }))

  expect(name).toBe('Réparer la connexion')

  expect(provider.requestAt(0)).toMatchObject({
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
    account: Option.some('default'),
    tools: [],
    messages: [{ _tag: 'UserMessage', text: excerpt, attachments: [], mentions: [] }],
  })
})

test('describes the invoked skills to the naming model and accepts a missing title', async () => {
  const provider = scriptedProvider([
    () => Stream.make(assistantText('{"name":null}'), responseEnded()),
  ])

  const name = await Effect.runPromise(
    namingWith(provider)({
      ...request,
      text: '/comments',
      skills: Effect.succeed([{ name: 'comments', description: 'Address "review" feedback' }]),
    }),
  )

  const { systemPrompt, messages } = provider.requestAt(0)

  expect(name).toBeNull()
  expect(systemPrompt).toContain('return {"name":null} instead of guessing')

  expect(systemPrompt).toContain(
    String.raw`{"name":"comments","description":"Address \"review\" feedback"}`,
  )

  expect(messages).toMatchObject([{ text: '/comments' }])
})

test('caps the skill descriptions sent to the naming model', async () => {
  const provider = scriptedProvider([() => Stream.make(answer('Bulk work'), responseEnded())])

  const skills = Array.from({ length: 40 }, (_, index) => ({
    name: `bulk-${String(index).padStart(2, '0')}`,
    description: 'b'.repeat(1000),
  }))

  await Effect.runPromise(namingWith(provider)({ ...request, skills: Effect.succeed(skills) }))

  const { systemPrompt } = provider.requestAt(0)

  expect(systemPrompt).toContain('{"name":"bulk-00","description":')
  expect(systemPrompt).not.toContain('{"name":"bulk-39","description":')
})

test('stops a stalled skill lookup at the naming deadline', async () => {
  const provider = scriptedProvider([])

  const name = await Effect.gen(function* () {
    const reading = yield* Deferred.make<void>()
    const skills = Effect.andThen(Deferred.succeed(reading, undefined), Effect.never)
    const suggestion = yield* namingWith(provider)({ ...request, skills }).pipe(Effect.forkScoped)

    yield* Deferred.await(reading)

    yield* TestClock.adjust('15 seconds')

    return yield* Fiber.join(suggestion)
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise)

  expect(name).toBeNull()
  expect(provider.requests).toHaveLength(0)
})

test.each([
  ['branch', 'feat/add-search', 'feat/add-search'],
  ['branch', 'topic/repair-login', null],
  ['branch', 'fix/login--form', null],
  ['branch', 'fix/' + 'x'.repeat(37), null],
  ['title', 'login\u001b[31m', null],
  ['title', 'x'.repeat(121), null],
] as const)('validates the %s candidate %j', async (kind, candidate, expected) => {
  const provider = scriptedProvider([() => Stream.make(answer(candidate), responseEnded())])
  const suggest = namingWith(provider)

  expect(await Effect.runPromise(suggest({ ...request, kind }))).toBe(expected)
})

const candidate = answer('Repair login')

const namingCatalog = withOtherProvider.map((model) =>
  model.id === 'stub' ? retiredModel(model) : model,
)

test.each([
  ['title', null, 'work', 'stub', 'work'],
  ['title', 'stub-mini', 'work', 'stub-mini', 'work'],
  ['branch', null, null, 'stub', 'default'],
  ['title', 'stub-claude', 'work', 'stub-claude', 'other-provider'],
] as const)(
  'routes %s naming with model setting %s and source account %s',
  async (kind, namingModel, bound, model, account) => {
    const provider = scriptedProvider(
      [() => Stream.make(answer('fix/login'), responseEnded())],
      namingCatalog,
    )

    const name = await Effect.runPromise(
      namingWith(provider)({ ...request, kind, account: bound, namingModel }),
    )

    expect(name).toBe('fix/login')
    expect(provider.requestAt(0)).toMatchObject({ model, account: Option.some(account) })
  },
)

test.each([
  ['missing-model', 'work'],
  ['stub', 'work'],
  ['stub-mini', 'missing-account'],
  ['stub-claude', 'work'],
] as const)(
  'does not substitute a model or account for pin %s with account %s',
  async (namingModel, account) => {
    const provider = scriptedProvider(
      [() => Stream.make(candidate, responseEnded())],
      namingCatalog,
    )

    const suggest = namingWith(
      provider,
      accounts.filter((entry) => entry.provider === 'Codex'),
    )

    expect(await Effect.runPromise(suggest({ ...request, namingModel, account }))).toBeNull()

    expect(provider.requests).toHaveLength(0)
  },
)

test.each([null, 'other-provider'])(
  'never sends input for the invalid account %s',
  async (account) => {
    const provider = scriptedProvider([() => Stream.make(candidate, responseEnded())])

    expect(await Effect.runPromise(namingWith(provider)({ ...request, account }))).toBeNull()

    expect(provider.requests).toHaveLength(0)
  },
)

test('does not send input without a connected default account', async () => {
  const provider = scriptedProvider([() => Stream.make(candidate, responseEnded())])

  expect(
    await Effect.runPromise(
      namingWith(provider, [])({ ...request, kind: 'branch', account: null }),
    ),
  ).toBeNull()

  expect(provider.requests).toHaveLength(0)
})

test.each([
  ['malformed output', [assistantText('Not JSON'), responseEnded()]],
  ['unbounded output', [assistantText(' '.repeat(1024) + '{"name":"title"}'), responseEnded()]],
  [
    'oversized streamed output',
    [{ _tag: 'TextDelta', text: 'x'.repeat(1025) }, candidate, responseEnded()],
  ],
  ['missing stop', [candidate]],
  ['unfinished response', [candidate, responseEnded('Stop', true)]],
  ['token cutoff', [candidate, responseEnded('Length')]],
  ['tool request', [candidate, toolCall('exec'), responseEnded()]],
] as const)('returns null for %s', async (_reason, events) => {
  const provider = scriptedProvider([() => Stream.fromIterable(events)])
  const suggest = namingWith(provider)

  expect(await Effect.runPromise(suggest(request))).toBeNull()
})

test('skips blank input and unknown models and absorbs a provider failure', async () => {
  const provider = scriptedProvider([])
  const suggest = namingWith(provider)

  expect(await Effect.runPromise(suggest({ ...request, text: '   ' }))).toBeNull()

  expect(await Effect.runPromise(suggest({ ...request, model: 'unlisted' }))).toBeNull()

  expect(provider.requests).toHaveLength(0)

  expect(await Effect.runPromise(suggest(request))).toBeNull()
})

test('warns on a naming defect without logging the request or defect details', async () => {
  const provider = scriptedProvider([() => Stream.die('private defect')])
  const logs: Array<string> = []
  const logger = Logger.map(Logger.formatJson, (line) => logs.push(line))

  const name = await namingWith(provider)({ ...request, text: 'private prompt' }).pipe(
    Effect.provide(Logger.layer([logger])),
    Effect.runPromise,
  )

  expect(name).toBeNull()
  expect(logs).toHaveLength(1)
  expect(logs[0]).toContain('title')
  expect(logs[0]).not.toContain('private')
})

test('drops excess work and releases stalled requests at the deadline', async () => {
  const result = await Effect.gen(function* () {
    const first = yield* Deferred.make<void>()
    const second = yield* Deferred.make<void>()

    const provider = scriptedProvider([
      () => hold(first),
      () => hold(second),
      () => Stream.make(candidate, responseEnded()),
    ])

    const suggest = namingWith(provider)
    const one = yield* suggest(request).pipe(Effect.forkScoped)

    yield* Deferred.await(first)

    const two = yield* suggest(request).pipe(Effect.forkScoped)

    yield* Deferred.await(second)

    const overloaded = yield* suggest(request)

    yield* TestClock.adjust('15 seconds')

    return [overloaded, yield* Fiber.join(one), yield* Fiber.join(two), yield* suggest(request)]
  }).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(result).toEqual([null, null, null, 'Repair login'])
})
