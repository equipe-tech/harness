import { ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { makeThreadAuthority, readStoredThread } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'

import { makeThreadCancellation } from './thread-cancellation.ts'
import type { RunOwner } from './thread-cancellation.ts'

export const workerRun = RunId.make('worker-run')
const workerResponse = ResponseId.make('worker-response')
export const question = ToolCallId.make('question')

export const questionAsked: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'ItemCompleted',
    runId: workerRun,
    responseId: workerResponse,
    item: {
      _tag: 'ToolCall',
      name: 'ask',
      toolCallId: question,
      arguments: { questions: [{ question: 'Which file?' }] },
    },
  },
  {
    _tag: 'ResponseEnded',
    runId: workerRun,
    responseId: workerResponse,
    model: 'stub',
    usage: { input: 30, output: 18, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 411,
  },
  {
    _tag: 'QuestionAsked',
    runId: workerRun,
    toolCallId: question,
    questions: [{ question: 'Which file?', field: 'ShortText', options: [] }],
  },
]

export const noCheckouts = {
  place: () => Effect.die('unexpected isolated worker'),
  begin: () => Effect.die('unexpected isolated worker'),
  settle: () => Effect.void,
  recover: Effect.void,
}

export const noCancellation = {
  attemptOf: () => undefined,
  checkouts: noCheckouts,
  cancel: () => Effect.succeedNone,
  cancelInput: () => Effect.succeedNone,
  withdrawInput: () => Effect.void,
}

export const cancellationFor = (database: string, owner: (id: ThreadId) => RunOwner | undefined) =>
  Effect.map(makeThreadAuthority, (authority) =>
    makeThreadCancellation({
      database,
      read: (id) => readStoredThread(database, id),
      authority,
      owner,
      pausedInbox: () => undefined,
      isRunning: () => false,
      ownershipChanged: () => undefined,
    }),
  )
