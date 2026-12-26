import type { SavedWait } from '@harness/agent-loop/background-waits'
import { followRequest, lostWait } from '@harness/agent-loop/thread-requests'
import type { HeldRequest, ThreadRequest } from '@harness/agent-loop/thread-requests'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Array as Arr, Effect } from 'effect'

type Progress = Extract<ThreadEventData, { _tag: 'ThreadRequestProgress' }>

export const heldWaits = ({ waits }: HeldRequest, saved: ReadonlyArray<SavedWait>) =>
  saved.filter(({ id }) => waits.includes(id))

export const waitNames = (waits: ReadonlyArray<SavedWait>): Progress['waitingFor'] => {
  const names = waits.map(({ name }) => name).toSorted()

  return Arr.isReadonlyArrayNonEmpty(names) ? names : undefined
}

const unchanged = (before: ReadonlyArray<ThreadEvent>, after: ReadonlyArray<ThreadEvent>) =>
  before.at(-1)?.sequence === after.at(-1)?.sequence

export const observeRequest = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  target: ThreadId,
  request: InputId,
) {
  let events = yield* store.read(target)

  while (true) {
    const state = followRequest(request, events)

    if (state._tag !== 'Held') {
      return { events, state }
    }

    const waitingFor = waitNames(heldWaits(state, yield* store.backgroundWaits(target)))

    if (waitingFor) {
      return { events, state, waitingFor }
    }

    const latest = yield* store.read(target)

    if (unchanged(events, latest)) {
      return { events, state: lostWait(request, state) }
    }

    events = latest
  }
})

export type ObservedRequest = Effect.Success<ReturnType<typeof observeRequest>>

const sameProgress = (prior: ThreadEvent | undefined, next: Progress) =>
  prior?._tag === 'ThreadRequestProgress' &&
  prior.status === next.status &&
  prior.targetRun === next.targetRun &&
  JSON.stringify(prior.waitingFor) === JSON.stringify(next.waitingFor)

export const nextProgress = (
  { request }: ThreadRequest,
  history: ReadonlyArray<ThreadEvent>,
  { state, waitingFor }: ObservedRequest,
): Progress | undefined => {
  if (state._tag !== 'Running' && state._tag !== 'Held') {
    return undefined
  }

  const next: Progress = {
    _tag: 'ThreadRequestProgress',
    request,
    status: state._tag === 'Running' && state.asking ? 'waiting' : 'running',
    targetRun: state.runId,
    ...(waitingFor && { waitingFor }),
  }

  const prior = history.findLast(
    (event) => event._tag === 'ThreadRequestProgress' && event.request === request,
  )

  return sameProgress(prior, next) ? undefined : next
}
