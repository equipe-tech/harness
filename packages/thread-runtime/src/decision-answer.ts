import { eventWriter } from '@harness/agent-loop/event-writer'
import { serverDatabase, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { AnswerRejected } from '@harness/agent-loop/thread-input'
import type { DecisionAnswer } from '@harness/agent-loop/thread-input'
import { lifecycleEvent, receiptEvent, ThreadStoreError } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import { Questions } from '@harness/contracts/question'
import { ThreadEventData } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { recordAnswerDecisions } from './project-decisions.ts'
import { onDemand } from './run-storage.ts'

const decodeQuestion = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ThreadEventData.cases.QuestionAsked),
)

const sameQuestions = Schema.toEquivalence(Questions)

const append = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  { question, events: [answer, result], decisions }: DecisionAnswer,
) {
  const [pending] = yield* sql<{ payload: string; revision: number }>`
    SELECT payload, COALESCE((SELECT revision FROM thread_history_revisions WHERE thread_id=${thread}),0) AS revision
    FROM thread_events WHERE thread_id=${thread} AND sequence=${question.sequence}
      AND NOT EXISTS (
        SELECT 1 FROM thread_events WHERE thread_id=${thread} AND sequence>${question.sequence}
          AND ${lifecycleEvent(sql)}
          AND json_extract(payload,'$._tag') IN ('QuestionAsked','QuestionAnswered','RunEnded','RunCancelled')
      )
      AND NOT EXISTS (
        SELECT 1 FROM thread_events WHERE thread_id=${thread} AND ${receiptEvent(sql)}
          AND json_extract(payload,'$.inputId')=${answer.inputId}
      )`

  if (!pending) {
    return yield* new AnswerRejected({ reason: 'QuestionClosed' })
  }

  const prompt = yield* decodeQuestion(pending.payload)

  if (
    prompt.runId !== answer.runId ||
    prompt.toolCallId !== answer.toolCallId ||
    !sameQuestions(prompt.questions, question.questions)
  ) {
    return yield* new AnswerRejected({ reason: 'QuestionClosed' })
  }

  const write = eventWriter(sql)
  const saved = yield* write(thread, answer)
  const source = { thread, sequence: saved.sequence, revision: pending.revision }

  yield* recordAnswerDecisions(sql, source, decisions)

  return [saved, yield* write(thread, result)]
})

const isAnswerRejection = Schema.is(Schema.instanceOf(AnswerRejected))

const rejected = (cause: unknown) => {
  if (isAnswerRejection(cause)) {
    return cause
  }

  if (cause instanceof WorkspaceError) {
    return new AnswerRejected({
      reason: cause.reason === 'Busy' ? 'DecisionConflict' : 'InvalidAnswer',
    })
  }

  return new ThreadStoreError({ operation: 'append', cause })
}

export const makeDecisionAnswerWriter = Effect.fnUntraced(function* (filename: string) {
  const writer = yield* onDemand(SqlClient.SqlClient, threadDatabaseWriter(filename))
  const database = yield* serverDatabase(filename)

  return (id: ThreadId, answer: DecisionAnswer) =>
    Effect.flatMap(writer, (sql) =>
      sql
        .withTransaction(append(sql, id, answer))
        .pipe(Effect.tap(() => sql.afterCommit(Effect.sync(() => database?.notifyHistory(id))))),
    ).pipe(Effect.mapError(rejected))
})
