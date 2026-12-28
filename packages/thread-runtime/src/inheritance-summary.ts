import { latestInheritedCompaction } from '@harness/agent-loop/history-scan'
import { summarizeInheritedHistory } from '@harness/agent-loop/inherited-compaction'
import type { ParentThreads } from '@harness/agent-loop/parent-threads'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { FileOperations } from '@harness/agent-loop/tool-registry'
import { RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import type { SavedThread } from './saved-thread.ts'

const summaryBudget = 16_000

export const summarizeInheritance = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  parents: ParentThreads['Service'],
  fileOperations: FileOperations,
  id: ThreadId,
  { inherited }: Pick<SavedThread, 'inherited'>,
) {
  if (!inherited) {
    return
  }

  const events = yield* store.readForRun(id)
  const recorded = latestInheritedCompaction(events)

  if (recorded && recorded.firstKept > inherited.through) {
    return
  }

  const history = yield* parents.history(inherited)
  const runId = projectThreadRun(events).lastRunId ?? RunId.make(crypto.randomUUID())

  yield* store.append(
    id,
    summarizeInheritedHistory(history, recorded, runId, { budget: summaryBudget, fileOperations }),
  )
})
