import { InputId, ResponseId, RunId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ImportedEvent } from '@harness/thread-runtime/thread-imports'

import { messageLimit } from './agent-session-messages.ts'
import type { SessionMessage } from './agent-session-messages.ts'

const prefix = 'import:'

const newId = () => `${prefix}${crypto.randomUUID()}`

type Earlier = { readonly runId: RunId | undefined; readonly at: number }

type EventOptions = { readonly model: string; readonly now: number; readonly earlier?: Earlier }

const noUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

export const sessionEvents = (
  messages: ReadonlyArray<SessionMessage>,
  { model, now, earlier }: EventOptions,
): ReadonlyArray<ImportedEvent> => {
  const events: Array<ImportedEvent> = []
  let at = earlier?.at ?? 0
  let runId = earlier?.runId
  let responseId: ResponseId | undefined

  const push = (event: ThreadEventData) => events.push({ event, at })

  const endRun = () => {
    if (runId !== undefined && responseId !== undefined) {
      push({
        _tag: 'ResponseEnded',
        runId,
        responseId,
        decision: 'End',
        model,
        usage: noUsage,
        promptCharacters: 0,
      })
    }

    if (runId !== undefined && events.length > 0) {
      push({ _tag: 'RunEnded', runId })
    }

    responseId = undefined
  }

  const ask = (text: string) => {
    const inputId = InputId.make(newId())

    runId = RunId.make(newId())

    push({
      _tag: 'InputQueued',
      inputId,
      text,
      delivery: 'FollowUp',
      attachments: [],
      mentions: [],
    })

    push({ _tag: 'InputAccepted', inputId, runId })
  }

  for (const message of messages) {
    const sentAt = Math.max(at, Math.min(message.at, now))

    if (message.role === 'User') {
      endRun()

      at = sentAt

      ask(message.text)

      continue
    }

    at = sentAt

    runId ??= RunId.make(newId())

    responseId ??= ResponseId.make(newId())

    push({
      _tag: 'ItemCompleted',
      runId,
      responseId,
      item: { _tag: 'AssistantText', text: message.text },
    })
  }

  endRun()

  return events
}

type StoredMessage = Pick<SessionMessage, 'role' | 'text'>

const storedMessage = (event: ThreadEvent): ReadonlyArray<StoredMessage> => {
  if (event._tag === 'InputQueued') {
    return [{ role: 'User', text: event.text }]
  }

  return event._tag === 'ItemCompleted' && event.item._tag === 'AssistantText'
    ? [{ role: 'Assistant', text: event.item.text }]
    : []
}

const isImported = (event: ThreadEvent) => {
  const owner = 'runId' in event ? event.runId : 'inputId' in event ? event.inputId : ''

  return owner.startsWith(prefix)
}

const sameMessage = (left: StoredMessage | undefined, right: StoredMessage | undefined) =>
  left?.role === right?.role && left?.text === right?.text

const sameMessages = (left: ReadonlyArray<StoredMessage>, right: ReadonlyArray<StoredMessage>) =>
  left.length === right.length && left.every((message, index) => sameMessage(message, right[index]))

const addedAfter = (
  stored: ReadonlyArray<StoredMessage>,
  current: ReadonlyArray<SessionMessage>,
) => {
  if (sameMessages(stored, current.slice(0, stored.length))) {
    return current.slice(stored.length)
  }

  const longest = current.length === messageLimit ? Math.min(stored.length, current.length) : 0

  for (let end = longest; end > 1; end -= 1) {
    if (sameMessages(stored.slice(1 - end), current.slice(1, end))) {
      return current.slice(end)
    }
  }

  return []
}

export const continuedSessionEvents = (
  history: ReadonlyArray<ThreadEvent>,
  messages: ReadonlyArray<SessionMessage>,
  options: Omit<EventOptions, 'earlier'>,
): ReadonlyArray<ImportedEvent> => {
  if (!history.every(isImported)) {
    return []
  }

  const last = history.at(-1)
  const added = addedAfter(history.flatMap(storedMessage), messages)

  return added.length === 0
    ? []
    : sessionEvents(added, {
        ...options,
        earlier: {
          runId: last !== undefined && 'runId' in last ? last.runId : undefined,
          at: last?.recordedAt ?? 0,
        },
      })
}
