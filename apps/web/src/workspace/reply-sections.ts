import type { TimelineEntry } from '@harness/contracts/workspace-rpc'

import { isFinalAnswer } from './turns.ts'

type Timeline = ReadonlyArray<TimelineEntry>

type Reply = { readonly turn: Timeline; readonly length: number; readonly sequence: number }

const reportLength = 480

export const isWakeTurn = ([start]: Timeline) => {
  if (start?._tag === 'RunContinued') {
    return start.background === true
  }

  return start?._tag === 'Message' && start.origin?.kind === 'Outcome'
}

export const replyText = (turn: Timeline) =>
  turn
    .filter(isFinalAnswer)
    .map(({ text }) => text.trim())
    .filter((text) => text !== '')
    .join('\n\n')

const replacedIn = (section: ReadonlyArray<Reply>) => {
  const latest = section.at(-1)

  const report =
    latest !== undefined && latest.length < reportLength
      ? section.findLast(({ length }) => length >= reportLength)
      : undefined

  return section.flatMap((reply) =>
    latest === undefined || reply === latest || reply === report
      ? []
      : [[reply.turn, latest.sequence] as const],
  )
}

export const replacedReplies = (
  turns: ReadonlyArray<Timeline>,
  readTo: number,
): ReadonlyMap<Timeline, number> => {
  const sections: Array<Array<Reply>> = [[]]

  for (const turn of turns) {
    if (!isWakeTurn(turn)) {
      sections.push([])
    }

    const { length } = replyText(turn)
    const sequence = turn.findLast(isFinalAnswer)?.sequence ?? 0
    const stopped = turn.some(({ _tag }) => _tag === 'RunStopped')

    if (length > 0 && sequence <= readTo && !stopped) {
      sections.at(-1)?.push({ turn, length, sequence })
    }
  }

  return new Map(sections.flatMap((section) => replacedIn(section)))
}

const isFence = (line: string) => /^(?:`{3}|~{3})/u.test(line)

const proseLine = (markdown: string) => {
  let fenced = false

  for (const line of markdown.split('\n').map((text) => text.trim())) {
    if (isFence(line)) {
      fenced = !fenced
    } else if (!fenced && /[\p{L}\p{N}]/u.test(line)) {
      return line
    }
  }

  return ''
}

export const replyHeadline = (markdown: string) => {
  const line = proseLine(markdown)
    .replace(/^(?:#{1,6}|>|[-*+]|\d+[.)])\s+/u, '')
    .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replaceAll(/\*\*|__|~~|`/gu, '')
    .trim()

  return /^.+?[.!?…](?=\s|$)/u.exec(line)?.[0] ?? line
}
