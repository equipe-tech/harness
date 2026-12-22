import { Option, Schema } from 'effect'

const decodeExit = Schema.decodeUnknownOption(Schema.Struct({ exit_code: Schema.Number }))

const exitLine = /^Process exited with code (-?\d+)$/u

const exitCode = (content: Schema.Json) =>
  typeof content === 'string'
    ? Option.map(Option.fromNullishOr(exitLine.exec(content.split('\n', 3)[2] ?? '')?.[1]), Number)
    : Option.map(decodeExit(content), ({ exit_code }) => exit_code)

export const exitedWithError = (content: Schema.Json) =>
  Option.exists(exitCode(content), (code) => code !== 0)
