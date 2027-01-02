import type { RunId, ThreadId } from '@harness/contracts/ids'
import { Context } from 'effect'
import type { Effect } from 'effect'

import type { ThreadStoreError } from './thread-store-error.ts'

export class StandingOrders extends Context.Service<
  StandingOrders,
  {
    readonly forRun: (
      threadId: ThreadId,
      runId: RunId,
    ) => Effect.Effect<string | undefined, ThreadStoreError>
  }
>()('@harness/agent-loop/StandingOrders') {}
