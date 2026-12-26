import { openCommandSessions, pendingInput } from '@harness/agent-loop/thread-projections'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { BackgroundCommand } from '@harness/contracts/background-command'
import { InputId } from '@harness/contracts/ids'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { SubmitThreadInput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import type { CommandSessions } from '@harness/tools/command-sessions'
import { Effect, Option, Queue, Schedule } from 'effect'

import type { ThreadChanges } from './thread-changes.ts'
import type { ThreadLookup } from './thread-lookup.ts'

type Commands = CommandSessions['Service']['background']

type ExitRecord = Omit<BackgroundCommand, 'command' | 'lastLine'>

type Delivery = {
  readonly stored: ThreadLookup
  readonly authority: ThreadAuthority
  readonly owned: (id: ThreadId) => boolean
  readonly submit: (request: SubmitThreadInput) => Effect.Effect<unknown, WorkspaceError>
  readonly changes: ThreadChanges
}

type Reports = Exclude<
  Extract<ThreadEventData, { _tag: 'InputQueued' }>['background'],
  true | undefined
>

const report = ({ id, status, exitCode }: ExitRecord): Reports =>
  status === 'completed' || status === 'error'
    ? [{ id, status, ...(exitCode !== undefined && { exitCode }) }]
    : []

const continuation = (reports: Reports): Extract<ThreadEventData, { _tag: 'InputQueued' }> => ({
  _tag: 'InputQueued',
  inputId: InputId.make(crypto.randomUUID()),
  text: '',
  delivery: 'FollowUp',
  continuation: true,
  background: reports,
  mentions: [],
  attachments: [],
})

export const backgroundClosure = (
  command: ExitRecord,
  runId: RunId | undefined,
): ThreadEventData | undefined => {
  const { name, completion, status, finishedAt, exitCode, diagnostic } = command

  if (
    runId === undefined ||
    finishedAt === undefined ||
    status === 'running' ||
    status === 'stopping'
  ) {
    return
  }

  return {
    _tag: 'CommandSessionClosed',
    sessionId: command.id,
    runId,
    reason: 'Exited',
    background: {
      name,
      completion,
      status,
      finishedAt,
      ...(exitCode !== undefined && { exitCode }),
      ...(diagnostic !== undefined && { diagnostic }),
    },
  }
}

const completionHistory = (events: ReadonlyArray<ThreadEvent>) => {
  const completed = new Set<RunId>()
  const saved = new Map<number, RunId>()

  for (const event of events) {
    if (event._tag === 'RunEnded' && event.failure === undefined) {
      completed.add(event.runId)
    } else if (event._tag === 'CommandSessionClosed' && event.background) {
      saved.set(event.sessionId, event.runId)
    } else if (event._tag === 'CommandSessionOpened') {
      saved.delete(event.sessionId)
    }
  }

  return { completed, saved }
}

const completionBatch = (
  commands: Commands,
  id: ThreadId,
  exits: ReadonlyMap<number, ExitRecord>,
  events: ReadonlyArray<ThreadEvent>,
  coordinator: boolean,
) => {
  const run = projectThreadRun(events)
  const { completed, saved } = completionHistory(events)

  const open = openCommandSessions(events)
  const waiting = run.runId !== undefined || pendingInput(events).length > 0

  const canContinue = (key: number) => {
    const origin = open.get(key) ?? saved.get(key)

    return origin !== undefined && completed.has(origin) && run.completedSequence !== undefined
  }

  const batch: Array<ThreadEventData> = []
  const reports: Array<Reports[number]> = []
  const done: Array<number> = []

  for (const command of exits.values()) {
    const key = command.id
    const closed = backgroundClosure(command, open.get(key))

    if (closed) {
      batch.push(closed)
    }

    const resume = coordinator && commands.pending(id, key)

    if (resume && waiting) {
      continue
    }

    done.push(key)

    if (resume && canContinue(key)) {
      reports.push(...report(command))
    }
  }

  if (reports.length === 0) {
    return { batch, done, inputId: undefined }
  }

  const followUp = continuation(reports)

  batch.push(followUp)

  return { batch, done, inputId: followUp.inputId }
}

export const makeBackgroundCompletions = (
  database: string,
  commands: Commands,
  delivery: Delivery,
) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<ThreadId>()
    const pending = commands.exits
    const queued = new Set<ThreadId>()
    const delivering = new Set<ThreadId>()

    const wake = (id: ThreadId) => {
      if (pending.has(id) && !queued.has(id) && !delivery.owned(id)) {
        queued.add(id)

        if (!delivering.has(id)) {
          Queue.offerUnsafe(queue, id)
        }
      }
    }

    const detach = commands.trackExits(wake)

    yield* Effect.addFinalizer(() => Effect.sync(detach))

    const commit = (id: ThreadId) =>
      Effect.gen(function* () {
        const thread = yield* delivery.stored(id)

        if (Option.isNone(thread) || thread.value.archivedAt !== null) {
          commands.delivered(id, Array.from(pending.get(id)?.keys() ?? []))

          return undefined
        }

        const store = yield* ThreadStore
        const events = yield* store.read(id)
        const exits = pending.get(id)

        if (!exits || delivery.owned(id)) {
          return undefined
        }

        const { batch, done, inputId } = completionBatch(
          commands,
          id,
          exits,
          events,
          thread.value.coordinator === null,
        )

        if (batch.length > 0) {
          yield* store.appendBatch(id, batch)

          delivery.changes.publish(id, 'Durable')
        }

        commands.delivered(id, done)

        return inputId
      }).pipe(Effect.provide(ThreadStore.sqlite(database)))

    const backoff = Schedule.min([
      Schedule.exponential('100 millis'),
      Schedule.spaced('30 seconds'),
    ])

    const deliver = Effect.fnUntraced(function* (id: ThreadId) {
      queued.delete(id)

      if (delivery.owned(id) || !pending.has(id)) {
        return
      }

      const inputId = yield* delivery.authority.withOwnership(id, () => commit(id))

      if (inputId !== undefined) {
        yield* delivery.submit({ id, inputId, text: '', continuation: true }).pipe(
          Effect.retry({
            while: ({ reason }) => reason === 'Busy' || reason === 'Unavailable',
            schedule: backoff,
          }),
          Effect.catch(({ reason }) =>
            Effect.logWarning('Background follow-up was not accepted.', { id, reason }),
          ),
        )
      }
    })

    yield* Effect.gen(function* () {
      const id = yield* Queue.take(queue)

      delivering.add(id)

      yield* deliver(id).pipe(
        Effect.tapError((error) =>
          Effect.logWarning('Could not deliver a background command result.', {
            id,
            reason: error._tag,
          }),
        ),
        Effect.retry(backoff),
        Effect.ensuring(
          Effect.sync(() => {
            delivering.delete(id)

            if (queued.delete(id)) {
              wake(id)
            }
          }),
        ),
        Effect.forkScoped,
      )
    }).pipe(Effect.forever, Effect.forkScoped({ startImmediately: true }))

    return { wake }
  })
