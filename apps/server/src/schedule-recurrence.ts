import type { MessageSchedule } from '@harness/contracts/scheduled-message'
import { Cron } from 'effect'
import type { DateTime } from 'effect'

const minuteMs = 60_000
const graceMs = 10 * minuteMs
const halfDayMs = 12 * 60 * minuteMs
const widestZoneShiftMs = 26 * 60 * minuteMs

type Slot = number | null

const dailyCron = (
  { time, weekdays }: Extract<MessageSchedule, { _tag: 'Daily' }>,
  zone: DateTime.TimeZone,
) => {
  const [hour, minute] = time.split(':').map(Number)

  return Cron.make({
    minutes: [minute ?? 0],
    hours: [hour ?? 0],
    days: [],
    months: [],
    weekdays,
    tz: zone,
  })
}

const nextInterval = (everyMs: number, from: number, dueAt: number | undefined) => {
  if (dueAt === undefined) {
    return from + everyMs
  }

  const elapsed = from - dueAt

  return elapsed < 0 ? dueAt : from + everyMs - (elapsed % everyMs)
}

export const nextSlot = (
  schedule: MessageSchedule,
  from: number,
  zone: DateTime.TimeZone,
  dueAt?: number,
): Slot => {
  switch (schedule._tag) {
    case 'Once':
      return schedule.at > from ? schedule.at : null
    case 'Interval':
      return nextInterval(schedule.everyMs, from, dueAt)
    case 'Daily':
      return Cron.next(dailyCron(schedule, zone), new Date(from)).getTime()
  }
}

export const sendableSlot = (
  schedule: MessageSchedule,
  dueAt: number,
  now: number,
  zone: DateTime.TimeZone,
): Slot => {
  if (schedule._tag !== 'Daily' || now - dueAt <= graceMs) {
    return dueAt
  }

  const slot = nextSlot(schedule, now - graceMs - 1, zone)

  return slot !== null && slot <= now ? slot : null
}

const weekdayKey = (weekdays: ReadonlyArray<number>) => {
  const unique = [...new Set(weekdays)].toSorted((left, right) => left - right)

  return unique.length === 0 || unique.length === 7 ? 'daily' : unique.join(',')
}

export const sameSchedule = (left: MessageSchedule, right: MessageSchedule) => {
  if (left._tag === 'Once') {
    return right._tag === 'Once' && left.at === right.at
  }

  if (left._tag === 'Interval') {
    return right._tag === 'Interval' && left.everyMs === right.everyMs
  }

  return (
    right._tag === 'Daily' &&
    left.time === right.time &&
    weekdayKey(left.weekdays) === weekdayKey(right.weekdays)
  )
}

export const rezonedSlot = (
  schedule: MessageSchedule,
  slot: number,
  now: number,
  zone: DateTime.TimeZone,
): Slot => {
  if (schedule._tag !== 'Daily') {
    return null
  }

  const nearest = nextSlot(schedule, slot - halfDayMs, zone)

  return nearest !== null &&
    nearest !== slot &&
    nearest > now &&
    nearest - slot <= widestZoneShiftMs
    ? nearest
    : null
}

type SavedSlot = {
  readonly id: string
  readonly schedule: MessageSchedule
  readonly slot: number
  readonly savedAt: number
  readonly lastAt: number | null
}

const slotSavedAhead = (
  { schedule, slot, savedAt, lastAt }: SavedSlot,
  now: number,
  zone: DateTime.TimeZone,
): Slot => {
  if (schedule._tag !== 'Interval' && savedAt - now <= graceMs) {
    return null
  }

  let next = nextSlot(schedule, now, zone)

  if (next !== null && schedule._tag === 'Daily' && lastAt !== null) {
    const sinceSlot = lastAt - next

    if (sinceSlot >= 0 && sinceSlot <= graceMs) {
      next = nextSlot(schedule, next, zone)
    }
  }

  return next !== null && next < slot ? next : null
}

type Correction = { readonly slot: number; readonly original: number; readonly savedAt: number }

export const makeSlotCorrections = () => {
  let seen: number | undefined
  let latest = Number.NEGATIVE_INFINITY
  const corrections = new Map<string, Correction>()
  const returning = new Map<string, Correction>()

  return {
    observe: (now: number) => {
      const jumped = seen !== undefined && now - seen > minuteMs

      seen = now

      latest = Math.max(latest, now)

      returning.clear()

      for (const [id, correction] of corrections) {
        if (correction.savedAt <= now) {
          corrections.delete(id)

          if (jumped) {
            returning.set(id, correction)
          }
        }
      }

      return now < latest || returning.size > 0
    },
    correct: (saved: SavedSlot, now: number, zone: DateTime.TimeZone): Slot => {
      const back = returning.get(saved.id)

      if (back?.slot === saved.slot) {
        return back.original
      }

      const corrected = slotSavedAhead(saved, now, zone)

      if (corrected === null) {
        return null
      }

      const earlier = corrections.get(saved.id)

      corrections.set(saved.id, {
        ...(earlier?.slot === saved.slot
          ? earlier
          : { original: saved.slot, savedAt: saved.savedAt }),
        slot: corrected,
      })

      return corrected
    },
  }
}
