import type { ThreadEvent } from '@harness/contracts/thread-event'

import { isStoragePause } from './thread-projections.ts'

export const finalResponseOutcomes = ['Completed', 'StopSequence'] as const

export const responseBoundaries = [
  'InputAccepted',
  'QuestionAnswered',
  'ResponseStarted',
  'ResponseEnded',
  'ResponseFailed',
  'ResponseInterrupted',
  'ResponseRetryScheduled',
  'RunEnded',
  'RunCancelled',
  'RunPaused',
] as const

const boundaries = new Set<string>(responseBoundaries)
const responseEvents = new Set([...boundaries, 'ItemCompleted'])

type AnswerPart = { readonly sequence: number; readonly text: string }

const isTerminal = (response: Extract<ThreadEvent, { _tag: 'ResponseEnded' }>) =>
  (response.decision === undefined || response.decision === 'End') &&
  (response.outcome === undefined ||
    finalResponseOutcomes.some((tag) => response.outcome?._tag === tag))

const previousBoundary = (
  history: ReadonlyArray<ThreadEvent>,
  before: number,
  tags: ReadonlySet<string>,
) => {
  for (let index = before - 1; index >= 0; index--) {
    const event = history[index]

    if (event && tags.has(event._tag) && !isStoragePause(event)) {
      return index
    }
  }

  return -1
}

const terminalItems = (history: ReadonlyArray<ThreadEvent>, endIndex: number) => {
  const end = history[endIndex]

  if (end?._tag !== 'RunEnded' || end.failure !== undefined) {
    return []
  }

  const index = previousBoundary(history, endIndex, responseEvents)
  const response = history[index]

  if (response?._tag !== 'ResponseEnded' || response.runId !== end.runId || !isTerminal(response)) {
    return []
  }

  const start = previousBoundary(history, index, boundaries)

  return history
    .slice(start + 1, index)
    .filter(
      (event): event is Extract<ThreadEvent, { _tag: 'ItemCompleted' }> =>
        event._tag === 'ItemCompleted' &&
        event.runId === response.runId &&
        event.responseId === response.responseId,
    )
}

export const projectFinalAnswer = (
  history: ReadonlyArray<ThreadEvent>,
  endIndex: number,
): ReadonlyArray<AnswerPart> => {
  const explicit: Array<AnswerPart> = []
  const unphased: Array<AnswerPart> = []

  for (const { item, sequence } of terminalItems(history, endIndex)) {
    if (item._tag === 'ToolCall') {
      return []
    }

    if (item._tag === 'AssistantText') {
      if (item.phase === undefined) {
        unphased.push({ sequence, text: item.text })
      } else if (item.phase === 'FinalAnswer') {
        explicit.push({ sequence, text: item.text })
      }
    }
  }

  return explicit.length > 0 ? explicit : unphased
}
