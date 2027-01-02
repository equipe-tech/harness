import { Option } from 'effect'
import type { Markdown } from 'effect/ui/html'

import { assistantMarkdown } from '../workspace/assistant-markdown.ts'
import { boundedMemo } from '../workspace/bounded-memo.ts'
import { plainText } from '../workspace/markdown-text.ts'
import { linkReference } from '../workspace/message-links.ts'
import type { TextRange } from './speech-words.ts'
import { endsSentence, isSpace } from './speech-words.ts'
import { addressWords, fileParts, keyMatches, keyName, labelledFile } from './spoken-names.ts'

type Run = { readonly text: string; readonly sources: ReadonlyArray<number> }

export type ReplySpeech = {
  readonly text: string
  readonly sources: ReadonlyArray<number>
  readonly blocks: ReadonlyArray<{ readonly spoken: TextRange; readonly shown: TextRange }>
  readonly shown: string
  readonly formulas: ReadonlyArray<number>
  readonly addresses: ReadonlyArray<TextRange>
}

type Parsed = ReturnType<typeof assistantMarkdown>

const added = -1

const silent: Run = { text: '', sources: [] }

const saidOnly = (text: string): Run => ({
  text,
  sources: Array.from({ length: text.length }, () => added),
})

const joined = (runs: ReadonlyArray<Run>): Run => ({
  text: runs.map(({ text }) => text).join(''),
  sources: runs.flatMap(({ sources }) => sources),
})

const padded = (run: Run) => joined([saidOnly(' '), run, saidOnly(' ')])

const part = ({ text, sources }: Run, start: number, end?: number): Run => ({
  text: text.slice(start, end),
  sources: sources.slice(start, end),
})

const trimmed = (run: Run) => {
  const start = run.text.length - run.text.trimStart().length

  return part(run, start, start + run.text.trim().length)
}

const spreadOver = (text: string, { start, end }: TextRange): Run => ({
  text,
  sources: Array.from(
    { length: text.length },
    (_, index) => start + Math.floor((index * (end - start)) / text.length),
  ),
})

const withKeyNames = (run: Run): Run => {
  const parts: Array<Run> = []
  let from = 0

  for (const { 0: keys, index } of keyMatches(run.text)) {
    const names = Array.from(keys, (symbol, at) => {
      const source = run.sources[index + at] ?? added
      const name = keyName(symbol)

      return { text: name, sources: Array.from({ length: name.length }, () => source) }
    })

    parts.push(part(run, from, index), ...names.map(padded))

    from = index + keys.length
  }

  return parts.length === 0 ? run : joined([...parts, part(run, from)])
}

const pausing = /[,.;:!?…]/u

const isPadding = (line: Run, run: Run, index: number) => {
  const next = run.text.charAt(index + 1)

  return (
    pausing.test(run.text.charAt(index)) &&
    (next === '' || isSpace(next)) &&
    line.text.endsWith(' ') &&
    line.sources.at(-1) === added &&
    !pausing.test(line.text.slice(-2, -1))
  )
}

const collapsed = (run: Run): Run => {
  const sources: Array<number> = []
  let text = ''

  for (let index = 0; index < run.text.length; index++) {
    const character = run.text.charAt(index)
    const source = run.sources[index] ?? added
    const space = isSpace(character)

    if (space && text.endsWith(' ')) {
      if (source !== added) {
        sources[sources.length - 1] = source
      }
    } else {
      if (isPadding({ text, sources }, run, index)) {
        text = text.slice(0, -1)

        sources.pop()
      }

      text += space ? ' ' : character

      sources.push(source)
    }
  }

  return trimmed({ text, sources })
}

const linesOf = (run: Run): ReadonlyArray<Run> => {
  let start = 0

  return run.text.split('\n').map((line) => {
    const from = start

    start += line.length + 1

    return collapsed(part(run, from, from + line.length))
  })
}

const rawBreak = /<\/?br\s*\/?>/giu

const alertMarker = /^\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?=\n|$)/u

const isMermaid = ({ language }: Markdown.CodeBlock) =>
  Option.exists(language, (name) => name.toLowerCase() === 'mermaid')

const quotedBlocks = ([first, ...rest]: ReadonlyArray<Markdown.Block>) => {
  if (first?._tag !== 'Paragraph') {
    return [...(first === undefined ? [] : [first]), ...rest]
  }

  const [opening, ...content] = first.content

  if (opening?._tag !== 'Text') {
    return [first, ...rest]
  }

  const value = opening.value.replace(alertMarker, '')

  return [{ ...first, content: [{ ...opening, value }, ...content] }, ...rest]
}

const nestedBlocks = (block: Markdown.Block) => {
  switch (block._tag) {
    case 'List':
      return block.items.flatMap((item) => item.blocks)
    case 'Blockquote':
      return quotedBlocks(block.blocks)
    default:
      return undefined
  }
}

const replyWriter = (parsed: Parsed, skipsCode: boolean) => {
  const sources: Array<number> = []
  const blocks: Array<ReplySpeech['blocks'][number]> = []
  const formulas: Array<number> = []
  const addresses: Array<TextRange> = []
  let text = ''
  let shown = ''

  const show = (value: string): TextRange => {
    const start = shown.length

    shown += value

    return { start, end: shown.length }
  }

  const located = (value: string) => spreadOver(value, show(value))

  const push = (run: Run) => {
    text += run.text

    for (const source of run.sources) {
      sources.push(source)
    }
  }

  const formula = (tex: string) => {
    const place = show('\uFFFC')

    formulas.push(place.start)

    return padded(spreadOver(tex, place))
  }

  const prose = (value: string) =>
    joined(
      parsed
        .parts(value)
        .map((piece) => (typeof piece === 'string' ? proseText(piece) : formula(piece.tex))),
    )

  const proseText = (value: string): Run => {
    const run = withKeyNames(located(value.replaceAll('\n', ' ')))
    const parts: Array<Run> = []
    let from = 0

    for (const { 0: tag, index } of run.text.matchAll(rawBreak)) {
      parts.push(part(run, from, index), saidOnly('\n'))

      from = index + tag.length
    }

    return parts.length === 0 ? run : joined([...parts, part(run, from)])
  }

  const file = (label: string, named: NonNullable<ReturnType<typeof labelledFile>>) => {
    const place = show(label)
    let from = Math.max(label.lastIndexOf('/'), label.lastIndexOf('\\')) + 1

    return joined(
      fileParts(named).map((piece, index) => {
        const at = piece.shown ? label.indexOf(piece.text, from) : -1
        const space = index === 0 ? silent : saidOnly(' ')

        if (at === -1) {
          return joined([space, saidOnly(piece.text)])
        }

        from = at + piece.text.length

        return joined([
          space,
          spreadOver(piece.text, { start: place.start + at, end: place.start + from }),
        ])
      }),
    )
  }

  const link = (node: Markdown.Link): Run => {
    const label = parsed.restore(plainText(node.content))

    if (linkReference(node) !== undefined) {
      return located(label)
    }

    const named = labelledFile(label, node.url)

    if (named !== undefined) {
      return file(label, named)
    }

    const words = addressWords(label, node.url)

    if (words === undefined) {
      return inlines(node.content)
    }

    const place = show(label)

    addresses.push(place)

    return padded(spreadOver(words, place))
  }

  const inline = (node: Markdown.Inline): Run => {
    switch (node._tag) {
      case 'Text':
        return prose(node.value)
      case 'InlineCode':
        return withKeyNames(located(parsed.restore(node.value)))
      case 'HardBreak':
        show('\n')

        return saidOnly('\n')
      case 'Image':
        return silent
      case 'Link':
        return link(node)
      default:
        return inlines(node.content)
    }
  }

  const inlines = (nodes: ReadonlyArray<Markdown.Inline>): Run => joined(nodes.map(inline))

  const speak = (read: () => Run) => {
    show('\n')

    const from = shown.length
    const lines = linesOf(read()).filter((line) => line.text !== '')
    let start: number | undefined

    for (const line of lines) {
      if (text !== '') {
        push(saidOnly('\n'))
      }

      start ??= text.length

      push(line)

      if (!endsSentence(line.text)) {
        push(saidOnly('.'))
      }
    }

    if (start !== undefined) {
      blocks.push({
        spoken: { start, end: text.length },
        shown: { start: from, end: shown.length },
      })
    }
  }

  const row = ({ cells }: Markdown.TableRow) => {
    const runs = cells
      .map(({ content }) => {
        show('\n')

        return trimmed(inlines(content))
      })
      .filter((cell) => cell.text !== '')

    return joined(runs.flatMap((cell, index) => (index === 0 ? [cell] : [saidOnly(', '), cell])))
  }

  const figure = ({ attributes }: Markdown.Island) => {
    const heading = parsed.figures[Number(attributes['index'])]?.heading

    for (const words of [heading?.label, heading?.value]) {
      if (words !== undefined) {
        speak(() => located(words))
      }
    }
  }

  const write = (block: Markdown.Block): void => {
    const nested = nestedBlocks(block)

    if (nested !== undefined) {
      nested.forEach(write)

      return
    }

    switch (block._tag) {
      case 'Heading':
      case 'Paragraph':
        speak(() => inlines(block.content))

        break
      case 'Table':
        for (const line of [block.headerRow, ...block.bodyRows]) {
          speak(() => row(line))
        }

        break
      case 'CodeBlock':
        if (!skipsCode && !isMermaid(block)) {
          speak(() => located(parsed.restore(block.value)))
        }

        break
      case 'Island':
        figure(block)

        break
      default:
        break
    }
  }

  parsed.document.blocks.forEach(write)

  return { text, sources, blocks, shown, formulas, addresses }
}

const retained = 200_000

const proseSpeech = boundedMemo(retained, (reply) => replyWriter(assistantMarkdown(reply), true))

const wholeSpeech = boundedMemo(retained, (reply) => replyWriter(assistantMarkdown(reply), false))

export const replySpeech = (reply: string, skipsCode: boolean): ReplySpeech =>
  skipsCode ? proseSpeech(reply) : wholeSpeech(reply)
