import type { UsageRequest } from '@harness/contracts/usage-report'
import { Array as Arr, Schema } from 'effect'

export const UsagePeriod = Schema.Literals(['Today', 'Week', 'Month', 'Quarter', 'Year'])

export type UsagePeriod = typeof UsagePeriod.Type

type Unit = 'Hour' | 'Day' | 'Month'

const periods: Record<
  UsagePeriod,
  { readonly label: string; readonly unit: Unit; readonly count: number }
> = {
  Today: { label: 'Today', unit: 'Hour', count: 24 },
  Week: { label: '7 days', unit: 'Day', count: 7 },
  Month: { label: '30 days', unit: 'Day', count: 30 },
  Quarter: { label: '90 days', unit: 'Day', count: 90 },
  Year: { label: '12 months', unit: 'Month', count: 12 },
}

export const periodItems = UsagePeriod.literals.map((value) => ({
  value,
  label: periods[value].label,
}))

const slotStart = (now: Date, unit: Unit, offset: number) => {
  const [year, month, day] = [now.getFullYear(), now.getMonth(), now.getDate()]

  switch (unit) {
    case 'Hour':
      return new Date(year, month, day, offset).getTime()
    case 'Day':
      return new Date(year, month, day + offset).getTime()
    case 'Month':
      return new Date(year, month + offset, 1).getTime()
  }
}

const hour = 60 * 60_000

export const periodRequest = (period: UsagePeriod, now: number): UsageRequest => {
  const { unit, count } = periods[period]
  const today = new Date(now)
  const first = unit === 'Hour' ? 0 : 1 - count

  const start = slotStart(today, unit, first)
  const end = slotStart(today, unit, first + count)

  const starts =
    unit === 'Hour'
      ? Arr.makeBy(Math.ceil((end - start) / hour), (index) => start + index * hour)
      : Arr.makeBy(count, (index) => slotStart(today, unit, first + index))

  return { starts, end }
}

const formats: Record<Unit, Intl.DateTimeFormat> = {
  Hour: new Intl.DateTimeFormat(undefined, { hour: 'numeric' }),
  Day: new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }),
  Month: new Intl.DateTimeFormat(undefined, { month: 'short', year: '2-digit' }),
}

const zonedHour = new Intl.DateTimeFormat(undefined, { hour: 'numeric', timeZoneName: 'short' })

export const slotLabel = (period: UsagePeriod, start: number) => {
  const { unit } = periods[period]
  const label = formats[unit].format(start)

  const repeats =
    unit === 'Hour' &&
    [start - hour, start + hour].some((other) => formats.Hour.format(other) === label)

  return repeats ? zonedHour.format(start) : label
}

export const slotName = (period: UsagePeriod) => periods[period].unit

export const periodRange = (period: UsagePeriod, { starts, end }: UsageRequest) =>
  period === 'Today'
    ? formats.Day.format(starts[0])
    : `${slotLabel(period, starts[0])} - ${slotLabel(period, end - 1)}`
