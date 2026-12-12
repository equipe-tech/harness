import { dirname, resolve } from 'node:path'

import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ToolContext, ToolStop, ToolStopped } from '@harness/agent-loop/tool-registry'
import type { ThreadId } from '@harness/contracts/ids'
import {
  Context,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  RcMap,
  Result,
  Semaphore,
} from 'effect'

import { CommandOutput } from './command-output.ts'
import { traceCommandProcess } from './command-process-span.ts'
import type { RecordLaunch } from './command-process-span.ts'
import { exitCode, launchCommand } from './command-process.ts'
import type { CommandExit, CommandProcess } from './command-process.ts'
import { sessionToPrune } from './command-session-order.ts'
import { readVerifiedRipgrepPath } from './ripgrep-binary.ts'

const defaultOutputTokens = 10_000

type CommandYieldOptions = {
  readonly yield_time_ms?: number
  readonly max_output_tokens?: number
}

type ExecCommand = CommandYieldOptions & {
  readonly cmd: string
  readonly workdir?: string
  readonly shell?: string
  readonly login?: boolean
  readonly tty?: boolean
  readonly stream_stdin?: boolean
}

type WriteStdin = CommandYieldOptions & {
  readonly session_id: number
  readonly chars?: string
}

type CommandResult = {
  readonly output: string
  readonly originalTokenCount: number
  readonly truncatedTokens: number
  readonly wallTimeSeconds: number
} & (
  | { readonly _tag: 'Running'; readonly sessionId: number }
  | { readonly _tag: 'Exited'; readonly exitCode: number }
)

type SessionState =
  | { readonly _tag: 'Running'; readonly process: CommandProcess }
  | { readonly _tag: 'Exited'; readonly result: Result.Result<CommandExit, ToolFailure> }
  | { readonly _tag: 'Collected' }

type Session = {
  readonly id: number
  readonly output: CommandOutput
  readonly ended: Deferred.Deferred<void>
  state: SessionState
}

type ThreadSessions = Map<number, Session>

const unknownSession = (id: number) => new ToolFailure({ message: `Unknown session ID ${id}.` })

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))

const collect = (sessions: ThreadSessions, session: Session) => {
  const previous = session.state

  session.state = { _tag: 'Collected' }

  sessions.delete(session.id)

  Deferred.doneUnsafe(session.ended, Effect.void)

  return previous
}

const terminate = (sessions: ThreadSessions, session: Session) => {
  const previous = session.state._tag === 'Collected' ? session.state : collect(sessions, session)

  if (previous._tag === 'Running') {
    previous.process.kill()

    return previous.process.exited.then(
      () => undefined,
      () => undefined,
    )
  }

  return Promise.resolve()
}

const read = (
  sessions: ThreadSessions,
  session: Session,
  started: number,
  options: CommandYieldOptions,
): Effect.Effect<CommandResult, ToolFailure> =>
  Effect.suspend<CommandResult, ToolFailure, never>(() => {
    const state = session.state

    if (state._tag === 'Collected') {
      return Effect.fail(unknownSession(session.id))
    }

    const output = session.output.read(options.max_output_tokens ?? defaultOutputTokens)
    const result = { ...output, wallTimeSeconds: (performance.now() - started) / 1000 }

    if (state._tag === 'Running') {
      return Effect.succeed({ ...result, _tag: 'Running', sessionId: session.id })
    }

    collect(sessions, session)

    return Result.isFailure(state.result)
      ? Effect.fail(state.result.failure)
      : Effect.succeed({ ...result, _tag: 'Exited', exitCode: exitCode(state.result.success) })
  })

const writeInput = (session: Session, chars: string) => {
  if (chars === '' || session.state._tag !== 'Running') {
    return Effect.void
  }

  const process = session.state.process

  const pending = (async () => process.write(chars))().then(
    (failure) => (failure ? Result.fail(failure) : Result.succeed(undefined)),
    () => Result.fail(new ToolFailure({ message: `Cannot write to session ${session.id}.` })),
  )

  return Effect.promise(() => pending).pipe(Effect.flatMap(Effect.fromResult))
}

const wait = (
  session: Session,
  milliseconds: number,
  stop?: ToolStop,
  input: Effect.Effect<void, ToolFailure> = Effect.void,
) =>
  Effect.raceFirst(
    input.pipe(Effect.andThen(Deferred.await(session.ended))),
    Effect.raceFirst(Effect.sleep(milliseconds), stop?.requested ?? Effect.never),
  )

const randomSessionIdCandidate = () => {
  const bytes = new DataView(crypto.getRandomValues(new Uint8Array(6)).buffer)

  return (bytes.getUint16(0) & 0x7f_ff) * 2 ** 32 + bytes.getUint32(2)
}

const cannotStart = (reason: string) =>
  Effect.fail(new ToolFailure({ message: `Cannot start command: ${reason}` }))

export class CommandSessions extends Context.Service<
  CommandSessions,
  {
    readonly exec: (
      args: ExecCommand,
      context: ToolContext,
      stop?: ToolStop,
    ) => Effect.Effect<CommandResult, ToolFailure | ToolStopped>
    readonly write: (
      args: WriteStdin,
      context: ToolContext,
      stop?: ToolStop,
    ) => Effect.Effect<CommandResult, ToolFailure | ToolStopped>
    readonly sessionIds: (thread: ThreadId) => Effect.Effect<ReadonlySet<number>>
    readonly withIdleCheckout: <A, E>(
      path: string,
      work: Effect.Effect<A, E>,
    ) => Effect.Effect<Option.Option<A>, E>
    readonly closeThread: (thread: ThreadId) => Effect.Effect<void>
    readonly killAll: () => void
  }
>()('@harness/tools/CommandSessions') {
  static readonly layerWithEnvironment = (
    environment = process.env,
    reserveDirectory?: (cwd: string) => Effect.Effect<() => void, ToolFailure>,
  ) =>
    Layer.effect(
      CommandSessions,
      Effect.gen(function* () {
        const env = { ...environment }
        const fs = yield* FileSystem.FileSystem

        const workingDirectory = (cwd: string) =>
          fs.stat(cwd).pipe(
            Effect.matchEffect({
              onFailure: (error) =>
                cannotStart(
                  error.reason._tag === 'NotFound'
                    ? `Working directory not found: ${cwd}`
                    : error.message,
                ),
              onSuccess: ({ type }) =>
                type === 'Directory'
                  ? fs.realPath(cwd).pipe(Effect.catch((error) => cannotStart(error.message)))
                  : cannotStart(`Working directory is not a directory: ${cwd}`),
            }),
          )

        const ripgrepDirectory = yield* readVerifiedRipgrepPath.pipe(
          Effect.option,
          Effect.map(Option.map(dirname)),
          Effect.map(Option.getOrUndefined),
        )

        const byThread = new Map<ThreadId, ThreadSessions>()
        const running = new Map<CommandProcess, string>()
        const launches = yield* RcMap.make({ lookup: (_path: string) => Semaphore.make(1) })

        const withIdleCheckout = <A, E>(path: string, work: Effect.Effect<A, E>) =>
          Effect.gen(function* () {
            const resolved = yield* fs.realPath(path).pipe(Effect.option)

            if (Option.isNone(resolved)) {
              return Option.none<A>()
            }

            const checkout = resolved.value
            const gate = yield* RcMap.get(launches, checkout)
            const idle = Effect.sync(() => !running.values().some((cwd) => cwd === checkout))

            return yield* work.pipe(
              Effect.when(idle),
              gate.withPermitsIfAvailable(1),
              Effect.map(Option.flatten),
            )
          }).pipe(Effect.scoped)

        const killAll = () => {
          for (const sessions of byThread.values()) {
            for (const { state } of sessions.values()) {
              if (state._tag === 'Running') {
                state.process.kill()
              }
            }
          }
        }

        const sessionIds = (thread: ThreadId) =>
          Effect.sync(() => new Set(byThread.get(thread)?.keys()))

        const closeThread = (thread: ThreadId) =>
          Effect.promise(async () => {
            const sessions = byThread.get(thread)

            if (sessions) {
              byThread.delete(thread)

              await Promise.all(
                Array.from(sessions.values(), (session) => terminate(sessions, session)),
              )
            }
          })

        yield* Effect.addFinalizer(() =>
          Effect.forEach(byThread.keys(), closeThread, { concurrency: 'unbounded', discard: true }),
        )

        const forgetEmpty = (threadId: ThreadId, sessions: ThreadSessions) =>
          Effect.sync(() => {
            if (sessions.size === 0 && byThread.get(threadId) === sessions) {
              byThread.delete(threadId)
            }
          })

        const readSession = (
          context: ToolContext,
          sessions: ThreadSessions,
          session: Session,
          started: number,
          options: CommandYieldOptions,
        ) =>
          read(sessions, session, started, options).pipe(
            Effect.ensuring(forgetEmpty(context.threadId, sessions)),
          )

        const exec = Effect.fnUntraced(function* (
          args: ExecCommand,
          context: ToolContext,
          stop?: ToolStop,
        ) {
          const root = resolve(context.workingDirectory)
          const directory = resolve(root, args.workdir ?? '.')
          const cwd = yield* workingDirectory(directory)

          const checkout =
            directory === root
              ? cwd
              : yield* fs.realPath(root).pipe(Effect.catch((error) => cannotStart(error.message)))

          const launch = (record: RecordLaunch, release: (() => void) | undefined) => {
            const output = new CommandOutput()
            const started = performance.now()
            const sessions = byThread.get(context.threadId) ?? new Map<number, Session>()
            let id: number

            do {
              id = randomSessionIdCandidate()
            } while (id < 100_000 || sessions.has(id))

            const launched = launchCommand({ ...args, cwd, ripgrepDirectory, env }, (text) =>
              output.append(text),
            )

            record(launched)

            if (Result.isFailure(launched)) {
              return Effect.fail(launched.failure)
            }

            const process = launched.success

            running.set(process, checkout)

            const session: Session = {
              id,
              output,
              ended: Deferred.makeUnsafe(),
              state: { _tag: 'Running', process },
            }

            sessions.set(id, session)

            byThread.set(context.threadId, sessions)

            const finish = (result: Result.Result<CommandExit, ToolFailure>) => {
              running.delete(process)

              release?.()

              if (session.state._tag === 'Running') {
                session.state = { _tag: 'Exited', result }

                Deferred.doneUnsafe(session.ended, Effect.void)
              }
            }

            void process.exited.then(
              (exit) => finish(Result.succeed(exit)),
              () =>
                finish(
                  Result.fail(new ToolFailure({ message: 'Could not collect command output.' })),
                ),
            )

            const evicted = sessionToPrune(sessions)

            if (evicted) {
              void terminate(sessions, evicted)
            }

            return Effect.succeed({ sessions, session, started })
          }

          const start = () =>
            Effect.gen(function* () {
              const release = reserveDirectory && (yield* reserveDirectory(cwd))

              return yield* traceCommandProcess({ ...args, cwd }, context).pipe(
                Effect.flatMap((record) => launch(record, release)),
                Effect.onError(() => Effect.sync(() => release?.())),
              )
            })

          const commit = stop
            ? stop.commit(start, ({ sessions, session }) =>
                Effect.promise(() => terminate(sessions, session)).pipe(
                  Effect.ensuring(forgetEmpty(context.threadId, sessions)),
                ),
              )
            : Effect.uninterruptible(start())

          const { sessions, session, started } = yield* RcMap.get(launches, checkout).pipe(
            Effect.flatMap((gate) => gate.withPermit(commit)),
            Effect.scoped,
          )

          yield* wait(session, clamp(args.yield_time_ms ?? 10_000, 250, 30_000), stop)

          return yield* readSession(context, sessions, session, started, args)
        })

        const write = Effect.fnUntraced(function* (
          args: WriteStdin,
          context: ToolContext,
          stop?: ToolStop,
        ) {
          const sessions = byThread.get(context.threadId)
          const session = sessions?.get(args.session_id)

          if (!sessions || !session) {
            return yield* unknownSession(args.session_id)
          }

          sessions.delete(session.id)

          sessions.set(session.id, session)

          const chars = args.chars ?? ''
          const started = performance.now()

          if (session.state._tag === 'Running') {
            const requested = args.yield_time_ms ?? 250

            const milliseconds =
              chars === '' ? clamp(requested, 5000, 300_000) : clamp(requested, 250, 30_000)

            const input = () => Effect.succeed(writeInput(session, chars))
            const written = yield* stop ? stop.commit(input) : Effect.suspend(input)

            yield* wait(session, milliseconds, stop, written)
          }

          return yield* readSession(context, sessions, session, started, args)
        })

        return CommandSessions.of({
          exec,
          write,
          sessionIds,
          withIdleCheckout,
          closeThread,
          killAll,
        })
      }),
    )

  static readonly layer = this.layerWithEnvironment()
}
