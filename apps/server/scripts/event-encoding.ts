import { deserialize, serialize } from 'bun:jsc'

import type { StoredThreadEventData } from '@harness/contracts/thread-event'
import { Predicate } from 'effect'

import { waitToolName } from '../../../packages/agent-loop/src/cell-collection.ts'
import { parseEventPayload } from '../../../packages/agent-loop/src/stored-tool-output.ts'
import { decodeEventGate, encodeEventGate } from './event-gate.ts'
import type { GatePosition } from './event-gate.ts'

export const formats = [
  'inline-json',
  'outputs-raw',
  'outputs-zstd',
  'row-zstd',
  'batch-json',
  'batch-zstd',
  'jsc-zstd',
  'gate',
  'gate-zstd',
] as const

export type StorageFormat = (typeof formats)[number]

export const separateOutputs = (format: StorageFormat) =>
  format === 'outputs-raw' || format === 'outputs-zstd'

export type EncodedEvent = typeof StoredThreadEventData.Encoded

export type EventBlock = GatePosition & {
  readonly last: number
  readonly recordedAt: number
  readonly packed: number
  readonly body: Uint8Array
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const compress = (data: Uint8Array) => Bun.zstdCompressSync(data, { level: 1 })

export const projectedEvent = (event: EncodedEvent) => {
  if (event._tag === 'ToolCallFinished') {
    return JSON.stringify({ ...event, outcome: { _tag: event.outcome._tag } })
  }

  if (event._tag === 'ItemCompleted') {
    const { item } = event

    if (item._tag === 'Reasoning') {
      return JSON.stringify({ ...event, item: { _tag: item._tag } })
    }

    if (item._tag === 'ToolCall' && item.name !== waitToolName) {
      return JSON.stringify({ ...event, item: { ...item, arguments: {} } })
    }
  }

  return JSON.stringify(event)
}

export const encodeRawOutput = (event: EncodedEvent) => {
  if (
    event._tag === 'ToolCallFinished' &&
    event.outcome._tag === 'Completed' &&
    typeof event.outcome.content === 'string' &&
    Buffer.byteLength(event.outcome.content) >= 1024 &&
    event.outcome.content.isWellFormed()
  ) {
    return { payload: projectedEvent(event), body: Buffer.from(event.outcome.content) }
  }

  return { payload: JSON.stringify(event), body: null }
}

export type JsonRow = {
  readonly sequence: number
  readonly recordedAt: number
  readonly payload: string
  readonly body?: Uint8Array | null
}

export const parseRow = (
  { sequence, recordedAt, payload, body }: JsonRow,
  format: StorageFormat,
) => {
  const { value: data } = parseEventPayload({
    payload,
    output_zstd: format === 'outputs-zstd' ? (body ?? null) : null,
  })

  if (format === 'outputs-raw' && body) {
    if (!Predicate.isObject(data) || !Predicate.isObject(data.outcome)) {
      throw new Error('Missing tool outcome')
    }

    data.outcome.content = utf8.decode(body)
  }

  return { sequence, recordedAt, payload: data }
}

export const encodeBlock = (
  format: StorageFormat,
  position: GatePosition,
  events: ReadonlyArray<EncodedEvent>,
) => {
  if (format === 'gate' || format === 'gate-zstd') {
    return { body: encodeEventGate(position, events, format === 'gate-zstd'), packed: 0 }
  }

  const plain =
    format === 'jsc-zstd'
      ? serialize(events, { binaryType: 'nodebuffer' })
      : Buffer.from(JSON.stringify(events))

  const frame = format === 'batch-json' ? undefined : compress(plain)

  return frame && frame.length < plain.length
    ? { body: frame, packed: 1 }
    : { body: plain, packed: 0 }
}

export const decodeBlock = (format: StorageFormat, block: EventBlock): ReadonlyArray<unknown> => {
  if (format === 'gate' || format === 'gate-zstd') {
    return decodeEventGate(block.body, block)
  }

  const bytes = block.packed ? Bun.zstdDecompressSync(block.body) : block.body

  const decoded: unknown =
    format === 'jsc-zstd' ? deserialize(bytes) : JSON.parse(utf8.decode(bytes))

  if (!Array.isArray(decoded)) {
    throw new Error('Invalid event batch')
  }

  return decoded
}
