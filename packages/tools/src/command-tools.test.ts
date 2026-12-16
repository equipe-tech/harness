import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider, ModelSettings } from '@harness/agent-loop/model-provider'
import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { makeToolPipeline } from '@harness/agent-loop/tool-pipeline'
import { ToolRegistry, ToolStopped, ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import type { Tool, ToolStop } from '@harness/agent-loop/tool-registry'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { rgPath } from '@vscode/ripgrep'
import { Deferred, Effect, Fiber, FileSystem, Layer, Schema, Stream, TxReentrantLock } from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { CommandOutput } from './command-output.ts'
import { sessionToPrune } from './command-session-order.ts'
import { CommandSessions } from './command-sessions.ts'
import { makeCommandTools } from './command-tools.ts'
import { call, end } from './provider-events.test-utils.ts'
import { read } from './read.ts'
import { pollUntil } from './state-poll.test-utils.ts'

const hangGuard = Effect.timeout('30 seconds')

const threadId = ThreadId.make('commands')

const context = {
  threadId,
  runId: RunId.make('run'),
  toolCallId: ToolCallId.make('call'),
  workingDirectory: process.cwd(),
}

const commandLayer = CommandSessions.layer.pipe(Layer.provide(BunServices.layer))

const run = <A, E>(effect: Effect.Effect<A, E, CommandSessions>) =>
  Effect.runPromise(effect.pipe(Effect.provide(commandLayer), hangGuard))

const shell = { shell: '/bin/sh', login: false }

const stopAt = (ready: Effect.Effect<void>): ToolStop => ({
  requested: ready.pipe(Effect.as('Interrupt')),
  commit: (start) => Effect.uninterruptible(Effect.suspend(start)),
})

const stopNow = stopAt(Effect.void)

const toolResult = (request: ModelRequest, id: string) => {
  const result = request.messages.find(
    (message) => message._tag === 'ToolResult' && message.toolCallId === id,
  )

  return result?._tag === 'ToolResult' && result.outcome._tag === 'Completed'
    ? Schema.decodeUnknownSync(Schema.String)(result.outcome.content)
    : undefined
}

const withDirectory = async <A>(body: (directory: string) => Promise<A>) => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-command-tools-'))

  try {
    return await body(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('returns exit codes and combines stdout and stderr', () =>
  run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions

      const result = yield* sessions.exec(
        { ...shell, cmd: 'printf out; printf err >&2; exit 7' },
        context,
      )

      expect(result).toMatchObject({ _tag: 'Exited', exitCode: 7, originalTokenCount: 2 })
      expect(['outerr', 'errout']).toContain(result.output)

      const signalled = yield* sessions.exec({ ...shell, cmd: 'kill -TERM $$' }, context)

      expect(signalled).toMatchObject({ _tag: 'Exited', exitCode: 143 })
    }),
  ))

const marker = (cwd: string, name: string) =>
  pollUntil(
    Effect.promise(() => Bun.file(join(cwd, name)).exists()),
    (exists) => exists,
  ).pipe(Effect.asVoid)

const sessionId = (result: Effect.Success<ReturnType<typeof CommandSessions.Service.exec>>) => {
  if (result._tag !== 'Running') {
    throw new Error('Expected a running command session.')
  }

  return result.sessionId
}

test('delivers stdin, polls only unread output, and collects the final exit once', () =>
  withDirectory(async (cwd) => {
    await run(
      Effect.gen(function* () {
        const sessions = yield* CommandSessions
        const working = { ...context, workingDirectory: cwd }

        const launched = yield* sessions.exec(
          {
            ...shell,
            stream_stdin: true,
            cmd: 'printf "first\\n"; : > first; read one; printf "middle:%s\\n" "$one"; : > middle; read two; printf "last:%s\\n" "$two"; exit 23',
          },
          working,
          stopAt(marker(cwd, 'first')),
        )

        const session_id = sessionId(launched)

        const wrote = yield* sessions.write(
          { session_id, chars: 'one\n', yield_time_ms: 30_000 },
          working,
          stopAt(marker(cwd, 'middle')),
        )

        const polled = yield* sessions.write({ session_id, chars: '' }, working, stopNow)

        const result = yield* sessions.write(
          { session_id, chars: 'two\n', yield_time_ms: 30_000 },
          working,
        )

        expect(wrote).toMatchObject({ _tag: 'Running', sessionId: session_id })
        expect(polled).toMatchObject({ _tag: 'Running', sessionId: session_id })
        expect(result).toMatchObject({ _tag: 'Exited', exitCode: 23 })

        expect(launched.output + wrote.output + polled.output + result.output).toBe(
          'first\nmiddle:one\nlast:two\n',
        )

        const collected = yield* Effect.flip(sessions.write({ session_id }, working))

        expect(collected.message).toBe(`Unknown session ID ${session_id}.`)
      }),
    )
  }))

test('rejects input without stdin streaming but still polls and collects the interrupted command', () =>
  withDirectory(async (cwd) => {
    await run(
      Effect.gen(function* () {
        const sessions = yield* CommandSessions
        const working = { ...context, workingDirectory: cwd }

        const launched = yield* sessions.exec(
          {
            ...shell,
            cmd: `mkfifo gate && exec 3<>gate; trap 'exit 17' INT; : > ready; read line <&3`,
          },
          working,
          stopAt(marker(cwd, 'ready')),
        )

        const session_id = sessionId(launched)

        const rejected = yield* Effect.flip(
          sessions.write({ session_id, chars: 'text\n' }, working),
        )

        expect(rejected._tag).toBe('ToolFailure')
        expect(rejected.message).toContain('stream_stdin: true')
        expect(rejected.message).toContain('tty: true')

        const polled = yield* sessions.write({ session_id }, working, stopNow)

        expect(polled).toMatchObject({ _tag: 'Running', sessionId: session_id })

        const exited = yield* sessions.write(
          { session_id, chars: '\u0003', yield_time_ms: 30_000 },
          working,
        )

        expect(exited).toMatchObject({ _tag: 'Exited', exitCode: 17 })
      }),
    )
  }))

test('pty supports terminal programs and returns their process exit', () =>
  withDirectory(async (cwd) => {
    await run(
      Effect.gen(function* () {
        const sessions = yield* CommandSessions
        const working = { ...context, workingDirectory: cwd }

        const launched = yield* sessions.exec(
          {
            ...shell,
            cmd: 'test -t 0 && test -t 1 || exit 8; stty -echo; : > ready; read value; printf "received:%s\\n" "$value"; exit 9',
            tty: true,
          },
          working,
          stopAt(marker(cwd, 'ready')),
        )

        const result = yield* sessions.write(
          { session_id: sessionId(launched), chars: 'terminal\n', yield_time_ms: 30_000 },
          working,
        )

        expect(result).toMatchObject({
          _tag: 'Exited',
          exitCode: 9,
          output: 'received:terminal\r\n',
        })
      }),
    )
  }))

test('sends SIGINT for U+0003 in pipe mode', () =>
  withDirectory(async (cwd) => {
    await run(
      Effect.gen(function* () {
        const sessions = yield* CommandSessions
        const working = { ...context, workingDirectory: cwd }

        const launched = yield* sessions.exec(
          {
            ...shell,
            stream_stdin: true,
            cmd: `trap 'printf SIGINT; exit 17' INT; : > ready; read line; exit 18`,
          },
          working,
          stopAt(marker(cwd, 'ready')),
        )

        const exited = yield* sessions.write(
          { session_id: sessionId(launched), chars: '\u0003', yield_time_ms: 30_000 },
          working,
        )

        expect(exited).toMatchObject({ _tag: 'Exited', exitCode: 17, output: 'SIGINT' })
      }),
    )
  }))

test('caps output at both ends and preserves UTF-8 boundaries beyond the buffer capacity', () =>
  run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions

      const result = yield* sessions.exec(
        {
          ...shell,
          cmd: 'printf "a📘"; head -c 1200000 /dev/zero; printf "📘z"',
          max_output_tokens: 2,
        },
        context,
      )

      expect(result).toMatchObject({
        _tag: 'Exited',
        exitCode: 0,
        output: 'a…300001 tokens truncated…z',
        originalTokenCount: 300_003,
      })
    }),
  ))

test('does not expose a session to another thread and can close one thread', () =>
  run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions

      const launched = yield* sessions.exec(
        {
          ...shell,
          stream_stdin: true,
          cmd: 'read value; printf "%s" "$value"',
          yield_time_ms: 250,
        },
        context,
        stopNow,
      )

      if (launched._tag !== 'Running') {
        throw new Error('Command did not yield.')
      }

      const session_id = launched.sessionId
      const otherContext = { ...context, threadId: ThreadId.make('other') }

      const unknown = yield* Effect.flip(
        sessions.write({ session_id, chars: 'other\n' }, otherContext),
      )

      expect(unknown.message).toBe(`Unknown session ID ${session_id}.`)

      yield* sessions.closeThread(threadId)

      const closed = yield* Effect.flip(sessions.write({ session_id }, context))

      expect(closed.message).toBe(`Unknown session ID ${session_id}.`)
    }),
  ))

const withGrandchild = (
  exercise: (fixture: {
    readonly working: typeof context
    readonly connected: Deferred.Deferred<void>
    readonly disconnected: Deferred.Deferred<void>
    readonly command: string
  }) => Promise<void>,
) =>
  withDirectory(async (cwd) => {
    const connected = Deferred.makeUnsafe<void>()
    const disconnected = Deferred.makeUnsafe<void>()

    const listener = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data: () => undefined,
        open: () => {
          Deferred.doneUnsafe(connected, Effect.void)
        },
        close: () => {
          Deferred.doneUnsafe(disconnected, Effect.void)
        },
      },
    })

    try {
      await writeFile(
        join(cwd, 'grandchild.js'),
        `await Bun.connect({hostname: '127.0.0.1', port: ${listener.port}, socket: {data() {}, close() {process.exit(0)}}});`,
      )

      await exercise({
        working: { ...context, workingDirectory: cwd },
        connected,
        disconnected,
        command: `${JSON.stringify(process.execPath)} grandchild.js`,
      })
    } finally {
      listener.stop(true)
    }
  })

test.each([false, true])('layer teardown disconnects a live grandchild, tty=%s', (tty) =>
  withGrandchild(async ({ working, connected, disconnected, command }) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sessions = yield* CommandSessions

        const launched = yield* sessions.exec(
          { ...shell, cmd: `sh -c '${command} & wait' & wait`, tty },
          working,
          stopAt(Deferred.await(connected)),
        )

        expect(launched._tag).toBe('Running')
        expect(Deferred.isDoneUnsafe(disconnected)).toBe(false)
      }).pipe(
        Effect.provide(commandLayer),
        Effect.andThen(Deferred.await(disconnected)),
        hangGuard,
      ),
    )
  }),
)

test('shell exit kills background jobs without waiting for layer teardown', () =>
  withGrandchild(async ({ working, connected, disconnected, command }) => {
    await run(
      Effect.gen(function* () {
        const sessions = yield* CommandSessions

        const launched = yield* sessions.exec(
          { ...shell, stream_stdin: true, cmd: `${command} & read line; exit 7` },
          working,
          stopAt(Deferred.await(connected)),
        )

        const exited = yield* sessions.write(
          { session_id: sessionId(launched), chars: 'exit\n', yield_time_ms: 30_000 },
          working,
        )

        expect(exited).toMatchObject({ _tag: 'Exited', exitCode: 7 })

        yield* Deferred.await(disconnected)
      }),
    )
  }))

test('a write rejected before commit does not send any characters', async () => {
  const { stopped, exited } = await run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions

      const launched = yield* sessions.exec(
        { ...shell, stream_stdin: true, cmd: 'read line; printf "%s" "$line"' },
        context,
        stopNow,
      )

      const session_id = sessionId(launched)

      const stopped = yield* Effect.flip(
        sessions.write({ session_id, chars: 'unwanted\n' }, context, {
          requested: Effect.succeed('Cancel'),
          commit: () => Effect.fail(new ToolStopped({ reason: 'Cancel' })),
        }),
      )

      const exited = yield* sessions.write(
        { session_id, chars: 'expected\n', yield_time_ms: 30_000 },
        context,
      )

      return { stopped, exited }
    }),
  )

  expect(stopped).toMatchObject({ _tag: 'ToolStopped', reason: 'Cancel' })
  expect(exited).toMatchObject({ _tag: 'Exited', exitCode: 0, output: 'expected' })
})

test('prunes the least recently used session when a thread reaches 64', () =>
  run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions

      const launch = Effect.gen(function* () {
        const result = yield* sessions.exec(
          { ...shell, stream_stdin: true, cmd: 'read text; printf "%s" "$text"' },
          context,
          stopNow,
        )

        if (result._tag !== 'Running') {
          throw new Error('Command did not yield.')
        }

        return result.sessionId
      })

      const background = yield* sessions.startBackground(
        { command: 'exec tail -f /dev/null' },
        context,
        () => Effect.void,
      )

      const first = yield* launch
      const second = yield* launch

      yield* Effect.repeat(launch, { times: 61 })

      yield* sessions.write({ session_id: first }, context, stopNow)

      yield* launch

      const pruned = yield* Effect.flip(sessions.write({ session_id: second }, context, stopNow))

      expect(pruned.message).toBe(`Unknown session ID ${second}.`)
      expect((yield* sessions.sessionIds(threadId)).has(background.id)).toBe(true)
      expect(sessions.background.list(threadId)).toMatchObject([{ id: background.id }])
      expect(sessions.background.stop(threadId, first)).toBeUndefined()

      const retained = yield* sessions.write(
        { session_id: first, chars: 'retained\n', yield_time_ms: 30_000 },
        context,
      )

      expect(retained).toMatchObject({ _tag: 'Exited', exitCode: 0, output: 'retained' })
    }),
  ))

test('searches the working directory when rg receives no path and still supports shell pipelines', () =>
  withDirectory(async (workingDirectory) => {
    await writeFile(join(workingDirectory, 'sample.txt'), 'needle\n')

    await run(
      Effect.gen(function* () {
        const sessions = yield* CommandSessions

        const result = yield* sessions.exec(
          {
            ...shell,
            cmd: 'rg -n needle --glob "*.txt" && printf "piped\\n" | rg piped',
            yield_time_ms: 1000,
          },
          { ...context, workingDirectory },
        )

        expect(result).toMatchObject({
          _tag: 'Exited',
          exitCode: 0,
          output: 'sample.txt:1:needle\npiped\n',
        })
      }),
    )
  }))

test('puts the bundled rg first even when login startup replaces PATH', () =>
  withDirectory(async (cwd) => {
    const startup = join(cwd, 'startup')

    await writeFile(startup, 'export PATH=/no/other/binaries\n')

    const layer = CommandSessions.layerWithEnvironment({
      ...process.env,
      PATH: '/no/other/binaries',
      BASH_ENV: startup,
    }).pipe(Layer.provide(BunServices.layer))

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const sessions = yield* CommandSessions

        return yield* sessions.exec(
          { shell: '/bin/bash', cmd: 'command -v rg; rg --version' },
          context,
        )
      }).pipe(Effect.provide(layer)),
    )

    expect(result).toMatchObject({ _tag: 'Exited', exitCode: 0 })
    expect(result.output.split('\n')).toContain(rgPath)
    expect(result.output).toMatch(/^ripgrep \d+/m)
  }))

const loopLayer = (
  cwd: string,
  stream: (request: ModelRequest) => Stream.Stream<ProviderEvent>,
  directories = ToolWorkingDirectory.layer(cwd),
  commands = commandLayer,
) =>
  AgentLoop.layer.pipe(
    Layer.provide(QuotaLedger.discard),
    Layer.provideMerge([
      Layer.succeed(ModelProvider, { models: [], stream }),
      Layer.succeed(ModelSettings, {
        model: 'fixture',
        thinking: 'off',
        speed: 'standard',
        systemPrompt: 'Run a test command.',
      }),
      directories,
      ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
      Layer.effect(ToolRegistry, makeCommandTools.pipe(Effect.map(ToolRegistry.make))).pipe(
        Layer.provide(commands),
      ),
    ]),
    Layer.provideMerge(ThreadStore.sqlite(':memory:')),
  )

test('does not launch a command whose working directory resolves after an interrupt', () =>
  withDirectory(async (cwd) => {
    const resolving = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    let requests = 0

    const layer = loopLayer(
      cwd,
      () =>
        requests++ === 0
          ? Stream.make(
              call('exec', 'exec', {
                code: 'await tools.exec_command({ shell: "/bin/sh", login: false, cmd: ": > launched" })',
              }),
              end('ToolUse'),
            )
          : Stream.make(end('Completed')),
      Layer.succeed(ToolWorkingDirectory, {
        forThread: () =>
          Deferred.succeed(resolving, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(cwd),
          ),
      }),
    )

    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.submit(threadId, 'Start a command.', 'Interrupt')

        const running = yield* Effect.forkScoped(loop.run(threadId))

        yield* Deferred.await(resolving)

        yield* loop.submit(threadId, 'Do not start it.', 'Interrupt')

        yield* Deferred.succeed(release, undefined)

        yield* Fiber.join(running)

        return yield* store.read(threadId)
      }).pipe(Effect.scoped, Effect.provide(layer), hangGuard),
    )

    expect(
      events.flatMap((event) =>
        event._tag === 'ToolCallStarted' ||
        event._tag === 'ToolCallFinished' ||
        event._tag === 'CellStarted'
          ? [event._tag]
          : [],
      ),
    ).toEqual(['ToolCallStarted', 'ToolCallFinished'])

    expect(events.find(({ _tag }) => _tag === 'ToolCallFinished')).toMatchObject({
      toolCallId: 'exec',
      outcome: { _tag: 'Cancelled' },
    })

    expect(await Bun.file(join(cwd, 'launched')).exists()).toBe(false)
  }))

test.each(['resolves its working directory', 'checks its workdir'] as const)(
  'does not launch a nested command that %s after an interrupt',
  (hold) =>
    withDirectory(async (cwd) => {
      const resolving = Deferred.makeUnsafe<void>()
      const release = Deferred.makeUnsafe<void>()
      const requests: Array<ModelRequest> = []
      let resolutions = 0

      const held = Deferred.succeed(resolving, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      )

      const stream = (request: ModelRequest) => {
        requests.push(request)

        const launched = toolResult(request, 'exec')

        if (launched === undefined) {
          return Stream.make(
            call('exec', 'exec', {
              code: [
                'await tools.exec_command({ shell: "/bin/sh", login: false, cmd: ": > launched" })',
                '  .catch((error) => text(String(error)));',
              ].join('\n'),
            }),
            end('ToolUse'),
          )
        }

        const cell = /^Script running with cell ID (\S+)$/.exec(launched)?.[1]

        if (cell !== undefined && toolResult(request, 'collect') === undefined) {
          return Stream.make(
            call('wait', 'collect', { cell_id: cell, yield_time_ms: 30_000 }),
            end('ToolUse'),
          )
        }

        return Stream.make(end('Completed'))
      }

      const layer = loopLayer(
        cwd,
        stream,
        Layer.succeed(ToolWorkingDirectory, {
          forThread: () =>
            hold === 'resolves its working directory' && resolutions++ > 0
              ? held.pipe(Effect.as(cwd))
              : Effect.succeed(cwd),
        }),
        CommandSessions.layer.pipe(
          Layer.provide(
            Layer.effect(
              FileSystem.FileSystem,
              Effect.map(FileSystem.FileSystem, (fs) => ({
                ...fs,
                stat: (path) =>
                  hold === 'checks its workdir' && path === cwd
                    ? held.pipe(Effect.andThen(fs.stat(path)))
                    : fs.stat(path),
              })),
            ).pipe(Layer.provide(BunServices.layer)),
          ),
        ),
      )

      const events = await Effect.runPromise(
        Effect.gen(function* () {
          const loop = yield* AgentLoop
          const store = yield* ThreadStore

          yield* loop.submit(threadId, 'Start a command.', 'Interrupt')

          const running = yield* Effect.forkScoped(loop.run(threadId))

          yield* Deferred.await(resolving)

          yield* loop.submit(threadId, 'Do not start it.', 'Interrupt')

          yield* Deferred.succeed(release, undefined)

          yield* Fiber.join(running)

          return yield* store.read(threadId)
        }).pipe(Effect.scoped, Effect.provide(layer), hangGuard),
      )

      expect(
        events.flatMap((event) =>
          event._tag === 'ToolCallFinished' && event.nested ? [event.outcome] : [],
        ),
      ).toEqual([{ _tag: 'Cancelled' }])

      expect(requests.map((request) => toolResult(request, 'collect'))).toEqual([
        undefined,
        undefined,
        'Script completed.\nError: The nested tool call was interrupted.',
      ])

      expect(await Bun.file(join(cwd, 'launched')).exists()).toBe(false)
    }),
)

const openedSessions = (events: ReadonlyArray<ThreadEvent>) =>
  events.flatMap((event) => (event._tag === 'CommandSessionOpened' ? [event.sessionId] : []))

const collectAfter = (
  yieldTime: number,
  stopRun: (
    loop: typeof AgentLoop.Service,
    store: typeof ThreadStore.Service,
    cwd: string,
  ) => Effect.Effect<void, unknown>,
) =>
  withDirectory(async (cwd) => {
    const requests: Array<ModelRequest> = []

    const stream = (request: ModelRequest) => {
      requests.push(request)

      const launched = toolResult(request, 'launch')

      if (launched === undefined) {
        return Stream.make(
          call('exec', 'launch', {
            code: [
              `const launched = await tools.exec_command(${JSON.stringify({
                ...shell,
                stream_stdin: true,
                cmd: ': > ready; read text; printf "collected:%s" "$text"; exit 11',
                yield_time_ms: yieldTime,
              })});`,
              'text(launched.session_id);',
            ].join('\n'),
          }),
          end('ToolUse'),
        )
      }

      const yielded = /^Script running with cell ID (\S+)$/.exec(launched)?.[1]
      const collected = toolResult(request, 'collect')

      const retained = request.messages.flatMap((message) =>
        message._tag === 'RunNote'
          ? [/command sessions (\d+) running/.exec(message.text)?.[1]]
          : [],
      )[0]

      if (yielded !== undefined && collected === undefined && retained === undefined) {
        return Stream.make(
          call('wait', 'collect', { cell_id: yielded, yield_time_ms: 30_000 }),
          end('ToolUse'),
        )
      }

      if (toolResult(request, 'write') === undefined) {
        const session = /^Script completed\.\n(\d+)$/.exec(collected ?? launched)?.[1] ?? retained

        return Stream.make(
          call('exec', 'write', {
            code: [
              `const written = await tools.write_stdin({ session_id: ${session}, chars: "payload\\n", yield_time_ms: 30000 });`,
              '[written.exit_code, written.original_token_count, written.output]',
            ].join('\n'),
          }),
          end('ToolUse'),
        )
      }

      return Stream.make(end('Completed'))
    }

    const program = Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(threadId, 'Start a command.', 'Interrupt')

      const stopping = yield* Effect.forkScoped(stopRun(loop, store, cwd), {
        startImmediately: true,
      })

      yield* loop.run(threadId)

      yield* Fiber.join(stopping)

      return yield* store.read(threadId)
    })

    const events = await Effect.runPromise(
      program.pipe(Effect.scoped, Effect.provide(loopLayer(cwd, stream)), hangGuard),
    )

    const [opened, ...others] = openedSessions(events)

    if (opened === undefined) {
      throw new Error('Expected an opened command session.')
    }

    expect(others).toEqual([])

    expect(
      events.flatMap((event) =>
        event._tag === 'CommandSessionClosed'
          ? [{ id: event.sessionId, reason: event.reason }]
          : [],
      ),
    ).toEqual([{ id: opened, reason: 'Exited' }])

    expect(requests.at(-1)?.messages.at(-1)).toMatchObject({
      _tag: 'ToolResult',
      toolCallId: 'write',
      outcome: { _tag: 'Completed', content: 'Script completed.\n[11,5,"collected:payload"]' },
    })

    return { events, requests, opened }
  })

test('agent-loop collects an exec session after deadline yield', async () => {
  const { requests, opened } = await collectAfter(250, () => Effect.void)

  expect(requests[1]?.messages.at(-1)).toMatchObject({
    _tag: 'ToolResult',
    toolCallId: 'launch',
    outcome: { _tag: 'Completed', content: `Script completed.\n${opened}` },
  })
})

test('agent-loop collects an exec session through wait after interrupt', async () => {
  const { events, requests, opened } = await collectAfter(30_000, (loop, _store, cwd) =>
    marker(cwd, 'ready').pipe(
      Effect.andThen(loop.submit(threadId, 'Collect the command.', 'Interrupt')),
      Effect.asVoid,
    ),
  )

  expect(new Set(requests.map(({ runId }) => runId)).size).toBe(1)

  expect(requests[1]?.messages.find((message) => message._tag === 'ToolResult')).toMatchObject({
    toolCallId: 'launch',
    outcome: {
      _tag: 'Completed',
      content: expect.stringMatching(/^Script running with cell ID [\w-]+$/),
    },
  })

  expect(requests[2]?.messages.at(-1)).toMatchObject({
    _tag: 'ToolResult',
    toolCallId: 'collect',
    outcome: { _tag: 'Completed', content: `Script completed.\n${opened}` },
  })

  expect(
    events.flatMap((event) =>
      event._tag === 'ToolCallFinished' && event.nested ? [event.outcome] : [],
    ),
  ).toMatchObject([
    {
      _tag: 'Completed',
      content: { session_id: opened, original_token_count: 0, truncated_tokens: 0, output: '' },
    },
    { _tag: 'Completed', content: { exit_code: 11, output: 'collected:payload' } },
  ])
})

test('agent-loop collects an exec session in a new run after cancel', async () => {
  const { events, requests, opened } = await collectAfter(30_000, (loop, _store, cwd) =>
    marker(cwd, 'ready').pipe(
      Effect.andThen(loop.cancel(threadId)),
      Effect.andThen(loop.submit(threadId, 'Collect the command.', 'FollowUp')),
      Effect.andThen(loop.run(threadId)),
      Effect.asVoid,
    ),
  )

  const cancelledRun = requests[0]?.runId

  const finished = events.flatMap((event) =>
    event._tag === 'ToolCallFinished' && event.runId === cancelledRun ? [event] : [],
  )

  expect(finished.filter(({ nested }) => nested !== undefined)).toMatchObject([
    {
      outcome: {
        _tag: 'Completed',
        content: { session_id: opened, original_token_count: 0, truncated_tokens: 0, output: '' },
      },
    },
  ])

  expect(finished.filter(({ nested }) => nested === undefined)).toMatchObject([
    {
      toolCallId: 'launch',
      outcome: {
        _tag: 'Completed',
        content: expect.stringMatching(/^Script running with cell ID [\w-]+$/),
      },
    },
  ])

  expect(
    events.filter((event) => event._tag === 'CellEnded' && event.runId === cancelledRun),
  ).toMatchObject([{ status: 'Interrupted' }])

  expect(requests[1]?.runId).not.toBe(cancelledRun)

  expect(requests[1]?.messages.filter((message) => message._tag === 'RunNote')).toEqual([
    {
      _tag: 'RunNote',
      text: `The user cancelled the run. Tools may have partly run. The run left command sessions ${opened} running. Use write_stdin to poll or stop them.`,
    },
  ])
})

const commandPipeline = (...additionalTools: Array<Tool>) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const tools = yield* makeCommandTools
    const lock = yield* TxReentrantLock.make()
    const cancel = yield* Deferred.make<void>()

    const directories = ToolWorkingDirectory.of({
      forThread: () => Effect.succeed(context.workingDirectory),
    })

    return {
      execute: makeToolPipeline(
        store,
        ToolRegistry.make([...tools, ...additionalTools]),
        directories,
      ),
      run: { id: context.runId, lock, cancel },
    }
  })

const usingPipeline = <A, E>(
  effect: Effect.Effect<A, E, ThreadStore | CommandSessions | Scope.Scope>,
) => run(effect.pipe(Effect.scoped, Effect.provide(ThreadStore.sqlite(':memory:'))))

test('exec_command holds the exclusive lock across its yield window and returns a structured handle', () =>
  withDirectory(async (cwd) => {
    const { outcome, locked } = await usingPipeline(
      Effect.gen(function* () {
        const pipeline = yield* commandPipeline()
        const stop = yield* Deferred.make<void>()

        const call = yield* Effect.forkScoped(
          pipeline.execute(
            threadId,
            pipeline.run,
            {
              name: 'exec_command',
              toolCallId: ToolCallId.make('lock'),
              arguments: {
                ...shell,
                workdir: cwd,
                stream_stdin: true,
                cmd: ': > ready; read text',
                yield_time_ms: 30_000,
              },
            },
            undefined,
            stop,
          ),
        )

        yield* marker(cwd, 'ready')

        const locked = yield* TxReentrantLock.writeLocked(pipeline.run.lock)

        yield* Deferred.succeed(stop, undefined)

        return { outcome: yield* Fiber.join(call), locked }
      }),
    )

    expect(locked).toBe(true)

    expect(outcome).toMatchObject({
      _tag: 'Completed',
      content: {
        session_id: expect.any(Number),
        original_token_count: 0,
        truncated_tokens: 0,
        output: '',
      },
    })
  }))

test('an empty poll can run while an exclusive tool holds the run lock', async () => {
  const outcome = await usingPipeline(
    Effect.gen(function* () {
      const pipeline = yield* commandPipeline()

      return yield* TxReentrantLock.withWriteLock(
        pipeline.run.lock,
        Effect.gen(function* () {
          const poll = yield* Effect.forkScoped(
            pipeline.execute(threadId, pipeline.run, {
              name: 'write_stdin',
              toolCallId: ToolCallId.make('poll'),
              arguments: { session_id: 1, chars: '' },
            }),
          )

          return yield* Fiber.join(poll)
        }),
      )
    }),
  )

  expect(outcome).toEqual({ _tag: 'Failed', message: 'Unknown session ID 1.' })
})

test('write_stdin serializes nonempty writes with a same-run read and lets empty polls overlap', () =>
  withDirectory(async (cwd) => {
    const path = join(cwd, 'input.txt')

    await writeFile(path, 'file fixture\n')

    await usingPipeline(
      Effect.gen(function* () {
        const sessions = yield* CommandSessions
        const store = yield* ThreadStore
        const readHeld = yield* Deferred.make<void>()
        const releaseRead = yield* Deferred.make<void>()

        const heldRead: Tool = {
          ...read,
          prepare: (input) =>
            read.prepare(input).pipe(
              Effect.map((prepared) => ({
                ...prepared,
                run: (...args: Parameters<typeof prepared.run>) =>
                  prepared.run(...args).pipe(
                    Effect.tap(() => Deferred.succeed(readHeld, undefined)),
                    Effect.tap(() => Deferred.await(releaseRead)),
                  ),
              })),
            ),
        }

        const { execute, run } = yield* commandPipeline(heldRead)

        const launched = yield* sessions.exec(
          { ...shell, stream_stdin: true, cmd: 'IFS= read -r line; printf "%s" "$line"' },
          context,
          stopNow,
        )

        const id = sessionId(launched)

        const reader = yield* Effect.forkScoped(
          execute(threadId, run, {
            name: 'read',
            toolCallId: ToolCallId.make('read'),
            arguments: { path },
          }),
        )

        yield* Deferred.await(readHeld)

        const pollWindowMs = 5000

        const poll = yield* Effect.forkScoped(
          execute(threadId, run, {
            name: 'write_stdin',
            toolCallId: ToolCallId.make('poll'),
            arguments: { session_id: id, chars: '', yield_time_ms: pollWindowMs },
          }),
        )

        yield* TestClock.adjust(pollWindowMs)

        expect(yield* Fiber.join(poll)).toMatchObject({
          _tag: 'Completed',
          content: { session_id: id, output: '' },
        })

        const writer = yield* Effect.forkScoped(
          execute(threadId, run, {
            name: 'write_stdin',
            toolCallId: ToolCallId.make('write'),
            arguments: { session_id: id, chars: 'payload\n' },
          }),
          { startImmediately: true },
        )

        yield* TestClock.adjust(0)

        const started = (yield* store.read(threadId)).flatMap<string>((event) =>
          event._tag === 'ToolCallStarted' ? [event.toolCallId] : [],
        )

        expect(started).toEqual(['read', 'poll'])

        yield* Deferred.succeed(releaseRead, undefined)

        expect(yield* Fiber.join(reader)).toEqual({ _tag: 'Completed', content: 'file fixture\n' })

        expect(yield* Fiber.join(writer)).toMatchObject({
          _tag: 'Completed',
          content: { exit_code: 0, output: 'payload' },
        })
      }).pipe(Effect.provide(TestClock.layer())),
    )
  }))

test('interrupting an in-flight idle poll returns the running session without advancing its timer', async () => {
  const { outcome, id } = await usingPipeline(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions
      const pipeline = yield* commandPipeline()
      const stop = yield* Deferred.make<void>()

      const launched = yield* sessions.exec(
        { ...shell, stream_stdin: true, cmd: 'read value' },
        context,
        stopNow,
      )

      const id = sessionId(launched)

      const poll = yield* Effect.forkScoped(
        pipeline.execute(
          threadId,
          pipeline.run,
          {
            name: 'write_stdin',
            toolCallId: ToolCallId.make('poll'),
            arguments: { session_id: id },
          },
          undefined,
          stop,
        ),
      )

      yield* TestClock.adjust(0)

      yield* Deferred.succeed(stop, undefined)

      return { outcome: yield* Fiber.join(poll), id }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(outcome).toMatchObject({ _tag: 'Completed', content: { session_id: id } })
})

test('closing a thread wakes an in-flight idle poll', async () => {
  const { failure, id } = await run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions
      const waiting = yield* Deferred.make<void>()

      const launched = yield* sessions.exec(
        { ...shell, stream_stdin: true, cmd: 'read value' },
        context,
        stopNow,
      )

      const id = sessionId(launched)

      const poll = yield* Effect.forkScoped(
        Effect.flip(
          sessions.write(
            { session_id: id },
            context,
            stopAt(Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))),
          ),
        ),
      )

      yield* Deferred.await(waiting)

      yield* sessions.closeThread(threadId)

      return { failure: yield* Fiber.join(poll), id }
    }).pipe(Effect.scoped),
  )

  expect(failure.message).toBe(`Unknown session ID ${id}.`)
})

test('prunes an eligible exited session before the oldest live session at capacity', () => {
  const sessions = new Map(
    Array.from({ length: 65 }, (_, index) => [
      index + 1,
      {
        id: index + 1,
        state: { _tag: index === 1 ? 'Exited' : 'Running' },
      },
    ]),
  )

  expect(sessionToPrune(sessions)?.id).toBe(2)
})

test('reads output that straddles the head and tail without truncating it', () => {
  const output = new CommandOutput()
  const text = 'a'.repeat(524_287) + '📘tail'

  output.append(text)

  expect(output.read(200_000)).toEqual({
    output: text,
    originalTokenCount: 131_074,
    truncatedTokens: 0,
  })
})

test('names a missing or non-directory workdir instead of the shell', () =>
  withDirectory(async (directory) => {
    await Bun.write(join(directory, 'notes.txt'), '')

    const failures = await run(
      Effect.gen(function* () {
        const sessions = yield* CommandSessions
        const working = { ...context, workingDirectory: directory }

        return yield* Effect.all(
          ['packages/auth     packages/ledger', 'notes.txt'].map((workdir) =>
            Effect.flip(sessions.exec({ ...shell, cmd: 'true', workdir }, working)),
          ),
        )
      }),
    )

    expect(failures.map(({ message }) => message)).toEqual([
      `Cannot start command: Working directory not found: ${join(directory, 'packages/auth     packages/ledger')}`,
      `Cannot start command: Working directory is not a directory: ${join(directory, 'notes.txt')}`,
    ])
  }))

test('runs /bin/sh without login startup by default when the user shell is fish', async () => {
  const layer = CommandSessions.layerWithEnvironment({
    ...process.env,
    SHELL: '/opt/homebrew/bin/fish',
  }).pipe(Layer.provide(BunServices.layer))

  const cmd = 'ps -o args= -p $$; true'

  const results = await Effect.runPromise(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions

      return yield* Effect.all([
        sessions.exec({ cmd }, context),
        sessions.exec({ cmd, login: true }, context),
      ])
    }).pipe(Effect.provide(layer)),
  )

  expect(results.map(({ output }) => /^\/bin\/sh (-l?c) /m.exec(output)?.[1])).toEqual([
    '-c',
    '-lc',
  ])
})

test('falls back to sh for an unsupported default shell or override', async () => {
  const layer = CommandSessions.layerWithEnvironment({
    ...process.env,
    SHELL: '/missing/unsupported',
  }).pipe(Layer.provide(BunServices.layer))

  const results = await Effect.runPromise(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions

      return yield* Effect.all([
        sessions.exec({ cmd: 'printf "%s" "$0"', login: false }, context),
        sessions.exec({ cmd: 'printf "%s" "$0"', shell: '/missing/csh', login: false }, context),
      ])
    }).pipe(Effect.provide(layer)),
  )

  expect(results).toMatchObject([
    { _tag: 'Exited', exitCode: 0, output: '/bin/sh' },
    { _tag: 'Exited', exitCode: 0, output: '/bin/sh' },
  ])
})

const withRipgrepAvailability = (available: () => boolean) =>
  CommandSessions.layerWithEnvironment({
    ...process.env,
    PATH: '/no/other/binaries',
  }).pipe(
    Layer.provide(
      Layer.effect(
        FileSystem.FileSystem,
        Effect.map(FileSystem.FileSystem, (fs) => ({
          ...fs,
          stat: (path) => fs.stat(available() || path !== rgPath ? path : '/no/installed/ripgrep'),
        })),
      ).pipe(Layer.provide(BunServices.layer)),
    ),
  )

test('keeps the verified ripgrep path for the lifetime of the command layer', async () => {
  let available = true

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions

      available = false

      return yield* sessions.exec({ ...shell, cmd: 'command -v rg' }, context)
    }).pipe(Effect.provide(withRipgrepAvailability(() => available))),
  )

  expect(result).toMatchObject({ _tag: 'Exited', exitCode: 0, output: rgPath + '\n' })
})

test('runs commands without prepending an unusable ripgrep path', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions

      return yield* sessions.exec({ ...shell, cmd: 'printf "%s" "$PATH"' }, context)
    }).pipe(Effect.provide(withRipgrepAvailability(() => false))),
  )

  expect(result).toMatchObject({ _tag: 'Exited', exitCode: 0, output: '/no/other/binaries' })
})
