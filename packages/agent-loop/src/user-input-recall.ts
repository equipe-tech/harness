import type { InputId } from '@harness/contracts/ids'
import { answerLine } from '@harness/contracts/question'
import type { ThreadEvent } from '@harness/contracts/thread-event'

import { inputText } from './event-text.ts'
import { isWorkerInputId } from './worker-input-id.ts'

type UserEvent = Extract<ThreadEvent, { _tag: 'InputQueued' | 'QuestionAnswered' }>

const isUserSource = (event: ThreadEvent, through: number): event is UserEvent =>
  (event._tag === 'InputQueued' || event._tag === 'QuestionAnswered') &&
  event.sequence <= through &&
  !isWorkerInputId(event.inputId)

const userText = (event: UserEvent, accepted: ReadonlySet<InputId>) => {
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

type UserRange = {
  readonly sequence: number
  readonly through: number
  readonly includeFollowing: boolean | undefined
  readonly asOf: number
}

const userSources = (events: ReadonlyArray<ThreadEvent>, range: UserRange) => {
  const accepted = new Set<InputId>()
  const inputs: Array<UserEvent> = []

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

      if (!range.includeFollowing) {
        break
      }

      const previous = userText(event, accepted)

      if (previous?.trim()) {
        return { accepted, inputs, previous }
      }
    }
  }

  return { accepted, inputs, previous: undefined }
}

export function* matchingUserInputs(
  events: ReadonlyArray<ThreadEvent>,
  range: UserRange,
  patterns: ReadonlyArray<RegExp>,
) {
  const { accepted, inputs, previous } = userSources(events, range)
  const matches = (text: string) => patterns.some((pattern) => pattern.test(text))
  let following = previous !== undefined && matches(previous)

  for (const event of inputs.reverse()) {
    const text = userText(event, accepted)

    if (!text?.trim()) {
      continue
    }

    const match = matches(text)

    if (match || following) {
      const label = event._tag === 'InputQueued' ? 'user input' : 'user answer'

      yield { sequence: event.sequence, label, text }
    }

    following = range.includeFollowing === true && match
  }
}
