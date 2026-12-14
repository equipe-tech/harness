import { Option, Schema } from 'effect'

export const MessageFile = Schema.Struct({
  name: Schema.String,
  mediaType: Schema.String,
  base64: Schema.String,
  canReveal: Schema.optionalKey(Schema.Boolean),
})

export type MessageFile = typeof MessageFile.Type

export const messageFilePosition =
  /(?:#L|:)([1-9]\d{0,8})(?:[C:]([1-9]\d{0,8}))?(?:-L?\d+(?:C\d+)?)?/u

const decode = Schema.decodeUnknownOption(Schema.StringFromUriComponent)

export const messageFilePath = (value: string) => {
  const path = value
    .replace(/^file:\/\/(?:localhost)?(?=\/)/iu, '')
    .replace(/^\/(?=[a-z]:\/)/iu, '')

  if (!path || /^(?:[?#]|[a-z][\w+.-]+:)/iu.test(path) || /%2f|%5c/iu.test(path)) {
    return
  }

  return path.includes('%') ? Option.getOrUndefined(decode(path)) : path
}
