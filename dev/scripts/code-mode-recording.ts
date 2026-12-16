import { Database } from 'bun:sqlite'

import { Number as Num, Schema } from 'effect'

import { ThreadId } from '../../packages/contracts/src/ids.ts'
import {
  RecordedAt,
  StoredThreadEventData,
  ThreadSequence,
} from '../../packages/contracts/src/thread-event.ts'
import { eventMetrics } from './code-mode-events.ts'

const decode = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      sequence: ThreadSequence,
      recordedAt: RecordedAt,
      payload: Schema.fromJsonString(StoredThreadEventData),
    }),
  ),
)

export const readTrial = (filename: string, threadId: ThreadId) => {
  using database = new Database(filename, { readonly: true })

  const rows = decode(
    database
      .query(
        'SELECT sequence, recorded_at AS recordedAt, payload FROM thread_events WHERE thread_id = ? ORDER BY sequence',
      )
      .all(threadId),
  )

  if (rows._tag === 'None') {
    throw new Error('Cannot decode the trial history.')
  }

  const events = rows.value.map(({ sequence, recordedAt, payload }) => ({
    ...payload,
    sequence,
    recordedAt,
  }))

  const inputs = events.filter((event) => event._tag === 'InputQueued')
  const accepted = events.filter((event) => event._tag === 'InputAccepted')
  const responses = events.filter((event) => event._tag === 'ResponseEnded')

  const terminal = events.filter(
    (event) => event._tag === 'RunEnded' || event._tag === 'RunCancelled',
  )

  const first = inputs[0]
  const last = terminal[0]
  const receipt = accepted[0]

  if (
    !first ||
    first.recordedAt === null ||
    !first.text.trim() ||
    first.attachments.length ||
    first.mentions.length ||
    first.background ||
    first.continuation ||
    inputs.length !== 1 ||
    events.some((event) => event._tag === 'QuestionAnswered')
  ) {
    throw new Error('Expected a single fresh text input without follow-up answers.')
  }

  if (
    !receipt ||
    accepted.length !== 1 ||
    receipt.inputId !== first.inputId ||
    !last ||
    terminal.length !== 1 ||
    last.recordedAt === null ||
    first.sequence >= receipt.sequence ||
    last.recordedAt < first.recordedAt ||
    events.some((event) => 'runId' in event && event.runId !== last.runId) ||
    new Set(responses.map(({ model }) => model)).size !== 1 ||
    responses.some(({ sequence }) => sequence <= receipt.sequence || sequence >= last.sequence)
  ) {
    throw new Error('Expected a finished trial with responses from one run and model.')
  }

  const total = (key: 'input' | 'output' | 'cacheRead' | 'cacheWrite') =>
    Num.sumAll(responses.map(({ usage }) => usage[key]))

  return {
    model: responses[0]?.model,
    inputTokens: total('input') + total('cacheRead') + total('cacheWrite'),
    outputTokens: total('output'),
    cacheRead: total('cacheRead'),
    cacheWrite: total('cacheWrite'),
    requests: responses.length,
    ...eventMetrics(events),
    elapsedMs: last.recordedAt - first.recordedAt,
    status: last._tag === 'RunCancelled' ? 'Cancelled' : (last.failure?.reason ?? 'Ended'),
  }
}

if (import.meta.main) {
  const [filename, threadId] = Schema.decodeUnknownSync(
    Schema.Tuple([Schema.NonEmptyString, ThreadId]),
  )(Bun.argv.slice(2))

  console.log(JSON.stringify(readTrial(filename, threadId)))
}
