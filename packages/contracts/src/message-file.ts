import { Schema } from 'effect'

export const MessageFile = Schema.Struct({
  name: Schema.String,
  mediaType: Schema.String,
  base64: Schema.String,
})

export type MessageFile = typeof MessageFile.Type

export const messageFilePosition =
  /(?:#L|:)([1-9]\d{0,8})(?:[C:]([1-9]\d{0,8}))?(?:-L?\d+(?:C\d+)?)?/u
