import { Option, Schema } from 'effect'

const decodeExit = Schema.decodeUnknownOption(Schema.Struct({ exit_code: Schema.Number }))

export const exitedWithError = (content: Schema.Json) =>
  Option.exists(decodeExit(content), ({ exit_code }) => exit_code !== 0)
