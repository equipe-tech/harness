import { threadDatabaseReader, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { RunId } from '@harness/contracts/ids'
import { InputId, ResponseId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Context, Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import {
  accepted,
  ended,
  fixture,
  inputId,
  queued,
  runId,
} from '../../../packages/thread-runtime/src/thread-lifecycle.fixture.ts'
import { participantAnswer, participantView } from './participant-view.ts'
import { startedTests } from './thread-requests.events.fixture.ts'

const key = ThreadId.make('0282768a-00d7-4394-a2b1-e946ab29dcaa')
export const secret = 'PRIVATE_SENTINEL'

export const answer = (run: RunId, text: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId: run,
  responseId: ResponseId.make('final'),
  item: { _tag: 'AssistantText', text },
})

export const exchange = Effect.gen(function* () {
  const { catalog, id: conversation, filename, store } = yield* fixture

  const { id: participant } = yield* catalog.participants.place(
    {
      conversation,
      id: key,
      title: 'Review',
      model: 'fixture',
      thinking: 'low',
      speed: 'standard',
    },
    { cwd: '/project', project: '/project', systemPrompt: '' },
  )

  const sql = Context.get(yield* Layer.build(threadDatabaseReader(filename)), SqlClient.SqlClient)

  const writer = Context.get(
    yield* Layer.build(threadDatabaseWriter(filename)),
    SqlClient.SqlClient,
  )

  const append = (...events: ReadonlyArray<ThreadEventData>) =>
    store.appendBatch(participant, events)

  yield* append({ ...queued, text: 'Check', conversation }, accepted)

  const hold = append(answer(runId, secret), { ...ended, waits: [{ id: 1, runId }] })

  const message = { participant, inputId, text: 'Check', at: 0 }

  return {
    conversation,
    participant,
    message,
    cancelled: [{ ...message, state: 'Cancelled' }] as const,
    takenOver: [{ ...message, state: 'TakenOver' }] as const,
    sql,
    writer,
    filename,
    hold,
    read: participantView(sql, conversation),
    share: participantAnswer(sql, { conversation, participant, inputId }),
    rebuild: Effect.gen(function* () {
      yield* writer`DROP TABLE background_wait_continuations`

      return Context.get(yield* Layer.build(ThreadStore.sqlite(filename)), ThreadStore)
    }),
    append,
    acknowledge: store.acknowledgeWait(participant, 1),
  }
})

export const waiting = Effect.gen(function* () {
  const current = yield* exchange

  yield* current.append(startedTests(runId, 1))

  yield* current.hold

  return current
})

export const resume = (runId: RunId, text = 'Finished', id = 1): ReadonlyArray<ThreadEventData> => {
  const inputId = InputId.make('continuation-' + id)

  return [
    { ...queued, inputId, background: [{ id, status: 'completed' }] },
    { ...accepted, inputId, runId },
    answer(runId, text),
    { ...ended, runId },
  ]
}
