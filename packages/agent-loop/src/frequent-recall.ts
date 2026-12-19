import type { RunId } from '@harness/contracts/ids'
import type { SummaryExcerpt, ThreadEvent } from '@harness/contracts/thread-event'
import { Option, Schema } from 'effect'

import { callKey } from './cell-collection.ts'
import { recallToolName } from './recall-records.ts'
import { topicPattern } from './topic-recall.ts'
import { matchingUserInputs } from './user-input-recall.ts'

type Call = { readonly name: string; readonly arguments: Schema.Json; readonly entry: number }

const topicArgument = Schema.decodeUnknownOption(Schema.Struct({ topic: Schema.String }))

const topicOf = (input: Schema.Json) => {
  const value =
    typeof input === 'string' ? input : Option.getOrUndefined(topicArgument(input))?.topic

  return value?.trim().toLowerCase()
}

const completedRecall = (
  event: Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>,
  calls: ReadonlyMap<string, Call>,
  from: number,
) => {
  const call = calls.get(callKey(event.runId, event.toolCallId, event.nested?.cellId))

  return call?.name === recallToolName && call.entry >= from ? call : undefined
}

const recentTopics = (
  events: ReadonlyArray<ThreadEvent>,
  calls: ReadonlyMap<string, Call>,
  from: number,
) => {
  const seen = new Map<string, Set<RunId>>()
  let remaining = 32

  for (let index = events.length - 1; index >= 0 && remaining > 0; index--) {
    const event = events[index]

    if (event?._tag !== 'ToolCallFinished' || event.outcome._tag !== 'Completed') {
      continue
    }

    const call = completedRecall(event, calls, from)

    if (!call) {
      continue
    }

    remaining--

    const topic = topicOf(call.arguments)

    if (topic && topic.length <= 500) {
      const runs = seen.get(topic) ?? new Set<RunId>()

      runs.add(event.runId)

      seen.set(topic, runs)
    }
  }

  return [...seen]
    .filter(([, runs]) => runs.size > 1)
    .sort(([, left], [, right]) => right.size - left.size)
    .slice(0, 3)
}

const latestPair = (
  events: ReadonlyArray<ThreadEvent>,
  from: number,
  until: number,
  topic: string,
) => {
  const patterns = topicPattern(topic)
  const asOf = until - 1
  const range = { sequence: from, through: asOf, asOf, following: 1 }
  const pair: Array<number> = []

  for (const record of matchingUserInputs(events, range, patterns)) {
    if (patterns.some((pattern) => pattern.test(record.text))) {
      pair.splice(0, pair.length, record.sequence)
    } else if (pair.length) {
      pair.push(record.sequence)
    }
  }

  return pair
}

export const frequentRequests = (
  events: ReadonlyArray<ThreadEvent>,
  calls: ReadonlyMap<string, Call>,
  from: number,
  until: number,
  added: ReadonlyArray<SummaryExcerpt>,
) => {
  const preferred: Array<ReadonlyArray<SummaryExcerpt>> = []

  for (const [topic] of recentTopics(events, calls, from)) {
    const pair = latestPair(events, from, until, topic)

    const requests = added.filter(
      (excerpt) => excerpt.category === 'Request' && pair.includes(excerpt.source),
    )

    if (requests.length > 0 && requests.length === pair.length) {
      preferred.push(requests)
    }
  }

  return preferred
}
