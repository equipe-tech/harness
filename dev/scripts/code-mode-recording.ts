import { Database } from 'bun:sqlite'

import { Number as Num, Schema } from 'effect'

import { ThreadId } from '../../packages/contracts/src/ids.ts'
import {
  RecordedAt,
  StoredThreadEventData,
  ThreadSequence,
} from '../../packages/contracts/src/thread-event.ts'
import { eventMetrics } from './code-mode-events.ts'

const [filename, threadId] = Schema.decodeUnknownSync(
  Schema.Tuple([Schema.NonEmptyString, ThreadId]),
)(Bun.argv.slice(2))

const decode = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      sequence: ThreadSequence,
      recordedAt: RecordedAt,
      payload: Schema.fromJsonString(StoredThreadEventData),
    }),
  ),
)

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
const responses = events.filter((event) => event._tag === 'ResponseEnded')
const last = events.at(-1)
const first = inputs[0]

if (
  !first ||
  first.recordedAt === null ||
  first.attachments.length ||
  first.mentions.length ||
  inputs.length !== 1 ||
  new Set(responses.map(({ model }) => model)).size !== 1 ||
  (last?._tag !== 'RunEnded' && last?._tag !== 'RunCancelled') ||
  last.recordedAt === null ||
  responses.some(({ runId }) => runId !== last.runId)
) {
  throw new Error('Expected a finished, single-input text trial with responses from one model.')
}

const total = (key: 'input' | 'output' | 'cacheRead' | 'cacheWrite') =>
  Num.sumAll(responses.map(({ usage }) => usage[key]))

console.log(
  JSON.stringify({
    model: responses[0]?.model,
    inputTokens: total('input') + total('cacheRead') + total('cacheWrite'),
    outputTokens: total('output'),
    cacheRead: total('cacheRead'),
    cacheWrite: total('cacheWrite'),
    requests: responses.length,
    ...eventMetrics(events),
    elapsedMs: last.recordedAt - first.recordedAt,
    status: last._tag === 'RunCancelled' ? 'Cancelled' : (last.failure?.reason ?? 'Ended'),
  }),
)
