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

export const limitReached = (windows: ReadonlyArray<Quota>) =>
  windows.some(({ usedPercent }) => usedPercent >= 100)

const day = 24 * 60 * 60 * 1000

const clockTime = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' })

const fullTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

export const quotaResetLabel = (resetsAt: number, now: number) =>
  (resetsAt - now < day ? clockTime : weekday).format(resetsAt)

export const quotaResetTitle = (resetsAt: number) => `Resets ${fullTime.format(resetsAt)}`
