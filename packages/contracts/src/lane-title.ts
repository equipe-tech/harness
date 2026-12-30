import { Schema } from 'effect'

export const laneTitleLimit = 60

export const LaneTitle = Schema.NonEmptyString.check(
  Schema.isTrimmed(),
  Schema.isMaxLength(laneTitleLimit),
)

export const laneKey = (title: string) => title.trim().toLowerCase()
