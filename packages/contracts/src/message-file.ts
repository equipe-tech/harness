import { Schema } from 'effect'

export const MessageFile = Schema.Struct({
  name: Schema.String,
  mediaType: Schema.String,
  base64: Schema.String,
})

export type MessageFile = typeof MessageFile.Type
