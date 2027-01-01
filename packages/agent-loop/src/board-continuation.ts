import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import { boardStep, boardWakeReceipt, markedBoardCall } from './thread-coordination.ts'
import type { BoardWake } from './thread-coordination.ts'
import { pendingInput, submittedInput } from './thread-projections.ts'
import type { PendingInput } from './thread-projections.ts'
import { runLifecycleTags } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'

type Accepted = Extract<ThreadEvent, { _tag: 'InputAccepted' }>

const indirectPrefixes = ['room:', 'task:', 'message:']

export const indirectInput = (input: Pick<PendingInput, 'inputId'>) =>
  indirectPrefixes.some((prefix) => input.inputId.startsWith(prefix))

export const plainContinue = (input: ReturnType<typeof submittedInput>) =>
  input?._tag === 'InputQueued' && input.continuation === true && !input.background

const explicitContinuation = (input: PendingInput) =>
  plainContinue(input) &&
  !input.origin &&
  !input.account &&
  input.delivery === 'Interrupt' &&
  input.text === '' &&
  input.attachments.length === 0 &&
  input.mentions.length === 0 &&
  !indirectInput(input)

const progress = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  events.findLastIndex((event) => 'runId' in event && event.runId === runId && boardStep(event))

const soleNote = (events: ReadonlyArray<ThreadEvent>) => {
  const pending = pendingInput(events)
  const [input] = pending

  return input && pending.length === 1 && explicitContinuation(input) ? input : undefined
}

const noteFailures = new Set(['ThreadStoreFailed', 'InvalidRequest', 'ProviderUnavailable'])

const failedAttempt = (events: ReadonlyArray<ThreadEvent>, index: number) => {
  const pause = events[index]
  const withdrawn = events[index - 1]

  if (
    pause?._tag !== 'RunPaused' ||
    !noteFailures.has(pause.reason) ||
    withdrawn?._tag !== 'InputWithdrawn' ||
    pause.failedBoardNote !== withdrawn.inputId ||
    withdrawn.sequence + 1 !== pause.sequence
  ) {
    return
  }

  const before = events.slice(0, index - 1)
  const input = soleNote(before)

  if (input?.inputId === withdrawn.inputId) {
    return { before, input, paused: pause.sequence, runId: pause.runId }
  }
}

const failedAcceptance = (events: ReadonlyArray<ThreadEvent>, index: number) => {
  const failed = failedAttempt(events, index)

  if (!failed) {
    return
  }

  const { input, paused, runId } = failed
  let current = failed

  while (true) {
    const { before } = current
    const prior = failedAttempt(before, progress(before, runId))

    if (!prior) {
      const wake = boardWakeReceipt(before, runId)

      return wake && current.input.sequence > wake.receipt.sequence
        ? { input, paused, wake }
        : undefined
    }

    if (current.input.sequence <= prior.paused) {
      return
    }

    current = prior
  }
}

export const failedBoardNote = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) => {
  const withdrawn = events.findIndex(
    (event) => event._tag === 'InputWithdrawn' && event.inputId === inputId,
  )

  return withdrawn >= 0 && failedAcceptance(events, withdrawn + 1)?.input.inputId === inputId
}

const receiptBeforeNote = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const failed = failedAcceptance(events, progress(events, runId))

  const wake = failed?.wake ?? boardWakeReceipt(events, runId)

  return wake && { ...wake, ...(failed && { paused: failed.paused }) }
}

const followsReceipt = (events: ReadonlyArray<ThreadEvent>, runId: RunId, note?: PendingInput) => {
  const wake = note && receiptBeforeNote(events, runId)

  return note && wake && note.sequence > (wake.paused ?? wake.receipt.sequence) ? note : undefined
}

export const queuedBoardNote = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  followsReceipt(events, runId, pendingInput(events).find(explicitContinuation))

export const boardContinuation = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  followsReceipt(events, runId, soleNote(events))

export const pauseBoardWake = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  history: ReadonlyArray<ThreadEvent>,
  pause: Extract<ThreadEventData, { _tag: 'RunPaused' }>,
  expected?: InputId,
) => {
  const note = boardContinuation(history, pause.runId)

  if (expected !== undefined && note?.inputId !== expected) {
    return Effect.void
  }

  const events: ReadonlyArray<ThreadEventData> = note
    ? [
        { _tag: 'InputWithdrawn', inputId: note.inputId },
        { ...pause, failedBoardNote: note.inputId },
      ]
    : [pause]

  return store.appendBatch(threadId, events, undefined, {
    threadId,
    after: history.at(-1)?.sequence ?? 0,
    tags: [
      ...runLifecycleTags,
      'InputQueued',
      'InputWithdrawn',
      'ToolCallStarted',
      'ToolCallFinished',
      'ItemCompleted',
      'ResponseEnded',
      'ResponseRetryScheduled',
    ],
  })
}

export const acceptedBoardContinuation = (
  events: ReadonlyArray<ThreadEvent>,
  index: number,
  event: Accepted,
) => {
  const input = submittedInput(events, event.inputId)

  if (input?._tag === 'InputQueued' && input.continuation) {
    const note = boardContinuation(events.slice(0, index), event.runId)

    return note?.inputId === event.inputId ? note : undefined
  }
}

const responseBoundaries = new Set<ThreadEvent['_tag']>([
  'RunPaused',
  'RunCancelled',
  'RunEnded',
  'InputAccepted',
  'ResponseEnded',
  'QuestionAsked',
  'QuestionAnswered',
])

const isResponseBoundary = (event: ThreadEvent) =>
  responseBoundaries.has(event._tag) || markedBoardCall(event)

const incompleteResponse = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  let checkpoint: BoardWake['checkpoint']
  let start = events.length

  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]

    if (!event || !('runId' in event) || event.runId !== runId) {
      continue
    }

    if (isResponseBoundary(event)) {
      break
    }

    if (event._tag === 'ItemCompleted' || event._tag === 'ResponseRetryScheduled') {
      checkpoint ??= { _tag: event._tag, sequence: event.sequence }

      start = index
    }
  }

  return { checkpoint, history: checkpoint ? events.slice(0, start) : events }
}

export const boardDispatchReceipt = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const { history, checkpoint } = incompleteResponse(events, runId)
  const index = progress(history, runId)
  const event = history[index]

  const note =
    event?._tag === 'InputAccepted' ? acceptedBoardContinuation(history, index, event) : undefined

  const wake = receiptBeforeNote(note ? history.slice(0, index) : history, runId)

  return (
    wake && {
      ...wake,
      accepted: note?.inputId,
      checkpoint,
    }
  )
}

export const boardAuthorityHistory = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const omitted = new Set<number>()

  events.forEach((event, index) => {
    if (event._tag === 'RunPaused' && event.runId === runId) {
      const failed = failedAcceptance(events, index)

      if (failed) {
        omitted.add(failed.input.sequence)

        omitted.add(failed.paused)
      }
    }

    if (event._tag !== 'InputAccepted' || event.runId !== runId) {
      return
    }

    const note = acceptedBoardContinuation(events, index, event)

    if (note) {
      omitted.add(note.sequence)

      omitted.add(event.sequence)
    }
  })

  return omitted.size ? events.filter(({ sequence }) => !omitted.has(sequence)) : events
}
