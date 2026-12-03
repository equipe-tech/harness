import { ProviderError } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { FileSystem } from 'effect'
import { Effect, Exit, Filter, Queue, Scope, Stream } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { ChildProcess } from 'effect/process'

import {
  launchArguments,
  launchEnvironment,
  minimumCliVersion,
  readCliVersion,
} from './claude-launch.ts'
import { decodeLine, interruptLine } from './cli-protocol.ts'
import type { CliMessage } from './cli-protocol.ts'

export type ClaudeCommand = {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
}

export const processFailed = new ProviderError({ reason: 'ProcessFailed' })

export const checkCli = (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  command: ClaudeCommand,
) =>
  spawner
    .string(
      ChildProcess.make(command.command, [...command.args, '--version'], {
        extendEnv: true,
        env: launchEnvironment(command.env),
        cwd: command.cwd,
        stdin: 'ignore',
        stderr: 'ignore',
        detached: false,
        killSignal: 'SIGKILL',
      }),
    )
    .pipe(
      Effect.timeout('5 seconds'),
      Effect.mapError(() => processFailed),
      Effect.flatMap((output) => {
        const version = readCliVersion(output)

        return version && Bun.semver.satisfies(version, `>=${minimumCliVersion}`)
          ? Effect.succeed(version)
          : Effect.fail(new ProviderError({ reason: 'UnsupportedCli' }))
      }),
    )

export const startProcess = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  fs: FileSystem.FileSystem,
  owner: Scope.Scope,
  command: ClaudeCommand,
  settings: Pick<ModelRequest, 'model' | 'thinking' | 'systemPrompt'>,
) {
  const scope = yield* Scope.fork(owner)

  return yield* Effect.gen(function* () {
    const file = yield* fs.makeTempFileScoped({ prefix: 'harness-claude-' })

    yield* fs.writeFileString(file, settings.systemPrompt)

    const input = yield* Queue.unbounded<string>()
    const output = yield* Queue.unbounded<CliMessage, ProviderError>()

    const handle = yield* spawner.spawn(
      ChildProcess.make(command.command, [...command.args, ...launchArguments(settings, file)], {
        cwd: command.cwd,
        env: launchEnvironment(command.env),
        extendEnv: true,
        detached: false,
        killSignal: 'SIGKILL',
        stdin: Stream.fromQueue(input).pipe(Stream.encodeText),
        stderr: 'ignore',
      }),
    )

    yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filterMap(Filter.fromPredicateOption(decodeLine)),
      Stream.runForEach((message) => Queue.offer(output, message)),
      Effect.ignore,
      Effect.ensuring(Queue.fail(output, processFailed)),
      Effect.forkScoped,
    )

    const write = (line: string) => Queue.offer(input, line).pipe(Effect.asVoid)
    const read = Queue.take(output)

    const interrupt = Effect.gen(function* () {
      const id = crypto.randomUUID()

      yield* write(interruptLine(id))

      while (true) {
        const message = yield* read

        if (message.type === 'control_response' && message.response.request_id === id) {
          return
        }
      }
    }).pipe(Effect.timeout('500 millis'), Effect.ignore)

    return {
      write,
      read,
      interrupt,
      isRunning: handle.isRunning.pipe(Effect.orElseSucceed(() => false)),
      close: Scope.close(scope, Exit.void),
    }
  }).pipe(
    Scope.provide(scope),
    Effect.mapError(() => processFailed),
    Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
  )
})

export type ClaudeProcess = Effect.Success<ReturnType<typeof startProcess>>
