import type { StoredThreadEventData } from '@harness/contracts/thread-event'
import { Option, Predicate, Schema } from 'effect'

const minimumBytes = 1024
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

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

const compress = Option.liftThrowable((text: string) => Bun.zstdCompressSync(text, { level: 1 }))

const checksum = (frame: Uint8Array, bytes: number, characters: number) =>
  Bun.hash.xxHash32(frame, Bun.hash.xxHash32(`${bytes}:${characters}`))

export const storeEventPayload = (event: typeof StoredThreadEventData.Encoded) => {
  const payload = JSON.stringify(event)
  const inline = { payload, output: null }

  if (
    event._tag !== 'ToolCallFinished' ||
    event.outcome._tag !== 'Completed' ||
    typeof event.outcome.content !== 'string' ||
    Buffer.byteLength(event.outcome.content) < minimumBytes ||
    !event.outcome.content.isWellFormed()
  ) {
    return inline
  }

  const output = Option.getOrUndefined(compress(event.outcome.content))

  if (!output) {
    return inline
  }

  const bytes = Buffer.byteLength(payload)

  const zstd = {
    version: 1,
    bytes,
    characters: payload.length,
    checksum: checksum(output, bytes, payload.length),
  }

  const metadata = JSON.stringify({ ...event, outcome: { _tag: 'Completed', zstd } })

  return Buffer.byteLength(metadata) + output.byteLength < bytes
    ? { payload: metadata, output, characters: payload.length }
    : inline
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

export const decompressText = (body: Uint8Array) => utf8.decode(Bun.zstdDecompressSync(body))

export const parseEventPayload = ({ payload, output_zstd: output }: StoredPayload) => {
  if (output === null || output === undefined) {
    const value: unknown = JSON.parse(payload)

    return { value, characters: payload.length }
  }

  const event = readMetadata(payload)
  const { zstd } = event.outcome

  if (
    !Predicate.isUint8Array(output) ||
    checksum(output, zstd.bytes, zstd.characters) !== zstd.checksum
  ) {
    throw new Error('Damaged compressed tool outcome')
  }

  const value = { ...event, outcome: { _tag: 'Completed', content: decompressText(output) } }

  return { value, characters: zstd.characters }
}

export const originalPayload = (row: StoredPayload) =>
  row.output_zstd ? JSON.stringify(parseEventPayload(row).value) : row.payload
