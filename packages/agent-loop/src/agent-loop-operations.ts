import type { CompactionId, InputId, ThreadId } from '@harness/contracts/ids'
import type { CompactionReceipt } from '@harness/contracts/thread-compaction'
import type { Effect, Option } from 'effect'

import type { ProviderError } from './model-provider.ts'
import type { AgentCancellation, AgentCancellationResult, RunTarget } from './run-cancellation.ts'
import type {
  commitThreadInput,
  CoordinationGuard,
  InputRejection,
  makeSubmit,
} from './thread-input.ts'
import type { NoticeReceipt, ThreadNotice } from './thread-notices.ts'
import type { RunAdmission } from './thread-projections.ts'
import type { ThreadStoreError } from './thread-store.ts'

type AgentLoopError = ProviderError | ThreadStoreError

export type LoopInput = Parameters<typeof commitThreadInput>[2]

export type AgentLoopOperations = {
  readonly submit: ReturnType<typeof makeSubmit>
  readonly signalRead: (threadId: ThreadId) => Effect.Effect<void>
  readonly steer: (
    threadId: ThreadId,
    submission: LoopInput,
  ) => Effect.Effect<Option.Option<InputId>, ThreadStoreError | InputRejection>
  readonly requestContinuation: (
    threadId: ThreadId,
    inputId: InputId,
    model?: string,
  ) => Effect.Effect<InputId, ThreadStoreError | InputRejection>
  readonly cancel: (threadId: ThreadId, target?: RunTarget) => Effect.Effect<void, ThreadStoreError>
  readonly cancelAgent: (
    threadId: ThreadId,
    target: AgentCancellation,
  ) => Effect.Effect<AgentCancellationResult, ThreadStoreError>
  readonly cancelInput: (
    threadId: ThreadId,
    inputId: InputId,
  ) => Effect.Effect<void, ThreadStoreError>
  readonly withdrawInput: (
    threadId: ThreadId,
    inputId: InputId,
  ) => Effect.Effect<void, ThreadStoreError>
  readonly compact: (
    threadId: ThreadId,
    compaction: CompactionId,
  ) => Effect.Effect<CompactionReceipt, ThreadStoreError>
  readonly queueNotice: (
    threadId: ThreadId,
    notice: ThreadNotice,
    guard: CoordinationGuard,
  ) => Effect.Effect<NoticeReceipt | 'busy', ThreadStoreError>
  readonly run: (
    threadId: ThreadId,
    admission?: RunAdmission,
  ) => Effect.Effect<void, AgentLoopError>
}
