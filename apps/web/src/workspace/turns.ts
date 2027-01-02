import type { ThreadDetail, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Function } from 'effect'

type Timeline = ThreadDetail['timeline']

export type Message = Extract<TimelineEntry, { _tag: 'Message' }>

type TurnPreview = {
  readonly sequence: number
  readonly prompt: string
  readonly reply: string | null
}

const previewLength = 280

export const isMessage = (entry: TimelineEntry): entry is Message => entry._tag === 'Message'

export const isUserMessage = (entry: TimelineEntry): entry is Message =>
  isMessage(entry) && entry.role === 'User'

export const isAssistantMessage = (entry: TimelineEntry): entry is Message =>
  isMessage(entry) && entry.role === 'Assistant'

export const isFinalAnswer = (entry: TimelineEntry): entry is Message =>
  isAssistantMessage(entry) && entry.final === true

export const isReport = (entry: TimelineEntry): boolean => isMessage(entry) && entry.report === true

export const isFinalReply = (entry: TimelineEntry): entry is Message =>
  isFinalAnswer(entry) && !isReport(entry)

const besideReplies = new Set<TimelineEntry['_tag']>([
  'BackgroundFinished',
  'ThreadRequest',
  'ThreadNotice',
  'RoomPosts',
  'ThreadStopped',
])

export const replySlots = Function.memoize((timeline: Timeline) => {
  const saved = new Map<number, number>()
  let next = 0

  for (const entry of timeline) {
    if (isReport(entry)) {
      continue
    }

    if (isAssistantMessage(entry)) {
      saved.set(entry.sequence, next)
    }

    if (entry._tag === 'Work') {
      next = entry.steps.findLast((step) => step._tag === 'Retry')?.sequence ?? next
    } else if (!besideReplies.has(entry._tag)) {
      next = entry.sequence
    }
  }

  return { saved, next }
})

export const startsTurn = (entry: TimelineEntry) =>
  entry._tag === 'RunContinued' ||
  (isMessage(entry) && (entry.role === 'User' || (entry.role === 'Agent' && !entry.queued)))

const stacksOnPrompt = (entry: TimelineEntry, previous: TimelineEntry | undefined) =>
  isUserMessage(entry) &&
  (entry.queued === true || entry.joined === true) &&
  previous !== undefined &&
  isUserMessage(previous)

const turnStarts = Function.memoize((timeline: Timeline) =>
  timeline.flatMap((entry, index) =>
    startsTurn(entry) && !stacksOnPrompt(entry, timeline[index - 1]) ? [index] : [],
  ),
)

export const hasMultipleTurns = (timeline: Timeline) => turnStarts(timeline).length > 1

export const turnsOf = (timeline: Timeline) => {
  const starts = turnStarts(timeline)

  return {
    lead: timeline.slice(0, starts[0] ?? timeline.length),
    turns: starts.map((start, index) => timeline.slice(start, starts[index + 1])),
  }
}

export const latestTurn = (timeline: Timeline) => {
  const start = turnStarts(timeline).at(-1)

  return start === undefined ? 0 : (timeline[start]?.sequence ?? 0)
}

const preview = (text: string) => text.replaceAll(/\s+/gu, ' ').trim().slice(0, previewLength)

export const continuationText = (entry: Extract<TimelineEntry, { _tag: 'RunContinued' }>) =>
  entry.background
    ? 'Run resumed automatically after a background command finished.'
    : 'Run continued.'

export const messagePreview = ({ text, attachments = [] }: Message) =>
  preview(text) || preview(attachments.map(({ name }) => name).join(', '))

const promptPreview = (prompt: TimelineEntry) => {
  if (prompt._tag === 'RunContinued') {
    return continuationText(prompt)
  }

  if (isMessage(prompt) && prompt.origin) {
    return preview(`${prompt.origin.kind} from ${prompt.origin.thread}: ${prompt.text}`)
  }

  return isUserMessage(prompt) ? messagePreview(prompt) : undefined
}

const exchangePrompt = (prompt: TimelineEntry) =>
  isMessage(prompt) && prompt.origin
    ? preview(`${prompt.origin.kind}: ${prompt.text}`)
    : promptPreview(prompt)

export const latestExchange = (timeline: Timeline) => {
  const accepted = timeline.filter((entry) => !(isMessage(entry) && entry.queued))
  const turn = turnsOf(accepted).turns.at(-1) ?? accepted
  const prompt = turn.findLast(isUserMessage) ?? turn[0]
  const reply = turn.findLast(isFinalAnswer) ?? turn.findLast(isAssistantMessage)

  return {
    prompt: (prompt && exchangePrompt(prompt)) || null,
    reply: reply?.text ?? null,
  }
}

export const turnPreviews = (timeline: Timeline): ReadonlyArray<TurnPreview> =>
  turnsOf(timeline).turns.flatMap(([prompt, ...rest]) => {
    const text = prompt === undefined ? undefined : promptPreview(prompt)

    if (prompt === undefined || text === undefined) {
      return []
    }

    const reply = rest.findLast(isAssistantMessage)

    return [
      {
        sequence: prompt.sequence,
        prompt: text,
        reply: reply === undefined ? null : preview(reply.text),
      },
    ]
  })
