import type { FindMatch } from './thread-find-matches.ts'
import { findOccurrences } from './thread-search.ts'

const textSelector = '[data-thread-find-text]'
const ignoredSelector = '[data-thread-find-ignore], [role="toolbar"], .visually-hidden'
const skippedSelector = 'svg, [data-thread-find-skip]'

export const rowSelector = '[data-entry], [data-thread-find-row]'
export const scrollSelector = '.thread-request-body > .markdown'

const blockTags = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'br',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'th',
  'thead',
  'tr',
  'ul',
])

type RunNode = {
  readonly node: Node
  readonly start: number
  readonly end: number
  readonly domOffsets: ReadonlyArray<number> | null
}

type FindRun = {
  readonly text: string
  readonly nodes: ReadonlyArray<RunNode>
  readonly box: Element
}

export type RowRange = {
  readonly row: string
  readonly occurrence: number
  readonly range: Range
  readonly box: Element
}

export const isElement = (node: Node): node is Element => node.nodeType === Node.ELEMENT_NODE

const rowId = ({ dataset }: HTMLElement) => dataset['threadFindRow'] ?? dataset['entry']

const shownText = (value: string) => {
  if (!value.includes('\r\n')) {
    return { text: value.replaceAll('\n', ' '), domOffsets: null }
  }

  const domOffsets: Array<number> = []
  let text = ''

  for (const { 0: character, index } of value.matchAll(/\r\n|[\s\S]/gu)) {
    const shown = /^\r?\n$/u.test(character) ? ' ' : character

    for (let unit = 0; unit < shown.length; unit += 1) {
      domOffsets.push(index + unit)
    }

    text += shown
  }

  return { text, domOffsets: [...domOffsets, value.length] }
}

const findRuns = (scope: Element) => {
  const runs: Array<FindRun> = []
  let text = ''
  let nodes: Array<RunNode> = []
  let box = scope

  const flush = () => {
    if (nodes.length > 0) {
      runs.push({ text, nodes, box })
    }

    text = ''

    nodes = []
  }

  const append = (node: Node, shown: string, domOffsets: RunNode['domOffsets']) => {
    const start = text.length

    text += shown

    nodes.push({ node, start, end: text.length, domOffsets })
  }

  const visitText = (node: Node, inPre: boolean) => {
    const value = node.nodeValue ?? ''
    const shown = inPre ? { text: value, domOffsets: null } : shownText(value)

    append(node, shown.text, shown.domOffsets)
  }

  const visitChildren = (element: Element, inPre: boolean) => {
    if (element.hasAttribute('data-thread-find-heading')) {
      const [heading] = element.children

      if (heading !== undefined) {
        visitElement(heading, inPre)
      }

      return
    }

    for (const child of element.childNodes) {
      if (isElement(child)) {
        visitElement(child, inPre)
      } else if (child.nodeType === Node.TEXT_NODE) {
        visitText(child, inPre)
      }
    }
  }

  const visitElement = (element: Element, inPre: boolean) => {
    const atom = element.getAttribute('data-thread-find-atom')

    if (atom !== null) {
      append(element, shownText(atom).text, null)

      return
    }

    if (element.matches(skippedSelector)) {
      return
    }

    if (element.matches(ignoredSelector)) {
      flush()

      return
    }

    const tag = element.tagName.toLowerCase()
    const outer = box

    if (blockTags.has(tag)) {
      flush()

      box = element
    }

    visitChildren(element, inPre || tag === 'pre')

    if (blockTags.has(tag)) {
      flush()

      box = outer
    }
  }

  visitElement(scope, false)

  flush()

  return runs
}

const firstNode = (nodes: ReadonlyArray<RunNode>, from: number, past: (end: number) => boolean) => {
  let low = from
  let high = nodes.length

  while (low < high) {
    const middle = Math.floor((low + high) / 2)

    if (past(nodes[middle]?.end ?? 0)) {
      high = middle
    } else {
      low = middle + 1
    }
  }

  return low
}

const atomsByRange = new WeakMap<Range, ReadonlyArray<Element>>()

const domOffset = ({ domOffsets, start }: RunNode, position: number) =>
  domOffsets?.[position - start] ?? position - start

const runRange = ({ nodes }: FindRun, offset: number, length: number) => {
  const last = offset + length
  const from = firstNode(nodes, 0, (end) => end > offset)
  const to = firstNode(nodes, from, (end) => end >= last)
  const start = nodes[from]
  const end = nodes[to]

  if (start === undefined || end === undefined) {
    return undefined
  }

  const range = new Range()

  if (isElement(start.node)) {
    range.setStartBefore(start.node)
  } else {
    range.setStart(start.node, domOffset(start, offset))
  }

  if (isElement(end.node)) {
    range.setEndAfter(end.node)
  } else {
    range.setEnd(end.node, domOffset(end, last))
  }

  const atoms = nodes.slice(from, to + 1).flatMap(({ node }) => (isElement(node) ? [node] : []))

  if (atoms.length > 0) {
    atomsByRange.set(range, atoms)
  }

  return range
}

const textScopes = (container: Element) =>
  [container, ...container.querySelectorAll(textSelector)].filter(
    (scope) => scope.matches(textSelector) && !scope.parentElement?.closest(textSelector),
  )

export const findRowRanges = (container: Element, query: string) => {
  const ranges: Array<RowRange> = []
  const counts = new Map<string, number>()

  if (query === '') {
    return ranges
  }

  for (const scope of textScopes(container)) {
    const element = scope.closest<HTMLElement>(rowSelector)
    const row = element === null ? undefined : rowId(element)

    if (row === undefined) {
      continue
    }

    for (const run of findRuns(scope)) {
      for (const { offset, length } of findOccurrences(run.text, query)) {
        const range = runRange(run, offset, length)

        if (range !== undefined) {
          const occurrence = counts.get(row) ?? 0

          ranges.push({ row, occurrence, range, box: run.box })

          counts.set(row, occurrence + 1)
        }
      }
    }
  }

  return ranges
}

export const splitRange = (range: Range) => {
  const atoms = atomsByRange.get(range) ?? []
  const text: Array<Range> = []

  const { startContainer, startOffset, endContainer, endOffset } = range

  if (atoms.length > 0 && startContainer === endContainer && endOffset - startOffset === 1) {
    return { text, atoms }
  }

  let rest = range.cloneRange()

  for (const atom of atoms) {
    rest.setEndBefore(atom)

    if (!rest.collapsed) {
      text.push(rest)
    }

    rest = range.cloneRange()

    rest.setStartAfter(atom)
  }

  if (!rest.collapsed) {
    text.push(rest)
  }

  return { text, atoms }
}

export const rangeElement = ({ startContainer }: Range) =>
  isElement(startContainer) ? startContainer : startContainer.parentElement

export const hiddenAround = (range: Range, row: Element) => {
  let hidden: Element | undefined

  for (
    let element = rangeElement(range);
    element !== null && element !== row;
    element = element.parentElement
  ) {
    if (element.hasAttribute('hidden')) {
      hidden = element
    }
  }

  return hidden
}

const matchRect = (range: Range, row: Element) => {
  const hidden = hiddenAround(range, row)

  if (hidden === undefined && range.getClientRects().length > 0) {
    return range.getBoundingClientRect()
  }

  let box = hidden === undefined ? rangeElement(range) : hidden.parentElement

  while (box !== null && box !== row && box.getClientRects().length === 0) {
    box = box.parentElement
  }

  return (box ?? row).getBoundingClientRect()
}

export const bottomInset = (timeline: HTMLElement) => {
  const content = timeline.querySelector(':scope > .timeline-content')

  return content === null ? 0 : Number.parseFloat(getComputedStyle(content).paddingBottom) || 0
}

const firstOccurrence = (element: HTMLElement, query: string, viewportTop: number) => {
  const matches = findRowRanges(element, query)
  const body = element.querySelector(scrollSelector)?.getBoundingClientRect()
  const top = Math.max(viewportTop, body?.top ?? viewportTop)
  const next = matches.find(({ range }) => matchRect(range, element).bottom > top)

  return next?.occurrence ?? matches.length
}

export const readFindStart = (
  timeline: HTMLElement,
  query: string,
  resolve: (row: string) => string | undefined,
): FindMatch | undefined => {
  const { top, bottom } = timeline.getBoundingClientRect()
  const end = bottom - bottomInset(timeline)

  for (const element of timeline.querySelectorAll<HTMLElement>(`${rowSelector}, [data-fold]`)) {
    const box = element.getBoundingClientRect()
    const id = rowId(element)
    const shown = box.bottom > top && box.top < end
    const row = shown ? resolve(id ?? element.dataset['fold'] ?? '') : undefined

    if (row !== undefined) {
      return { row, occurrence: row === id ? firstOccurrence(element, query, top) : 0 }
    }
  }

  return undefined
}
