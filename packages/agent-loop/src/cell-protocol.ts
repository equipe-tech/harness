import { cellImageByteLimit, CheckpointDigest, ScriptCall } from '@harness/contracts/cell-script'
import { ImageMediaType } from '@harness/contracts/input-attachment'
import { Schema } from 'effect'

import { CellValues, CellWrites, isCellJson } from './cell-values.ts'

export const cellTransportLimit = 4 * 1024 * 1024 + 1024
export const observerSlot = 1

export const workerFlag = {
  interrupted: -1,
  ready: 0,
  outputPending: 1,
  flushRequested: 2,
} as const

const Sequence = Schema.Int.check(Schema.isGreaterThan(0))
const CellJson = Schema.declare(isCellJson)
const sessionField = { session: Schema.optionalKey(Sequence) }

export type CellTool = { readonly name: string; readonly help: string }

const SharedTool = Schema.Struct({
  name: Schema.NonEmptyString,
  help: Schema.instanceOf(SharedArrayBuffer),
})

export type SharedTools = ReadonlyArray<typeof SharedTool.Type>

export const HostMessage = Schema.TaggedUnion({
  Configure: {
    wasm: Schema.Union([Schema.instanceOf(WebAssembly.Module), Schema.Literal('Reuse')]),
    catalog: Sequence,
    tools: Schema.Array(SharedTool),
  },
  Start: {
    ...sessionField,
    wasm: Schema.optionalKey(Schema.instanceOf(WebAssembly.Module)),
    catalog: Schema.optionalKey(Sequence),
    interrupt: Schema.instanceOf(SharedArrayBuffer),
    source: Schema.String,
    tools: Schema.optionalKey(Schema.Array(SharedTool)),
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
    ...sessionField,
    id: Sequence,
    result: Schema.TaggedUnion({
      Success: { value: CellJson },
      Failure: { message: Schema.String },
    }),
  },
  Flush: sessionField,
  Cancel: sessionField,
})

const truncated = Schema.optionalKey(Schema.Literal(true))
const printed = { ...sessionField, text: Schema.String, truncated }

export const WorkerMessage = Schema.TaggedUnion({
  Call: {
    ...sessionField,
    id: Sequence,
    line: ScriptCall.fields.line,
    name: ScriptCall.fields.name,
    arguments: CellJson,
    size: Schema.optionalKey(Schema.Natural),
  },
  Output: printed,
  Yield: {
    ...sessionField,
    observer: Sequence,
    output: Schema.optionalKey(Schema.Struct({ text: Schema.String, truncated })),
  },
  Image: {
    ...sessionField,
    mediaType: ImageMediaType,
    bytes: Schema.Uint8Array.check(Schema.isMinLength(1), Schema.isMaxLength(cellImageByteLimit)),
  },
  Done: {
    ...sessionField,
    value: Schema.optionalKey(Schema.String),
    truncated,
    writes: Schema.optionalKey(CellWrites),
    checkpoint: Schema.optionalKey(CheckpointDigest),
  },
  Error: {
    ...sessionField,
    message: Schema.String,
    line: Schema.optionalKey(ScriptCall.fields.line),
    truncated,
  },
  Stopped: { ...sessionField, reusable: Schema.optionalKey(Schema.Literal(true)) },
})

export type HostMessage = typeof HostMessage.Type

export type WorkerMessage = typeof WorkerMessage.Type
