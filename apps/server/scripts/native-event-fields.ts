import type { StoredThreadEventData } from '@harness/contracts/thread-event'
import { Schema } from 'effect'

import type { GateWriter } from './gate-bytes.ts'
import { GateReader } from './gate-bytes.ts'

const fields = [
  '_tag',
  'runId',
  'inputId',
  'responseId',
  'cellId',
  'toolCallId',
  'text',
  'item',
  'name',
  'arguments',
  'nested',
  'line',
  'outcome',
  'content',
  'status',
  'model',
  'usage',
  'input',
  'output',
  'cacheRead',
  'cacheWrite',
  'promptCharacters',
  'delivery',
  'attachments',
  'mentions',
  'decision',
  'timing',
  'format',
  'failure',
  'message',
]

const tags = [
  'InputQueued',
  'InputAccepted',
  'ItemCompleted',
  'ToolCallStarted',
  'ToolCallFinished',
  'ResponseEnded',
  'CellStarted',
  'CellEnded',
  'RunEnded',
  'AssistantText',
  'Reasoning',
  'ToolCall',
  'Completed',
  'Failed',
  'InterruptedByRestart',
  'NotRunAfterRestart',
]

const fieldCodes = new Map(fields.map((name, index) => [name, index + 1]))
const tagCodes = new Map(tags.map((tag, index) => [tag, index]))
const structure = new Set(['item', 'nested', 'outcome', 'usage', 'timing'])
const textCode = 0
const numberCode = 1
const tagCode = 2
const recordCode = 3
const jsonCode = 4
const kinds = 5
const maxDepth = 3

const compact = (value: Schema.Json): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xff_ff_ff_ff

const isStructure = (value: Schema.Json): value is Schema.JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const writeValue = (out: GateWriter, key: string, code: number, value: Schema.Json) => {
  const token = code * kinds

  if (typeof value === 'string' && value.isWellFormed()) {
    const tag = key === '_tag' ? tagCodes.get(value) : undefined

    if (tag === undefined) {
      out.byte(token + textCode)

      out.string(value)
    } else {
      out.byte(token + tagCode)

      out.byte(tag)
    }
  } else if (compact(value)) {
    out.byte(token + numberCode)

    out.size(value)
  } else if (structure.has(key) && isStructure(value)) {
    out.byte(token + recordCode)

    writeFields(out, value)
  } else {
    out.byte(token + jsonCode)

    out.string(JSON.stringify(value))
  }
}

function writeFields(out: GateWriter, record: Schema.JsonObject) {
  for (const [key, value] of Object.entries(record)) {
    const code = fieldCodes.get(key)

    if (code === undefined) {
      out.byte(1)

      out.string(key)

      out.string(JSON.stringify(value))
    } else {
      writeValue(out, key, code, value)
    }
  }

  out.byte(0)
}

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

const readJson = (input: GateReader) => decodeJson(input.string())

const readValue = (input: GateReader, kind: number, depth: number): Schema.Json => {
  switch (kind) {
    case textCode:
      return input.string()
    case numberCode:
      return input.size()
    case tagCode: {
      const tag = tags[input.byte()]

      if (tag === undefined) {
        throw new Error('Unknown event tag')
      }

      return tag
    }
    case recordCode:
      return readFields(input, depth + 1)
    default:
      return readJson(input)
  }
}

function readFields(input: GateReader, depth: number) {
  if (depth > maxDepth) {
    throw new Error('Invalid event nesting')
  }

  const record: Record<string, Schema.Json> = {}

  for (let token = input.byte(); token !== 0; token = input.byte()) {
    const key = token === 1 ? input.string() : fields[Math.floor(token / kinds) - 1]

    if (!key || key === '__proto__' || Object.hasOwn(record, key)) {
      throw new Error('Invalid gate field')
    }

    record[key] = token === 1 ? readJson(input) : readValue(input, token % kinds, depth)
  }

  return record
}

export const encodeNativeEvent = (event: typeof StoredThreadEventData.Encoded, out: GateWriter) => {
  out.byte(1)

  if (
    event._tag === 'ToolCallFinished' &&
    event.outcome._tag === 'Completed' &&
    typeof event.outcome.content === 'string' &&
    event.outcome.content.isWellFormed()
  ) {
    writeFields(out, { ...event, outcome: { _tag: 'Completed' } })

    return event.outcome.content
  }

  writeFields(out, event)

  return undefined
}

export const readNativeEvent = (bytes: Uint8Array) => {
  const input = new GateReader(bytes)

  if (input.byte() !== 1) {
    throw new Error('Unsupported native event version')
  }

  const event = readFields(input, 0)

  input.end()

  return event
}
