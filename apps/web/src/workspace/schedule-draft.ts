import type { SubmittedMention } from '@harness/contracts/mention'
import { MessageSchedule, minimumIntervalMs } from '@harness/contracts/scheduled-message'
import type {
  DeliveryFailure,
  DeliveryHold,
  ScheduledMessage,
} from '@harness/contracts/scheduled-message'
import { DateTime, Schema } from 'effect'

import { editBetween } from './chip-text.ts'
import { localTime } from './local-time.ts'

export const ScheduleMode = Schema.Literals(['Once', 'Daily', 'Interval'])

export const ScheduleDraft = Schema.Struct({
  mode: ScheduleMode,
  at: Schema.String,
  time: Schema.String,
  weekdays: Schema.Array(Schema.Int),
  minutes: Schema.String,
})

export type ScheduleDraft = typeof ScheduleDraft.Type

export const weekdayOrder = [1, 2, 3, 4, 5, 6, 0] as const

const hour = 3_600_000
const workdays = [1, 2, 3, 4, 5]

const localField = (at: number) =>
  DateTime.formatIsoOffset(
    DateTime.makeZonedUnsafe(at, { timeZone: DateTime.zoneMakeLocal() }),
  ).slice(0, 16)

export const newScheduleDraft = (now: number): ScheduleDraft => ({
  mode: 'Once',
  at: localField((Math.floor(now / hour) + 1) * hour),
  time: '09:00',
  weekdays: workdays,
  minutes: '15',
})

export const scheduleDraftOf = (schedule: MessageSchedule, now: number): ScheduleDraft => {
  const blank = { ...newScheduleDraft(now), mode: schedule._tag }

  switch (schedule._tag) {
    case 'Once':
      return { ...blank, at: localField(schedule.at) }
    case 'Daily':
      return { ...blank, time: schedule.time, weekdays: schedule.weekdays }
    case 'Interval':
      return { ...blank, minutes: String(schedule.everyMs / minimumIntervalMs) }
  }
}

const validSchedule = Schema.is(MessageSchedule)

const candidate = ({ mode, at, time, weekdays, minutes }: ScheduleDraft) => {
  switch (mode) {
    case 'Once':
      return { _tag: mode, at: localTime(at) }
    case 'Daily':
      return { _tag: mode, time, weekdays }
    case 'Interval':
      return { _tag: mode, everyMs: Math.round(Number(minutes) * minimumIntervalMs) }
  }
}

export const draftedSchedule = (draft: ScheduleDraft, now: number) => {
  const schedule = candidate(draft)

  return validSchedule(schedule) && (schedule._tag !== 'Once' || schedule.at > now)
    ? schedule
    : undefined
}

export const scheduleProblem = (mode: ScheduleDraft['mode']) => {
  switch (mode) {
    case 'Once':
      return 'Choose a valid future time.'
    case 'Daily':
      return 'Choose a time.'
    case 'Interval':
      return 'Enter at least 1 minute.'
  }
}

export const toggledWeekday = (weekdays: ReadonlyArray<number>, day: number) =>
  weekdays.includes(day) ? weekdays.filter((other) => other !== day) : [...weekdays, day]

const weekdayName = new Intl.DateTimeFormat('en', { weekday: 'short', timeZone: 'UTC' })

export const weekdayLabel = (day: number) => weekdayName.format(Date.UTC(2026, 1, 1 + day))

const moment = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

const momentLabel = (at: number) => moment.format(at)

const dayNames = (weekdays: ReadonlyArray<number>) => {
  const days = weekdayOrder.filter((day) => weekdays.includes(day))

  if (days.length === 0 || days.length === 7) {
    return 'Every day'
  }

  return days.join() === workdays.join() ? 'Weekdays' : days.map(weekdayLabel).join(', ')
}

const intervalName = (everyMs: number) => {
  const minutes = everyMs / minimumIntervalMs

  if (minutes === 1) {
    return 'Every minute'
  }

  if (minutes % 60 !== 0) {
    return `Every ${minutes} minutes`
  }

  return minutes === 60 ? 'Every hour' : `Every ${minutes / 60} hours`
}

const localZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone

export const zoneNote = (zone: string) => (zone === localZone() ? '' : ` (${zone})`)

export const scheduleLabel = (schedule: MessageSchedule, zone: string) => {
  switch (schedule._tag) {
    case 'Once':
      return `Once, ${momentLabel(schedule.at)}`
    case 'Daily':
      return `${dayNames(schedule.weekdays)} at ${schedule.time}${zoneNote(zone)}`
    case 'Interval':
      return intervalName(schedule.everyMs)
  }
}

const holds: Record<DeliveryHold, string> = {
  Running: 'Waiting for the run to end',
  Question: 'Waiting for your answer',
  UsageLimit: 'Waiting for the usage limit',
}

export const nextLabel = ({ waiting, enabled, nextAt }: ScheduledMessage) => {
  if (waiting) {
    return waiting.on === null ? 'Sending' : holds[waiting.on]
  }

  if (!enabled) {
    return 'Paused'
  }

  return nextAt === null ? 'Not scheduled' : `Next ${momentLabel(nextAt)}`
}

const failures: Record<DeliveryFailure, string> = {
  Missed: 'Skipped: Harness was not running at that time',
  Archived: 'Not sent: the thread is archived',
  Stopped: 'The run was stopped',
  Cancelled: 'The message was cancelled',
  Checkout: 'Not sent: the working folder is unavailable',
  Settings: 'Not sent: the model is unavailable',
  Account: 'Not sent: the account is unavailable',
  Mentions: 'Not sent: a mention is no longer valid',
  UsageLimit: 'The run reached a usage limit',
  RunFailed: 'The run failed',
  Unavailable: 'Not sent: the thread is unavailable',
}

export const lastLabel = ({ last }: ScheduledMessage) => {
  if (last === null) {
    return undefined
  }

  const failed = last.failure !== null
  const outcome = last.failure === null ? 'Sent' : failures[last.failure]

  return { failed, text: `${outcome}, ${momentLabel(last.at)}` }
}

const activeMessages = (messages: ReadonlyArray<ScheduledMessage>) =>
  messages.filter(({ enabled, waiting }) => enabled || waiting !== null)

export const nextMessage = (messages: ReadonlyArray<ScheduledMessage>) =>
  activeMessages(messages).toSorted(
    (left, right) =>
      (left.waiting?.since ?? left.nextAt ?? Infinity) -
      (right.waiting?.since ?? right.nextAt ?? Infinity),
  )[0]

export const retypedMessage = (
  before: { readonly text: string; readonly mentions: ReadonlyArray<SubmittedMention> },
  text: string,
) => {
  const { range, insert } = editBetween({ text: before.text, mentions: [] }, { text, mentions: [] })

  const shift = insert.text.length - (range.end - range.start)

  return {
    text,
    mentions: before.mentions.flatMap((mention) => {
      if (mention.end <= range.start) {
        return [mention]
      }

      return mention.start >= range.end
        ? [{ ...mention, start: mention.start + shift, end: mention.end + shift }]
        : []
    }),
  }
}
