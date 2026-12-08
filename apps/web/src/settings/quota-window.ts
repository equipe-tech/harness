import type { Quota } from '@harness/contracts/provider-quota'

const namedWindows = new Map([
  ['five_hour', '5h'],
  ['daily', '1d'],
  ['seven_day', '7d'],
  ['seven_day_opus', '7d Opus'],
  ['seven_day_sonnet', '7d Sonnet'],
])

const minuteWindow = (minutes: number) => {
  if (minutes % 1440 === 0) {
    return `${minutes / 1440}d`
  }

  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`
}

export const quotaWindowLabel = (window: Quota['window']) =>
  typeof window === 'number'
    ? minuteWindow(window)
    : (namedWindows.get(window) ?? window.replaceAll('_', ' '))

const windowUnits = new Map([
  ['m', 'minute'],
  ['h', 'hour'],
  ['d', 'day'],
])

export const quotaWindowName = (window: Quota['window']) => {
  const label = quotaWindowLabel(window)
  const [, amount, unit = '', rest = ''] = /^(\d+)([mhd])(.*)$/u.exec(label) ?? []
  const name = windowUnits.get(unit)

  return amount === undefined || name === undefined
    ? `${label} window`
    : `${amount}-${name}${rest} window`
}

export const currentWindows = (windows: ReadonlyArray<Quota> | null, now: number | null) =>
  windows === null ? [] : windows.filter(({ resetsAt }) => now === null || resetsAt > now)

export const limitReached = (windows: ReadonlyArray<Quota>) =>
  windows.some(({ usedPercent }) => usedPercent >= 100)

const day = 24 * 60 * 60 * 1000

const latestDate = 8.64e15

export const validReset = (resetsAt: number) => Math.abs(resetsAt) <= latestDate

export const resetFormat = (locale?: string, timeZone?: string) => ({
  clock: new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone,
  }),
  weekday: new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone }),
  full: new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }),
})

const localFormat = resetFormat()

export const quotaResetLabel = (resetsAt: number, now: number, format = localFormat) => {
  if (!validReset(resetsAt)) {
    return ''
  }

  return (resetsAt - now < day ? format.clock : format.weekday).format(resetsAt)
}

export const quotaResetTitle = (resetsAt: number, format = localFormat) =>
  validReset(resetsAt) ? `Resets ${format.full.format(resetsAt)}` : undefined
