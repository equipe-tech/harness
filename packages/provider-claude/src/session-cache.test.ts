import { beforeAll, describe, expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest, ProviderError, ProviderEvent } from '@harness/agent-loop/model-provider'
import { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, FileSystem, Layer, Option, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'

import {
  assistant,
  definition,
  outcome,
  readEvents,
  request,
  stubCommand,
  stubLayer,
  toolResponse,
  user,
  withStubLog,
} from './provider-claude.fixture.ts'
import { makeClaudeLayers, makeClaudeSessionPool } from './provider-claude.ts'
import { accountKey } from './recorded-account.ts'

const next = (previous: ModelRequest, answer: string, patch: Partial<ModelRequest> = {}) =>
  request(
    [
      ...previous.messages,
      assistant(previous, [{ _tag: 'AssistantText', text: answer }]),
      user('follow-up'),
    ],
    { threadId: previous.threadId, ...patch },
  )

const at = (id: string) => request([user('follow-up')], { threadId: ThreadId.make(id) })

const hasText = (events: ReadonlyArray<ProviderEvent>, text: string) =>
  events.some(
    (event) =>
      event._tag === 'ItemClosed' &&
      event.item._tag === 'AssistantText' &&
      event.item.text === text,
  )

const observeChildren = () => {
  const children: Array<{
    readonly child: ChildProcessSpawner.ChildProcessHandle
    readonly promptFile: string | undefined
  }> = []

  const platform = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const real = yield* ChildProcessSpawner.ChildProcessSpawner

      return ChildProcessSpawner.make((command) =>
        real.spawn(command).pipe(
          Effect.tap((child) =>
            Effect.sync(() => {
              if (
                ChildProcess.isStandardCommand(command) &&
                !command.args.includes('--version') &&
                !command.args.includes('auth')
              ) {
                const promptFile = command.args[command.args.indexOf('--system-prompt-file') + 1]

                children.push({
                  child,
                  promptFile: typeof promptFile === 'string' ? promptFile : undefined,
                })
              }
            }),
          ),
        ),
      )
    }),
  ).pipe(Layer.provideMerge(BunServices.layer))

  const launchAt = (index: number) =>
    Effect.sync(() => {
      const child = children[index]

      if (!child) {
        throw new Error(`No Claude child at index ${index}.`)
      }

      return child
    })

  const provide = Effect.provide(stubLayer({}, platform))

  const run = <A, E>(scenario: Effect.Effect<A, E, ModelProvider>) =>
    Effect.runPromise(scenario.pipe(provide, Effect.timeout('30 seconds')))

  return {
    childAt: (index: number) => Effect.map(launchAt(index), ({ child }) => child),
    platform,
    launchAt,
    provide,
    run,
  }
}

const signatureChange = (patch: Partial<ModelRequest>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const first = at('signature')

      yield* readEvents(first)

      return yield* readEvents(next(first, 'turn 1', patch))
    }).pipe(Effect.provide(stubLayer())),
  )

const readTurn = (input: ModelRequest) =>
  Effect.map(readEvents(input), (events) => {
    const closed = events.find((event) => event._tag === 'ItemClosed')

    if (closed?.item._tag !== 'AssistantText') {
      throw new Error('Expected the Claude fixture to report its turn.')
    }

    return closed.item.text
  })

const accountSwitch = () =>
  withStubLog((log) => {
    const directory = dirname(log)

    const signIn = (email: string) =>
      Effect.promise(() => Bun.write(join(directory, 'stub-email'), email))

    const first = 'first@example.com'
    const second = 'second@example.com'

    return Effect.gen(function* () {
      yield* signIn(first)

      const initial = at('account')
      const original = yield* readTurn(initial)

      yield* signIn(second)

      const changed = next(initial, original)
      const switchedDefault = yield* readTurn(changed)

      const bound = next(changed, switchedDefault, {
        account: Option.some(accountKey(second, 'stub-org')),
      })

      const reused = yield* readTurn(bound)

      yield* signIn(first)

      const switchedExplicit = yield* readTurn(
        next(bound, reused, { account: Option.some(accountKey(first, 'stub-org')) }),
      )

      return { original, switchedDefault, reused, switchedExplicit }
    }).pipe(
      Effect.provide(
        stubLayer({
          accountsDirectory: join(directory, 'accounts'),
          env: { CLAUDE_CONFIG_DIR: directory, STUB_LOG: log },
        }),
      ),
      Effect.timeout('30 seconds'),
      Effect.runPromise,
    )
  })

const interruptedProcess = () => {
  const { launchAt, run } = observeChildren()

  return run(
    Effect.gen(function* () {
      const provider = yield* ModelProvider

      yield* provider.stream(request([user('hang')])).pipe(Stream.take(1), Stream.runDrain)

      const { child, promptFile } = yield* launchAt(0)

      if (!promptFile) {
        throw new Error('Expected a scoped Claude prompt file.')
      }

      return {
        running: yield* child.isRunning,
        promptExists: yield* Effect.promise(() => Bun.file(promptFile).exists()),
      }
    }),
  )
}

const busyThread = () => {
  const { run } = observeChildren()

  return run(
    Effect.gen(function* () {
      const provider = yield* ModelProvider
      const started = yield* Deferred.make<void>()
      const first = request([user('hang')])

      const fiber = yield* provider.stream(first).pipe(
        Stream.tap(() => Deferred.succeed(started, undefined)),
        Stream.runDrain,
        Effect.forkChild,
      )

      yield* Deferred.await(started)

      const error = yield* readEvents(first).pipe(Effect.flip)

      yield* Fiber.interrupt(fiber)

      return error
    }),
  )
}

const deadProcess = () => {
  const { childAt, run } = observeChildren()

  return run(
    Effect.gen(function* () {
      const first = at('dead')

      yield* readEvents(first)

      const child = yield* childAt(0)

      yield* child.kill({ killSignal: 'SIGKILL' })

      yield* Effect.exit(child.exitCode)

      return yield* readEvents(next(first, 'turn 1'))
    }),
  )
}

const expiry = () => {
  const { childAt, provide } = observeChildren()

  return Effect.runPromise(
    Effect.gen(function* () {
      const first = at('expiry')

      yield* TestClock.withLive(readEvents(first))

      const child = yield* childAt(0)

      yield* TestClock.adjust('59 minutes')

      const before = yield* child.isRunning

      yield* TestClock.adjust('1 minute')

      yield* Effect.exit(child.exitCode)

      return { before, followUp: yield* TestClock.withLive(readEvents(next(first, 'turn 1'))) }
    }).pipe(provide, Effect.provide(TestClock.layer()), Effect.timeout('30 seconds')),
  )
}

const capacity = () => {
  const { childAt, run } = observeChildren()

  return run(
    Effect.gen(function* () {
      const first = at('first')
      const second = at('second')

      yield* Effect.forEach([first, second, at('third'), at('fourth')], readEvents, {
        discard: true,
      })

      const reused = next(first, 'turn 1')

      yield* readEvents(reused)

      yield* readEvents(at('fifth'))

      const oldest = yield* childAt(1)
      const recent = yield* childAt(0)

      return { oldest: yield* oldest.isRunning, recent: yield* recent.isRunning }
    }),
  )
}

test('reuses only the parked process of the same directory after rebuilding a run provider', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const first = yield* fs.makeTempDirectoryScoped()
    const second = yield* fs.makeTempDirectoryScoped()
    const sessionPool = makeClaudeSessionPool(yield* Effect.scope)
    const layers = yield* makeClaudeLayers({ ...stubCommand, sessionPool })
    const initial = at('same')
    const follow = next(initial, 'turn 1')

    expect(yield* Effect.provide(readTurn(initial), layers(first))).toBe('turn 1')
    expect(yield* Effect.provide(readTurn(initial), layers(second))).toBe('turn 1')

    expect(yield* Effect.provide(readTurn(follow), layers(first, makeClaudeSessionPool()))).toBe(
      'turn 1',
    )

    expect(yield* Effect.provide(readTurn(follow), layers(first))).toBe('turn 2')
    expect(yield* Effect.provide(readTurn(follow), layers(second))).toBe('turn 2')
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

test('limits idle processes across directories while preserving a tool handoff and recent turns', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { childAt, platform } = observeChildren()
    const sessionPool = makeClaudeSessionPool()

    const directory = Effect.gen(function* () {
      const cwd = yield* fs.makeTempDirectoryScoped()
      const context = yield* Layer.build(stubLayer({ cwd, sessionPool }, platform))

      return (input: ModelRequest) => Effect.provideContext(readTurn(input), context)
    })

    const held = request([user('tool')])
    const tool = yield* Layer.build(stubLayer({ sessionPool }, platform))

    yield* Effect.provideContext(readEvents(held), tool)

    const first = yield* directory
    const second = yield* directory
    const third = yield* directory
    const recent = at('recent')
    const oldest = at('oldest')
    const another = at('another')

    yield* first(recent)

    yield* first(oldest)

    yield* first(another)

    yield* Effect.forEach(['four', 'five', 'six'], (name) => second(at(name)))

    yield* Effect.forEach(['seven', 'eight'], (name) => third(at(name)))

    const layers = yield* makeClaudeLayers({ ...stubCommand, sessionPool }).pipe(
      Effect.provide(platform),
    )

    const naming = layers(yield* fs.makeTempDirectoryScoped(), makeClaudeSessionPool())

    expect(yield* Effect.provide(readTurn(at('title')), naming)).toBe('turn 1')
    expect(yield* first(next(recent, 'turn 1'))).toBe('turn 2')

    yield* third(at('nine'))

    expect(yield* first(next(another, 'turn 1'))).toBe('turn 2')
    expect(yield* first(next(oldest, 'turn 1'))).toBe('turn 1')

    const evicted = yield* childAt(2)
    const retained = yield* childAt(1)

    expect(yield* evicted.isRunning).toBe(false)
    expect(yield* retained.isRunning).toBe(true)

    const follow = request([
      ...held.messages,
      assistant(held, [toolResponse(0)]),
      outcome(0, 'held result'),
    ])

    expect(yield* Effect.provideContext(readTurn(follow), tool)).toBe(
      '[{"id":"mcp-10","value":"held result","failed":false}]',
    )
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

const accountAfterVersion = (checked: Deferred.Deferred<void>) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) => {
      let firstAccount = true

      return ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (ChildProcess.isStandardCommand(command)) {
            if (command.args.includes('--version')) {
              yield* Effect.addFinalizer(() => Deferred.succeed(checked, undefined))
            }

            if (firstAccount && command.args.includes('auth')) {
              firstAccount = false

              yield* Deferred.await(checked)
            }
          }

          return yield* spawner.spawn(command)
        }),
      )
    }),
  ).pipe(Layer.provideMerge(BunServices.layer))

const versionRetry = () =>
  withStubLog((path) => {
    const checked = Deferred.makeUnsafe<void>()
    const versionFile = `${path}.version`

    return Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.promise(() => Bun.write(versionFile, '0.1.0'))

        const missing = yield* readEvents(
          request([user('follow-up')], { account: Option.some('removed-account') }),
        ).pipe(Effect.flip)

        const completed = yield* Deferred.isDone(checked)
        const launched = yield* Effect.promise(() => Bun.file(path).exists())
        const before = yield* readEvents(at('version')).pipe(Effect.flip)

        yield* Effect.promise(() => Bun.write(versionFile, '2.1.332'))

        const after = yield* readEvents(at('version'))

        yield* Effect.promise(() => Bun.write(versionFile, '0.1.0'))

        return {
          missing,
          completed,
          launched,
          before,
          after,
          cached: yield* readEvents(at('cached-version')),
        }
      }).pipe(
        Effect.provide(
          stubLayer(
            {
              accountsDirectory: dirname(path),
              env: { STUB_VERSION_FILE: versionFile, STUB_LOG: path },
            },
            accountAfterVersion(checked),
          ),
        ),
      ),
    )
  })

describe('launch settings', () => {
  let responses: ReadonlyArray<ReadonlyArray<ProviderEvent>>

  beforeAll(async () => {
    responses = await Promise.all([
      signatureChange({ systemPrompt: 'A different system prompt' }),
      signatureChange({ thinking: 'medium' }),
      signatureChange({ tools: [{ ...definition, description: 'A new schema description' }] }),
    ])
  })

  test('starts a new process when the system prompt changes', () => {
    expect(hasText(responses[0] ?? [], 'turn 1')).toBe(true)
  })

  test('starts a new process when the thinking level changes', () => {
    expect(hasText(responses[1] ?? [], 'turn 1')).toBe(true)
  })

  test('starts a new process when tool definitions change', () => {
    expect(hasText(responses[2] ?? [], 'turn 1')).toBe(true)
  })
})

test('reuses the same Claude account but replaces the process when the sign-in changes in place', async () => {
  const { output, log } = await accountSwitch()

  expect(output).toEqual({
    original: 'turn 1',
    switchedDefault: 'turn 1',
    reused: 'turn 2',
    switchedExplicit: 'turn 1',
  })

  expect(log.match(/"launch":/g)).toHaveLength(3)
})

describe('active process', () => {
  let interrupted: Awaited<ReturnType<typeof interruptedProcess>>
  let busy: ProviderError

  beforeAll(async () => {
    const results = await Promise.all([interruptedProcess(), busyThread()])

    interrupted = results[0]

    busy = results[1]
  })

  test('closes the child and removes its prompt before an interrupted stream returns', () => {
    expect(interrupted).toEqual({ running: false, promptExists: false })
  })

  test('reports a second stream on a busy thread as a conflict', () => {
    expect(busy.reason).toBe('ThreadBusy')
  })
})

describe('parked process', () => {
  let recovered: ReadonlyArray<ProviderEvent>
  let idle: Awaited<ReturnType<typeof expiry>>
  let lru: Awaited<ReturnType<typeof capacity>>

  beforeAll(async () => {
    const results = await Promise.all([deadProcess(), expiry(), capacity()])

    recovered = results[0]

    idle = results[1]

    lru = results[2]
  })

  test('starts a new process when a parked child dies', () => {
    expect(hasText(recovered, 'turn 1')).toBe(true)
  })

  test('closes an idle child and starts a replacement after expiration', () => {
    expect(idle.before).toBe(true)
    expect(hasText(idle.followUp, 'turn 1')).toBe(true)
  })

  test('evicts the least recently used child rather than the first one launched', () => {
    expect(lru).toEqual({ oldest: false, recent: true })
  })
})

describe('CLI version', () => {
  let version: Awaited<ReturnType<typeof versionRetry>>['output']

  beforeAll(async () => {
    version = (await versionRetry()).output
  })

  test('reports a missing account after the incompatible CLI check finishes without starting a session', () => {
    expect(version.completed).toBe(true)
    expect(version.missing.reason).toBe('AccountChanged')
    expect(version.launched).toBe(false)
  })

  test('retries a failed CLI version check and retains a successful check', () => {
    expect(version.before.reason).toBe('ProviderUnavailable')
    expect(hasText(version.after, 'turn 1')).toBe(true)
    expect(hasText(version.cached, 'turn 1')).toBe(true)
  })
})
