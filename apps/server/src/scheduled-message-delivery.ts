import { inputRun } from '@harness/agent-loop/run-cancellation'
import { projectPendingQuestion, projectThreadRun } from '@harness/agent-loop/thread-status'
import { readInputReceiptEvents } from '@harness/agent-loop/thread-store'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type {
  DeliveryFailure,
  DeliveryHold,
  ScheduledDelivery,
} from '@harness/contracts/scheduled-message'
import { CheckoutFailure } from '@harness/contracts/workspace-repair'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Option, Schema } from 'effect'
import type { DateTime } from 'effect'

import { latestRunEvents } from './coordination-progress.ts'
import { sendableSlot } from './schedule-recurrence.ts'
import type {
  makeScheduledMessageStore,
  RunEnd,
  RunOutcome,
  ScheduledRow,
} from './scheduled-message-store.ts'
import { clientInputRejection, storedThread } from './thread-attempt.ts'
import type { ThreadCreation } from './thread-creation.ts'
import type { ThreadExecution } from './thread-execution.ts'
import { unavailable } from './workspace-unavailable.ts'

const failures: Partial<Record<WorkspaceError['reason'], DeliveryFailure>> = {
  Archived: 'Archived',
  InvalidSettings: 'Settings',
  ModelUnavailable: 'Settings',
  InvalidAccount: 'Account',
  InvalidInput: 'Mentions',
}

const deliveryFailure = (reason: WorkspaceError['reason']): DeliveryFailure =>
  failures[reason] ?? (Schema.is(CheckoutFailure)(reason) ? 'Checkout' : 'Unavailable')

const deadTarget = (reason: WorkspaceError['reason']) =>
  reason === 'NotFound' || reason === 'WorkerThread'

const deliveryOf = (row: ScheduledRow, slot: number): ScheduledDelivery => ({
  slot,
  inputId: InputId.make(`scheduled:${row.id}:${slot}`),
  text: row.text,
  mentions: row.mentions,
})

const withdrawn = { status: 'Failed', failure: 'Cancelled', settled: true } as const

const runOutcome = (end: RunEnd | undefined): RunOutcome | undefined => {
  if (end === undefined) {
    return undefined
  }

  if (end.tag === 'RunCancelled') {
    return { status: 'Failed', failure: 'Stopped', settled: true }
  }

  const settled = end.tag === 'RunEnded'

  if (settled && end.failure === null) {
    return { status: 'Completed', failure: null, settled }
  }

  return settled || end.tag === 'RunPaused'
    ? {
        status: 'Failed',
        failure: end.failure === 'UsageLimitReached' ? 'UsageLimit' : 'RunFailed',
        settled,
      }
    : undefined
}

const spentOnce = ({ schedule, lastAt }: ScheduledRow) =>
  schedule._tag === 'Once' && lastAt !== null && lastAt >= schedule.at

export const makeScheduledDelivery = (
  database: string,
  store: Effect.Success<ReturnType<typeof makeScheduledMessageStore>>,
  readZone: Effect.Effect<DateTime.TimeZone>,
  execution: ThreadExecution['Service'],
  creation: ThreadCreation['Service'],
) => {
  const receiptOf = (thread: ThreadId, inputId: InputId) =>
    readInputReceiptEvents(database, thread, inputId).pipe(Effect.mapError(unavailable))

  const holdOf = Effect.fnUntraced(function* (thread: ThreadId) {
    const stored = yield* storedThread(database, thread)

    if (Option.isNone(stored)) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    const rejected = clientInputRejection(stored)

    if (rejected) {
      return yield* rejected
    }

    const events = yield* latestRunEvents(store.sql, thread).pipe(Effect.mapError(unavailable))
    const { runId, failure } = projectThreadRun(events)

    if (projectPendingQuestion(events)) {
      return 'Question' satisfies DeliveryHold
    }

    if (runId === undefined) {
      return execution.agentBusy(thread) ? ('Running' satisfies DeliveryHold) : undefined
    }

    if (failure === undefined) {
      return 'Running' satisfies DeliveryHold
    }

    return failure.reason === 'UsageLimitReached'
      ? ('UsageLimit' satisfies DeliveryHold)
      : undefined
  })

  const fail = Effect.fnUntraced(function* (
    row: ScheduledRow,
    slot: number,
    { reason }: WorkspaceError,
  ) {
    yield* store.failed(
      row.id,
      slot,
      deliveryFailure(reason),
      deadTarget(reason),
      yield* Clock.currentTimeMillis,
    )
  })

  const submit = Effect.fnUntraced(function* (row: ScheduledRow, delivery: ScheduledDelivery) {
    const { inputId, text, mentions } = delivery
    const receipt = (yield* receiptOf(row.thread, inputId)).at(-1)?._tag

    if (receipt === 'InputAccepted' || receipt === 'InputWithdrawn') {
      return
    }

    yield* creation.ensureReady(row.thread)

    yield* execution.submit({ id: row.thread, inputId, text, mentions }, undefined, {
      deferred: { whenIdle: true },
    })
  })

  const deliver = Effect.fnUntraced(function* (row: ScheduledRow, delivery: ScheduledDelivery) {
    const refused = yield* submit(row, delivery).pipe(
      Effect.as(undefined),
      Effect.catch((error) => Effect.succeed(error)),
    )

    const saved = refused ? (yield* receiptOf(row.thread, delivery.inputId)).length > 0 : true

    if (saved) {
      yield* store.sent(row.id, delivery, yield* Clock.currentTimeMillis)

      execution.changes.publish(row.thread, 'Interactive')

      return
    }

    if (refused?.reason === 'Busy') {
      yield* store.release(row.id, delivery)

      return
    }

    if (refused) {
      yield* fail(row, delivery.slot, refused)
    }
  })

  const start = Effect.fnUntraced(function* (row: ScheduledRow, slot: number) {
    const held = yield* holdOf(row.thread)

    if (held) {
      yield* store.hold(row, held)

      return
    }

    const delivery = deliveryOf(row, slot)

    if (yield* store.claim(row, delivery)) {
      yield* deliver(row, delivery)
    }
  })

  const recover = Effect.fnUntraced(function* (row: ScheduledRow, delivery: ScheduledDelivery) {
    const receipt = yield* receiptOf(row.thread, delivery.inputId)

    if (receipt.length > 0) {
      yield* deliver(row, delivery)

      return
    }

    const now = yield* Clock.currentTimeMillis

    if (sendableSlot(row.schedule, delivery.slot, now, yield* readZone) !== delivery.slot) {
      yield* store.failed(row.id, delivery.slot, 'Missed', false, now)

      return
    }

    yield* store.release(row.id, delivery)
  })

  const work = (id: string) =>
    Effect.gen(function* () {
      const row = yield* store.find(id)

      if (row?.delivery) {
        yield* recover(row, row.delivery)
      }

      const current = row?.delivery ? yield* store.find(id) : row
      const slot = current?.waitingAt ?? null

      if (current && slot !== null) {
        yield* start(current, slot).pipe(
          Effect.catch((error) =>
            error.reason === 'Unavailable' ? Effect.fail(error) : fail(current, slot, error),
          ),
        )
      }
    }).pipe(
      Effect.catch(({ reason }) =>
        Effect.logWarning('Could not send a scheduled message.', { id, reason }),
      ),
    )

  const settle = Effect.fnUntraced(function* (row: ScheduledRow, inputId: InputId) {
    const receipt = yield* receiptOf(row.thread, inputId)
    const run = Option.getOrUndefined(inputRun(receipt, inputId))

    const outcome =
      receipt.at(-1)?._tag === 'InputWithdrawn'
        ? withdrawn
        : run && runOutcome(yield* store.runEnd(row.thread, run))

    if (outcome?.status === 'Completed' && spentOnce(row)) {
      yield* store.remove(row.id)
    } else if (outcome) {
      yield* store.outcome(row, outcome)
    }
  })

  return { work, settle }
}
