import { resolve } from 'node:path'

import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ToolContext, ToolStop, ToolStopped } from '@harness/agent-loop/tool-registry'
import type { BackgroundCommand } from '@harness/contracts/background-command'
import type { ThreadId } from '@harness/contracts/ids'
import {
  Clock,
  Context,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  RcMap,
  Result,
  Scope,
  Semaphore,
} from 'effect'

import { makeBackgroundCommands } from './background-commands.ts'
import type { BackgroundCommands, BackgroundStart } from './background-commands.ts'
import { runCheck } from './command-check.ts'
import type { CheckOptions, CheckResult } from './command-check.ts'
import { CommandOutput } from './command-output.ts'
import { traceCommandProcess } from './command-process-span.ts'
import type { RecordLaunch } from './command-process-span.ts'
import { launchCommand } from './command-process.ts'
import type { CommandExit, CommandProcess } from './command-process.ts'
import { sessionToPrune } from './command-session-order.ts'
import { read, terminate, unknownSession, wait, writeInput } from './command-session.ts'
import type {
  CommandResult,
  CommandYieldOptions,
  Session,
  ThreadSessions,
} from './command-session.ts'
import { commandRipgrepDirectory } from './ripgrep-binary.ts'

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

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))

const randomSessionIdCandidate = () => {
  const bytes = new DataView(crypto.getRandomValues(new Uint8Array(6)).buffer)

  return (bytes.getUint16(0) & 0x7f_ff) * 2 ** 32 + bytes.getUint32(2)
}

const cannotStart = (reason: string) =>
  Effect.fail(new ToolFailure({ message: `Cannot start command: ${reason}` }))

type RecordBackground = (command: BackgroundCommand) => Effect.Effect<void, ToolFailure>

const discardLaunch = (sessions: ThreadSessions, session: Session) =>
  Effect.suspend(() =>
    session.output._tag === 'Background' && session.output.published
      ? Effect.void
      : Effect.promise(() => terminate(sessions, session)),
  )

const enforceTimeout = (session: Session, timeout: number) =>
  Effect.raceFirst(
    Deferred.await(session.ended),
    Effect.gen(function* () {
      yield* Effect.sleep(timeout * 1000)

      if (session.output._tag === 'Background' && session.state._tag === 'Running') {
        session.output.stop(session.state.process, timeout)
      }
    }),
  )

export class CommandSessions extends Context.Service<
  CommandSessions,
  {
    readonly environment: Readonly<NodeJS.ProcessEnv>
    readonly background: BackgroundCommands
    readonly startBackground: (
      args: BackgroundStart,
      context: ToolContext,
      record: RecordBackground,
      stop?: ToolStop,
    ) => Effect.Effect<BackgroundCommand, ToolFailure | ToolStopped>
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
    readonly check: (
      command: string,
      directory: string,
      options?: CheckOptions,
    ) => Effect.Effect<CheckResult, ToolFailure>
    readonly sessionIds: (thread: ThreadId) => Effect.Effect<ReadonlySet<number>>
    readonly withIdleCheckout: <A, E>(
      path: string,
      work: Effect.Effect<A, E>,
    ) => Effect.Effect<Option.Option<A>, E>
    readonly closeThread: (thread: ThreadId) => Effect.Effect<void>
  }
>()('@harness/tools/CommandSessions') {
  static readonly layerWithEnvironment = (
    environment = process.env,
    reserveDirectory?: (
      cwd: string,
      command?: { readonly cmd: string; readonly threadId: ThreadId },
    ) => Effect.Effect<() => void, ToolFailure>,
  ) =>
    Layer.effect(
      CommandSessions,
      Effect.gen(function* () {
        const env = { ...environment }
        const fs = yield* FileSystem.FileSystem
        const scope = yield* Effect.scope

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

        const ripgrepDirectory = yield* commandRipgrepDirectory.pipe(
          Effect.option,
          Effect.map(Option.getOrUndefined),
        )

        const byThread = new Map<ThreadId, ThreadSessions>()

        const { background, create, notify, exits } = makeBackgroundCommands(
          byThread,
          yield* Clock.Clock,
        )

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

        const sessionIds = (thread: ThreadId) =>
          Effect.sync(() => {
            const held = new Set(exits.get(thread)?.keys())

            for (const { id, output } of byThread.get(thread)?.values() ?? []) {
              if (output._tag === 'Regular' || output.published) {
                held.add(id)
              }
            }

            return held
          })

        const closeThread = (thread: ThreadId) =>
          Effect.promise(async () => {
            const sessions = byThread.get(thread)

            exits.delete(thread)

            if (sessions) {
              const published = background.list(thread)

              byThread.delete(thread)

              await Promise.all(
                Array.from(sessions.values(), (session) => terminate(sessions, session)),
              )

              for (const { id } of published) {
                notify(thread, id, undefined)
              }
            }
          })

        yield* Effect.addFinalizer(() =>
          Effect.forEach(byThread.keys(), closeThread, { concurrency: 'unbounded', discard: true }),
        )

        const check = Effect.fnUntraced(function* (
          command: string,
          directory: string,
          { syntaxOnly = false, verify = Effect.void }: CheckOptions = {},
        ) {
          const cwd = yield* workingDirectory(directory)

          if (reserveDirectory) {
            yield* Effect.acquireRelease(reserveDirectory(cwd), (release) => Effect.sync(release))
          }

          yield* verify

          const gate = yield* RcMap.get(launches, cwd)

          return yield* runCheck(
            (append) =>
              Result.map(
                launchCommand({ cmd: command, cwd, syntaxOnly, ripgrepDirectory, env }, append),
                (process) => {
                  running.set(process, cwd)

                  return process
                },
              ),
            (process) => running.delete(process),
            gate,
          )
        }, Effect.scoped)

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

        const launchSession = Effect.fnUntraced(function* (
          args: ExecCommand,
          context: ToolContext,
          stop?: ToolStop,
          job?: BackgroundStart,
        ) {
          const callScope = yield* Effect.scope
          const root = resolve(context.workingDirectory)
          const directory = resolve(root, args.workdir ?? '.')
          const cwd = yield* workingDirectory(directory)

          const checkout =
            directory === root
              ? cwd
              : yield* fs.realPath(root).pipe(Effect.catch((error) => cannotStart(error.message)))

          const launch = (record: RecordLaunch, release: (() => void) | undefined) => {
            const started = performance.now()
            const sessions = byThread.get(context.threadId) ?? new Map<number, Session>()
            let id: number

            do {
              id = randomSessionIdCandidate()
            } while (id < 100_000 || sessions.has(id) || exits.get(context.threadId)?.has(id))

            const prepared: Result.Result<Session['output'], ToolFailure> = job
              ? create(context.threadId, id, job, sessions)
              : Result.succeed(new CommandOutput())

            if (Result.isFailure(prepared)) {
              record(Result.fail(prepared.failure))

              return Effect.fail(prepared.failure)
            }

            const output = prepared.success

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

              try {
                if (session.state._tag === 'Running') {
                  session.state = { _tag: 'Exited', result }

                  if (output._tag === 'Background') {
                    output.finish(result)
                  }
                }
              } finally {
                release?.()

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

            const evicted = sessionToPrune(sessions, (entry) => entry.output._tag === 'Regular')

            if (evicted) {
              void terminate(sessions, evicted)
            }

            return Effect.succeed({ sessions, session, started })
          }

          const discard = ({ sessions, session }: { sessions: ThreadSessions; session: Session }) =>
            discardLaunch(sessions, session).pipe(
              Effect.ensuring(forgetEmpty(context.threadId, sessions)),
            )

          const start = () =>
            Effect.gen(function* () {
              const { threadId } = context

              const release =
                reserveDirectory && (yield* reserveDirectory(cwd, { cmd: args.cmd, threadId }))

              const launched = yield* traceCommandProcess(args.tty, context).pipe(
                Effect.flatMap((record) => launch(record, release)),
                Effect.onError(() => Effect.sync(() => release?.())),
              )

              if (job) {
                yield* Scope.addFinalizer(callScope, discard(launched))

                if (job.timeout !== undefined) {
                  yield* Effect.forkIn(enforceTimeout(launched.session, job.timeout), scope, {
                    startImmediately: true,
                  })
                }
              }

              return launched
            })

          const commit = stop ? stop.commit(start, discard) : Effect.uninterruptible(start())

          return yield* RcMap.get(launches, checkout).pipe(
            Effect.flatMap((gate) => gate.withPermit(commit)),
          )
        })

        const startBackground = Effect.fnUntraced(function* (
          args: BackgroundStart,
          context: ToolContext,
          record: RecordBackground,
          stop?: ToolStop,
        ) {
          const { session } = yield* launchSession({ cmd: args.command }, context, stop, args)
          const output = session.output

          if (output._tag !== 'Background') {
            return yield* unknownSession(session.id)
          }

          yield* record(output.command)

          if (session.state._tag === 'Collected') {
            return yield* unknownSession(session.id)
          }

          return output.publish()
        }, Effect.scoped)

        const exec = Effect.fnUntraced(function* (
          args: ExecCommand,
          context: ToolContext,
          stop?: ToolStop,
        ) {
          const { sessions, session, started } = yield* Effect.scoped(
            launchSession(args, context, stop),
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

          if (!sessions || !session || session.output._tag === 'Background') {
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
          environment: env,
          background,
          startBackground,
          exec,
          write,
          check,
          sessionIds,
          withIdleCheckout,
          closeThread,
        })
      }),
    )

  static readonly layer = this.layerWithEnvironment()
}
