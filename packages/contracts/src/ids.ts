import { Schema } from 'effect'

export const EnvironmentId = Schema.String.check(Schema.isUUID(4)).pipe(
  Schema.brand('EnvironmentId'),
)

export type EnvironmentId = typeof EnvironmentId.Type

export const ThreadId = Schema.NonEmptyString.pipe(Schema.brand('ThreadId'))

export type ThreadId = typeof ThreadId.Type

export const RoomId = Schema.NonEmptyString.pipe(Schema.brand('RoomId'))

export type RoomId = typeof RoomId.Type

export const RunId = Schema.NonEmptyString.pipe(Schema.brand('RunId'))

export type RunId = typeof RunId.Type

export const ResponseId = Schema.NonEmptyString.pipe(Schema.brand('ResponseId'))

export type ResponseId = typeof ResponseId.Type

export const InputId = Schema.NonEmptyString.pipe(Schema.brand('InputId'))

export type InputId = typeof InputId.Type

export const NoticeId = Schema.NonEmptyString.pipe(Schema.brand('NoticeId'))

export type NoticeId = typeof NoticeId.Type

export const ToolCallId = Schema.NonEmptyString.pipe(Schema.brand('ToolCallId'))

export type ToolCallId = typeof ToolCallId.Type

export const CellId = Schema.NonEmptyString.pipe(Schema.brand('CellId'))

export type CellId = typeof CellId.Type
