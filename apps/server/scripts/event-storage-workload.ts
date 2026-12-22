import { ThreadEventData } from '@harness/contracts/thread-event'
import { Schema } from 'effect'

import type { StorageBatch } from './event-storage.ts'
import { turnCommits } from './thread-history-workload.ts'

export const histories = ['history', 'repeat', 'distinct', 'small'] as const

type History = (typeof histories)[number]

const variedText = (seed: number) => {
  const bytes = Buffer.allocUnsafe(18 * 1024)
  let state = seed

  for (let index = 0; index < bytes.length; index++) {
    state = Math.imul(state, 1_664_525) + 1_013_904_223

    bytes[index] = state >>> 24
  }

  return bytes.toString('base64')
}

const shortEvent = (event: ThreadEventData): ThreadEventData => {
  if (event._tag === 'InputQueued') {
    return { ...event, text: 'Read the file' }
  }

  if (event._tag === 'ToolCallFinished') {
    return { ...event, outcome: { _tag: 'Completed', content: 'done' } }
  }

  if (event._tag === 'ItemCompleted' && event.item._tag !== 'ToolResult') {
    return event.item._tag === 'ToolCall'
      ? { ...event, item: { ...event.item, arguments: { code: 'read()' } } }
      : { ...event, item: { ...event.item, text: 'Read the file' } }
  }

  return event
}

const resultText = (history: History, event: ThreadEventData, turn: number) => {
  if (history === 'small') {
    return shortEvent(event)
  }

  if (
    history === 'history' ||
    event._tag !== 'ToolCallFinished' ||
    event.outcome._tag !== 'Completed'
  ) {
    return event
  }

  const id = event.nested ? 1 : 2
  const content = variedText((history === 'repeat' ? 0 : turn * 2) + id)

  return { ...event, outcome: { ...event.outcome, content } }
}

const positionBatches = (groups: ReadonlyArray<Pick<StorageBatch, 'turn' | 'events'>>) => {
  let first = 1

  return groups.map(({ turn, events }, index) => {
    const batch = {
      first,
      sequence: index + 1,
      recordedAt: 1_800_000_000_000 + index,
      turn,
      events,
    }

    first += events.length

    return batch
  })
}

const decodeFixture = Schema.decodeUnknownSync(
  Schema.NonEmptyArray(
    Schema.Struct({
      turn: Schema.Natural.check(Schema.isLessThanOrEqualTo(0xff_ff_ff_ff)),
      events: Schema.NonEmptyArray(ThreadEventData),
    }),
  ),
)

export const fixtureWorkload = (data: unknown) => positionBatches(decodeFixture(data))

export const storageWorkload = (history: History, turns: number) =>
  positionBatches(
    Array.from({ length: turns }, (_, index) => index + 1).flatMap((turn) =>
      turnCommits(turn).map((commit) => ({
        turn,
        events: commit.events.map((event) => resultText(history, event, turn)),
      })),
    ),
  )
