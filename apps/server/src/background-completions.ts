import { pendingInput } from '@harness/agent-loop/thread-projections'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { BackgroundCommand } from '@harness/contracts/background-command'
import { InputId } from '@harness/contracts/ids'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { withThreadLock } from '@harness/thread-runtime/thread-runtime'
import { openCommandSessions } from '@harness/tools/command-session-closure'
import type { CommandSessions } from '@harness/tools/command-sessions'
import { Effect, Option, Queue, Schedule } from 'effect'

import { storedThread } from './thread-attempt.ts'
import type { ThreadChanges } from './thread-changes.ts'

type Commands = CommandSessions['Service']['background']

type Delivery = {
  readonly owned: (id: ThreadId) => boolean
  readonly resume: (id: ThreadId) => Effect.Effect<void>
  readonly changes: ThreadChanges
}

type Reports = Exclude<
  Extract<ThreadEventData, { _tag: 'InputQueued' }>['background'],
  true | undefined
>

const report = ({ id, status, exitCode }: BackgroundCommand): Reports =>
  status === 'completed' || status === 'error'
    ? [{ id, status, ...(exitCode !== undefined && { exitCode }) }]
    : []

const continuation = (reports: Reports): ThreadEventData => ({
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
  command: BackgroundCommand,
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

const successfulRuns = (events: ReadonlyArray<ThreadEvent>) =>
  new Set(
    events.flatMap((event) =>
      event._tag === 'RunEnded' && event.failure === undefined ? [event.runId] : [],
    ),
  )

const completionBatch = (
  commands: Commands,
  id: ThreadId,
  ids: ReadonlySet<number>,
  events: ReadonlyArray<ThreadEvent>,
  coordinator: boolean,
) => {
  const run = projectThreadRun(events)
  const completed = successfulRuns(events)

  const canContinue = (origin: RunId | undefined) =>
    origin !== undefined && completed.has(origin) && run.completedSequence !== undefined

  const waiting = run.runId !== undefined || pendingInput(events).length > 0
  const open = openCommandSessions(events)
  const batch: Array<ThreadEventData> = []
  const reports: Array<Reports[number]> = []
  const done: Array<number> = []

  for (const command of commands.list(id).filter((entry) => ids.has(entry.id))) {
    const key = command.id
    const origin = open.get(key)
    const resume = coordinator && commands.pending(id, key)

    if (resume && waiting) {
      continue
    }

    done.push(key)

    const closed = backgroundClosure(command, origin)

    if (!closed) {
      continue
    }

    batch.push(closed)

    if (resume && canContinue(origin)) {
      reports.push(...report(command))
    }
  }

  if (reports.length > 0) {
    batch.push(continuation(reports))
  }

  return { batch, done, resumes: reports.length > 0 }
}

export const makeBackgroundCompletions = (
  database: string,
  commands: Commands,
  delivery: Delivery,
) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<ThreadId>()
    const pending = new Map<ThreadId, Set<number>>()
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

    const detach = commands.subscribe((id, key, command) => {
      if (!command) {
        const ids = pending.get(id)

        if (ids?.delete(key) && ids.size === 0) {
          pending.delete(id)
        }
      } else if (command.finishedAt !== undefined) {
        const ids = pending.get(id) ?? new Set<number>()

        pending.set(id, ids.add(key))

        wake(id)
      }
    })

    yield* Effect.addFinalizer(() => Effect.sync(detach))

    const commit = (id: ThreadId) =>
      Effect.gen(function* () {
        const thread = yield* storedThread(database, id)

        if (Option.isNone(thread) || thread.value.archivedAt !== null) {
          pending.delete(id)

          return false
        }

        const store = yield* ThreadStore
        const events = yield* store.read(id)
        const ids = pending.get(id)

        if (!ids || delivery.owned(id)) {
          return false
        }

        const { batch, done, resumes } = completionBatch(
          commands,
          id,
          ids,
          events,
          thread.value.coordinator === null,
        )

        if (batch.length > 0) {
          yield* store.appendBatch(id, batch)

          delivery.changes.publish(id, 'Durable')
        }

        for (const key of done) {
          ids.delete(key)

          commands.acknowledge(id, key)
        }

        if (ids.size === 0 && ids === pending.get(id)) {
          pending.delete(id)
        }

        return resumes
      }).pipe(Effect.provide(ThreadStore.sqlite(database)))

    const deliver = Effect.fnUntraced(function* (id: ThreadId) {
      queued.delete(id)

      if (delivery.owned(id) || !pending.has(id)) {
        return
      }

      if (yield* withThreadLock(database, id, commit(id))) {
        yield* delivery.resume(id)
      }
    })

    const backoff = Schedule.min([
      Schedule.exponential('100 millis'),
      Schedule.spaced('30 seconds'),
    ])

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
