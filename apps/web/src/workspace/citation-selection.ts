import type { AssistantCitation } from '@harness/contracts/assistant-citation'

import { citationSelector, findCitedText, rawOffset } from './citation-selector.ts'
import type { CitationSelector } from './citation-selector.ts'

const chrome = '.code-block-header'

const excluded = [
  'button:not(.message-file-link)',
  'input',
  'textarea',
  'select',
  'dialog',
  '[role="button"]',
  '[contenteditable]',
  chrome,
  '[hidden]',
  '[aria-hidden="true"]',
  'script',
  'style',
  'template',
  'noscript',
  'svg',
].join(', ')

const blocks =
  'address, article, aside, blockquote, dd, div, dl, dt, figcaption, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, td, th, tr, ul'

const formula = '.math-formula'

const replyText = '.message-assistant[data-entry] > .markdown'

type Chunk = { readonly node: Text | Element; readonly start: number; readonly end: number }

const isText = (node: Node): node is Text => node.nodeType === 3

const isElement = (node: Node): node is Element => node.nodeType === 1

const formulaOf = (node: Node) => node.parentElement?.closest(formula) ?? null

export const readReply = (root: Element) => {
  const parts: Array<string> = []
  const chunks: Array<Chunk> = []
  let length = 0
  let separated = false

  const append = (node: Chunk['node'], text: string) => {
    if (separated && length > 0) {
      parts.push('\n')

      length += 1
    }

    separated = false

    chunks.push({ node, start: length, end: length + text.length })

    parts.push(text)

    length += text.length
  }

  const visitElement = (element: Element) => {
    const block = element.matches(blocks)

    separated ||= block || element.tagName === 'BR'

    if (element.matches(formula)) {
      append(element, element.querySelector('.math-source')?.textContent.trim() ?? '')
    } else {
      element.childNodes.forEach(visit)
    }

    separated ||= block
  }

  const visit = (node: Node) => {
    if (isText(node)) {
      if (node.length > 0) {
        append(node, node.data)
      }
    } else if (isElement(node) && !node.matches(excluded)) {
      visitElement(node)
    }
  }

  visit(root)

  return { text: parts.join(''), chunks }
}

const isExcluded = (node: Node) =>
  ((isElement(node) ? node : node.parentElement)?.closest(excluded) ?? null) !== null

const isUsable = (root: Element, { collapsed, startContainer, endContainer }: Range) =>
  !collapsed &&
  root.contains(startContainer) &&
  root.contains(endContainer) &&
  !isExcluded(startContainer) &&
  !isExcluded(endContainer)

const isUnselectable = (text: Text) => {
  const element = formulaOf(text) ?? text.parentElement

  return (
    element !== null &&
    (element.closest(chrome) !== null || getComputedStyle(element).userSelect === 'none')
  )
}

const selectsText = (range: Range, text: Text) => {
  const start = text === range.startContainer ? range.startOffset : 0
  const end = text === range.endContainer ? range.endOffset : text.length

  return start < end && !isUnselectable(text)
}

const textEdge = (range: Range, node: Node, edge: 'first' | 'last'): Text | null => {
  if (!range.intersectsNode(node)) {
    return null
  }

  if (isText(node)) {
    return selectsText(range, node) ? node : null
  }

  const children = edge === 'first' ? [...node.childNodes] : [...node.childNodes].reverse()

  for (const child of children) {
    const found = textEdge(range, child, edge)

    if (found !== null) {
      return found
    }
  }

  return null
}

const snapped = (selected: Range, first: Text, last: Text) => {
  const range = selected.cloneRange()
  const opening = formulaOf(first)
  const closing = formulaOf(last)

  if (opening === null) {
    range.setStart(first, first === selected.startContainer ? selected.startOffset : 0)
  } else {
    range.setStartBefore(opening)
  }

  if (closing === null) {
    range.setEnd(last, last === selected.endContainer ? selected.endOffset : last.length)
  } else {
    range.setEndAfter(closing)
  }

  return range
}

const selectedSpan = (range: Range, chunks: ReadonlyArray<Chunk>) => {
  const spans = chunks.flatMap(({ node, start, end }) => {
    const from = start + (range.startContainer === node ? range.startOffset : 0)
    const to = range.endContainer === node ? start + range.endOffset : end

    return range.intersectsNode(node) && from < to ? [{ start: from, end: to }] : []
  })

  const [opening] = spans
  const closing = spans.at(-1)

  return opening && closing ? { start: opening.start, end: closing.end } : undefined
}

export type CapturedReply = {
  readonly source: HTMLElement
  readonly reply: number
  readonly selector: CitationSelector
  readonly range: Range
}

const sourceIn = (container: Element, text: Text) => {
  const source = text.parentElement?.closest<HTMLElement>(replyText)

  return source?.closest('.timeline')?.parentElement === container ? source : undefined
}

const capturedRange = (container: Element, selected: Range): CapturedReply | null => {
  const first = textEdge(selected, selected.commonAncestorContainer, 'first')
  const last = textEdge(selected, selected.commonAncestorContainer, 'last')
  const source = first && sourceIn(container, first)

  if (!source || last === null) {
    return null
  }

  const range = snapped(selected, first, last)
  const { text, chunks } = readReply(source)
  const span = isUsable(source, range) ? selectedSpan(range, chunks) : undefined
  const selector = span ? citationSelector(text, span.start, span.end) : null
  const reply = Number(source.parentElement?.dataset['entry'])

  return selector && { source, reply, selector, range }
}

export const capturedReply = (container: Element, selection: Selection | null) =>
  selection === null || selection.isCollapsed || selection.rangeCount !== 1
    ? null
    : capturedRange(container, selection.getRangeAt(0))

export const citedRange = (root: Element, selector: CitationSelector): Range | null => {
  const { text, chunks } = readReply(root)
  const match = findCitedText(text, selector)

  if (match === null) {
    return null
  }

  const start = rawOffset(text, match.start)
  const end = rawOffset(text, match.end)
  const first = chunks.find((chunk) => chunk.end > start)
  const last = chunks.findLast((chunk) => chunk.start < end)

  if (first === undefined || last === undefined) {
    return null
  }

  const range = root.ownerDocument.createRange()

  if (isText(first.node)) {
    range.setStart(first.node, Math.max(0, start - first.start))
  } else {
    range.setStartBefore(first.node)
  }

  if (isText(last.node)) {
    range.setEnd(last.node, Math.min(last.node.length, end - last.start))
  } else {
    range.setEndAfter(last.node)
  }

  return isUsable(root, range) ? range : null
}

export const replyIn = (timeline: Element, reply: number) =>
  timeline.querySelector<HTMLElement>(`.message-assistant[data-entry="${reply}"] > .markdown`) ??
  undefined

export const citedSource = (document: Document, citation: AssistantCitation) => {
  for (const timeline of document.querySelectorAll<HTMLElement>('.timeline')) {
    if (timeline.dataset['thread'] !== citation.thread) {
      continue
    }

    const source = replyIn(timeline, citation.reply)
    const range = source && citedRange(source, citation)

    if (source && range) {
      return { source, range, timeline }
    }
  }

  return undefined
}
