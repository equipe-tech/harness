import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { threadReference } from '@harness/contracts/mention'
import { answerLine } from '@harness/contracts/question'
import type { ThreadEvent } from '@harness/contracts/thread-event'

import { inputText } from './event-text.ts'
import { isWorkerInputId } from './worker-input-id.ts'

type UserEvent = Extract<ThreadEvent, { _tag: 'InputQueued' | 'QuestionAnswered' }>

const isUserSource = (event: ThreadEvent, through = Number.MAX_SAFE_INTEGER): event is UserEvent =>
  event.sequence <= through &&
  (event._tag === 'InputQueued' || event._tag === 'QuestionAnswered') &&
  !isWorkerInputId(event.inputId)

const userText = (event: UserEvent, accepted: ReadonlySet<string>) => {
  if (event._tag === 'InputQueued') {
    return !event.continuation && accepted.has(event.inputId) ? inputText(event) : undefined
  }

  const { reply } = event

  if (reply?._tag === 'Dismissed') {
    return undefined
  }

  return reply?._tag === 'Answered'
    ? reply.answers.map(answerLine).filter(Boolean).join('\n')
    : event.text
}

export const userRecord = (event: ThreadEvent, accepted: ReadonlySet<string>) => {
  if (!isUserSource(event)) {
    return undefined
  }

  const text = userText(event, accepted)
  const label = event._tag === 'InputQueued' ? 'user input' : 'user answer'

  return text?.trim() ? { sequence: event.sequence, label, text } : undefined
}

type UserRange = {
  readonly sequence: number
  readonly through: number
  readonly following: number
  readonly asOf: number
}

const userSources = (events: ReadonlyArray<ThreadEvent>, range: UserRange) => {
  const accepted = new Set<InputId>()
  const inputs: Array<UserEvent> = []
  let preceding = range.following

  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]

    if (!event || event.sequence > range.asOf) {
      continue
    }

    if (event._tag === 'InputAccepted') {
      accepted.add(event.inputId)
    } else if (isUserSource(event, range.through)) {
      if (event.sequence >= range.sequence) {
        inputs.push(event)

        continue
      }

      if (!preceding) {
        break
      }

      const previous = userText(event, accepted)

      if (previous?.trim()) {
        inputs.push(event)

        preceding--
      }
    }
  }

  return { accepted, inputs }
}

export function* matchingUserInputs(
  events: ReadonlyArray<ThreadEvent>,
  range: UserRange,
  patterns: ReadonlyArray<RegExp>,
) {
  const { accepted, inputs } = userSources(events, range)
  const matches = (text: string) => patterns.some((pattern) => pattern.test(text))
  let remaining = 0

  for (const event of inputs.reverse()) {
    const record = userRecord(event, accepted)

    if (!record) {
      continue
    }

    const match = matches(record.text)

    if (record.sequence >= range.sequence && (match || remaining > 0)) {
      yield record
    }

    remaining = match ? range.following : Math.max(0, remaining - 1)
  }
}

export const referencesInRun = (
  events: ReadonlyArray<ThreadEvent>,
  run: RunId,
  source: ThreadId,
) => {
  const references = new Set<InputId>()
  const marker = threadReference(source)

  for (const event of events) {
    if (
      event._tag === 'InputQueued' &&
      !event.continuation &&
      isUserSource(event) &&
      event.text.includes(marker)
    ) {
      references.add(event.inputId)
    }

    if (event._tag === 'InputAccepted' && event.runId === run && references.has(event.inputId)) {
      return true
    }
  }

  return false
}
