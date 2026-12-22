import { delegatedWorkers } from '@harness/agent-loop/thread-status'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

export const projectWorkers = (
  history: ReadonlyArray<ThreadEvent>,
): Pick<ThreadDetail, 'workers'> => {
  const workers = delegatedWorkers(history)

  return workers.length === 0 ? {} : { workers }
}
