import type { ProviderName } from '@harness/contracts/provider-account'
import { Effect, FileSystem, Option, Predicate, Schema } from 'effect'

import { historyByteLimit } from './agent-session-messages.ts'

const mebibyte = 1024 * 1024
const metadataChunk = 8 * 1024
const historyChunk = 256 * 1024
const metadataByteLimit = mebibyte
const metadataRecordLimit = 1000
const newline = 10

export const transcriptByteLimit = 4 * 1024 * mebibyte

export type SessionFile = {
  readonly path: string
  readonly size: number
  readonly modifiedAt: number
  readonly identity: string
}

type MetadataBudget = { bytes: number; records: number; truncated: boolean }

export const metadataBudget = (): MetadataBudget => ({
  bytes: 64 * mebibyte,
  records: 100_000,
  truncated: false,
})

export const sessionFile = (path: string) =>
  Effect.tryPromise(() => Bun.file(path).stat()).pipe(
    Effect.map((info) =>
      info.isFile()
        ? Option.some<SessionFile>({
            path,
            size: info.size,
            modifiedAt: Math.max(0, Math.trunc(info.mtimeMs)),
            identity: [info.dev, info.ino, info.size, info.mtimeMs, info.birthtimeMs].join(':'),
          })
        : Option.none(),
    ),
    Effect.orElseSucceed(() => Option.none<SessionFile>()),
  )

const compressedChunks = (path: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.file(path).stream().pipeThrough(new DecompressionStream('zstd')).getReader(),
    ),
    (reader) => Effect.ignore(Effect.tryPromise(() => reader.cancel())),
  ).pipe(
    Effect.map((reader) =>
      Effect.map(
        Effect.tryPromise(() => reader.read()),
        ({ value }) => value,
      ),
    ),
  )

const plainChunks = Effect.fnUntraced(function* (path: string, size: number) {
  const fs = yield* FileSystem.FileSystem
  const file = yield* fs.open(path)
  let position = 0

  return Effect.gen(function* () {
    const buffer = Buffer.allocUnsafe(size)
    const bytesRead = Number(yield* file.read(buffer, { position: BigInt(position) }))

    position += bytesRead

    return bytesRead === 0 ? undefined : buffer.subarray(0, bytesRead)
  })
})

type LineVisitor = {
  readonly limit: number
  readonly chunk: number
  readonly line: (line: Buffer) => boolean
  readonly partial?: (rest: () => Buffer, pieces: number) => boolean
}

type LineReading = { readonly bytes: number; readonly stop: 'End' | 'Limit' | 'Visitor' }

const lineSplitter = ({ line, partial }: LineVisitor) => {
  let pieces: Array<Uint8Array> = []
  let held = 0

  const take = (last: Uint8Array) => {
    const whole = Buffer.concat([...pieces, last])

    pieces = []

    held = 0

    return whole
  }

  return {
    overflows: () => held > historyByteLimit,
    push: (chunk: Uint8Array) => {
      let start = 0

      for (let end = chunk.indexOf(newline); end !== -1; end = chunk.indexOf(newline, start)) {
        if (!line(take(chunk.subarray(start, end)))) {
          return false
        }

        start = end + 1
      }

      const rest = chunk.subarray(start)

      if (rest.length === 0) {
        return true
      }

      pieces.push(rest)

      held += rest.length

      return partial?.(() => Buffer.concat(pieces), pieces.length) ?? true
    },
    finish: () => held === 0 || line(take(new Uint8Array())),
  }
}

const readLines = Effect.fnUntraced(function* (path: string, visitor: LineVisitor) {
  const next = path.endsWith('.zst')
    ? yield* compressedChunks(path)
    : yield* plainChunks(path, visitor.chunk)

  const lines = lineSplitter(visitor)
  let bytes = 0

  for (let chunk = yield* next; chunk !== undefined; chunk = yield* next) {
    const part = chunk.subarray(0, visitor.limit - bytes)

    bytes += part.length

    if (!lines.push(part)) {
      return { bytes, stop: 'Visitor' } satisfies LineReading
    }

    if (part.length < chunk.length || lines.overflows()) {
      return { bytes, stop: 'Limit' } satisfies LineReading
    }
  }

  return { bytes, stop: lines.finish() ? 'End' : 'Visitor' } satisfies LineReading
}, Effect.scoped)

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

const unknownField = Schema.optional(Schema.Unknown)

const FolderRecord = Schema.Struct({
  type: unknownField,
  cwd: unknownField,
  payload: unknownField,
})

const FolderPayload = Schema.Struct({ cwd: unknownField, source: unknownField })

const decodeRecord = Schema.decodeUnknownOption(FolderRecord)
const decodePayload = Schema.decodeUnknownOption(FolderPayload)

const filled = (value: unknown) =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined

const isSubagent = ({ type }: typeof FolderRecord.Type, { source }: typeof FolderPayload.Type) =>
  type === 'session_meta' &&
  (Predicate.hasProperty(source, 'subagent') || Predicate.hasProperty(source, 'subAgent'))

export const recordFolder = (provider: ProviderName, value: unknown) => {
  const record = Option.getOrUndefined(decodeRecord(value))
  const folder = filled(record?.cwd)

  if (record === undefined || folder !== undefined) {
    return folder
  }

  const payload = Option.getOrUndefined(decodePayload(record.payload))

  if (payload === undefined) {
    return undefined
  }

  return provider === 'Codex' && isSubagent(record, payload) ? false : filled(payload.cwd)
}

const leadingFields = (rest: Buffer) => {
  const message = rest.indexOf(',"message":')

  return message === -1
    ? undefined
    : Option.getOrUndefined(parseJson(`${rest.toString('utf8', 0, message)}}`))
}

const isPowerOfTwo = (value: number) => (value & (value - 1)) === 0

export const readSessionFolder = Effect.fnUntraced(function* (
  provider: ProviderName,
  file: SessionFile,
  budget: MetadataBudget,
) {
  if (file.size === 0) {
    return undefined
  }

  if (budget.bytes <= 0 || budget.records <= 0) {
    budget.truncated = true

    return undefined
  }

  let folder: string | false | undefined
  let records = 0

  const reading = yield* readLines(file.path, {
    limit: Math.min(metadataByteLimit, budget.bytes),
    chunk: metadataChunk,
    line: (line) => {
      records += 1

      folder = recordFolder(provider, Option.getOrUndefined(parseJson(line.toString())))

      return folder === undefined && records < Math.min(metadataRecordLimit, budget.records)
    },
    partial: (rest, pieces) => {
      if (isPowerOfTwo(pieces)) {
        folder = recordFolder(provider, leadingFields(rest()))
      }

      return folder === undefined
    },
  }).pipe(Effect.orElseSucceed((): LineReading => ({ bytes: 0, stop: 'End' })))

  budget.bytes -= reading.bytes

  budget.records -= records

  if (folder === undefined && reading.stop !== 'End') {
    budget.truncated = true
  }

  return folder === false ? undefined : folder
})

type RecordVisitor = {
  readonly end?: number
  readonly limit: number
  readonly read: (record: unknown) => void
  readonly bytes: () => number
}

export const readSessionRecords = Effect.fnUntraced(function* (
  file: SessionFile,
  { end, limit, read, bytes }: RecordVisitor,
) {
  const reading = yield* readLines(file.path, {
    limit: end ?? limit,
    chunk: historyChunk,
    line: (line) => {
      Option.map(parseJson(line.toString()), read)

      return bytes() <= historyByteLimit
    },
  }).pipe(Effect.option)

  const current = yield* sessionFile(file.path)

  if (
    Option.isNone(reading) ||
    Option.isNone(current) ||
    current.value.identity !== file.identity
  ) {
    return { result: 'Unreadable', bytes: file.size } as const
  }

  const { stop, bytes: consumed } = reading.value
  const complete = end === undefined ? stop === 'End' : consumed === end && stop !== 'Visitor'

  return { result: complete ? 'Read' : 'Limit', bytes: consumed } as const
})
