import { serverDatabase, withoutTail } from '@harness/agent-loop/thread-database'
import type { AdmissionQuestions } from '@harness/agent-loop/thread-database'
import { readInputReceiptEvents } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { savedThreadFrom } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'

import { storedThread, threadOf } from './thread-attempt.ts'
import type { Attempt } from './thread-attempt.ts'
import { unavailable } from './workspace-unavailable.ts'

const admit = Effect.fnUntraced(function* (
  database: string,
  id: ThreadId,
  questions: AdmissionQuestions,
) {
  const active = yield* serverDatabase(database)
  const admitted = active && (yield* active.admitThread(id, questions))

  return admitted && { ...admitted, thread: yield* savedThreadFrom(admitted.thread) }
}, Effect.mapError(unavailable))

export const admitSubmission = Effect.fnUntraced(function* (
  database: string,
  { id, inputId }: SubmitThreadInput,
) {
  const admitted = yield* admit(database, id, { inputId })

  return {
    thread: admitted ? admitted.thread : yield* storedThread(database, id),
    receipt: admitted
      ? Effect.mapError(admitted.receipt, unavailable)
      : Effect.mapError(readInputReceiptEvents(database, id, inputId), unavailable),
  }
})

export const admitReply = Effect.fnUntraced(function* (
  database: string,
  { id, inputId }: SubmitThreadInput,
  questions: Pick<AdmissionQuestions, 'titles' | 'quota'>,
) {
  const active = yield* serverDatabase(database)
  const after = active?.history.runCursor(id, inputId)
  const admitted = yield* admit(database, id, { ...questions, inputId, after })

  return (
    admitted && {
      ...admitted,
      receipt: Effect.mapError(admitted.receipt, unavailable),
      scheduled: questions.quota === true ? admitted.scheduled : undefined,
    }
  )
})

export type SubmissionAdmission = Effect.Success<ReturnType<typeof admitSubmission>>

const attemptQuestions = Effect.fnUntraced(function* (
  database: string,
  attempt: Attempt,
  titles: boolean,
) {
  if (attempt._tag === 'Continuation') {
    return { titles }
  }

  const { request, hold } = attempt
  const active = yield* serverDatabase(database)

  return {
    titles,
    quota: hold !== undefined,
    after: active?.history.runCursor(request.id, request.inputId),
  }
})

export const admitAttempt = Effect.fnUntraced(function* (
  database: string,
  attempt: Attempt,
  titles: boolean,
) {
  const id = threadOf(attempt)

  const admitted = yield* admit(database, id, yield* attemptQuestions(database, attempt, titles))

  return (
    admitted ?? {
      thread: yield* storedThread(database, id),
      tail: withoutTail,
      coverage: undefined,
      untitledFrom: undefined,
      scheduled: undefined,
    }
  )
})

type Admitted = NonNullable<Effect.Success<ReturnType<typeof admit>>>

export type AttemptAdmission = Pick<Admitted, 'thread' | 'tail' | 'untitledFrom'> & {
  readonly coverage: Admitted['coverage'] | undefined
  readonly scheduled: boolean | undefined
}
