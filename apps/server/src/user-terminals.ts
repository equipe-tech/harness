import type { ThreadId } from '@harness/contracts/ids'
import type {
  TerminalFrame,
  TerminalSize,
  TerminalTarget,
  UserTerminal,
} from '@harness/contracts/user-terminal'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Effect, Latch, Result, Stream } from 'effect'

import { launchShell } from './terminal-shell.ts'
import type { Shell } from './terminal-shell.ts'

const terminalLimit = 8
const outputInterval = '16 millis'

export const terminalHistoryLimit = 256_000

type Session = {
  readonly thread: ThreadId
  readonly cwd: string
  readonly watchers: Set<Latch.Latch>
  terminal: UserTerminal
  size: TerminalSize | undefined
  shell: Shell | undefined
  history: string
  end: number
  generation: number
}

type Position = { readonly generation: number; readonly at: number }

const retained = (history: string) => {
  if (history.length <= terminalHistoryLimit) {
    return history
  }

  const tail = history.slice(-terminalHistoryLimit)

  return tail.slice(tail.indexOf('\n') + 1)
}

const frameAfter = (
  { history, end, generation }: Session,
  position: Position | undefined,
): TerminalFrame | undefined => {
  const missed = position?.generation === generation ? end - position.at : undefined

  if (missed === undefined || missed > history.length) {
    return { _tag: 'Snapshot', output: retained(history) }
  }

  return missed === 0 ? undefined : { _tag: 'Output', output: history.slice(-missed) }
}

const freeNumber = (sessions: Iterable<Session>) => {
  const taken = new Set(Array.from(sessions, ({ terminal }) => terminal.number))

  let number = 1

  while (taken.has(number)) {
    number++
  }

  return number
}

const missing = () => new WorkspaceError({ reason: 'NotFound' })

const wake = (watchers: Iterable<Latch.Latch> = []) => {
  for (const watcher of watchers) {
    watcher.openUnsafe()
  }
}

const watched = (watchers: Set<Latch.Latch>, released: () => void = () => undefined) =>
  Effect.acquireRelease(
    Effect.map(Latch.make(true), (signal) => {
      watchers.add(signal)

      return signal
    }),
    (signal) =>
      Effect.sync(() => {
        watchers.delete(signal)

        released()
      }),
  )

const next = (signal: Latch.Latch) =>
  Effect.andThen(
    signal.await,
    Effect.sync(() => signal.closeUnsafe()),
  )

export const makeUserTerminals = (
  threadOf: (id: ThreadId) => Effect.Effect<SavedThread, WorkspaceError>,
  env: NodeJS.ProcessEnv,
) =>
  Effect.gen(function* () {
    const byThread = new Map<ThreadId, Map<string, Session>>()
    const lists = new Map<ThreadId, Set<Latch.Latch>>()

    const held = ({ id, terminal }: TerminalTarget) => byThread.get(id)?.get(terminal)

    const find = (target: TerminalTarget) =>
      Effect.suspend(() => {
        const session = held(target)

        return session ? Effect.succeed(session) : Effect.fail(missing())
      })

    const listed = (thread: ThreadId) => wake(lists.get(thread))

    const remove = (session: Session) => {
      const sessions = byThread.get(session.thread)

      if (sessions?.get(session.terminal.id) !== session) {
        return
      }

      sessions.delete(session.terminal.id)

      if (sessions.size === 0) {
        byThread.delete(session.thread)
      }

      wake(session.watchers)

      listed(session.thread)
    }

    const append = (session: Session, output: string) => {
      const history = session.history + output

      session.history = history.length > 2 * terminalHistoryLimit ? retained(history) : history

      session.end += output.length

      wake(session.watchers)
    }

    const ended = (session: Session, exitCode?: number) => {
      session.shell = undefined

      if (exitCode === 0) {
        remove(session)

        return
      }

      const { id, number } = session.terminal

      session.terminal = {
        id,
        number,
        status: 'Exited',
        ...(exitCode !== undefined && { exitCode }),
      }

      listed(session.thread)
    }

    const start = (session: Session, size: TerminalSize) => {
      const launched = Result.try(() =>
        launchShell({
          cwd: session.cwd,
          env,
          size,
          append: (output) => append(session, output),
        }),
      )

      if (Result.isFailure(launched)) {
        ended(session)

        return
      }

      const shell = launched.success

      session.shell = shell

      void shell.exited.then((code) => ended(session, code))
    }

    const register = (thread: ThreadId, cwd: string) => {
      const sessions = byThread.getOrInsertComputed(thread, () => new Map<string, Session>())

      if (sessions.size >= terminalLimit) {
        return Effect.fail(new WorkspaceError({ reason: 'Busy' }))
      }

      const session: Session = {
        thread,
        cwd,
        watchers: new Set(),
        terminal: {
          id: crypto.randomUUID(),
          number: freeNumber(sessions.values()),
          status: 'Running',
        },
        size: undefined,
        shell: undefined,
        history: '',
        end: 0,
        generation: 0,
      }

      sessions.set(session.terminal.id, session)

      return Effect.succeed(session)
    }

    const close = (session: Session) =>
      Effect.promise(async () => {
        remove(session)

        await session.shell?.close()
      })

    const closeThreads = (ids: Iterable<ThreadId>) =>
      Effect.forEach(
        Array.from(ids).flatMap((id) => Array.from(byThread.get(id)?.values() ?? [])),
        close,
        { concurrency: 'unbounded', discard: true },
      )

    yield* Effect.addFinalizer(() => Effect.suspend(() => closeThreads(byThread.keys())))

    return {
      open: (id: ThreadId) =>
        Effect.gen(function* () {
          const { cwd } = yield* threadOf(id)
          const session = yield* Effect.suspend(() => register(id, cwd))

          yield* threadOf(id).pipe(Effect.onError(() => close(session)))

          listed(id)

          return session.terminal
        }),
      write: (target: TerminalTarget, data: string) =>
        Effect.map(find(target), ({ shell }) => shell?.write(data)),
      resize: (target: TerminalTarget, size: TerminalSize) =>
        Effect.map(find(target), (session) => {
          const started = session.size !== undefined

          session.size = size

          if (started) {
            session.shell?.resize(size)
          } else {
            start(session, size)
          }
        }),
      restart: (target: TerminalTarget) =>
        Effect.map(find(target), (session) => {
          const { size, terminal } = session

          if (terminal.status !== 'Exited' || size === undefined) {
            return
          }

          session.terminal = { id: terminal.id, number: terminal.number, status: 'Running' }

          session.history = ''

          session.end = 0

          session.generation++

          start(session, size)

          wake(session.watchers)

          listed(session.thread)
        }),
      close: (target: TerminalTarget) =>
        Effect.suspend(() => {
          const session = held(target)

          return session ? close(session) : Effect.void
        }),
      closeThreads,
      watchList: (id: ThreadId): Stream.Stream<ReadonlyArray<UserTerminal>> =>
        Stream.unwrap(
          Effect.suspend(() => {
            const watchers = lists.getOrInsertComputed(id, () => new Set())

            return watched(watchers, () => {
              if (watchers.size === 0 && lists.get(id) === watchers) {
                lists.delete(id)
              }
            })
          }).pipe(
            Effect.map((signal) =>
              Stream.fromEffectRepeat(
                Effect.map(next(signal), () =>
                  Array.from(byThread.get(id)?.values() ?? [], ({ terminal }) => terminal),
                ),
              ),
            ),
          ),
        ),
      watch: (target: TerminalTarget): Stream.Stream<TerminalFrame, WorkspaceError> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const session = yield* find(target)
            const signal = yield* watched(session.watchers)
            let position: Position | undefined

            const step = Effect.gen(function* () {
              if (position !== undefined) {
                yield* Effect.sleep(outputInterval)
              }

              yield* next(signal)

              if (held(target) !== session) {
                return yield* missing()
              }

              const frame = frameAfter(session, position)

              position = { generation: session.generation, at: session.end }

              return frame
            })

            return Stream.fromEffectRepeat(step).pipe(Stream.filter((frame) => frame !== undefined))
          }),
        ),
    }
  })

export type UserTerminals = Effect.Success<ReturnType<typeof makeUserTerminals>>
