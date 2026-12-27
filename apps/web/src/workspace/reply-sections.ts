import type { TimelineEntry } from '@harness/contracts/workspace-rpc'

import { isFinalAnswer } from './turns.ts'

type Timeline = ReadonlyArray<TimelineEntry>

type Reply = { readonly turn: Timeline; readonly length: number }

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

  return section.filter((reply) => reply !== latest && reply !== report)
}

export const replacedReplies = (turns: ReadonlyArray<Timeline>): ReadonlySet<Timeline> => {
  const sections: Array<Array<Reply>> = [[]]

  for (const turn of turns) {
    if (!isWakeTurn(turn)) {
      sections.push([])
    }

    const { length } = replyText(turn)

    if (length > 0 && turn.every(({ _tag }) => _tag !== 'RunStopped')) {
      sections.at(-1)?.push({ turn, length })
    }
  }

  return new Set(sections.flatMap(replacedIn).map(({ turn }) => turn))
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
