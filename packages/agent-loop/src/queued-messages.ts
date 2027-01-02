import type { InputId } from '@harness/contracts/ids'
import type { QueuePlace } from '@harness/contracts/queue-place'
import type { ThreadEvent } from '@harness/contracts/thread-event'

type QueuedInput = Extract<ThreadEvent, { _tag: 'InputQueued' }>

export type QueuedMessage = QueuedInput & { readonly queue: QueuePlace }

export const isQueuedMessage = (event: ThreadEvent): event is QueuedMessage =>
  event._tag === 'InputQueued' && event.delivery === 'FollowUp' && event.queue !== undefined

const queueGap = 2_000_000

const byPosition = (left: QueuedMessage, right: QueuedMessage) =>
  left.queue.position - right.queue.position || left.sequence - right.sequence

export const inQueueOrder = (inputs: Iterable<QueuedInput>): ReadonlyArray<QueuedMessage> =>
  Array.from(inputs).filter(isQueuedMessage).toSorted(byPosition)

export const lastQueuePosition = (queue: ReadonlyArray<QueuedMessage>) =>
  (queue.at(-1)?.queue.position ?? 0) + queueGap

export const movedQueue = (
  queue: ReadonlyArray<QueuedMessage>,
  moving: QueuedMessage,
  next: QueuedMessage | undefined,
) => {
  const others = queue.filter((message) => message !== moving)
  const index = next === undefined ? others.length : others.indexOf(next)

  if (queue.indexOf(moving) === index) {
    return []
  }

  const target =
    next === undefined ? lastQueuePosition(others) : Math.max(0, next.queue.position - 1)

  let previous = 0

  return others.toSpliced(index, 0, moving).flatMap((message) => {
    const wanted = message === moving ? target : message.queue.position

    previous = Math.max(wanted, previous + 1)

    return message.queue.position === previous ? [] : [{ message, position: previous }]
  })
}

const startsUserTurn = (event: QueuedInput, runOpen: boolean) =>
  !isQueuedMessage(event) &&
  event.origin === undefined &&
  event.background === undefined &&
  !(event.queue !== undefined && runOpen)

export const stopsQueue = (event: ThreadEvent) =>
  event._tag === 'RunCancelled' ||
  (event._tag === 'RunEnded' &&
    event.failure !== undefined &&
    event.failure.reason !== 'OutputLimitReached')

export const nextQueueHold = (
  held: boolean,
  event: ThreadEvent,
  queued: ReadonlyMap<InputId, QueuedInput>,
  runOpen: boolean,
) => {
  if (event._tag === 'InputQueued') {
    return held && !startsUserTurn(event, runOpen)
  }

  const waiting = () => queued.values().some(isQueuedMessage)

  if (stopsQueue(event)) {
    return held || waiting()
  }

  return held && (event._tag === 'InputAccepted' || event._tag === 'InputWithdrawn')
    ? waiting()
    : held
}
