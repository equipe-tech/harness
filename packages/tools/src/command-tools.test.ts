import { expect, test } from 'bun:test'
import { mkdtemp, rm, watch, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider, ModelSettings } from '@harness/agent-loop/model-provider'
import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { ToolRegistry, ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { rgPath } from '@vscode/ripgrep'
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from 'effect'

import { CommandSessions } from './command-sessions.ts'
import { makeCommandTools } from './command-tools.ts'

const threadId = ThreadId.make('commands')

const context = {
  threadId,
  runId: RunId.make('run'),
  toolCallId: ToolCallId.make('call'),
  workingDirectory: process.cwd(),
}

const commandLayer = CommandSessions.layer.pipe(Layer.provide(BunServices.layer))

const run = <A, E>(effect: Effect.Effect<A, E, CommandSessions>) =>
  Effect.runPromise(effect.pipe(Effect.provide(commandLayer)))

const shell = { shell: '/bin/sh', login: false }

const idFrom = (value: string) => {
  const id = /Process running with session ID (\d+)/.exec(value)?.[1]

  if (id === undefined) {
    throw new Error(`Expected a command session ID: ${value}`)
  }

  return Number(id)
}

const toolResult = (request: ModelRequest, id: string) => {
  const result = request.messages.find(
    (message) => message._tag === 'ToolResult' && message.toolCallId === id,
  )

  return result?._tag === 'ToolResult' && result.outcome._tag === 'Completed'
    ? Schema.decodeUnknownSync(Schema.String)(result.outcome.content)
    : undefined
}

const withDirectory = async (body: (directory: string) => Promise<void>) => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-command-tools-'))

  try {
    await body(directory)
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

test('delivers stdin, polls only unread output, and collects the final exit once', () =>
  run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions

      const launched = yield* sessions.exec(
        {
          ...shell,
          cmd: 'printf "first\\n"; read one; printf "middle:%s\\n" "$one"; read two; printf "last:%s\\n" "$two"; exit 23',
          yield_time_ms: 250,
        },
        context,
      )

      expect(launched).toMatchObject({ _tag: 'Running', output: 'first\n' })

      if (launched._tag !== 'Running') {
        throw new Error('Command exited before yielding.')
      }

      const session_id = launched.sessionId
      const wrote = yield* sessions.write({ session_id, chars: 'one\n' }, context)

      expect(wrote).toMatchObject({
        _tag: 'Running',
        sessionId: session_id,
        output: 'middle:one\n',
      })

      const polled = yield* sessions.write({ session_id, chars: '' }, context, Effect.void)

      expect(polled).toMatchObject({ _tag: 'Running', sessionId: session_id, output: '' })

      const result = yield* sessions.write(
        { session_id, chars: 'two\n', yield_time_ms: 1000 },
        context,
      )

      expect(result).toMatchObject({ _tag: 'Exited', exitCode: 23, output: 'last:two\n' })

      const collected = yield* Effect.flip(sessions.write({ session_id }, context))

      expect(collected.message).toBe(`Unknown session ID ${session_id}.`)
    }),
  ))

test('pty supports terminal programs and returns their process exit', () =>
  run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions

      const launched = yield* sessions.exec(
        {
          ...shell,
          cmd: 'test -t 0 && test -t 1 || exit 8; stty -echo; read value; printf "received:%s\\n" "$value"; exit 9',
          tty: true,
          yield_time_ms: 250,
        },
        context,
      )

      if (launched._tag !== 'Running') {
        throw new Error('Terminal did not remain interactive.')
      }

      const result = yield* sessions.write(
        { session_id: launched.sessionId, chars: 'terminal\n', yield_time_ms: 1000 },
        context,
      )

      expect(result).toMatchObject({ _tag: 'Exited', exitCode: 9, output: 'received:terminal\r\n' })
    }),
  ))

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
        { ...shell, cmd: 'read value; printf "%s" "$value"', yield_time_ms: 250 },
        context,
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

test.each([false, true])('layer teardown disconnects a live grandchild, tty=%s', (tty) =>
  withDirectory(async (cwd) => {
    const connected = Deferred.makeUnsafe<void>()
    const closed = Deferred.makeUnsafe<void>()

    const listener = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data: () => undefined,
        open: () => {
          Deferred.doneUnsafe(connected, Effect.void)
        },
        close: () => {
          Deferred.doneUnsafe(closed, Effect.void)
        },
      },
    })

    try {
      await writeFile(
        join(cwd, 'grandchild.js'),
        `await Bun.connect({hostname: '127.0.0.1', port: ${listener.port}, socket: {data() {}, close() {process.exit(0)}}});`,
      )

      await run(
        Effect.gen(function* () {
          const sessions = yield* CommandSessions

          const launched = yield* sessions.exec(
            {
              ...shell,
              cmd: `sh -c '${JSON.stringify(process.execPath)} grandchild.js & wait' & wait`,
              tty,
              yield_time_ms: 250,
            },
            { ...context, workingDirectory: cwd },
          )

          expect(launched._tag).toBe('Running')

          yield* Deferred.await(connected)

          expect(Deferred.isDoneUnsafe(closed)).toBe(false)
        }).pipe(Effect.timeout('3 seconds')),
      )

      await Effect.runPromise(Deferred.await(closed).pipe(Effect.timeout('1 second')))
    } finally {
      listener.stop(true)
    }
  }),
)

test('prunes the least recently used session when a thread reaches 64', () =>
  run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions

      const launch = Effect.gen(function* () {
        const result = yield* sessions.exec(
          { ...shell, cmd: 'read text; printf "%s" "$text"' },
          context,
          Effect.void,
        )

        if (result._tag !== 'Running') {
          throw new Error('Command did not yield.')
        }

        return result.sessionId
      })

      const first = yield* launch
      const second = yield* launch

      yield* Effect.repeat(launch, { times: 61 })

      yield* sessions.write({ session_id: first }, context, Effect.void)

      yield* launch

      const pruned = yield* Effect.flip(
        sessions.write({ session_id: second }, context, Effect.void),
      )

      expect(pruned.message).toBe(`Unknown session ID ${second}.`)

      const retained = yield* sessions.write(
        { session_id: first, chars: 'retained\n', yield_time_ms: 1000 },
        context,
      )

      expect(retained).toMatchObject({ _tag: 'Exited', exitCode: 0, output: 'retained' })
    }),
  ))

test('puts the bundled rg first even when login startup replaces PATH', () =>
  withDirectory(async (cwd) => {
    const startup = join(cwd, 'startup')
    const { PATH, BASH_ENV } = process.env

    await writeFile(startup, 'export PATH=/no/other/binaries\n')

    try {
      process.env.PATH = '/no/other/binaries'
      process.env.BASH_ENV = startup

      const result = await run(
        Effect.gen(function* () {
          const sessions = yield* CommandSessions

          return yield* sessions.exec(
            { shell: '/bin/bash', cmd: 'command -v rg; rg --version' },
            context,
          )
        }),
      )

      expect(result).toMatchObject({ _tag: 'Exited', exitCode: 0 })
      expect(result.output.split('\n')).toContain(rgPath)
      expect(result.output).toMatch(/^ripgrep \d+/m)
    } finally {
      if (PATH === undefined) {
        delete process.env.PATH
      } else {
        process.env.PATH = PATH
      }

      if (BASH_ENV === undefined) {
        delete process.env.BASH_ENV
      } else {
        process.env.BASH_ENV = BASH_ENV
      }
    }
  }))

const call = (name: string, id: string, args: Schema.Json): ProviderEvent => ({
  _tag: 'ItemClosed',
  item: { _tag: 'ToolCall', name, toolCallId: ToolCallId.make(id), arguments: args },
})

const end = (stopReason: 'ToolUse' | 'Stop'): ProviderEvent => ({
  _tag: 'ResponseEnded',
  stopReason,
  unfinished: false,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
})

const loopLayer = (cwd: string, stream: (request: ModelRequest) => Stream.Stream<ProviderEvent>) =>
  AgentLoop.layer.pipe(
    Layer.provideMerge([
      Layer.succeed(ModelProvider, { models: [], stream }),
      Layer.succeed(ModelSettings, {
        model: 'fixture',
        thinking: 'off',
        speed: 'standard',
        systemPrompt: 'Run a test command.',
      }),
      ThreadStore.sqlite(':memory:'),
      ToolWorkingDirectory.layer(cwd),
      ToolOutputSpill.layer(),
      Layer.effect(ToolRegistry, makeCommandTools.pipe(Effect.map(ToolRegistry.make))).pipe(
        Layer.provide(commandLayer),
      ),
    ]),
  )

test.each(['yield', 'interrupt', 'cancel'])(
  'agent-loop collects an exec session after %s',
  (mode) =>
    withDirectory(async (cwd) => {
      const requests: Array<ModelRequest> = []

      const stream = (request: ModelRequest) => {
        requests.push(request)

        const launched = toolResult(request, 'exec')

        if (launched === undefined) {
          return Stream.make(
            call('exec_command', 'exec', {
              ...shell,
              cmd: ': > ready; read text; printf "collected:%s" "$text"; exit 11',
              yield_time_ms: mode === 'yield' ? 250 : 30_000,
            }),
            end('ToolUse'),
          )
        }

        if (toolResult(request, 'write') === undefined) {
          return Stream.make(
            call('write_stdin', 'write', { session_id: idFrom(launched), chars: 'payload\n' }),
            end('ToolUse'),
          )
        }

        return Stream.make(end('Stop'))
      }

      const program = Effect.gen(function* () {
        const loop = yield* AgentLoop
        const abort = new AbortController()

        const ready = async () => {
          for await (const event of watch(cwd, { signal: abort.signal })) {
            if (event.filename === 'ready') {
              return
            }
          }
        }

        const marker = mode === 'yield' ? Promise.resolve() : ready()

        yield* Effect.addFinalizer(() => Effect.sync(() => abort.abort()))

        yield* loop.submit(threadId, 'Start a command.', 'Interrupt')

        const running = yield* Effect.forkScoped(loop.run(threadId))

        yield* Effect.promise(() => marker)

        if (mode === 'cancel') {
          yield* loop.cancel(threadId)

          yield* loop.submit(threadId, 'Collect the command.', 'FollowUp')

          yield* loop.run(threadId)
        } else if (mode === 'interrupt') {
          yield* loop.submit(threadId, 'Collect the command.', 'Interrupt')
        }

        yield* Fiber.join(running)
      })

      await Effect.runPromise(
        program.pipe(
          Effect.scoped,
          Effect.provide(loopLayer(cwd, stream)),
          Effect.timeout('4 seconds'),
        ),
      )

      const final = requests.at(-1)

      if (final === undefined) {
        throw new Error('No model requests.')
      }

      expect(toolResult(final, 'write')).toMatch(
        /Process exited with code 11\nOriginal token count: 5\nOutput:\ncollected:payload$/,
      )
    }),
)
