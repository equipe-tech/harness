import { mentionsFit } from '@harness/contracts/mention'
import type {
  ChangeScheduledMessage,
  ScheduledMessageChange,
  ScheduledMessageList,
  ScheduleMessage,
} from '@harness/contracts/scheduled-message'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import {
  Clock,
  Context,
  DateTime,
  Effect,
  FiberMap,
  Layer,
  Option,
  Schedule,
  Semaphore,
} from 'effect'

import {
  makeSlotCorrections,
  nextSlot,
  rezonedSlot,
  sameSchedule,
  sendableSlot,
} from './schedule-recurrence.ts'
import { makeScheduledDelivery } from './scheduled-message-delivery.ts'
import { makeScheduledMessageStore, scheduledView } from './scheduled-message-store.ts'
import type { ScheduledRow } from './scheduled-message-store.ts'
import { clientInputRejection, storedThread } from './thread-attempt.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import { readOnly, unavailable } from './workspace-unavailable.ts'

type Listed = Effect.Effect<ScheduledMessageList, WorkspaceError>

type Service = {
  readonly list: Listed
  readonly schedule: (message: ScheduleMessage) => Listed
  readonly change: (request: ChangeScheduledMessage) => Listed
}

const invalid = () => new WorkspaceError({ reason: 'InvalidInput' })

const hostZone = Effect.sync(() => {
  const { timeZone } = new Intl.DateTimeFormat().resolvedOptions()

  return Option.getOrElse(DateTime.zoneMakeNamed(timeZone), () => DateTime.zoneMakeLocal())
})

const MessageZone = Context.Reference<Effect.Effect<DateTime.TimeZone>>(
  '@harness/server/MessageZone',
  { defaultValue: () => hostZone },
)

const requireFuture = (at: number | null) => (at === null ? Effect.fail(invalid()) : Effect.void)

const requireContent = ({ text, mentions }: Pick<ScheduleMessage, 'text' | 'mentions'>) =>
  mentionsFit(text, mentions, []) ? Effect.void : Effect.fail(invalid())

const makeScheduledMessages = Effect.fnUntraced(function* (database: string) {
  const execution = yield* ThreadExecution
  const creation = yield* ThreadCreation
  const store = yield* makeScheduledMessageStore(database)
  const readZone = yield* MessageZone
  const turn = yield* Semaphore.make(1)
  const deliveries = yield* FiberMap.make<string>()
  const { work, settle } = makeScheduledDelivery(database, store, readZone, execution, creation)
  const corrections = makeSlotCorrections()
  let slotsZone: string | undefined

  const list: Listed = Effect.gen(function* () {
    const zone = yield* readZone

    return {
      zone: DateTime.zoneToString(zone),
      messages: (yield* store.list).map(scheduledView),
    }
  })

  const correctSlots = Effect.fnUntraced(function* (now: number, zone: DateTime.TimeZone) {
    for (const row of yield* store.list) {
      if (row.enabled && row.nextAt !== null) {
        const slot =
          corrections.correct({ ...row, slot: row.nextAt }, now, zone) ??
          rezonedSlot(row.schedule, row.nextAt, now, zone)

        if (slot !== null) {
          yield* store.moveSlot(row, slot, now)
        }
      }
    }
  })

  const takeDue = Effect.fnUntraced(function* (
    row: ScheduledRow,
    dueAt: number,
    now: number,
    zone: DateTime.TimeZone,
  ) {
    const slot = sendableSlot(row.schedule, dueAt, now, zone)

    yield* store.takeSlot(
      row,
      slot,
      nextSlot(row.schedule, Math.max(now, slot ?? now), zone, dueAt),
      now,
    )

    return slot !== null
  })

  const advance = Effect.fnUntraced(function* (
    row: ScheduledRow,
    now: number,
    zone: DateTime.TimeZone,
  ) {
    if (row.followed) {
      yield* settle(row, row.followed)
    }

    const due = row.enabled && row.nextAt !== null && row.nextAt <= now
    const taken = due && row.nextAt !== null && (yield* takeDue(row, row.nextAt, now, zone))

    if (taken || row.waitingAt !== null || row.delivery) {
      yield* FiberMap.run(deliveries, row.id, work(row.id), { onlyIfMissing: true })
    }
  })

  const poll = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const zone = yield* readZone
    const zoneName = DateTime.zoneToString(zone)

    if (corrections.observe(now) || slotsZone !== zoneName) {
      yield* correctSlots(now, zone)

      slotsZone = zoneName
    }

    for (const row of yield* store.pending(now)) {
      yield* advance(row, now, zone)
    }
  }).pipe(
    Semaphore.withPermit(turn),
    Effect.catch(({ reason }) =>
      Effect.logWarning('Could not check scheduled messages.', { reason }),
    ),
  )

  const schedule = (message: ScheduleMessage) =>
    Effect.gen(function* () {
      if (yield* store.find(message.id)) {
        return
      }

      const now = yield* Clock.currentTimeMillis
      const nextAt = nextSlot(message.schedule, now, yield* readZone)

      yield* requireContent(message)

      yield* requireFuture(nextAt)

      const thread = yield* storedThread(database, message.thread)

      const rejected = Option.isNone(thread)
        ? new WorkspaceError({ reason: 'NotFound' })
        : clientInputRejection(thread)

      if (rejected) {
        return yield* rejected
      }

      yield* store.insert(message, nextAt, now)
    }).pipe(Semaphore.withPermit(turn), Effect.andThen(list))

  const reschedule = Effect.fnUntraced(function* (
    row: ScheduledRow,
    next: Pick<ScheduledRow, 'schedule' | 'enabled'>,
  ) {
    const now = yield* Clock.currentTimeMillis
    const nextAt = next.enabled ? nextSlot(next.schedule, now, yield* readZone) : null

    if (next.enabled) {
      yield* requireFuture(nextAt)
    }

    yield* store.reschedule(row.id, { ...next, nextAt }, now)
  })

  const edit = Effect.fnUntraced(function* (
    row: ScheduledRow,
    change: Extract<ScheduledMessageChange, { _tag: 'Edit' }>,
  ) {
    if (change.content) {
      yield* requireContent(change.content)
    }

    if (change.schedule && !sameSchedule(row.schedule, change.schedule)) {
      yield* reschedule(row, { schedule: change.schedule, enabled: row.enabled })
    }

    if (change.content) {
      yield* store.editContent(row.id, change.content)
    }
  })

  const sendNow = Effect.fnUntraced(function* (row: ScheduledRow) {
    const now = yield* Clock.currentTimeMillis

    const nextAt =
      row.enabled && row.schedule._tag === 'Interval' ? now + row.schedule.everyMs : row.nextAt

    if (!(yield* store.sendNow(row.id, nextAt, now))) {
      return yield* new WorkspaceError({ reason: 'Busy' })
    }
  })

  const apply = (row: ScheduledRow, change: ScheduledMessageChange) => {
    switch (change._tag) {
      case 'Edit':
        return edit(row, change)
      case 'SetEnabled':
        return row.enabled === change.enabled
          ? Effect.void
          : reschedule(row, { schedule: row.schedule, enabled: change.enabled })
      case 'SendNow':
        return sendNow(row)
      case 'Remove':
        return store.remove(row.id)
    }
  }

  const change = ({ id, change: requested }: ChangeScheduledMessage) =>
    Effect.gen(function* () {
      const row = yield* store.find(id)

      if (row) {
        yield* apply(row, requested)
      } else if (requested._tag !== 'Remove') {
        return yield* new WorkspaceError({ reason: 'NotFound' })
      }
    }).pipe(
      Semaphore.withPermit(turn),
      Effect.andThen(requested._tag === 'SendNow' ? poll : Effect.void),
      Effect.andThen(list),
    )

  yield* poll.pipe(
    Effect.repeat(Schedule.spaced('5 seconds')),
    Effect.forkScoped({ startImmediately: true }),
  )

  return { list, schedule, change } satisfies Service
})

export class ScheduledMessages extends Context.Service<ScheduledMessages, Service>()(
  '@harness/server/ScheduledMessages',
) {
  static readonly Zone = MessageZone

  static readonly layer = (database: string) =>
    Layer.effect(
      ScheduledMessages,
      makeScheduledMessages(database).pipe(
        Effect.catch(() =>
          Effect.as(Effect.logWarning('Could not load scheduled messages.'), {
            list: Effect.fail(unavailable()),
            schedule: () => Effect.fail(unavailable()),
            change: () => Effect.fail(unavailable()),
          }),
        ),
      ),
    )

  static readonly readOnly = Layer.succeed(ScheduledMessages, {
    list: Effect.succeed({ zone: 'UTC', messages: [] }),
    schedule: readOnly,
    change: readOnly,
  })
}

export const scheduledMessageHandlers = ({ list, schedule, change }: Service) => ({
  ListScheduledMessages: () => list,
  ScheduleMessage: schedule,
  ChangeScheduledMessage: change,
})
