import type { RunId, ThreadId } from '@harness/contracts/ids'
import { Context, Effect } from 'effect'

export const RunStartGate = Context.Reference<
  (threadId: ThreadId, runId: RunId) => Effect.Effect<void>
>('@harness/agent-loop/RunStartGate', { defaultValue: () => () => Effect.void })
