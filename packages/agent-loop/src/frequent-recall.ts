import type { RunId } from '@harness/contracts/ids'
import type { SummaryExcerpt, ThreadEvent } from '@harness/contracts/thread-event'
import { Option, RegExp as Pattern, Schema } from 'effect'

import { callKey } from './cell-collection.ts'
import { recallToolName } from './recall-records.ts'
import { topicInputs, topicPattern } from './topic-recall.ts'

type Call = { readonly name: string; readonly arguments: Schema.Json; readonly entry: number }

const topicArgument = Schema.decodeUnknownOption(Schema.Struct({ topic: Schema.String }))

const topicOf = (input: Schema.Json) => {
  const value =
    typeof input === 'string' ? input : Option.getOrUndefined(topicArgument(input))?.topic

  return value?.trim()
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
  const seen: Array<{ topic: string; literal: RegExp; runs: Set<RunId> }> = []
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
      const match = seen.find(({ literal }) => literal.test(topic))

      if (match) {
        match.runs.add(event.runId)
      } else {
        const literal = new RegExp(`^${Pattern.escape(topic)}$`, 'iu')

        seen.push({ topic, literal, runs: new Set([event.runId]) })
      }
    }
  }

  return seen
    .filter(({ runs }) => runs.size > 1)
    .sort((left, right) => right.runs.size - left.runs.size)
    .slice(0, 3)
}

const latestGroup = (
  events: ReadonlyArray<ThreadEvent>,
  from: number,
  until: number,
  topic: string,
) => {
  const patterns = topicPattern(topic)
  const asOf = until - 1
  const range = { sequence: from, through: asOf, asOf }
  const group: Array<number> = []

  for (const record of topicInputs(events, range, patterns)) {
    if (patterns.some((pattern) => pattern.test(record.text))) {
      group.splice(0, group.length, record.sequence)
    } else if (group.length) {
      group.push(record.sequence)
    }
  }

  return group
}

export const frequentRequests = (
  events: ReadonlyArray<ThreadEvent>,
  calls: ReadonlyMap<string, Call>,
  from: number,
  until: number,
  added: ReadonlyArray<SummaryExcerpt>,
) => {
  const preferred: Array<ReadonlyArray<SummaryExcerpt>> = []

  for (const { topic } of recentTopics(events, calls, from)) {
    const group = latestGroup(events, from, until, topic)

    const requests = added
      .filter((excerpt) => excerpt.category === 'Request' && group.includes(excerpt.source))
      .sort((left, right) => left.source - right.source)

    if (requests.length > 0 && requests.length === group.length) {
      preferred.push(requests)
    }
  }

  return preferred
}
