import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type {
  BackgroundCommand,
  BackgroundLog,
  CommandLog,
} from '@harness/contracts/background-command'
import type { ThreadId } from '@harness/contracts/ids'
import { Result, Struct } from 'effect'
import type { Clock } from 'effect'

import { BackgroundOutput } from './command-output.ts'
import { exitCode } from './command-process.ts'
import type { CommandExit, CommandProcess } from './command-process.ts'
import type { ThreadSessions } from './command-session.ts'

export const backgroundNameLimit = 120

export type BackgroundStart = {
  readonly command: string
  readonly name?: string
  readonly completion?: BackgroundCommand['completion']
  readonly timeout?: number
}

type Listener = (threadId: ThreadId, id: number, command: BackgroundCommand | undefined) => void

type WebTarget = { readonly threadId: ThreadId; readonly commandId: number | undefined }

type Subscription = { readonly listener: Listener }

type Watchers = Map<number | undefined, Set<Subscription>>

type Change = 'Summary' | 'Output'

type Changed = (command: BackgroundCommand, change: Change) => void

type View = 'Session' | 'Web'

type ExitRecord = Omit<BackgroundCommand, 'command' | 'lastLine'>

type PendingExit = ExitRecord & { acknowledged: boolean }

export type BackgroundCommands = {
  readonly exits: ReadonlyMap<ThreadId, ReadonlyMap<number, ExitRecord>>
  readonly trackExits: (wake: (thread: ThreadId) => void) => () => void
  readonly delivered: (thread: ThreadId, ids: ReadonlyArray<number>) => void
  readonly list: (threadId: ThreadId, view?: View) => ReadonlyArray<BackgroundCommand>
  readonly log: (threadId: ThreadId, id: number) => BackgroundLog | undefined
  readonly detail: (threadId: ThreadId, id: number) => CommandLog | undefined
  readonly stop: (threadId: ThreadId, id: number) => BackgroundCommand | undefined
  readonly dismiss: (threadId: ThreadId, id: number, startedAt: number) => boolean
  readonly pending: (threadId: ThreadId, id: number) => boolean
  readonly acknowledge: (threadId: ThreadId, id: number) => void
  readonly subscribe: (listener: Listener, target?: WebTarget) => () => void
}

const outcome = (
  result: Result.Result<CommandExit, ToolFailure>,
  command: BackgroundCommand,
): Pick<BackgroundCommand, 'status' | 'exitCode' | 'diagnostic'> => {
  const failureStatus = command.status === 'stopping' && !command.diagnostic ? 'stopped' : 'error'

  if (Result.isFailure(result)) {
    return { status: failureStatus, diagnostic: result.failure.message }
  }

  const code = exitCode(result.success)

  if (command.status === 'stopping') {
    return { status: failureStatus, exitCode: code }
  }

  return { status: code === 0 ? 'completed' : 'error', exitCode: code }
}

export class BackgroundSession {
  readonly _tag = 'Background'
  command: BackgroundCommand
  published = false
  acknowledged = false
  dismissOnExit = false
  private lastOutputAt: number | undefined
  private readonly output = new BackgroundOutput()
  private readonly changed: Changed
  private readonly clock: Clock.Clock

  constructor(id: number, args: BackgroundStart, clock: Clock.Clock, changed: Changed) {
    this.clock = clock
    this.changed = changed

    this.command = {
      id,
      command: args.command,
      name: args.name?.trim() || 'Background command',
      completion: args.completion ?? 'notify',
      status: 'running',
      startedAt: clock.currentTimeMillisUnsafe(),
      lastLine: '',
    }
  }

  get log() {
    return this.output.snapshot()
  }

  get detail(): CommandLog {
    const { command, diagnostic, finishedAt } = this.command

    return {
      ...this.log,
      command,
      ...(diagnostic !== undefined && { diagnostic }),
      ...(finishedAt !== undefined && { finished: true as const }),
      ...(this.lastOutputAt !== undefined && { lastOutputAt: this.lastOutputAt }),
    }
  }

  append(text: string): void {
    if (!text || this.command.finishedAt !== undefined) {
      return
    }

    const lastLine = this.output.append(text)

    this.command = { ...this.command, lastLine }
    this.lastOutputAt = this.clock.currentTimeMillisUnsafe()

    if (this.published) {
      this.changed(this.command, 'Output')
    }
  }

  stop(process: CommandProcess, timeout?: number): void {
    if (this.command.status !== 'running' || process.hasExited()) {
      return
    }

    this.command = { ...this.command, status: 'stopping' }

    if (timeout !== undefined) {
      this.command = { ...this.command, diagnostic: `Timed out after ${timeout} seconds.` }
    }

    process.kill()

    if (this.published) {
      this.changed(this.command, 'Summary')
    }
  }

  finish(result: Result.Result<CommandExit, ToolFailure>): void {
    this.output.finish()

    this.command = {
      ...this.command,
      ...outcome(result, this.command),
      finishedAt: this.clock.currentTimeMillisUnsafe(),
    }

    if (this.published) {
      this.changed(this.command, 'Summary')
    }
  }

  publish(): BackgroundCommand {
    this.published = true

    this.changed(this.command, 'Summary')

    return this.command
  }
}

const visible = (sessions: ThreadSessions | undefined, id: number) => {
  const output = sessions?.get(id)?.output

  return output?._tag === 'Background' && output.published ? output : undefined
}

const expiredCommands = (sessions: ThreadSessions, id: number) => {
  const session = sessions.get(id)

  if (session?.state._tag !== 'Exited') {
    return []
  }

  sessions.delete(id)

  sessions.set(id, session)

  const finished = Array.from(sessions.keys()).filter(
    (key) => visible(sessions, key)?.command.finishedAt !== undefined,
  )

  return finished.slice(0, -20)
}

export const makeBackgroundCommands = (
  byThread: ReadonlyMap<ThreadId, ThreadSessions>,
  clock: Clock.Clock,
) => {
  const observers = new Set<Subscription>()
  const listeners = new Map<ThreadId, Watchers>()
  const exits = new Map<ThreadId, Map<number, PendingExit>>()

  const deliver = (
    group: ReadonlySet<Subscription> | undefined,
    threadId: ThreadId,
    id: number,
    command: BackgroundCommand | undefined,
  ) => {
    if (group) {
      for (const { listener } of group) {
        listener(threadId, id, command)
      }
    }
  }

  const notify = (
    threadId: ThreadId,
    id: number,
    command: BackgroundCommand | undefined,
    change: Change = 'Summary',
  ) => {
    deliver(observers, threadId, id, command)

    const thread = listeners.get(threadId)

    if (change === 'Summary') {
      deliver(thread?.get(undefined), threadId, id, command)
    }

    deliver(thread?.get(id), threadId, id, command)
  }

  const create = (
    threadId: ThreadId,
    id: number,
    args: BackgroundStart,
    sessions: ThreadSessions,
  ) => {
    const active = Array.from(sessions.values()).filter(
      ({ output, state }) =>
        output._tag === 'Background' && (!output.published || state._tag === 'Running'),
    )

    if (active.length >= 8) {
      return Result.fail(
        new ToolFailure({ message: 'This thread has 8 active background commands.' }),
      )
    }

    return Result.succeed(
      new BackgroundSession(id, args, clock, (command, change) => {
        if (byThread.get(threadId) !== sessions || !sessions.has(id)) {
          return
        }

        if (command.finishedAt !== undefined) {
          for (const expired of expiredCommands(sessions, id)) {
            sessions.delete(expired)

            notify(threadId, expired, undefined)
          }
        }

        notify(threadId, id, command, change)
      }),
    )
  }

  const background: BackgroundCommands = {
    exits,
    trackExits: (wake) => {
      const detach = background.subscribe((thread, key, command) => {
        if (command?.finishedAt === undefined) {
          return
        }

        const records = exits.get(thread) ?? new Map<number, PendingExit>()

        records.set(key, {
          ...Struct.omit(command, ['command', 'lastLine']),
          acknowledged: visible(byThread.get(thread), key)?.acknowledged ?? false,
        })

        exits.set(thread, records)

        wake(thread)
      })

      return () => {
        detach()

        exits.clear()
      }
    },
    delivered: (thread, ids) => {
      const records = exits.get(thread)

      for (const key of ids) {
        records?.delete(key)

        background.acknowledge(thread, key)
      }

      if (records?.size === 0) {
        exits.delete(thread)
      }
    },
    list: (threadId, view = 'Session') => {
      const sessions = byThread.get(threadId)

      return Array.from(sessions?.keys() ?? []).flatMap((id) => {
        const job = visible(sessions, id)

        if (!job || (view === 'Web' && job.dismissOnExit && job.command.finishedAt !== undefined)) {
          return []
        }

        return [job.command]
      })
    },
    log: (threadId, id) => visible(byThread.get(threadId), id)?.log,
    detail: (threadId, id) => visible(byThread.get(threadId), id)?.detail,
    stop: (threadId, id) => {
      const sessions = byThread.get(threadId)
      const job = visible(sessions, id)
      const state = sessions?.get(id)?.state

      if (state?._tag === 'Running') {
        job?.stop(state.process)
      }

      return job?.command
    },
    dismiss: (threadId, id, startedAt) => {
      const job = visible(byThread.get(threadId), id)

      if (!job || job.command.startedAt !== startedAt) {
        return false
      }

      if (job.dismissOnExit) {
        return true
      }

      job.dismissOnExit = true

      if (job.command.finishedAt === undefined) {
        background.stop(threadId, id)
      } else {
        deliver(listeners.get(threadId)?.get(undefined), threadId, id, undefined)
      }

      return true
    },
    pending: (threadId, id) => {
      const job = visible(byThread.get(threadId), id)

      const record = exits.get(threadId)?.get(id)
      const command = job?.command ?? record

      return (
        command?.completion === 'resume' &&
        !(job ?? record)?.acknowledged &&
        (command.status === 'completed' || command.status === 'error')
      )
    },
    acknowledge: (threadId, id) => {
      const job = visible(byThread.get(threadId), id)

      const record = exits.get(threadId)?.get(id)

      if (job) {
        job.acknowledged = true
      }

      if (record) {
        record.acknowledged = true
      }
    },
    subscribe: (listener, target) => {
      const subscription = { listener }

      if (!target) {
        observers.add(subscription)

        return () => observers.delete(subscription)
      }

      const { threadId, commandId } = target
      const thread = listeners.getOrInsertComputed(threadId, (): Watchers => new Map())
      const group = thread.getOrInsertComputed(commandId, () => new Set<Subscription>())

      group.add(subscription)

      return () => {
        if (group.delete(subscription) && group.size === 0) {
          thread.delete(commandId)

          if (thread.size === 0) {
            listeners.delete(threadId)
          }
        }
      }
    },
  }

  return { background, create, notify, exits }
}
