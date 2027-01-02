import type { CapturedReply } from './citation-selection.ts'
import { isElement } from './reference-drag.ts'
import { clipBoxes, clippedBox, isBoxVisible } from './selection-placement.ts'
import type { Box } from './selection-placement.ts'

const textNodes = (range: Range) => {
  const { commonAncestorContainer: common } = range

  if (common.nodeType === 3) {
    return [common]
  }

  const walker = range.startContainer.ownerDocument?.createTreeWalker(common, NodeFilter.SHOW_TEXT)
  const nodes: Array<Node> = []

  for (let node = walker?.nextNode(); node; node = walker?.nextNode()) {
    if (range.intersectsNode(node)) {
      nodes.push(node)
    }
  }

  return nodes
}

const isTextVisible = (range: Range, node: Node, visible: Box, timeline: Element) => {
  const { parentElement } = node

  if (parentElement === null || getComputedStyle(parentElement).userSelect === 'none') {
    return false
  }

  const part = parentElement.ownerDocument.createRange()

  part.selectNodeContents(node)

  if (node === range.startContainer) {
    part.setStart(node, range.startOffset)
  }

  if (node === range.endContainer) {
    part.setEnd(node, range.endOffset)
  }

  if (part.toString().trim() === '') {
    return false
  }

  const lines = [...part.getClientRects()].filter((line) => isBoxVisible(line, [visible]))

  if (lines.length === 0) {
    return false
  }

  const clips = [visible, ...clipBoxes(parentElement, timeline)]

  return lines.some((line) => isBoxVisible(line, clips))
}

const shifted = ({ left, top, right, bottom }: Box, origin: Box): Box => ({
  left: left - origin.left,
  top: top - origin.top,
  right: right - origin.left,
  bottom: bottom - origin.top,
})

export const readableBox = (timeline: Element): Box => {
  const { left, top, right, bottom } = timeline.getBoundingClientRect()

  const composer = timeline.parentElement
    ?.querySelector(':scope > .composer-area')
    ?.getBoundingClientRect()

  return { left, top, right, bottom: Math.min(bottom, composer?.top ?? bottom) }
}

export const passagePlace = (
  sheet: Element,
  { source, range }: CapturedReply,
  releaseX: number | null,
  touchClearance: number,
) => {
  const timeline = source.closest('.timeline')

  if (timeline === null) {
    return undefined
  }

  const visible = readableBox(timeline)
  const selected = range.getBoundingClientRect()

  if (
    !isBoxVisible(selected, [visible]) ||
    !textNodes(range).some((node) => isTextVisible(range, node, visible, timeline))
  ) {
    return undefined
  }

  const common = range.commonAncestorContainer
  const holder = isElement(common) ? common : common.parentElement
  const origin = sheet.getBoundingClientRect()

  return {
    bounds: shifted(visible, origin),
    selection: shifted(clippedBox(selected, [visible, ...clipBoxes(holder, timeline)]), origin),
    anchorLeft: source.getBoundingClientRect().left - origin.left,
    releaseX: releaseX === null ? null : releaseX - origin.left,
    touchClearance,
  }
}
