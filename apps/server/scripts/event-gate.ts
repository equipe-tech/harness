import type { StoredThreadEventData } from '@harness/contracts/thread-event'
import { Predicate } from 'effect'
import type { Schema } from 'effect'

import { GateReader, GateWriter } from './gate-bytes.ts'
import { encodeNativeEvent, readNativeEvent } from './native-event-fields.ts'

const sessionKey = 13_047_943_824_704_744_460n
const version = 1
const atRisk = 3
const compressed = 4
const noDictionary = 0
const checksumBytes = 8
const output = 2
const result = 3
const native = 5
const success = 0
const inline = 0

export type GatePosition = {
  readonly sequence: number
  readonly turn: number
  readonly first: number
}

const entries = (first: number, events: ReadonlyArray<typeof StoredThreadEventData.Encoded>) => {
  const body = new GateWriter()
  const blocks = new GateWriter()
  const field = new GateWriter()
  const results = new GateWriter()

  blocks.size(first)

  blocks.size(events.length)

  for (const [index, event] of events.entries()) {
    field.reset()

    const text = encodeNativeEvent(event, field)

    blocks.byte(native)

    blocks.bytes(field.finish())

    if (text !== undefined) {
      field.reset()

      field.size(first)

      field.size(index)

      field.byte(success)

      field.byte(inline)

      field.string(text)

      results.byte(result)

      results.bytes(field.finish())
    }
  }

  body.byte(output)

  body.bytes(blocks.finish())

  body.data(results.finish())

  return body.finish()
}

export const encodeEventGate = (
  position: GatePosition,
  events: ReadonlyArray<typeof StoredThreadEventData.Encoded>,
  compress: boolean,
) => {
  const plain = entries(position.first, events)
  const frame = compress ? Bun.zstdCompressSync(plain, { level: 1 }) : undefined
  const packed = frame && frame.length + 1 < plain.length ? frame : undefined
  const gate = new GateWriter()

  gate.byte(version)

  gate.byte(packed ? atRisk | compressed : atRisk)

  gate.size(1)

  gate.size(position.sequence)

  gate.size(position.turn)

  if (packed) {
    gate.size(noDictionary)
  }

  gate.size(plain.length)

  gate.bytes(packed ?? plain)

  const check = Buffer.allocUnsafe(checksumBytes)

  check.writeBigUInt64LE(Bun.hash.xxHash64(gate.finish(), sessionKey))

  gate.data(check)

  return gate.finish()
}

const checkedGate = (bytes: Uint8Array) => {
  if (bytes.length < checksumBytes) {
    throw new Error('Truncated gate header')
  }

  const payload = bytes.subarray(0, -checksumBytes)
  const check = new DataView(bytes.buffer, bytes.byteOffset + payload.length, checksumBytes)

  if (Bun.hash.xxHash64(payload, sessionKey) !== check.getBigUint64(0, true)) {
    throw new Error('Invalid gate checksum')
  }

  return new GateReader(payload)
}

const gateBody = (bytes: Uint8Array, { sequence, turn }: GatePosition) => {
  const gate = checkedGate(bytes)
  const format = gate.byte()
  const flags = gate.byte()

  if (format !== version || (flags & ~compressed) !== atRisk) {
    throw new Error('Unsupported gate format')
  }

  if (gate.size() !== 1 || gate.size() !== sequence || gate.size() !== turn) {
    throw new Error('Unexpected gate position')
  }

  const packed = (flags & compressed) !== 0

  if (packed && gate.size() !== noDictionary) {
    throw new Error('Unsupported gate dictionary')
  }

  const length = gate.size()
  const body = gate.bytes()

  gate.end()

  const data = packed ? Bun.zstdDecompressSync(body) : body

  if (data.length !== length) {
    throw new Error('Invalid gate length')
  }

  return new GateReader(data)
}

const restoreResult = (
  events: Array<Record<string, Schema.Json>>,
  input: GateReader,
  first: number,
) => {
  if (input.size() !== first) {
    throw new Error('Unmatched tool result')
  }

  const event = events[input.size()]
  const outcome = event?.outcome

  if (
    event?._tag !== 'ToolCallFinished' ||
    !Predicate.isObject(outcome) ||
    outcome._tag !== 'Completed' ||
    'content' in outcome ||
    input.byte() !== success ||
    input.byte() !== inline
  ) {
    throw new Error('Invalid tool result')
  }

  event.outcome = { _tag: 'Completed', content: input.string() }

  input.end()
}

export const decodeEventGate = (bytes: Uint8Array, position: GatePosition) => {
  const body = gateBody(bytes, position)

  if (body.byte() !== output) {
    throw new Error('Missing gate output')
  }

  const blocks = new GateReader(body.bytes())

  if (blocks.size() !== position.first) {
    throw new Error('Unexpected first event')
  }

  const events: Array<Record<string, Schema.Json>> = []
  const count = blocks.size()

  for (let i = 0; i < count; i++) {
    if (blocks.byte() !== native) {
      throw new Error('Expected native block')
    }

    events.push(readNativeEvent(blocks.bytes()))
  }

  blocks.end()

  while (body.remaining > 0) {
    if (body.byte() !== result) {
      throw new Error('Expected result entry')
    }

    restoreResult(events, new GateReader(body.bytes()), position.first)
  }

  return events
}
