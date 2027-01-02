import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { SqlClient } from 'effect/sql'

import { rewindsHistory } from './active-history.ts'
import type { CachedHistory } from './history-retention.ts'
import { receiptEvent } from './thread-event-filters.ts'
import { submittedInput } from './thread-projections.ts'

const settlementWindow = 256

const notices = new Set<ThreadEvent['_tag']>([
  'ThreadNoticeQueued',
  'ThreadNoticeRead',
  'RoomPostsRead',
])

export const besideNotices = (sql: SqlClient.SqlClient) =>
  sql`COALESCE(json_extract(payload, '$._tag'), '') NOT IN ${sql.in(Array.from(notices))}`

export type ReceiptLookup = {
  readonly threadId: ThreadId
  readonly inputId: InputId
  readonly key: string
}

export const receiptSource = (sql: SqlClient.SqlClient, { threadId, key }: ReceiptLookup) => sql`
  FROM thread_events INDEXED BY thread_events_input_receipt
  WHERE thread_id = ${threadId} AND ${receiptEvent(sql)}
    AND json_extract(payload, '$.inputId') = json_extract(${key}, '$')
`

const settlement = (
  events: ReadonlyArray<ThreadEvent>,
  prior: Extract<ThreadEvent, { _tag: 'InputQueued' | 'QuestionAnswered' }>,
) => {
  if (prior._tag === 'QuestionAnswered') {
    const last = events.findLast(({ _tag }) => !notices.has(_tag))

    return last?.sequence === prior.sequence + 1 ? last : undefined
  }

  const start = events.lastIndexOf(prior)

  for (let index = start + 1; index < events.length; index++) {
    const event = events[index]

    if (
      (event?._tag === 'InputAccepted' || event?._tag === 'InputWithdrawn') &&
      event.inputId === prior.inputId
    ) {
      return event
    }
  }

  return undefined
}

export const heldReceipt = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) => {
  const prior = submittedInput(events, inputId)
  const last = events.at(-1)

  if (!prior || !last) {
    return rewindsHistory(events) ? undefined : []
  }

  if (prior._tag === 'InputQueued' && last.sequence - prior.sequence > settlementWindow) {
    return undefined
  }

  const next = settlement(events, prior)

  if (next?._tag === 'InputWithdrawn' && rewindsHistory(events)) {
    return undefined
  }

  return next ? [prior, next] : [prior]
}

export const receiptLookup = (
  sql: SqlClient.SqlClient,
  lookup: ReceiptLookup,
  held: CachedHistory | undefined,
) => {
  const { threadId, inputId } = lookup
  const value = held && !held.archive ? heldReceipt(held.events, inputId) : []
  const last = held?.events.at(-1)

  if (!value) {
    return undefined
  }

  if (!held || !last || value.length === 0) {
    return {
      probe: sql`NOT EXISTS (SELECT 1 ${receiptSource(sql, lookup)})`,
      value: [],
    }
  }

  return {
    probe: sql`
      (SELECT schema_version FROM pragma_schema_version) = ${held.schema}
      AND COALESCE((SELECT revision FROM thread_history_revisions WHERE thread_id = ${threadId}), 0) = ${held.revision}
      AND (SELECT MAX(sequence) FROM thread_events WHERE thread_id = ${threadId}) = ${last.sequence}
    `,
    value,
  }
}
