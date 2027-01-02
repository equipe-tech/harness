import { replacementStart } from '@harness/agent-loop/message-replacement'
import type { PausedRun } from '@harness/agent-loop/run-cancellation'
import {
  projectPendingQuestion,
  projectThreadRun,
  runIsObserved,
} from '@harness/agent-loop/thread-status'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { EditThreadInput, ReplacedInput } from '@harness/contracts/thread-edit'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'

import { clientInputRejection, savedEvents, savedReceipt } from './thread-attempt.ts'
import { invalidInput } from './thread-input-delivery.ts'
import type { ThreadLookup } from './thread-lookup.ts'
import { released } from './thread-stop.ts'
import { unavailable } from './workspace-unavailable.ts'

type Submitted = { readonly inputId: InputId; readonly started: boolean }

type EditServices = {
  readonly database: string
  readonly stored: ThreadLookup
  readonly isLive: ThreadAuthority['isLive']
  readonly cancel: (id: ThreadId, target: PausedRun) => Effect.Effect<unknown, WorkspaceError>
  readonly submit: (
    request: SubmitThreadInput,
    replaces: ReplacedInput,
    resume: Effect.Effect<void, WorkspaceError>,
  ) => Effect.Effect<Submitted, WorkspaceError>
}

const stoppedRun = (events: ReadonlyArray<ThreadEvent>, live: boolean | null) => {
  const { runId } = projectThreadRun(events)

  return live === false &&
    runId !== undefined &&
    projectPendingQuestion(events, runId) === undefined &&
    !runIsObserved(events, live)
    ? runId
    : undefined
}

export const makeThreadEdits = ({ database, stored, isLive, cancel, submit }: EditServices) => {
  const closePausedRun = Effect.fnUntraced(function* (id: ThreadId, replaces: ReplacedInput) {
    const rejected = clientInputRejection(yield* stored(id))

    if (rejected) {
      return yield* rejected
    }

    const events = yield* savedEvents(database, id).pipe(Effect.mapError(unavailable))

    yield* Effect.fromResult(replacementStart(events, replaces)).pipe(Effect.catch(invalidInput))

    if (projectThreadRun(events).runId === undefined) {
      return false
    }

    const runId = stoppedRun(events, yield* isLive(id))

    if (runId === undefined) {
      return yield* new WorkspaceError({ reason: 'Busy' })
    }

    yield* cancel(id, { runId, paused: (latest) => stoppedRun(latest, false) === runId })

    return true
  })

  return Effect.fnUntraced(function* (
    { replaces, ...request }: EditThreadInput,
    resume: Effect.Effect<void, WorkspaceError>,
  ) {
    const saved = yield* savedReceipt(database, request)
    const closed = Option.isNone(saved) && (yield* closePausedRun(request.id, replaces))

    return yield* submit(request, replaces, resume).pipe(
      Effect.retry({ ...released, while: ({ reason }) => closed && reason === 'Busy' }),
    )
  })
}
