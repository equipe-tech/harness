import { DateTime, Option } from 'effect'

export const localTime = (value: string) => {
  const time = DateTime.makeZoned(value + 'Z', {
    timeZone: DateTime.zoneMakeLocal(),
    adjustForTimeZone: true,
    disambiguation: 'reject',
  })

  return Option.isSome(time) && DateTime.formatIsoOffset(time.value).slice(0, 16) === value
    ? DateTime.toEpochMillis(time.value)
    : undefined
}
