import type { AppendResult } from '../../../../packages/agent-loop/src/database-protocol.ts'
import type { TraceWrite } from './writer-trace.ts'

export type InsertAttempt = { readonly threadId: string; readonly failed: boolean }

const fitsResult = (
  result: AppendResult,
  submitted: number,
  attempts: ReadonlyArray<InsertAttempt>,
) => {
  const failure = attempts.findIndex(({ failed }) => failed)

  switch (result._tag) {
    case 'Committed':
      return failure === -1 && attempts.length === result.receipts.length
    case 'Superseded':
      return attempts.length === 0
    case 'Rejected':
      return failure === -1
        ? attempts.length === 0 || attempts.length === submitted
        : failure === attempts.length - 1 && attempts.length <= submitted
  }
}

export const makeInsertCheck = () => {
  let attempted = 0
  let failed = 0
  let skipped = 0
  let attempts: Array<InsertAttempt> = []

  return {
    attempted: (attempt: InsertAttempt) => {
      attempts.push(attempt)
    },
    verify: (group: ReadonlyArray<TraceWrite>, results: ReadonlyArray<AppendResult>) => {
      const byThread = Map.groupBy(attempts, ({ threadId }) => threadId)

      for (const [index, { threadId, events }] of group.entries()) {
        const result = results[index]
        const own = byThread.get(threadId) ?? []

        if (result === undefined || !fitsResult(result, events.length, own)) {
          throw new Error(
            `Timed ${own.length} event inserts for ${threadId}, which does not fit ${events.length} events and a ${result?._tag ?? 'missing'} result`,
          )
        }

        attempted += own.length

        failed += own.filter((attempt) => attempt.failed).length

        skipped += events.length - own.length
      }

      attempts = []
    },
    totals: () => ({ attempted, failed, skipped }),
  }
}
