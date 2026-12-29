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

export const makeCanResume = (
  database: string,
  held: (id: ThreadId) => Effect.Effect<boolean> = () => Effect.succeed(false),
) => {
  const { access } = makeCoordination(database)

  return Effect.fnUntraced(function* (id: ThreadId, { resumable, noticed }: ParkedResumption) {
    if (resumable) {
      return !(yield* held(id))
    }

    return noticed && (yield* Effect.isSuccess(access(id)))
  })
}
