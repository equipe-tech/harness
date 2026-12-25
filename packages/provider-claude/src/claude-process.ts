import { ProviderError, timestampProviderBatch } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { Cause, FileSystem } from 'effect'
import { Clock, Effect, Exit, Fiber, Option, Queue, Scope, Stream } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { ChildProcess } from 'effect/process'

import {
  launchArguments,
  launchEnvironment,
  minimumCliVersion,
  readCliVersion,
} from './claude-launch.ts'
import { decodeLine, interruptLine } from './cli-protocol.ts'
import type { CliMessage, PromptCacheTtl } from './cli-protocol.ts'

export type ClaudeCommand = {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
}

export type ClaudeLaunch = ClaudeCommand & { readonly cacheTtl: PromptCacheTtl }

const transportFailed = (message: string) =>
  new ProviderError({ reason: 'TransportFailed', message })

export const unavailable = (message: string) =>
  new ProviderError({ reason: 'ProviderUnavailable', message })

export const claudeCommand = (
  { command, args, cwd }: ClaudeLaunch,
  action: ReadonlyArray<string>,
  env: ClaudeCommand['env'],
) =>
  ChildProcess.make(command, [...args, ...action], {
    extendEnv: true,
    env,
    cwd,
    stdin: 'ignore',
    stderr: 'ignore',
    detached: false,
    killSignal: 'SIGKILL',
  })

export const detectCli = Effect.fnUntraced(
  function* (spawner: ChildProcessSpawner.ChildProcessSpawner['Service'], command: ClaudeLaunch) {
    const child = yield* spawner.spawn(
      claudeCommand(command, ['--version'], launchEnvironment(command.env, command.cacheTtl)),
    )

    const output = yield* Stream.mkString(child.stdout.pipe(Stream.decodeText()))
    const code = yield* child.exitCode

    if (code !== 0) {
      return yield* unavailable(`Claude CLI version check exited with code ${code}.`)
    }

    const version = readCliVersion(output)

    return {
      version,
      compatible: version !== undefined && Bun.semver.satisfies(version, `>=${minimumCliVersion}`),
    }
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.catchTag('PlatformError', (error) =>
        Effect.fail(unavailable(`Could not read the Claude CLI version (${error.reason._tag}).`)),
      ),
      Effect.timeoutOrElse({
        duration: '5 seconds',
        orElse: () => Effect.fail(unavailable('Claude CLI version check timed out.')),
      }),
    ),
)

export const cachedCli = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  command: ClaudeLaunch,
) {
  return yield* detectCli(spawner, command).pipe(
    Effect.cachedWithTTL((exit) =>
      Exit.isSuccess(exit) && exit.value.compatible ? '10 minutes' : 0,
    ),
  )
})

export const checkCli = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  command: ClaudeLaunch,
) {
  const { version, compatible } = yield* detectCli(spawner, command)

  if (!compatible || !version) {
    return yield* unavailable(
      `Claude CLI ${minimumCliVersion} or later is required; detected ${version ?? 'no version'}.`,
    )
  }

  return version
})

export const startProcess = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  fs: FileSystem.FileSystem,
  owner: Scope.Scope,
  command: ClaudeLaunch,
  settings: Pick<ModelRequest, 'model' | 'thinking' | 'systemPrompt'>,
  observe: (message: CliMessage) => void = () => {},
) {
  const scope = yield* Scope.fork(owner)

  return yield* Effect.gen(function* () {
    const file = yield* fs.makeTempFileScoped({ prefix: 'harness-claude-' })

    yield* fs.writeFileString(file, settings.systemPrompt)

    const input = yield* Queue.unbounded<string, Cause.Done>()
    const output = yield* Queue.unbounded<CliMessage, ProviderError>()

    const handle = yield* spawner
      .spawn(
        ChildProcess.make(command.command, [...command.args, ...launchArguments(settings, file)], {
          cwd: command.cwd,
          env: launchEnvironment(command.env, command.cacheTtl),
          extendEnv: true,
          detached: false,
          killSignal: 'SIGKILL',
          stdin: Stream.fromQueue(input).pipe(Stream.encodeText),
          stderr: 'ignore',
        }),
      )
      .pipe(
        Effect.catchIf(
          (error) => error.reason._tag === 'NotFound',
          () => Effect.fail(unavailable('Could not find the Claude CLI.')),
        ),
      )

    const reader = yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.mapError((error) =>
        transportFailed(`Could not read Claude CLI stdout (${error.reason._tag}).`),
      ),
      Stream.mapArrayEffect(timestampProviderBatch),
      Stream.mapEffect(({ value, receivedAt }) => decodeLine(value, receivedAt)),
      Stream.runForEach((message) => {
        observe(message)

        return Queue.offer(output, message)
      }),
      Effect.andThen(
        Effect.match(handle.exitCode, {
          onSuccess: (code) =>
            transportFailed(`Claude CLI exited before the response completed (exit code ${code}).`),
          onFailure: () =>
            transportFailed('Claude CLI closed stdout before the response completed.'),
        }),
      ),
      Effect.matchEffect({
        onSuccess: (error) => Queue.fail(output, error),
        onFailure: (error) => Queue.fail(output, error),
      }),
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

    const close = Scope.close(scope, Exit.void)

    const drained = Fiber.await(reader)

    const retire = Effect.gen(function* () {
      yield* interrupt

      yield* Queue.end(input)

      const graceful = yield* drained.pipe(Effect.timeoutOption('500 millis'))

      if (Option.isNone(graceful)) {
        yield* handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore)

        yield* drained.pipe(Effect.timeoutOption('500 millis'))
      }
    }).pipe(Effect.ensuring(close))

    return {
      write,
      read,
      isRunning: handle.isRunning.pipe(Effect.orElseSucceed(() => false)),
      close,
      retire,
    }
  }).pipe(
    Scope.provide(scope),
    Effect.catchTag('PlatformError', (error) =>
      Effect.fail(transportFailed(`Could not start the Claude CLI (${error.reason._tag}).`)),
    ),
    Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
  )
})

export type ClaudeProcess = Effect.Success<ReturnType<typeof startProcess>>

export const writeForResponse = (process: ClaudeProcess, line: string) =>
  Effect.tap(Clock.monotonicTimeNanos, () => process.write(line))
