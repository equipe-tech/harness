import { lifecycleEvent, receiptEvent } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import type { DecisionProposal, DecisionScope } from '@harness/contracts/project-decisions'
import { isAnswered } from '@harness/contracts/question'
import { ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([ThreadEventData.cases.InputQueued, ThreadEventData.cases.QuestionAnswered]),
  ),
)

const question = Schema.decodeUnknownOption(
  Schema.fromJsonString(ThreadEventData.cases.QuestionAsked),
)

type Message = {
  readonly sequence: number
  readonly text: string
  readonly questions: ReadonlyArray<string>
}

type End = Extract<ThreadEvent, { _tag: 'RunEnded' }>

const answer = (event: typeof ThreadEventData.cases.QuestionAnswered.Type, prompt: unknown) => {
  const asked = Option.getOrUndefined(question(prompt))
  const reply = event.reply

  if (!asked || reply?._tag !== 'Answered') {
    return undefined
  }

  const ordinary = asked.questions.flatMap(({ decision, question }, index) => {
    const response = reply.answers[index]

    return decision !== true && response && isAnswered(response) ? [{ question, response }] : []
  })

  return {
    questions: ordinary.map(({ question }) => question),
    text: ordinary
      .flatMap(({ response: { choices, text } }) =>
        text === undefined ? choices : [...choices, text],
      )
      .join('\n'),
  }
}

const input = (sequence: number, payload: unknown, prompt: unknown): Message | undefined => {
  const event = Option.getOrUndefined(decodeMessage(payload))

  if (!event) {
    return undefined
  }

  const content =
    event._tag === 'QuestionAnswered' ? answer(event, prompt) : { text: event.text, questions: [] }

  if (!content?.text.trim() || content.text.length + content.questions.join('').length > 4096) {
    return undefined
  }

  return { sequence, ...content }
}

const inputs = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  end: End,
  since: number,
) {
  const events = yield* sql<{
    sequence: number
    at: number
    payload: string
    prompt: string | null
  }>`
    WITH last_end AS (
      SELECT COALESCE(MAX(sequence),0) AS boundary FROM thread_events
      WHERE thread_id=${id} AND sequence < ${end.sequence} AND ${lifecycleEvent(sql)}
        AND json_extract(payload,'$._tag') IN ('RunEnded','RunCancelled')
        AND json_extract(payload,'$.waits') IS NULL
    ), received AS (
      SELECT e.sequence, e.recorded_at, e.payload, json_extract(e.payload,'$._tag') AS tag,
        CASE json_extract(e.payload,'$._tag') WHEN 'InputAccepted' THEN (
          SELECT q.payload FROM thread_events q WHERE q.thread_id=${id} AND q.sequence<e.sequence
            AND ${receiptEvent(sql, sql`q.payload`)} AND q.recorded_at >= ${since}
            AND json_extract(q.payload, '$.inputId')=json_extract(e.payload, '$.inputId')
            AND json_extract(q.payload, '$._tag')='InputQueued' ORDER BY q.sequence DESC LIMIT 1
        ) END AS queued,
        CASE WHEN json_extract(e.payload,'$._tag')='QuestionAnswered'
          AND json_extract(e.payload,'$.reply._tag')='Answered' THEN (
          SELECT q.payload FROM thread_events q WHERE q.thread_id=${id} AND q.sequence<e.sequence
            AND ${lifecycleEvent(sql, sql`q.payload`)} AND q.recorded_at >= ${since}
            AND json_extract(q.payload,'$._tag')='QuestionAsked'
            AND json_extract(q.payload,'$.runId')=json_extract(e.payload,'$.runId')
            AND json_extract(q.payload,'$.toolCallId')=json_extract(e.payload,'$.toolCallId')
            ORDER BY q.sequence DESC LIMIT 1
        ) END AS prompt
      FROM thread_events e
      WHERE e.thread_id=${id} AND e.sequence < ${end.sequence}
        AND ${lifecycleEvent(sql, sql`e.payload`)}
        AND e.sequence > (SELECT boundary FROM last_end)
        AND json_extract(e.payload,'$._tag') IN ('InputAccepted','QuestionAnswered')
        AND e.recorded_at >= ${since}
    ), turn AS (
      SELECT * FROM received
      WHERE CASE tag WHEN 'QuestionAnswered' THEN EXISTS (
        SELECT 1 FROM json_each(prompt,'$.questions') q
        JOIN json_each(payload,'$.reply.answers') a ON a.key=q.key
        WHERE json_type(q.value,'$.decision') IS NOT 'true'
          AND (json_array_length(a.value,'$.choices') > 0 OR json_type(a.value,'$.text')='text')
      ) ELSE queued IS NOT NULL
        AND json_extract(queued,'$.origin') IS NULL
        AND json_extract(queued,'$.continuation') IS NULL
        AND json_extract(queued,'$.background') IS NULL END
      ORDER BY sequence DESC LIMIT 4
    )
    SELECT sequence, recorded_at AS at, COALESCE(queued, payload) AS payload, prompt
    FROM turn ORDER BY sequence`

  return events.flatMap(({ sequence, at, payload, prompt }) => {
    const message = input(sequence, payload, prompt)

    return message ? [{ at, message }] : []
  })
})

export const observationInput = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  end: End,
  since: number,
) {
  const found = yield* inputs(sql, thread, end, since)
  const [first] = found

  if (!first) {
    return undefined
  }

  const [row] = yield* sql<{ revision: number }>`
    SELECT revision FROM thread_history_revisions WHERE thread_id=${thread}`

  return {
    thread,
    messages: found.map(({ message }) => message),
    askedAt: first.at,
    through: end.sequence,
    revision: row?.revision ?? 0,
  }
})

export type PendingDecision = {
  readonly project: string
  readonly version: string
  readonly through: number
  readonly proposal: DecisionProposal
}

export const currentProposal = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  scope: DecisionScope,
  version: string,
  pending?: PendingDecision,
) {
  if (
    !pending ||
    version !== pending.version ||
    scope.project !== pending.project ||
    scope.thread !== pending.proposal.source.thread
  ) {
    return null
  }

  const { through, proposal } = pending
  const { thread, revision } = proposal.source

  const [valid] = yield* sql`SELECT 1
    WHERE ${revision}=COALESCE((SELECT revision FROM thread_history_revisions WHERE thread_id=${thread}),0)
      AND ${through}=(SELECT max(sequence) FROM thread_events WHERE thread_id=${thread})`

  return valid ? proposal : null
})
