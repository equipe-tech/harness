import type { RoomBudget } from '@harness/contracts/room'

import type { WatchedRoom } from './services/RoomWatch.ts'

type RoomPause = {
  readonly budget: RoomBudget
  readonly paused: 'Count' | 'Deadline' | null
}

export const roomPause = (
  page: WatchedRoom | undefined,
  now: number | null,
): RoomPause | undefined => {
  if (page?._tag !== 'Opened' || !page.settings.collaboration || !page.settings.budget) {
    return undefined
  }

  const { budget } = page.settings
  const { deadline, used, limit } = budget

  if (deadline !== undefined && now !== null && deadline <= now) {
    return { budget, paused: 'Deadline' }
  }

  return { budget, paused: used >= limit ? 'Count' : null }
}

export const roomTimeFormat = (locale?: string, timeZone?: string) => ({
  day: new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeZone }),
  date: new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone,
  }),
  clock: new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone }),
})

const local = roomTimeFormat()

export const roomPauseTime = (deadline: number, now: number | null, format = local) => {
  const time = format.clock.format(deadline)

  return now !== null && format.day.format(deadline) === format.day.format(now)
    ? time
    : `${format.date.format(deadline)}, ${time}`
}
