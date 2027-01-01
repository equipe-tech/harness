import { Effect } from 'effect'
import type { Statement } from 'effect/sql'

export const makeHistoryStatementCounter = () => {
  const counts = { load: 0, restore: 0, tail: 0, full: 0 }

  const admission = {
    catalog: 0,
    receipt: 0,
    receipt_absence_probes: 0,
    receipt_resident_probes: 0,
  }

  const countAdmission = (query: string) => {
    const journalProbe = query.includes('AS confirmed FROM workspace_change_cursor')

    if (query.includes('SELECT * FROM threads WHERE id = ?')) {
      admission.catalog++
    } else if (journalProbe && query.includes('thread_history_revisions')) {
      admission.receipt_resident_probes++
    } else if (query.includes('thread_events_input_receipt')) {
      if (journalProbe) {
        admission.receipt_absence_probes++
      } else if (query.includes('WITH receipt AS (')) {
        admission.receipt++
      }
    }
  }

  const transformer: Statement.Transformer = (statement) =>
    Effect.sync(() => {
      const [text, params] = statement.compile()
      const query = text.replaceAll(/\s+/gu, ' ')

      if (query.includes('CASE WHEN sequence >')) {
        if (params.find((value) => typeof value === 'number') === 0) {
          counts.load++
        } else {
          counts.tail++
        }
      } else if (query.includes('checkpoint AS payload')) {
        counts.load++
      } else if (query.includes('CROSS JOIN thread_events AS e')) {
        counts.restore++
      } else if (query.includes('FROM thread_events WHERE thread_id = ? ORDER BY sequence')) {
        counts.full++
      } else {
        countAdmission(query)
      }

      return statement
    })

  return {
    counts,
    transformer,
    snapshot: () => ({ ...counts }),
    admissionSnapshot: () => ({ ...admission }),
  }
}
