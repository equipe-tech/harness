import { deserialize, serialize } from 'bun:jsc'

import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect, Option, Schema } from 'effect'

import { decompressText } from './stored-tool-output.ts'

const minimumSharedText = 256
const minimumCompressedText = 8 * 1024
const textOverhead = 256
const packed = new WeakSet<ThreadEvent>()
const decodeText = Schema.decodeUnknownSync(Schema.String)

export const compressHistory = Option.liftThrowable((value: ReadonlyArray<ThreadEvent>) =>
  Bun.zstdCompressSync(serialize(value, { binaryType: 'nodebuffer' }), { level: 1 }),
)

export const decompressHistory = <A>(bytes: Uint8Array, decode: (value: unknown) => A) =>
  decode(deserialize(Bun.zstdDecompressSync(bytes)))

const unpackText = (bytes: Uint8Array) => decompressHistory(bytes, decodeText)

const storedText = (bytes: Uint8Array, unpack: typeof unpackText): ToolOutcome => ({
  _tag: 'Completed',
  get content() {
    return unpack(bytes)
  },
})

export const hasCompressedReply = (event: ThreadEvent) =>
  event._tag === 'ToolCallFinished' && packed.has(event)

const savings = (text: string) => text.length - Math.ceil(text.length / 8)

export const shareReplies = (events: Array<ThreadEvent>, start: number) => {
  const texts = new Map<string, ToolOutcome>()
  let saved = 0

  for (let index = start; index < events.length; index++) {
    const event = events[index]

    if (event?._tag !== 'ToolCallFinished' || event.outcome._tag !== 'Completed') {
      continue
    }

    const text = event.outcome.content

    if (
      typeof text !== 'string' ||
      text.length < minimumSharedText ||
      text.length >= minimumCompressedText
    ) {
      continue
    }

    const previous = texts.get(text)

    if (previous === undefined) {
      texts.set(text, event.outcome)
    } else {
      events[index] = { ...event, outcome: previous }

      saved += savings(text)
    }
  }

  return saved
}

export const sharedReplyCharacters = (events: ReadonlyArray<ThreadEvent>) => {
  const seen = new Set<ToolOutcome>()
  let saved = 0

  for (const event of events) {
    if (event._tag !== 'ToolCallFinished' || event.outcome._tag !== 'Completed') {
      continue
    }

    const { outcome } = event

    if (!seen.has(outcome)) {
      seen.add(outcome)
    } else if (typeof outcome.content === 'string') {
      saved += savings(outcome.content)
    }
  }

  return saved
}

const retain = (
  event: Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>,
  length: number,
  bytes: Uint8Array | undefined,
  unpack: typeof unpackText,
) => {
  if (!bytes || bytes.byteLength + textOverhead * Uint16Array.BYTES_PER_ELEMENT >= length) {
    return { event, saved: 0 }
  }

  const cost = Math.max(
    Math.ceil(length / 8),
    textOverhead + Math.ceil(bytes.byteLength / Uint16Array.BYTES_PER_ELEMENT),
  )

  const retained = { ...event, outcome: storedText(bytes, unpack) }

  packed.add(retained)

  return { event: retained, saved: length - cost }
}

export const compressReply = (event: ThreadEvent, output?: Uint8Array | null) => {
  if (
    event._tag !== 'ToolCallFinished' ||
    !event.nested ||
    event.outcome._tag !== 'Completed' ||
    typeof event.outcome.content !== 'string' ||
    event.outcome.content.length < minimumCompressedText
  ) {
    return undefined
  }

  const text = event.outcome.content

  if (output) {
    return Effect.succeed(retain(event, text.length, output, decompressText))
  }

  return Effect.tryPromise(() =>
    Bun.zstdCompress(serialize(text, { binaryType: 'nodebuffer' }), { level: 1 }),
  ).pipe(
    Effect.option,
    Effect.map((bytes) => retain(event, text.length, Option.getOrUndefined(bytes), unpackText)),
  )
}
