import { messageHighlights } from '@harness/contracts/message-highlight'
import { phraseFinder } from '@harness/contracts/message-phrase'
import { foldInPlace, lowerInPlace } from '@harness/contracts/message-words'

const textNodes = (row: HTMLElement) => {
  const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  const nodes: Array<{ readonly node: Node; readonly from: number }> = []
  let text = ''

  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    nodes.push({ node, from: text.length })

    text += node.textContent ?? ''
  }

  return { nodes, text }
}

export const messageMatchRange = (row: HTMLElement, query: string) => {
  const { nodes, text } = textNodes(row)

  const match =
    phraseFinder(query)(text, lowerInPlace(text), () => foldInPlace(text)) ??
    messageHighlights(text, query)[0]

  const start = match && nodes.findLast(({ from }) => from <= match.start)
  const end = match && nodes.findLast(({ from }) => from < match.end)

  if (!match || !start || !end) {
    return undefined
  }

  const range = row.ownerDocument.createRange()

  range.setStart(start.node, match.start - start.from)

  range.setEnd(end.node, match.end - end.from)

  return range
}
