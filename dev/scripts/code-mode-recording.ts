import { Database } from 'bun:sqlite'

import { Number as Num, Result, Schema } from 'effect'

import { parseEventPayload } from '../../packages/agent-loop/src/stored-tool-output.ts'
import type { StoredPayload } from '../../packages/agent-loop/src/stored-tool-output.ts'
import { ThreadId } from '../../packages/contracts/src/ids.ts'
import {
  RecordedAt,
  StoredThreadEventData,
  ThreadSequence,
} from '../../packages/contracts/src/thread-event.ts'
import type { ThreadEvent } from '../../packages/contracts/src/thread-event.ts'
import { ThreadSettings } from '../../packages/contracts/src/thread-settings.ts'
import { eventMetrics } from './code-mode-events.ts'

const decode = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      sequence: ThreadSequence,
      recordedAt: RecordedAt,
      payload: StoredThreadEventData,
    }),
  ),
)

const readEvents = (database: Database, threadId: ThreadId): ReadonlyArray<ThreadEvent> => {
  const rows = decode(
    database
      .query<StoredPayload, [string]>(
        'SELECT *, recorded_at AS recordedAt FROM thread_events WHERE thread_id = ? ORDER BY sequence',
      )
      .all(threadId)
      .map((row) => ({ ...row, payload: parseEventPayload(row).value })),
  )

  if (rows._tag === 'None') {
    throw new Error('Cannot decode the trial history.')
  }

  return rows.value.map(({ sequence, recordedAt, payload }) => ({
    ...payload,
    sequence,
    recordedAt,
  }))
}

const measureTrial = (events: ReadonlyArray<ThreadEvent>) => {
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
    ...eventMetrics(events.filter(({ sequence }) => sequence <= last.sequence)),
    elapsedMs: last.recordedAt - first.recordedAt,
    status: last._tag === 'RunCancelled' ? 'Cancelled' : (last.failure?.reason ?? 'Ended'),
  }
}

type Measurement = ReturnType<typeof measureTrial>

export const readTrial = (filename: string, threadId: ThreadId): Measurement => {
  using database = new Database(filename, { readonly: true })

  return measureTrial(readEvents(database, threadId))
}

const singleThread = Schema.decodeUnknownSync(
  Schema.Tuple([
    Schema.Struct({ id: ThreadId, coordinator: Schema.Null, ...ThreadSettings.fields }),
  ]),
  { onExcessProperty: 'error' },
)

const sameSettings = Schema.toEquivalence(ThreadSettings)

type Recording = {
  readonly id: ThreadId
  readonly status: Measurement['status']
  readonly metrics: Omit<Measurement, 'model' | 'status'>
}

type Rejection = 'InvalidRecording' | 'SettingsMismatch' | 'PromptMismatch' | 'AssistedOrResumed'

export const readIsolatedTrial = (
  filename: string,
  prompt: string,
  settings: ThreadSettings,
): Result.Result<Recording, Rejection> =>
  Result.gen(function* () {
    const { thread, events, measurement } = yield* Result.try({
      try: () => {
        using database = new Database(filename, { readonly: true })

        const [thread] = singleThread(
          database
            .query('SELECT id, coordinator, model, thinking, speed FROM threads LIMIT 2')
            .all(),
        )

        if (
          database.query('SELECT 1 FROM thread_events WHERE thread_id <> ? LIMIT 1').get(thread.id)
        ) {
          throw new Error('Expected only one trial thread.')
        }

        const events = readEvents(database, thread.id)

        return { thread, events, measurement: measureTrial(events) }
      },
      catch: () => 'InvalidRecording' as const,
    })

    const { model, status, ...metrics } = measurement

    if (!sameSettings(thread, settings) || model !== settings.model) {
      return yield* Result.fail('SettingsMismatch' as const)
    }

    if (!events.some((event) => event._tag === 'InputQueued' && event.text === prompt)) {
      return yield* Result.fail('PromptMismatch' as const)
    }

    if (
      events.some(
        (event) =>
          event._tag === 'RunPaused' ||
          event._tag === 'CellOutputLost' ||
          (event._tag === 'CellEnded' && event.status === 'InterruptedByRestart') ||
          (event._tag === 'ToolCallFinished' &&
            (event.outcome._tag === 'NotRunAfterRestart' ||
              event.outcome._tag === 'InterruptedByRestart')) ||
          event._tag === 'TaskDelegated' ||
          event._tag === 'WorkerMessaged',
      )
    ) {
      return yield* Result.fail('AssistedOrResumed' as const)
    }

    return { id: thread.id, status, metrics }
  })

if (import.meta.main) {
  const [filename, threadId] = Schema.decodeUnknownSync(
    Schema.Tuple([Schema.NonEmptyString, ThreadId]),
  )(Bun.argv.slice(2))

  console.log(JSON.stringify(readTrial(filename, threadId)))
}
