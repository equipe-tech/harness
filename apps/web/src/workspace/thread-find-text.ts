import { answerLine, isAnswered } from '@harness/contracts/question'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Function } from 'effect'
import type { Markdown } from 'effect/ui/html'

import { parseStreamingMarkdown, readMarkdown } from './assistant-markdown.ts'
import { codeSource } from './code-colors.ts'
import { exchangeText } from './components/AgentMessage.ts'
import { mentionLabel } from './components/MentionChip.ts'
import type { Figure } from './figures.ts'
import { searchedLinkLabel } from './github-link-label.ts'
import { plainText } from './markdown-text.ts'
import { linkReference } from './message-links.ts'
import { streamingRow } from './thread-find-state.ts'
import { userMessageParts } from './user-message-parts.ts'

type Parsed = ReturnType<typeof readMarkdown>

type Piece = string | null

type Message = Extract<TimelineEntry, { _tag: 'Message' }>

type Answer = Extract<TimelineEntry, { _tag: 'Answer' }>

export type FindDocument = { readonly row: string; readonly segments: ReadonlyArray<string> }

const boundary = null

const flat = (text: string) => text.replaceAll(/\r?\n/gu, ' ')

const joined = (pieces: ReadonlyArray<Piece>) => {
  const segments: Array<string> = []
  let text = ''

  for (const piece of [...pieces, boundary]) {
    if (typeof piece === 'string') {
      text += piece
    } else if (text !== '') {
      segments.push(text)

      text = ''
    }
  }

  return segments
}

const linkPieces = (link: Markdown.Link, parsed: Parsed): ReadonlyArray<Piece> => {
  const label =
    linkReference(link) === undefined
      ? searchedLinkLabel(link.url, plainText(link.content))
      : undefined

  return label === undefined ? inlinePieces(link.content, parsed) : [label]
}

const inlinePieces = (
  content: ReadonlyArray<Markdown.Inline>,
  parsed: Parsed,
): ReadonlyArray<Piece> =>
  content.flatMap((inline): ReadonlyArray<Piece> => {
    switch (inline._tag) {
      case 'Text':
        return parsed
          .parts(inline.value)
          .map((part) => flat(typeof part === 'string' ? part : part.tex))
      case 'InlineCode':
        return [flat(inline.value)]
      case 'HardBreak':
        return [boundary]
      case 'Emphasis':
      case 'Strong':
      case 'Strikethrough':
        return inlinePieces(inline.content, parsed)
      case 'Link':
        return linkPieces(inline, parsed)
      case 'Image':
        return [flat(parsed.restore(inline.alt || inline.url))]
      default:
        return []
    }
  })

const headingPieces = ({ heading: { label = '', value = '' } }: Figure): ReadonlyArray<Piece> => [
  boundary,
  flat(label),
  flat(value),
  boundary,
]

const figurePieces = (
  { attributes, blocks }: Markdown.Island,
  parsed: Parsed,
  pages: boolean,
): ReadonlyArray<Piece> => {
  const figure = parsed.figures[Number(attributes['index'])]

  if (figure === undefined) {
    return []
  }

  const heading = headingPieces(figure)

  if (figure._tag === 'Flow') {
    const steps = figure.rows
      .flatMap(({ cells }) => cells)
      .flatMap(({ label, note = '' }) => [flat(label), flat(note), boundary])

    return [...heading, ...steps]
  }

  return figure._tag === 'Page' && !pages
    ? [...heading, ...blockPieces(blocks, parsed, pages)]
    : heading
}

const tablePieces = ({ headerRow, bodyRows }: Markdown.Table, parsed: Parsed) =>
  [headerRow, ...bodyRows].flatMap(({ cells }) =>
    cells.flatMap(({ content }) => [...inlinePieces(content, parsed), boundary]),
  )

const blockPieces = (
  blocks: ReadonlyArray<Markdown.Block>,
  parsed: Parsed,
  pages: boolean,
): ReadonlyArray<Piece> =>
  blocks.flatMap((block): ReadonlyArray<Piece> => {
    switch (block._tag) {
      case 'Heading':
      case 'Paragraph':
        return [boundary, ...inlinePieces(block.content, parsed), boundary]
      case 'CodeBlock':
        return [boundary, codeSource(parsed.restore(block.value).replace(/\n$/u, '')), boundary]
      case 'List':
        return block.items.flatMap((item) => [
          boundary,
          ...blockPieces(item.blocks, parsed, pages),
          boundary,
        ])
      case 'Blockquote':
        return [boundary, ...blockPieces(block.blocks, parsed, pages), boundary]
      case 'Table':
        return [boundary, ...tablePieces(block, parsed)]
      case 'Island':
        return figurePieces(block, parsed, pages)
      default:
        return [boundary]
    }
  })

const markdownSegments = (parsed: Parsed, pages: boolean) =>
  joined(blockPieces(parsed.document.blocks, parsed, pages))

const userSegments = ({ text, mentions = [] }: Message) =>
  joined(
    Array.from(userMessageParts(text, mentions), (part) => {
      if (typeof part === 'string') {
        return flat(part)
      }

      if ('mention' in part) {
        return flat(mentionLabel(part))
      }

      return part._tag === 'Url' ? (searchedLinkLabel(part.url, part.url) ?? part.url) : part.label
    }),
  )

const answerSegments = ({ questions, reply }: Answer) => {
  switch (reply._tag) {
    case 'Answered':
      return questions.flatMap((question, index) => {
        const answer = reply.answers[index]

        return [
          flat(question),
          answer !== undefined && isAnswered(answer) ? flat(answerLine(answer)) : 'Skipped',
        ]
      })
    case 'Dismissed':
      return questions.map(flat)
    case 'Text':
      return [...questions, reply.text].map(flat)
  }
}

const messageSegments = (message: Message, pages: boolean) => {
  switch (message.role) {
    case 'User':
      return userSegments(message)
    case 'Assistant':
      return markdownSegments(readMarkdown(message.text), pages)
    case 'Agent':
      return markdownSegments(readMarkdown(exchangeText(message)), false)
  }
}

const entrySegments = (entry: TimelineEntry, pages: boolean): ReadonlyArray<string> => {
  switch (entry._tag) {
    case 'Message':
      return messageSegments(entry, pages)
    case 'ThreadRequest':
    case 'ThreadNotice':
      return markdownSegments(readMarkdown(exchangeText(entry)), false)
    case 'Answer':
      return answerSegments(entry)
    default:
      return []
  }
}

const cachedSegments = {
  Thread: Function.memoize((entry: TimelineEntry) => entrySegments(entry, true)),
  Worker: Function.memoize((entry: TimelineEntry) => entrySegments(entry, false)),
}

const searchedEntries = new Set<TimelineEntry['_tag']>([
  'Message',
  'ThreadRequest',
  'ThreadNotice',
  'Answer',
])

export const searchedRows = (timeline: ReadonlyArray<TimelineEntry>) =>
  timeline.filter(({ _tag }) => searchedEntries.has(_tag))

export const findDocument = (
  entry: TimelineEntry,
  origin: keyof typeof cachedSegments,
): FindDocument => ({ row: String(entry.sequence), segments: cachedSegments[origin](entry) })

export const streamingDocument = (
  text: string,
  origin: keyof typeof cachedSegments,
): FindDocument => ({
  row: streamingRow,
  segments: markdownSegments(parseStreamingMarkdown(text), origin === 'Thread'),
})
