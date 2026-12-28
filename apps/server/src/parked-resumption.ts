import { canReadParkedNotices, taskContinuation } from '@harness/agent-loop/task-delegation'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { Effect } from 'effect'

export type ParkedResumption = {
  readonly resumable: boolean
  readonly noticed: boolean
}

export const parkedResumption = (
  events: ReadonlyArray<ThreadEvent>,
  replied: boolean,
): ParkedResumption => ({
  resumable: replied || taskContinuation(events) === 'Ready',
  noticed: canReadParkedNotices(events),
})

export const makeCanResume = (database: string) => {
  const { access } = makeCoordination(database)

  return (id: ThreadId, { resumable, noticed }: ParkedResumption) =>
    noticed && !resumable ? Effect.isSuccess(access(id)) : Effect.succeed(resumable)
}
