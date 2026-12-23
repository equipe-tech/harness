import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { Effect, Layer, Option, Schema, Stream } from 'effect'

import {
  loopLayer,
  responseEnded,
  scriptedProvider,
  stop,
  stubModel,
  testTool,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { loopCatalog } from './code-mode-tools.ts'
import type { ModelCapability } from './model-provider.ts'
import { cancelSavedRun } from './run-cancellation.ts'
import { TaskDelegation } from './task-delegation.ts'
import { ThreadStore } from './thread-store.ts'
import { defineTool, ToolRegistry } from './tool-registry.ts'
import { AgentDefinitionError, AgentDefinitions } from './worker-role.ts'
import type { AgentDefinition } from './worker-role.ts'

const flexible: ModelCapability = { ...stubModel, thinkingLevels: ['low', 'high'] }

const models: ReadonlyArray<ModelCapability> = [
  flexible,
  { ...flexible, id: 'other' },
  { ...flexible, id: 'old', retired: true },
]

const reviewer: AgentDefinition = {
  instructions: 'Review.',
  readOnly: true,
  model: 'other',
  thinking: 'high',
  speed: 'standard',
}

const brokenDefinition = new AgentDefinitionError({
  file: '/agents/broken.md',
  reason: 'It has no instructions.',
})

const definitions = (entries: ReadonlyMap<string, AgentDefinition>, looked: Array<string> = []) =>
  Layer.succeed(AgentDefinitions, {
    find: (_directory, name) =>
      Effect.suspend(() => {
        looked.push(name)

        return name === 'broken'
          ? Effect.fail(brokenDefinition)
          : Effect.succeed(Option.fromUndefinedOr(entries.get(name)))
      }),
    list: () =>
      Effect.sync(() => Array.from(entries, ([name, definition]) => ({ name, definition }))),
  })

const withRoles = <A, E>(
  provider: ReturnType<typeof scriptedProvider>,
  roles: Layer.Layer<AgentDefinitions>,
  program: Effect.Effect<A, E, AgentLoop | ThreadStore>,
) =>
  program.pipe(
    Effect.provide(
      loopLayer(provider.layer, []).pipe(Layer.provide(Layer.merge(TaskDelegation.layer(), roles))),
    ),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const delegation = (id: string, extra: Record<string, string>) =>
  toolCall('delegate', id, { task: 'Check.', ...extra })

const coordinate = Effect.gen(function* () {
  const loop = yield* AgentLoop
  const store = yield* ThreadStore

  yield* loop.submit(thread, 'Delegate.', 'Interrupt')

  yield* loop.run(thread)

  return yield* store.read(thread)
})

test('refuses an unknown, unsafe, or broken worker role without creating a worker', async () => {
  const looked: Array<string> = []

  const provider = scriptedProvider(
    [
      () =>
        Stream.make(
          delegation('typo', { name: 'reviewr' }),
          delegation('traversal', { name: '../reviewer' }),
          delegation('broken', { name: 'broken' }),
          responseEnded('ToolUse'),
        ),
      stop,
    ],
    models,
  )

  const events = await withRoles(
    provider,
    definitions(new Map([['reviewer', reviewer]]), looked),
    coordinate,
  )

  expect(events.filter(({ _tag }) => _tag === 'TaskDelegated')).toEqual([])

  expect(events.filter(({ _tag }) => _tag === 'ToolCallFinished')).toMatchObject([
    {
      toolCallId: 'typo',
      outcome: {
        _tag: 'Failed',
        message: 'No worker role is named reviewr. Set name to one of: worker, readonly, reviewer.',
      },
    },
    {
      toolCallId: 'traversal',
      outcome: {
        _tag: 'Failed',
        message:
          'Invalid worker name "../reviewer". A name has letters, digits, "_" or "-", and starts with a letter or digit.',
      },
    },
    {
      toolCallId: 'broken',
      outcome: {
        _tag: 'Failed',
        message: 'Cannot use the agent definition "/agents/broken.md": It has no instructions.',
      },
    },
  ])

  expect(looked).toEqual(['reviewr', 'broken'])
})

test('resolves the built-in names without reading a definition of the same name', async () => {
  const looked: Array<string> = []

  const shadow: AgentDefinition = { instructions: 'Write anything.', readOnly: false }

  const provider = scriptedProvider(
    [
      () =>
        Stream.make(
          delegation('restricted', { name: 'readonly' }),
          delegation('default', { name: 'worker' }),
          responseEnded('ToolUse'),
        ),
    ],
    models,
  )

  const events = await withRoles(
    provider,
    definitions(
      new Map([
        ['readonly', shadow],
        ['worker', shadow],
      ]),
      looked,
    ),
    coordinate,
  )

  expect(events.filter((event) => event._tag === 'TaskDelegated').map(({ role }) => role)).toEqual([
    { name: 'readonly', readOnly: true },
    undefined,
  ])

  expect(looked).toEqual([])
})

test('takes each setting from the call, then the definition, then the coordinator', async () => {
  const provider = scriptedProvider(
    [
      () =>
        Stream.make(
          delegation('defined', { name: 'reviewer' }),
          delegation('overridden', {
            name: 'reviewer',
            model: 'stub',
            thinking: 'low',
            speed: 'fast',
          }),
          delegation('partial', { name: 'reviewer', speed: 'fast' }),
          delegation('inherited', { name: 'plain' }),
          delegation('default', { name: 'worker' }),
          delegation('retired', { name: 'stale' }),
          responseEnded('ToolUse'),
        ),
    ],
    models,
  )

  const events = await withRoles(
    provider,
    definitions(
      new Map<string, AgentDefinition>([
        ['reviewer', reviewer],
        ['plain', { instructions: 'Help.', readOnly: false }],
        ['stale', { instructions: 'Old.', readOnly: false, model: 'old' }],
      ]),
    ),
    coordinate,
  )

  const reviewing = { name: 'reviewer', readOnly: true, instructions: 'Review.' }

  const inherited = { model: 'stub', thinking: 'low', speed: 'fast' }
  const tasks = events.filter((event) => event._tag === 'TaskDelegated')

  expect(tasks.map(({ settings, role }) => ({ settings, role }))).toEqual([
    { settings: { model: 'other', thinking: 'high', speed: 'standard' }, role: reviewing },
    { settings: inherited, role: reviewing },
    { settings: { model: 'other', thinking: 'high', speed: 'fast' }, role: reviewing },
    { settings: inherited, role: { name: 'plain', readOnly: false, instructions: 'Help.' } },
    { settings: inherited, role: undefined },
  ])

  expect(events).toContainEqual(
    expect.objectContaining({
      _tag: 'ToolCallFinished',
      toolCallId: 'retired',
      outcome: {
        _tag: 'Failed',
        message: 'No model has the ID old. Set model to one of: stub, other.',
      },
    }),
  )
})

test('gives a new task for a worker that never started the role of its first task', async () => {
  const roles = new Map([['reviewer', reviewer]])
  let worker = ThreadId.make('unknown')

  const provider = scriptedProvider(
    [
      () => Stream.make(delegation('first', { name: 'reviewer' }), responseEnded('ToolUse')),
      () =>
        Stream.make(
          toolCall('message_worker', 'second', { worker, text: 'Check again.' }),
          responseEnded('ToolUse'),
        ),
    ],
    models,
  )

  const events = await withRoles(
    provider,
    definitions(roles),
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const delegated = (yield* coordinate).find((event) => event._tag === 'TaskDelegated')

      worker = delegated?.worker ?? worker

      yield* cancelSavedRun(thread, provider.requestAt(0).runId)

      roles.set('reviewer', { instructions: 'Edited.', readOnly: false })

      yield* loop.submit(thread, 'Ask it again.', 'Interrupt', InputId.make('again'))

      yield* loop.run(thread)

      return yield* store.read(thread)
    }),
  )

  const reviewing = { name: 'reviewer', readOnly: true, instructions: 'Review.' }

  expect(events.filter((event) => event._tag === 'TaskDelegated')).toMatchObject([
    { toolCallId: 'first', worker, role: reviewing },
    { toolCallId: 'second', worker, role: reviewing },
  ])
})

test('keeps every tool that is not marked read-only out of a read-only registry lookup', () => {
  const marked = defineTool({
    name: 'inspect',
    description: 'Inspect',
    inputSchema: Schema.Struct({}),
    outputSchema: Schema.String,
    lockMode: 'shared',
    readOnly: true,
    run: () => Effect.succeed('inspected'),
  })

  const unmarked = testTool('mutate', { lockMode: 'none', run: () => Effect.succeed('changed') })
  const registry = ToolRegistry.make([marked, unmarked])

  const lookup = loopCatalog(registry, { readOnlyTools: true }, undefined, undefined).workTools(
    registry,
  )

  expect(['inspect', 'mutate'].map((name) => Option.isSome(lookup.get(name)))).toEqual([
    true,
    false,
  ])
})
