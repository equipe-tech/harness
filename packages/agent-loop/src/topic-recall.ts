import type { ThreadEvent } from '@harness/contracts/thread-event'
import { RegExp as Pattern } from 'effect'

import { clipExcerpt } from './event-text.ts'
import { recallSources, withText } from './recall-records.ts'
import type { RecallableEvent } from './recall-records.ts'
import { matchingUserInputs } from './user-input-recall.ts'

type TopicRange = {
  readonly sequence: number
  readonly through: number
  readonly asOf: number
}

export const followingLimit = 160

export const topicPattern = (term: string) => {
  const text = term.trim()

  if (!/[\p{L}\p{N}]/u.test(text)) {
    return []
  }

  return [
    new RegExp(
      String.raw`(?<![\p{L}\p{M}\p{N}])${Pattern.escape(text)}(?![\p{L}\p{M}\p{N}])`,
      'iu',
    ),
  ]
}

export const topicInputs = (
  history: ReadonlyArray<ThreadEvent>,
  range: TopicRange,
  patterns: ReadonlyArray<RegExp>,
) => matchingUserInputs(history, { ...range, following: 2 }, patterns)

export function* topicEvents(
  history: ReadonlyArray<ThreadEvent>,
  range: TopicRange,
  patterns: ReadonlyArray<RegExp>,
) {
  const inputs = topicInputs(history, range, patterns)
  let input = inputs.next()
  const sources = recallSources(history)

  for (const event of history) {
    if (event.sequence < range.sequence || event.sequence > range.through) {
      continue
    }

    if (!input.done && input.value.sequence === event.sequence) {
      yield input.value

      input = inputs.next()
    } else if (event._tag === 'ToolCallFinished') {
      const result = withText(event, sources)

      if (result && patterns.some((pattern) => pattern.test(result.text))) {
        yield result
      }
    }
  }
}

const preview = (event: RecallableEvent, patterns: ReadonlyArray<RegExp>) => {
  const following = !patterns.some((pattern) => pattern.test(event.text))
  const limit = following ? followingLimit : 400
  const item = following ? { ...event, following: true } : event

  return event.text.length <= limit
    ? item
    : {
        ...item,
        text: clipExcerpt(event.text, limit).toWellFormed(),
        truncated: true,
        ...(!following && { fullText: `tools.recall({sequence:${event.sequence},limit:8000})` }),
      }
}

export const topicOverview = (
  matches: Iterable<RecallableEvent>,
  topic: string,
  asOf: number,
  patterns: ReadonlyArray<RegExp>,
) => {
  const first: Array<RecallableEvent> = []
  const latest: Array<RecallableEvent> = []
  let textSize = 0
  let omitted = 0
  let from = 0
  let through = 0

  for (const entry of matches) {
    const item = preview(entry, patterns)

    textSize += item.text.length

    if (first.length < 3) {
      first.push(item)

      continue
    }

    latest.push(item)

    while (latest.length > 45 || textSize > 4000) {
      const hidden = latest.shift()

      if (!hidden) {
        break
      }

      if (!omitted) {
        from = hidden.sequence
      }

      through = hidden.sequence

      omitted++

      textSize -= hidden.text.length
    }
  }

  const events = [...first, ...latest]

  return JSON.stringify(
    omitted === 0
      ? { events }
      : {
          omitted,
          gap: 'Pass the next object to tools.recall for the missing events between these excerpts.',
          next: { topic, sequence: from, through, asOf },
          events,
        },
  )
}
