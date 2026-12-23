import type { ThreadDetail, TimelineEntry } from '@harness/contracts/workspace-rpc'

type Timeline = ThreadDetail['timeline']

type Message = Extract<TimelineEntry, { _tag: 'Message' }>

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

const startsTurn = (entry: TimelineEntry) => isUserMessage(entry) || entry._tag === 'RunContinued'

export const hasMultipleTurns = (timeline: Timeline) =>
  timeline.findIndex(startsTurn) !== timeline.findLastIndex(startsTurn)

export const turnsOf = (timeline: Timeline) => {
  const starts = timeline.flatMap((entry, index) => (startsTurn(entry) ? [index] : []))

  return {
    lead: timeline.slice(0, starts[0] ?? timeline.length),
    turns: starts.map((start, index) => timeline.slice(start, starts[index + 1])),
  }
}

export const latestTurnEntry = (timeline: Timeline) => timeline.findLast(startsTurn)

export const latestTurn = (timeline: Timeline) => latestTurnEntry(timeline)?.sequence ?? 0

const preview = (text: string) => text.replaceAll(/\s+/gu, ' ').trim().slice(0, previewLength)

export const continuationText = (entry: Extract<TimelineEntry, { _tag: 'RunContinued' }>) =>
  entry.background
    ? 'Run resumed automatically after a background command finished.'
    : 'Run continued.'

const promptPreview = (prompt: TimelineEntry) => {
  if (prompt._tag === 'RunContinued') {
    return continuationText(prompt)
  }

  return isUserMessage(prompt)
    ? preview(prompt.text) || preview((prompt.attachments ?? []).map(({ name }) => name).join(', '))
    : undefined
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
