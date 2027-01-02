import type { ReplySpeech } from './reply-speech.ts'
import type { TextRange } from './speech-words.ts'
import { alignWords, comparedWords } from './word-alignment.ts'

const unspoken = [
  'svg',
  'button:not(.message-link)',
  '[aria-hidden="true"]',
  '.math-formula',
  '.visually-hidden',
  '.code-block-header',
  '.dialog-backdrop',
  '.dialog-viewport',
  '.github-card-portal',
].join(', ')

const blockElements = 'p, li, h1, h2, h3, h4, h5, h6, tr, td, th, pre, figcaption'

type ShownText = {
  readonly value: string
  readonly nodes: ReadonlyArray<{ readonly node: Text; readonly at: number }>
}

export const isText = (node: Node): node is Text => node.nodeType === Node.TEXT_NODE

const isElement = (node: Node): node is Element => node.nodeType === Node.ELEMENT_NODE

const isUnspoken = (node: Node) => isElement(node) && node.matches(unspoken)

const shownText = (reply: HTMLElement): ShownText => {
  const walker = reply.ownerDocument.createTreeWalker(
    reply,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    (node) => (isUnspoken(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  )

  const nodes: Array<ShownText['nodes'][number]> = []
  let value = ''
  let previous: Element | null = null
  let broke = false

  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (isText(node)) {
      const container = node.parentElement?.closest(blockElements) ?? null

      if (value !== '' && (broke || container !== previous) && !/\s$/u.test(value)) {
        value += '\n'
      }

      broke = false

      previous = container

      nodes.push({ node, at: value.length })

      value += node.data
    } else if (node.nodeName === 'BR') {
      broke = true
    }
  }

  return { value, nodes }
}

const alignment = ({ shown }: ReplySpeech, value: string) => {
  const expected = comparedWords(shown)
  const words = comparedWords(value)

  return alignWords(expected, words).flatMap((anchor, index) => {
    const source = expected[index]
    const word = words[anchor]

    return source === undefined || word === undefined ? [] : [{ source, word }]
  })
}

type Alignment = ReturnType<typeof alignment>

const overlaps = (left: TextRange, right: TextRange) =>
  left.start < right.end && left.end > right.start

const lastAligned = (() => {
  let last: { speech: ReplySpeech; value: string; pairs: Alignment } | undefined

  return (speech: ReplySpeech, value: string) => {
    if (last?.speech !== speech || last.value !== value) {
      last = { speech, value, pairs: alignment(speech, value) }
    }

    return last.pairs
  }
})()

const placed = ({ source, word }: Alignment[number], range: TextRange): TextRange => {
  if (source.end - source.start !== word.end - word.start) {
    return word
  }

  const shift = word.start - source.start

  return {
    start: Math.max(source.start, range.start) + shift,
    end: Math.min(source.end, range.end) + shift,
  }
}

export const shownReply = (reply: HTMLElement, speech: ReplySpeech) => {
  const text = shownText(reply)
  const pairs = lastAligned(speech, text.value)

  const point = (offset: number, end: boolean) => {
    const found = text.nodes.findLast(({ at }) => (end ? at < offset : at <= offset))

    return found && { node: found.node, offset: Math.min(offset - found.at, found.node.length) }
  }

  const domRange = ({ start, end }: TextRange) => {
    const from = point(start, false)
    const to = point(end, true)

    if (from === undefined || to === undefined) {
      return undefined
    }

    const range = reply.ownerDocument.createRange()

    range.setStart(from.node, from.offset)

    range.setEnd(to.node, to.offset)

    return range
  }

  const rangeOf = (range: TextRange) => {
    const found = pairs.filter(({ source }) => overlaps(source, range))
    const [first] = found
    const last = found.at(-1)

    return (
      first && last && domRange({ start: placed(first, range).start, end: placed(last, range).end })
    )
  }

  const sourceAt = (node: Node, offset: number) => {
    const entry = text.nodes.find((candidate) => candidate.node === node)
    const at = entry && entry.at + offset

    return at === undefined ? undefined : pairs.find(({ word }) => word.end > at)?.source.start
  }

  const formula = (index: number) =>
    reply.querySelectorAll<HTMLElement>('.math-formula').item(index) ?? undefined

  return { rangeOf, sourceAt, formula }
}

const sourceRange = (speech: ReplySpeech, { start, end }: TextRange) => {
  const sources = speech.sources.slice(start, end).filter((source) => source >= 0)

  if (sources.length === 0) {
    return undefined
  }

  const range = { start: Math.min(...sources), end: Math.max(...sources) + 1 }

  return speech.addresses.find((address) => overlaps(address, range)) ?? range
}

export const spokenPlace = (speech: ReplySpeech, word: TextRange) => {
  const source = sourceRange(speech, word)

  const block = speech.blocks.find(
    ({ spoken }) => word.start >= spoken.start && word.start < spoken.end,
  )?.shown

  const formula = source === undefined ? -1 : speech.formulas.indexOf(source.start)

  return { word: source, block, formula: formula === -1 ? undefined : formula }
}

export const spokenFrom = (speech: ReplySpeech, source: number) => {
  const at = speech.sources.findIndex((candidate) => candidate >= source)

  return at === -1 ? undefined : at
}
