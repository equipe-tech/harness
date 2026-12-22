import { Rpc } from 'effect/rpc'

import {
  MemoryError,
  MemoryEvidence,
  MemoryScope,
  MemoryReceipt,
  MemoryUpdate,
  MemoryView,
  SourceQuery,
} from './memory.ts'

export const memoryRpcs = [
  Rpc.make('GetMemory', {
    payload: { project: MemoryScope },
    success: MemoryView,
    error: MemoryError,
  }),
  Rpc.make('UpdateMemory', {
    payload: MemoryUpdate,
    success: MemoryReceipt,
    error: MemoryError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' }),
  Rpc.make('GetMemoryEvidence', {
    payload: SourceQuery,
    success: MemoryEvidence,
    error: MemoryError,
  }),
] as const
