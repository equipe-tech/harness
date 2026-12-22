import type { ThreadId } from '@harness/contracts/ids'
import type { SummaryExcerpt, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Function } from 'effect'

import { memoryWords } from './context-memory.ts'
import { clipExcerpt } from './event-text.ts'
import { evidenceSignals, signalBits } from './evidence-signals.ts'
import { excerptLine } from './history-summary.ts'
import { recallSources } from './recall-records.ts'
import type { ThreadStore } from './thread-store.ts'
import { userRecord } from './user-input-recall.ts'

type Cut = Extract<ThreadEventData, { _tag: 'HistoryCompacted' }>

const lookBack =
  /\b(?:earlier|before|previous(?:ly)?|recall|remember|last time|what did|why did|we agreed|original(?:ly)?|decid(?:e|ed|imos)|correction|antes|anterior(?:mente)?|lembr[ae]|lembre|record[ae]|[uú]ltima vez|combinamos|corrigi|corre[cç][aã]o|escolhemos|por que)\b/iu

const general = memoryWords(
  'earlier before previous previously recall remember last time what when where which whom with about from have were they this that these those does agreed original originally decide decided correction please tell again could would should using into used more your decision antes anterior anteriormente lembra lembre recorda recorde última vez combinamos escolhemos correção decidimos sobre quando qual como onde porque nossa para pode ainda agora mesmo decisão projeto mensagem thread quero isso aquilo estamos',
)

const meaningful = Function.memoize((message: { readonly text: string }) => {
  const words = memoryWords(message.text.slice(0, 4096))

  return new Set(
    Array.from(words)
      .filter((word) => word.length >= 4 && !general.has(word))
      .slice(0, 24),
  )
})

const recentMatch = (items: ReadonlyArray<SummaryExcerpt>, message: { readonly text: string }) => {
  const words = meaningful(message)
  let best = 0
  let match = -1

  for (const [index, item] of items.entries()) {
    const score = meaningful(item).intersection(words).size

    if (score > 0 && score >= best) {
      match = index

      best = score
    }
  }

  return match
}

const requests = Function.memoize((cut: Cut) =>
  cut.excerpts.filter((item) => item.category === 'Request' && item.source < cut.firstKept),
)

export const priorRequests = (cut: Cut, message: { readonly text: string }) => {
  if (!lookBack.test(message.text.slice(0, 4096))) {
    return []
  }

  const items = requests(cut)
  const best = recentMatch(items, message)
  const found = items[best]

  if (!found) {
    return []
  }

  const topic = meaningful(found)

  const correction = items
    .slice(best + 1, best + 3)
    .findLast(
      (item) =>
        evidenceSignals(item.text) & signalBits.correction &&
        !meaningful(item).isDisjointFrom(topic),
    )

  const candidates = correction ? [found, correction] : [found]

  return candidates.filter(
    (item) => !cut.summary.includes(excerptLine(item)) || item.text.includes('[excerpt omitted]'),
  )
}

const originalRequest = (events: ReadonlyArray<ThreadEvent>, sequence: number, cut: Cut) => {
  if (
    events.some(
      (event) => 'runId' in event && (event.runId === cut.runId || event.sequence >= cut.firstKept),
    )
  ) {
    return undefined
  }

  const event = events.find((candidate) => candidate.sequence === sequence)

  if (!event) {
    return undefined
  }

  const record = userRecord(event, recallSources(events).accepted)

  if (!record) {
    return undefined
  }

  return event._tag === 'InputQueued' ? event.text : record.text
}

export const readPriorRequest = (
  store: ThreadStore['Service'],
  thread: ThreadId,
  source: number,
  cut: Cut,
) =>
  store.readLog(thread, { source: 'user', from: source, through: source }).pipe(
    Effect.map((events) => originalRequest(events, source, cut)),
    Effect.catch(() => Effect.succeed(undefined)),
  )

export const evidenceExcerpt = (
  original: string,
  message: { readonly text: string },
  limit: number,
) => {
  if (original.length <= limit) {
    return original
  }

  const words = meaningful(message)

  for (const match of original.matchAll(/[\p{L}\p{N}]+/gu)) {
    const [word] = memoryWords(match[0])

    if (word && words.has(word)) {
      const start = Math.max(
        0,
        Math.min(original.length - limit, match.index - Math.floor(limit / 3)),
      )

      return original.slice(start, start + limit).toWellFormed()
    }
  }

  return clipExcerpt(original, limit).toWellFormed()
}
