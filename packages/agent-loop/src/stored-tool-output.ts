import type { StoredThreadEventData } from '@harness/contracts/thread-event'
import { Option, Predicate, Schema } from 'effect'

const minimumBytes = 1024
export const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const isCompressed = Schema.is(
  Schema.TaggedStruct('ToolCallFinished', {
    outcome: Schema.TaggedStruct('Completed', {
      content: Schema.optionalKey(Schema.Never),
      zstd: Schema.Struct({
        version: Schema.Literal(1),
        bytes: Schema.Natural,
        characters: Schema.Natural,
        checksum: Schema.Natural,
      }),
    }),
  }),
)

export const compressBody = Option.liftThrowable((body: string | Uint8Array) =>
  Bun.zstdCompressSync(body, { level: 1 }),
)

export const bodyChecksum = (body: Uint8Array, key: string | number, size: number) =>
  Bun.hash.xxHash32(body, Bun.hash.xxHash32(`${key}:${size}`))

export const storeEventPayloadDetail = (event: typeof StoredThreadEventData.Encoded) => {
  const payload = JSON.stringify(event)
  const inline = { payload, output: null, rawPayload: payload }

  if (
    event._tag !== 'ToolCallFinished' ||
    event.outcome._tag !== 'Completed' ||
    typeof event.outcome.content !== 'string' ||
    Buffer.byteLength(event.outcome.content) < minimumBytes ||
    !event.outcome.content.isWellFormed()
  ) {
    return inline
  }

  const output = Option.getOrUndefined(compressBody(event.outcome.content))

  if (!output) {
    return inline
  }

  const bytes = Buffer.byteLength(payload)

  const zstd = {
    version: 1,
    bytes,
    characters: payload.length,
    checksum: bodyChecksum(output, bytes, payload.length),
  }

  const metadata = JSON.stringify({ ...event, outcome: { _tag: 'Completed', zstd } })

  return Buffer.byteLength(metadata) + output.byteLength < bytes
    ? { payload: metadata, output, rawPayload: payload }
    : inline
}

export const storeEventPayload = (event: typeof StoredThreadEventData.Encoded) => {
  const { payload, output } = storeEventPayloadDetail(event)

  return { payload, output }
}

export type StoredPayload = {
  readonly payload: string
  readonly output_zstd?: Uint8Array | null
}

const readMetadata = (payload: string) => {
  const data: unknown = JSON.parse(payload)

  if (!isCompressed(data)) {
    throw new Error('Invalid compressed tool outcome')
  }

  return data
}

const readCharacters = Option.liftThrowable(
  (payload: string) => readMetadata(payload).outcome.zstd.characters,
)

export const eventCharacters = (row: StoredPayload | { readonly payload: null }) => {
  if (row.payload === null) {
    return 0
  }

  return row.output_zstd
    ? Option.getOrElse(readCharacters(row.payload), () => row.payload.length)
    : row.payload.length
}

export const decompressText = (body: Uint8Array) => strictUtf8.decode(Bun.zstdDecompressSync(body))

export const parseEventPayload = ({ payload, output_zstd: output }: StoredPayload) => {
  if (output === null || output === undefined) {
    const value: unknown = JSON.parse(payload)

    return { value, characters: payload.length }
  }

  const event = readMetadata(payload)
  const { zstd } = event.outcome

  if (
    !Predicate.isUint8Array(output) ||
    bodyChecksum(output, zstd.bytes, zstd.characters) !== zstd.checksum
  ) {
    throw new Error('Damaged compressed tool outcome')
  }

  const value = { ...event, outcome: { _tag: 'Completed', content: decompressText(output) } }

  return { value, characters: zstd.characters }
}

export const originalPayload = (row: StoredPayload) =>
  row.output_zstd ? JSON.stringify(parseEventPayload(row).value) : row.payload
