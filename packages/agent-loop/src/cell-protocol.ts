import { ImageMediaType } from '@harness/contracts/input-attachment'
import { cellImageByteLimit, ScriptLine } from '@harness/contracts/thread-event'
import { Schema } from 'effect'

import { CellValues, CellWrites } from './cell-values.ts'

export const cellTransportLimit = 4 * 1024 * 1024 + 1024
export const observerSlot = 1

export const workerFlag = {
  interrupted: -1,
  ready: 0,
  outputPending: 1,
  flushRequested: 2,
} as const

const Sequence = Schema.Int.check(Schema.isGreaterThan(0))

export type CellTool = { readonly name: string; readonly help: string }

const SharedTool = Schema.Struct({
  name: Schema.NonEmptyString,
  help: Schema.instanceOf(SharedArrayBuffer),
})

export const HostMessage = Schema.TaggedUnion({
  Start: {
    wasm: Schema.instanceOf(WebAssembly.Module),
    interrupt: Schema.instanceOf(SharedArrayBuffer),
    source: Schema.String,
    tools: Schema.Array(SharedTool),
    snapshot: Schema.optionalKey(CellValues),
    historical: Schema.optionalKey(Schema.Literal(true)),
    durability: Schema.optionalKey(
      Schema.Struct({
        runtime: Schema.NonEmptyString,
        resume: Schema.optionalKey(
          Schema.Struct({ digest: Schema.NonEmptyString, reads: Schema.Natural }),
        ),
      }),
    ),
  },
  Result: {
    id: Sequence,
    result: Schema.TaggedUnion({
      Success: { value: Schema.Json },
      Failure: { message: Schema.String },
    }),
  },
  Flush: {},
  Cancel: {},
})

const truncated = Schema.optionalKey(Schema.Literal(true))
const printed = { text: Schema.String, truncated }

export const WorkerMessage = Schema.TaggedUnion({
  Call: { id: Sequence, name: Schema.NonEmptyString, arguments: Schema.Json, line: ScriptLine },
  Output: printed,
  Yield: { observer: Sequence, output: Schema.optionalKey(Schema.Struct(printed)) },
  Image: {
    mediaType: ImageMediaType,
    bytes: Schema.Uint8Array.check(Schema.isMinLength(1), Schema.isMaxLength(cellImageByteLimit)),
  },
  Done: {
    value: Schema.optionalKey(Schema.String),
    truncated,
    writes: Schema.optionalKey(CellWrites),
    checkpoint: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))),
  },
  Error: { message: Schema.String, line: Schema.optionalKey(ScriptLine), truncated },
  Stopped: {},
})

export type HostMessage = typeof HostMessage.Type

export type WorkerMessage = typeof WorkerMessage.Type
