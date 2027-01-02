import type { InputId, NoticeId } from '@harness/contracts/ids'
import type { ReplacedInput } from '@harness/contracts/thread-edit'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Data, Effect, Match, Result } from 'effect'

import { projectThreadRun } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'

type Events = ReadonlyArray<ThreadEvent>

type Tagged<Tag extends ThreadEvent['_tag']> = Extract<ThreadEvent, { _tag: Tag }>

type NewInput = Extract<ThreadEventData, { _tag: 'InputQueued' }>

export class ReplacementRefused extends Data.TaggedError('ReplacementRefused')<{
  readonly reason: 'Missing' | 'RunOpen' | 'NewerMessage'
}> {}

const refused = (reason: ReplacementRefused['reason']) =>
  Result.fail(new ReplacementRefused({ reason }))

const queuedById = (events: Events) => {
  const inputs = new Map<InputId, Tagged<'InputQueued'>>()

  for (const event of events) {
    if (event._tag === 'InputQueued') {
      inputs.set(event.inputId, event)
    }
  }

  return inputs
}

const startsRun = (events: Events, index: number, { runId }: Tagged<'InputAccepted'>) =>
  events.findIndex((event) => event._tag === 'InputAccepted' && event.runId === runId) === index

export const replacementStart = (events: Events, { inputId, latest }: ReplacedInput) => {
  const inputs = queuedById(events)

  const fromUser = (event: ThreadEvent): event is Tagged<'InputAccepted'> => {
    const input = event._tag === 'InputAccepted' ? inputs.get(event.inputId) : undefined

    return input !== undefined && !input.origin && !input.continuation
  }

  const index = events.findIndex((event) => fromUser(event) && event.inputId === inputId)
  const target = events[index]

  if (target?._tag !== 'InputAccepted' || !startsRun(events, index, target)) {
    return refused('Missing')
  }

  return events.findLast(fromUser)?.inputId === latest
    ? Result.succeed(index)
    : refused('NewerMessage')
}

export const historyBefore = (events: Events, replaced: ReplacedInput) =>
  Result.flatMap(replacementStart(events, replaced), (index) =>
    projectThreadRun(events).runId === undefined
      ? Result.succeed(events.slice(0, index))
      : refused('RunOpen'),
  )

const keptSources = (kept: Events) => {
  const sessions = new Set<number>()
  const requests = new Set<InputId>()

  for (const event of kept) {
    if (event._tag === 'CommandSessionOpened') {
      sessions.add(event.sessionId)
    } else if (event._tag === 'ThreadRequested') {
      requests.add(event.request)
    }
  }

  return { sessions, requests }
}

const dataOf = ({
  sequence: _sequence,
  recordedAt: _recordedAt,
  ...data
}: ThreadEvent): ThreadEventData => data

type Kept = ReturnType<typeof keptSources>

const keptInput = (
  input: Tagged<'InputQueued'>,
  { sessions, requests }: Kept,
): ReadonlyArray<ThreadEventData> => {
  const { origin, background } = input

  if (origin?.kind === 'Outcome' && !requests.has(origin.request)) {
    return []
  }

  if (background === undefined) {
    return [dataOf(input)]
  }

  const reports = background.filter(({ id }) => sessions.has(id))

  return reports.length === 0 ? [] : [dataOf({ ...input, background: reports })]
}

const requeued = (input: Tagged<'InputQueued'>, sources: Kept): ReadonlyArray<ThreadEventData> => {
  const kept = keptInput(input, sources)

  return kept.length === 0 ? [{ _tag: 'InputWithdrawn', inputId: input.inputId }] : kept
}

const settledInput = (
  { inputId }: Tagged<'InputAccepted' | 'InputWithdrawn'>,
  input: Tagged<'InputQueued'> | undefined,
  { requests }: Kept,
): ReadonlyArray<ThreadEventData> => {
  const withdrawn = { _tag: 'InputWithdrawn', inputId } as const
  const origin = input?.origin

  return origin?.kind === 'Outcome' && requests.has(origin.request)
    ? [withdrawn, { _tag: 'ThreadNotificationSkipped', request: origin.request }]
    : [withdrawn]
}

const carriedEvents = (events: Events, start: number) => {
  const sources = keptSources(events.slice(0, start))
  const inputs = queuedById(events)
  const settled: Array<ThreadEventData> = []
  const waiting = new Map<InputId, Tagged<'InputQueued'>>()
  const notices = new Map<NoticeId, Tagged<'ThreadNoticeQueued'>>()

  const settle = (event: Tagged<'InputAccepted' | 'InputWithdrawn'>) => {
    waiting.delete(event.inputId)

    settled.push(...settledInput(event, inputs.get(event.inputId), sources))
  }

  const keepRequest = (
    event: Tagged<'ThreadRequestProgress' | 'ThreadRequestClosed' | 'ThreadNotificationSkipped'>,
  ) => {
    settled.push(...(sources.requests.has(event.request) ? [dataOf(event)] : []))
  }

  const carry = Match.type<ThreadEvent>().pipe(
    Match.tags({
      InputQueued: (event) => {
        waiting.set(event.inputId, event)
      },
      InputAccepted: settle,
      InputWithdrawn: settle,
      ThreadNoticeQueued: (event) => {
        notices.set(event.notice, event)
      },
      ThreadNoticeRead: (event) => {
        notices.delete(event.notice)
      },
      CommandSessionClosed: (event) => {
        settled.push(...(sources.sessions.has(event.sessionId) ? [dataOf(event)] : []))
      },
      ThreadRequestProgress: keepRequest,
      ThreadRequestClosed: keepRequest,
      ThreadNotificationSkipped: keepRequest,
    }),
    Match.orElse(() => {}),
  )

  events.slice(start).forEach(carry)

  return {
    settled: [...settled, ...Array.from(notices.values(), dataOf)],
    waiting: Array.from(waiting.values()).flatMap((input) => requeued(input, sources)),
  }
}

const replacementBatch = (
  events: Events,
  start: number,
  inputId: InputId,
  input: NewInput,
): ReadonlyArray<ThreadEventData> => {
  const { settled, waiting } = carriedEvents(events, start)
  const first = events[start]?.sequence ?? 1

  return [{ _tag: 'HistoryRewound', first, inputId }, ...settled, input, ...waiting]
}

const racing: ReadonlyArray<ThreadEventData['_tag']> = [
  'InputQueued',
  'InputAccepted',
  'InputWithdrawn',
  'ThreadNoticeQueued',
  'CommandSessionClosed',
  'ThreadRequestProgress',
  'ThreadRequestClosed',
  'ThreadNotificationSkipped',
]

export const appendReplacement = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: Parameters<ThreadStore['Service']['append']>[0],
  replaced: ReplacedInput,
  input: NewInput,
) {
  while (true) {
    const events = yield* store.read(threadId)
    const before = yield* Effect.fromResult(historyBefore(events, replaced))
    const batch = replacementBatch(events, before.length, replaced.inputId, input)

    const saved = yield* store.appendBatch(threadId, batch, undefined, {
      threadId,
      after: events.at(-1)?.sequence ?? 0,
      tags: racing,
    })

    if (saved.length > 0) {
      return saved
    }
  }
})
