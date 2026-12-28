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

export type InheritanceSummary = {
  readonly id: ThreadId
  readonly after: number
  readonly event: ReturnType<typeof summarizeInheritedHistory>
}

export const summarizeInheritance = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  parents: ParentThreads['Service'],
  fileOperations: FileOperations,
  id: ThreadId,
  { inherited }: Pick<SavedThread, 'inherited'>,
) {
  if (!inherited) {
    return undefined
  }

  const events = yield* store.readForRun(id)
  const recorded = latestInheritedCompaction(events)

  if (recorded && recorded.firstKept > inherited.through) {
    return undefined
  }

  const history = yield* parents.history(inherited)
  const runId = projectThreadRun(events).lastRunId ?? RunId.make(crypto.randomUUID())

  const event = summarizeInheritedHistory(history, recorded, runId, {
    budget: summaryBudget,
    fileOperations,
  })

  return { id, after: events.at(-1)?.sequence ?? 0, event } satisfies InheritanceSummary
})
