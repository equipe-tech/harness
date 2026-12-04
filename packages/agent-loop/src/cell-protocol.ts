import { ScriptLine } from '@harness/contracts/thread-event'
import { Schema } from 'effect'

export const cellOutputLimit = 1024 * 1024
export const cellTransportLimit = 4 * 1024 * 1024 + 1024

export const clipCellText = (text: string, limit: number) =>
  Buffer.byteLength(text) <= limit
    ? text
    : new TextDecoder('utf-8', { ignoreBOM: true }).decode(Buffer.from(text).subarray(0, limit), {
        stream: true,
      })

const CallId = Schema.Int.check(Schema.isGreaterThan(0))

export const HostMessage = Schema.TaggedUnion({
  Start: {
    wasm: Schema.instanceOf(WebAssembly.Module),
    interrupt: Schema.instanceOf(SharedArrayBuffer),
    source: Schema.String,
    tools: Schema.Array(Schema.NonEmptyString),
  },
  Result: {
    id: CallId,
    result: Schema.TaggedUnion({
      Success: { value: Schema.Json },
      Failure: { message: Schema.String },
    }),
  },
  Cancel: {},
})

export const WorkerMessage = Schema.TaggedUnion({
  Call: { id: CallId, name: Schema.NonEmptyString, arguments: Schema.Json, line: ScriptLine },
  Output: { text: Schema.String },
  Done: { value: Schema.optionalKey(Schema.String) },
  Error: { message: Schema.String, line: Schema.optionalKey(ScriptLine) },
  Stopped: {},
})

export type HostMessage = typeof HostMessage.Type

export type WorkerMessage = typeof WorkerMessage.Type
