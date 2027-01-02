import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Context } from 'effect'
import type { Effect } from 'effect'

import type { InheritedCompaction } from './operational-state.ts'
import type { ThreadStoreError } from './thread-store-error.ts'

export type Inheritance = {
  readonly from: ThreadId
  readonly through: number
  readonly forked?: true
}

export type InheritedHistory = Inheritance & {
  readonly events: ReadonlyArray<ThreadEvent>
  readonly link: Inheritance | undefined
  readonly earlier: InheritedHistory | undefined
  readonly summarized: InheritedCompaction | undefined
}

export type ParentRun = {
  readonly runId: RunId
  readonly events: ReadonlyArray<ThreadEvent>
}

export type ParentStatus = Pick<
  Extract<ThreadEvent, { _tag: 'ParentObserved' }>,
  'status' | 'through'
>

export class ParentThreads extends Context.Service<
  ParentThreads,
  {
    readonly history: (link: Inheritance) => Effect.Effect<InheritedHistory, ThreadStoreError>
    readonly lastRun: (link: Inheritance) => Effect.Effect<ParentRun | undefined, ThreadStoreError>
    readonly status: (parent: ThreadId) => Effect.Effect<ParentStatus, ThreadStoreError>
  }
>()('@harness/agent-loop/ParentThreads') {}
