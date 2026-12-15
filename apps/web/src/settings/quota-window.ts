import type { Quota } from '@harness/contracts/provider-quota'
import { Duration } from 'effect'

const namedWindows = new Map([
  ['five_hour', { minutes: 300, suffix: '' }],
  ['daily', { minutes: 1440, suffix: '' }],
  ['seven_day', { minutes: 10_080, suffix: '' }],
  ['seven_day_fable', { minutes: 10_080, suffix: ' Fable' }],
  ['seven_day_haiku', { minutes: 10_080, suffix: ' Haiku' }],
  ['seven_day_oauth_apps', { minutes: 10_080, suffix: ' OAuth apps' }],
  ['seven_day_opus', { minutes: 10_080, suffix: ' Opus' }],
  ['seven_day_sonnet', { minutes: 10_080, suffix: ' Sonnet' }],
])

const minuteWindow = (minutes: number) => {
  if (minutes % 1440 === 0) {
    return `${minutes / 1440}d`
  }

  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`
}

const periodWindow = (minutes: number) => (minutes === 10_080 ? 'wk' : minuteWindow(minutes))

const windowLabel = (window: Quota['window'], format: (minutes: number) => string) => {
  if (typeof window === 'number') {
    return format(window)
  }

  const named = namedWindows.get(window)

  return named ? format(named.minutes) + named.suffix : window.replaceAll('_', ' ')
}

export const quotaWindowLabel = (window: Quota['window']) => windowLabel(window, minuteWindow)

export const quotaPeriodLabel = (window: Quota['window']) => windowLabel(window, periodWindow)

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

export const quotaLimitName = (window: Quota['window']) =>
  quotaWindowName(window)
    .replace(/^7-day/u, 'Weekly')
    .replace(/ window$/u, '')

export const knownQuotaWindow = (window: Quota['window']) =>
  typeof window === 'number' || namedWindows.has(window)

export const currentWindows = (windows: ReadonlyArray<Quota> | null, now: number | null) =>
  windows === null ? [] : windows.filter(({ resetsAt }) => now === null || resetsAt > now)

export const quotaColumnLabel = (window: Quota['window']) => {
  const suffix = typeof window === 'string' ? namedWindows.get(window)?.suffix.trim() : undefined

  return suffix || quotaWindowLabel(window)
}

const accountWide = (window: Quota['window']) =>
  typeof window === 'number' || namedWindows.get(window)?.suffix === ''

const latestReset = (windows: ReadonlyArray<Quota>) =>
  windows.length === 0 ? null : Math.max(...windows.map(({ resetsAt }) => resetsAt))

export const accountReturn = (windows: ReadonlyArray<Quota>) =>
  latestReset(
    windows.filter(({ window, usedPercent }) => usedPercent >= 100 && accountWide(window)),
  )

export const accountReset = (windows: ReadonlyArray<Quota>) =>
  latestReset(windows.filter(({ usedPercent }) => usedPercent >= 100)) ??
  (windows.length === 0 ? null : Math.min(...windows.map(({ resetsAt }) => resetsAt)))

const day = 24 * 60 * 60 * 1000

const latestDate = 8.64e15

const validReset = (resetsAt: number) => Math.abs(resetsAt) <= latestDate

const projectedLimit = (quota: Quota, start: number, duration: number, now: number) => {
  const elapsed = quota.observedAt - start
  const minimum = Math.max(60_000, Math.min(duration / 100, 3_600_000))

  if (
    quota.observedAt > now ||
    elapsed < minimum ||
    quota.usedPercent === 0 ||
    quota.usedPercent >= 100
  ) {
    return null
  }

  const limit = start + Math.round((elapsed * 100) / quota.usedPercent)

  return limit > now && limit < quota.resetsAt ? limit : null
}

const paceStatus = (used: number, elapsed: number) => {
  if (used >= 100) {
    return 'Limit reached'
  }

  const gap = used - elapsed

  return gap > 5 ? 'Over pace' : gap < -5 ? 'Under pace' : 'On pace'
}

export const quotaPace = (quota: Quota, now: number | null) => {
  const { window, resetsAt, usedPercent } = quota
  const minutes = typeof window === 'number' ? window : namedWindows.get(window)?.minutes

  if (now === null || minutes === undefined || !validReset(resetsAt) || now >= resetsAt) {
    return null
  }

  const duration = Duration.toMillis(Duration.minutes(minutes))
  const start = resetsAt - duration

  if (!Number.isSafeInteger(duration) || now < start) {
    return null
  }

  const elapsed = ((now - start) * 100) / duration
  const status = paceStatus(usedPercent, elapsed)

  return {
    status,
    expectedUsed: Math.round(elapsed),
    limitAt: status === 'Over pace' ? projectedLimit(quota, start, duration, now) : null,
  }
}

export const resetFormat = (locale?: string, timeZone?: string) => ({
  clock: new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone,
  }),
  weekday: new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone }),
  day: new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeZone }),
  full: new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }),
})

const localFormat = resetFormat()

const sameDay = (at: number, now: number, format = localFormat) =>
  format.day.format(at) === format.day.format(now)

export const quotaResetLabel = (resetsAt: number, now: number, format = localFormat) => {
  if (!validReset(resetsAt)) {
    return ''
  }

  return (sameDay(resetsAt, now, format) ? format.clock : format.weekday).format(resetsAt)
}

export const quotaTimestamp = (at: number, format = localFormat.full) =>
  validReset(at) ? format.format(at) : undefined

export const quotaResetTitle = (resetsAt: number, format = localFormat) => {
  const timestamp = quotaTimestamp(resetsAt, format.full)

  return timestamp && `Resets ${timestamp}`
}

export const quotaTime = (at: number, format = localFormat) =>
  `${format.weekday.format(at)} ${format.clock.format(at)}`

export const quotaMoment = (at: number, now: number, format = localFormat) =>
  at - now < day ? `at ${format.clock.format(at)}` : quotaTime(at, format)

export const quotaClock = (at: number, now: number | null, format = localFormat) =>
  now !== null && sameDay(at, now, format) ? format.clock.format(at) : quotaTime(at, format)

export const quotaWhen = (at: number, now: number, format = localFormat) =>
  sameDay(at, now, format) ? `at ${format.clock.format(at)}` : `on ${quotaTime(at, format)}`

const remaining = (resetsAt: number, now: number) => {
  const { days, hours, minutes } = Duration.parts(Duration.millis(resetsAt - now))

  return days > 0
    ? `${days}d ${hours}h`
    : hours > 0
      ? `${hours}h ${minutes}m`
      : minutes > 0
        ? `${minutes}m`
        : '<1m'
}

export const quotaResetDetail = (resetsAt: number, now: number | null) => {
  if (now === null || !validReset(resetsAt)) {
    return quotaResetTitle(resetsAt)
  }

  return `Resets in ${remaining(resetsAt, now)} · ${quotaTime(resetsAt)}`
}

export const quotaResetCountdown = (resetsAt: number, now: number, format = localFormat) => {
  if (!validReset(resetsAt)) {
    return ''
  }

  const moment = quotaMoment(resetsAt, now, format).replace(/^at /u, '')

  return resetsAt <= now ? `Reset ${moment}` : `Resets ${moment} · in ${remaining(resetsAt, now)}`
}
