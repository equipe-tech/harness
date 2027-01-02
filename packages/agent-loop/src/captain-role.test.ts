import { expect, test } from 'bun:test'

import type { CaptainRole } from '@harness/contracts/captain'
import { InputId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import type { WorkerRole } from '@harness/contracts/worker-role'
import { Effect, Layer, Option, Schema, Stream } from 'effect'

import {
  agentLoopLayer,
  exec,
  parkedRun,
  responseEnded,
  savedRun,
  scriptedProvider,
  stop,
  stubModel,
  submitAndRead,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { codeModeCatalog, loopCatalog } from './code-mode-tools.ts'
import { forkPoint } from './fork-point.ts'
import type { ModelRequest } from './model-provider.ts'
import { side, sideChatScenario } from './side-chat.fixture.ts'
import { TaskDelegation } from './task-delegation.ts'
import { ThreadCoordination } from './thread-coordination.ts'
import { ThreadStore } from './thread-store.ts'
import { defineTool, ToolRegistry } from './tool-registry.ts'
import type { Tool } from './tool-registry.ts'
import { AgentDefinitions } from './worker-role.ts'

const recording = (executed: Array<string>, name: string): Tool =>
  defineTool({
    name,
    description: `Run ${name}`,
    inputSchema: Schema.Record(Schema.String, Schema.Json),
    outputSchema: Schema.String,
    lockMode: 'none',
    run: ({ action, kind }) =>
      Effect.sync(() => {
        executed.push([name, action, kind].filter(Boolean).join(':'))

        return `${name} ran`
      }),
  })

const writing = [
  'exec_command',
  'write_stdin',
  'apply_patch',
  'background_command',
  'rename_branch',
  'brand_new',
]

const work = (executed: Array<string>) =>
  ['read', 'watch', ...writing].map((name) => recording(executed, name))

const coordinate = (executed: Array<string>) =>
  Layer.succeed(ThreadCoordination, {
    allowed: () => Effect.succeed('Room'),
    execute: (_identity, name) =>
      Effect.sync(() => {
        executed.push(name)

        return '{"status":"sent"}'
      }),
  })

const definitions = Layer.succeed(AgentDefinitions, {
  find: (_directory, name) =>
    Effect.succeed(
      Option.fromUndefinedOr(
        new Map([
          ['fixer', { instructions: 'Fix it.', readOnly: false }],
          ['reviewer', { instructions: 'Review it.', readOnly: true }],
        ]).get(name),
      ),
    ),
  list: () => Effect.succeed([]),
})

const runCaptain = <A, E>(
  provider: ReturnType<typeof scriptedProvider>,
  captain: CaptainRole,
  tools: ReadonlyArray<Tool>,
  program: Effect.Effect<A, E, AgentLoop | ThreadStore>,
  coordination: Layer.Layer<ThreadCoordination> | Layer.Layer<never> = Layer.empty,
) =>
  program.pipe(
    Effect.provide(
      agentLoopLayer({
        provider: provider.layer,
        registry: ToolRegistry.layer(tools),
        settings: {
          model: 'stub',
          thinking: 'low',
          speed: 'fast',
          systemPrompt: 'Fixture prompt',
          captain,
        },
      }).pipe(Layer.provide([TaskDelegation.layer(), definitions, coordination])),
    ),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const failures = ({ messages }: ModelRequest) =>
  Object.fromEntries(
    messages.flatMap((message) =>
      message._tag === 'ToolResult' && message.outcome._tag === 'Failed'
        ? [[message.toolCallId, message.outcome.message]]
        : [],
    ),
  )

const printed = ({ messages }: ModelRequest, id: string) => {
  const result = messages.find(
    (message) => message._tag === 'ToolResult' && message.toolCallId === id,
  )

  return result?._tag === 'ToolResult' && result.outcome._tag === 'Completed'
    ? String(result.outcome.content)
    : ''
}

const nestedAttempt = `
  text(['listed', ...api()].join(' '))
  text(['frozen', ...Object.keys(tools)].join(' '))
  text(['ranked', ...api({ query: 'run exec_command apply_patch', limit: 12 }).map(({ name }) => name)].join(' '))
  for (const name of ${JSON.stringify(writing)}) {
    try { api(name); text('described ' + name) } catch {}
    try { text(await tools[name]({ cmd: 'touch file' })) } catch {}
  }
  for (const args of [
    { action: 'start', kind: 'check', command: 'touch file' },
    { action: 'start', command: 'touch file' },
    { action: 'start', kind: 'later' },
    { action: 'later' },
    { action: 'start', kind: 'pullRequest' },
    { action: 'start', kind: 'room' },
    { action: 'list' },
    { action: 'output', id: 1 },
    { action: 'cancel', id: 1 },
  ]) {
    try { await tools.watch(args) } catch (error) { text(error.message) }
  }
  await tools.read({})
  text('done')
`

const attempt = () =>
  Stream.make(
    ...writing.map((name) => toolCall(name, name, { cmd: 'touch file' })),
    toolCall('watch', 'watch', { action: 'start', kind: 'check', command: 'touch file' }),
    toolCall('start_thread', 'start_thread', { task: 'Fix it.', checkout: 'new', base: 'main' }),
    toolCall('message_thread', 'message_thread', { thread: 'other', text: 'Go on.' }),
    exec('cell', nestedAttempt),
    responseEnded('ToolUse'),
  )

const nextStep = {
  Appointed:
    'Give that work to a thread with start_thread, or with message_thread when a thread already has the context. If this run cannot do that, tell the user what is needed.',
  Former:
    'This thread is no longer the captain, so tell the user what is needed. An ordinary thread can do it, or the current captain if there is one.',
}

const allowedWork = [
  'read',
  'watch:start:pullRequest',
  'watch:start:room',
  'watch:list',
  'watch:output',
  'watch:cancel',
]

const loopTools = ['exec', 'wait', 'ask', 'delegate', 'message_worker', 'stop_worker']

const fullCell = 'read watch threads thread_status organize_thread group_threads room'

const scopes = {
  none: { origin: undefined, coordination: false },
  Full: { origin: undefined, coordination: true },
  Notices: {
    origin: {
      thread: ThreadId.make('other'),
      request: InputId.make('incoming'),
      kind: 'Request',
    },
    coordination: true,
  },
} as const

test.each([
  ['Appointed', 'none', [], 'read watch', []],
  ['Former', 'none', [], 'read watch', []],
  [
    'Appointed',
    'Full',
    ['start_thread', 'message_thread', 'cancel_thread_request', 'send_notice', 'post_room'],
    fullCell,
    ['start_thread', 'message_thread'],
  ],
  ['Former', 'Full', ['cancel_thread_request', 'send_notice', 'post_room'], fullCell, []],
  [
    'Appointed',
    'Notices',
    ['send_notice', 'post_room'],
    'read watch threads thread_status room',
    [],
  ],
  ['Former', 'Notices', ['send_notice', 'post_room'], 'read watch threads thread_status room', []],
] as const)(
  'a captain with the role %s and coordination %s runs only the calls on its list',
  async (captain, scope, direct, cell, requested) => {
    const executed: Array<string> = []
    const provider = scriptedProvider([attempt, stop])
    const { origin, coordination } = scopes[scope]

    await runCaptain(
      provider,
      captain,
      work(executed),
      Effect.gen(function* () {
        const loop = yield* AgentLoop

        yield* loop.submit(
          thread,
          'Plan it.',
          'Interrupt',
          undefined,
          [],
          undefined,
          undefined,
          [],
          origin,
        )

        yield* loop.run(thread)
      }),
      coordination ? coordinate(executed) : Layer.empty,
    )

    const [request, reply] = [provider.requestAt(0), provider.requestAt(1)]

    expect(executed.toSorted()).toEqual([...allowedWork, ...requested].toSorted())
    expect(request.tools.map(({ name }) => name)).toEqual([...loopTools, ...direct])

    for (const name of writing) {
      expect(request.tools[0]?.description).not.toContain(name)

      expect(failures(reply)[name]).toBe(
        `A captain cannot use ${name}, because it does not edit files or run commands. ${nextStep[captain]}`,
      )
    }

    const watchRefusal = `A captain can only start a watch of kind pullRequest or room, and use list, output and cancel. ${nextStep[captain]}`

    expect(failures(reply)).toMatchObject({
      watch: watchRefusal,
      ...(captain === 'Former' && {
        start_thread: `A former captain cannot use start_thread. ${nextStep.Former}`,
        message_thread: `A former captain cannot use message_thread. ${nextStep.Former}`,
      }),
    })

    expect(printed(reply, 'cell').split('\n')).toEqual([
      'Script completed.',
      `listed ${cell}`,
      `frozen ${cell}`,
      expect.stringMatching(/^ranked (?!.*(?:exec_command|apply_patch))/u),
      watchRefusal,
      watchRefusal,
      watchRefusal,
      watchRefusal,
      'done',
    ])
  },
)

const suspended = (request: ModelRequest) =>
  /cell_id:"([^"]+)"/u.exec(printed(request, 'durable'))?.[1] ?? ''

const durable = `// @exec: {"durable":true}
text(['before', ...Object.keys(tools)].join(' '))
await suspend()
text(['after', ...Object.keys(tools)].join(' '))
try { await tools.exec_command({ cmd: 'touch file' }) } catch { text('refused') }`

test('a durable cell of a captain resumes with the same short list', async () => {
  const executed: Array<string> = []

  const provider = scriptedProvider([
    () => Stream.make(exec('durable', durable), responseEnded('ToolUse')),
    (request) =>
      Stream.make(
        toolCall('wait', 'resumed', { cell_id: suspended(request), resume: true }),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  await runCaptain(provider, 'Appointed', work(executed), submitAndRead('Plan it.'))

  expect(printed(provider.requestAt(1), 'durable')).toContain('before read')
  expect(printed(provider.requestAt(2), 'resumed')).toContain('after read\nrefused')
  expect(executed).toEqual([])
})

test.each(['Appointed', 'Former'] as const)(
  'a side chat of a captain with the role %s stays read-only when Edits is saved',
  async (captain) => {
    const executed: Array<string> = []

    const provider = scriptedProvider([
      stop,
      () =>
        Stream.make(
          ...writing.map((name) => toolCall(name, name)),
          toolCall('delegate', 'delegate', { task: 'Read it.', name: 'readonly' }),
          toolCall('start_thread', 'start_thread', { task: 'Fix.', checkout: 'new' }),
          exec(
            'cell',
            "await tools.read({}); try { await tools.watch({ action: 'list' }) } catch (error) { text(error.message) }",
          ),
          responseEnded('ToolUse'),
        ),
      stop,
    ])

    const events = await sideChatScenario(provider, work(executed), (turn) =>
      Effect.gen(function* () {
        const store = yield* ThreadStore

        yield* turn(thread, 'Plan it.', { captain })

        const through = forkPoint(yield* store.read(thread))

        yield* turn(side, 'Fix it.', {
          inherited: { from: thread, through },
          sideChat: 'Edits',
          captain,
        })

        return yield* store.read(side)
      }),
    )

    const [parent, request, reply] = [0, 1, 2].map(provider.requestAt)

    if (!parent || !request || !reply) {
      throw new Error('Expected three requests')
    }

    expect(executed).toEqual(['read'])
    expect(JSON.stringify(request.tools)).toBe(JSON.stringify(parent.tools))
    expect(request.systemPrompt).toBe(parent.systemPrompt)
    expect(events.some(({ _tag }) => _tag === 'TaskDelegated')).toBe(false)

    for (const name of [...writing, 'delegate', 'start_thread']) {
      expect(failures(reply)[name]).toBe(
        `A side chat of a captain is always read-only and can never use ${name}. Tell the user what you need, or answer without it.`,
      )
    }

    expect(printed(reply, 'cell')).toContain(
      'A side chat of a captain is always read-only and can never use watch.',
    )

    const note = request.messages.find((message) => message._tag === 'RunNote')

    expect(note?.text).toContain('describes the parent, not you')
    expect(note?.text).toContain('nobody can allow it here')
    expect(note?.text).not.toContain('they can allow changes')
    expect(note?.text).not.toContain('You can run commands')
  },
)

const cannotWrite =
  'A captain cannot give work to a worker that can write. For research or a review, call delegate with name set to readonly or to a read-only agent definition.'

const task = (id: string, extra: { readonly name?: string; readonly isolate?: boolean }) =>
  toolCall('delegate', id, { task: 'Check it.', ...extra })

const roles = ['Appointed', 'Former'] as const

test.each(roles)(
  '%s: delegates only to a read-only role and never isolates it',
  async (captain) => {
    const provider = scriptedProvider([
      () =>
        Stream.make(
          task('unnamed', {}),
          task('worker', { name: 'worker' }),
          task('fixer', { name: 'fixer' }),
          task('isolated', { name: 'readonly', isolate: true }),
          task('isolated-fixer', { name: 'fixer', isolate: true }),
          task('readonly', { name: 'readonly' }),
          task('reviewer', { name: 'reviewer' }),
          responseEnded('ToolUse'),
        ),
    ])

    const events = await runCaptain(provider, captain, [], submitAndRead('Research it.'))

    expect(
      events.flatMap((event) =>
        event._tag === 'TaskDelegated' ? [{ call: event.toolCallId, role: event.role }] : [],
      ),
    ).toMatchObject([
      { call: 'readonly', role: { name: 'readonly', readOnly: true } },
      { call: 'reviewer', role: { name: 'reviewer', readOnly: true } },
    ])

    const refused = expect.stringContaining(cannotWrite)

    expect(
      Object.fromEntries(
        events.flatMap((event) =>
          event._tag === 'ToolCallFinished' && event.outcome._tag === 'Failed'
            ? [[event.toolCallId, event.outcome.message]]
            : [],
        ),
      ),
    ).toEqual({
      unnamed: refused,
      worker: refused,
      fixer: refused,
      isolated: 'A captain cannot isolate a worker, because its workers only read. Omit isolate.',
      'isolated-fixer': refused,
    })

    const delegate = provider.requestAt(0).tools.find(({ name }) => name === 'delegate')

    expect(delegate?.inputSchema).toMatchObject({ required: ['task', 'name'] })
    expect(JSON.stringify(delegate)).not.toContain('isolate')
    expect(delegate?.description).not.toContain('has your work tools')
  },
)

const build = ToolCallId.make('build')
const worker = ThreadId.make('build-worker')

const savedTask = (role: WorkerRole | undefined, open: boolean): ReadonlyArray<ThreadEventData> => [
  ...parkedRun({}, { build: 'Check the build.' }).map((event) =>
    event._tag === 'TaskDelegated' && role ? { ...event, role } : event,
  ),
  ...(open
    ? [
        {
          _tag: 'TaskAsked',
          runId: savedRun,
          toolCallId: build,
          questions: [{ question: 'Which one?', field: 'ShortText', options: [] }],
        } as const,
      ]
    : [{ _tag: 'TaskFinished', runId: savedRun, toolCallId: build } as const]),
  {
    _tag: 'ToolCallFinished',
    runId: savedRun,
    toolCallId: build,
    outcome: { _tag: 'Completed', content: 'Which one?' },
  },
  ...(open ? [] : [{ _tag: 'RunEnded', runId: savedRun } as const]),
]

const message = () =>
  Stream.make(
    toolCall('message_worker', 'message', { worker, text: 'The first.' }),
    responseEnded('ToolUse'),
  )

const halt = () =>
  Stream.make(toolCall('stop_worker', 'halt', { worker }), responseEnded('ToolUse'))

const resume = (open: boolean) =>
  open
    ? Effect.gen(function* () {
        yield* (yield* AgentLoop).run(thread)

        return yield* (yield* ThreadStore).read(thread)
      })
    : submitAndRead('Ask it again.')

const messageSaved = (
  provider: ReturnType<typeof scriptedProvider>,
  role: WorkerRole | undefined,
  open: boolean,
  captain: CaptainRole,
) =>
  runCaptain(
    provider,
    captain,
    [],
    Effect.gen(function* () {
      yield* (yield* ThreadStore).appendBatch(thread, savedTask(role, open))

      return yield* resume(open)
    }),
  )

const writers = [
  ['an open task without a saved role', undefined, true],
  ['a new task without a saved role', undefined, false],
  ['an open task of a writing role', { name: 'fixer', readOnly: false }, true],
  ['a new task of a writing role', { name: 'fixer', readOnly: false }, false],
] as const

test.each(roles.flatMap((captain) => writers.map((writer) => [captain, ...writer] as const)))(
  '%s: cannot message %s',
  async (captain, _name, role, open) => {
    const provider = scriptedProvider([message, stop])

    const events = await messageSaved(provider, role, open, captain)

    expect(events.filter(({ _tag }) => _tag === 'TaskDelegated')).toHaveLength(1)
    expect(events.some(({ _tag }) => _tag === 'WorkerMessaged')).toBe(false)
    expect(failures(provider.requestAt(1)).message).toContain(cannotWrite)
  },
)

test('a captain can stop a worker that can write', async () => {
  const provider = scriptedProvider([halt, stop])

  const events = await messageSaved(provider, undefined, true, 'Appointed')

  expect(events.some((event) => event._tag === 'TaskFinished')).toBe(true)

  expect(printed(provider.requestAt(1), 'halt')).toContain(
    'Stop requested for worker build-worker. Its task is closed.',
  )
})

test.each([
  ['an open task', true, 'WorkerMessaged'],
  ['a new task', false, 'TaskDelegated'],
] as const)('a captain messages a read-only worker about %s', async (_name, open, tag) => {
  const events = await messageSaved(
    scriptedProvider([message]),
    { name: 'readonly', readOnly: true },
    open,
    'Appointed',
  )

  expect(
    events.filter((event) => event._tag === tag && event.toolCallId === 'message'),
  ).toHaveLength(1)
})

test('a prebuilt catalog gives a captain no tool outside its list', () => {
  const watch = recording([], 'watch')
  const narrow = { ...watch.definition, description: 'Watch without a command' }

  const registry = ToolRegistry.make([
    recording([], 'read'),
    recording([], 'exec_command'),
    { ...watch, forCaptain: { ...watch, definition: narrow } },
  ])

  const prebuilt = codeModeCatalog(registry.definitions, [stubModel])

  const catalog = loopCatalog(registry, { captain: 'Appointed' }, [stubModel], () => prebuilt)
  const delegate = catalog.coordinator.find(({ name }) => name === 'delegate')

  expect(catalog.cellTools.map(({ name }) => name)).toEqual(['read', 'watch'])
  expect(catalog.cellTools[1]?.help).toContain('Watch without a command')
  expect(Option.isNone(catalog.workTools(registry).get('exec_command'))).toBe(true)
  expect(JSON.stringify(delegate)).not.toContain('isolate')
})
