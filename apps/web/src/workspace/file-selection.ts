import { selectedLines } from './file-excerpt.ts'
import { clipBoxes, clippedBox, isBoxVisible, shiftedBox } from './selection-placement.ts'

export const fileTextClass = 'message-file-text'

const fileRange = (pre: HTMLElement, selected: Range) => {
  const range = selected.cloneRange()

  if (!pre.contains(range.startContainer)) {
    range.setStart(pre, 0)
  }

  if (!pre.contains(range.endContainer)) {
    range.setEnd(pre, pre.childNodes.length)
  }

  return range
}

export const selectedFileText = (host: Element) => {
  const pre = host.querySelector<HTMLElement>(`.${fileTextClass}`)
  const selection = host.ownerDocument.getSelection()

  if (pre === null || selection === null || selection.isCollapsed || selection.rangeCount !== 1) {
    return undefined
  }

  const selected = selection.getRangeAt(0)

  if (!selected.intersectsNode(pre)) {
    return undefined
  }

  const range = fileRange(pre, selected)
  const before = range.cloneRange()

  before.setStart(pre, 0)

  before.setEnd(range.startContainer, range.startOffset)

  const start = before.toString().length

  const lines = selectedLines(pre.textContent, start, start + range.toString().length)

  return lines && { pre, range, lines }
}

export const fileSelectionPlace = (
  container: Element,
  { pre, range }: { readonly pre: Element; readonly range: Range },
  releaseX: number | null,
  touchClearance: number,
) => {
  const origin = container.getBoundingClientRect()
  const clips = [origin, ...clipBoxes(pre, container)]
  const selected = range.getBoundingClientRect()

  if (!isBoxVisible(selected, clips)) {
    return undefined
  }

  const selection = clippedBox(selected, clips)

  return {
    bounds: shiftedBox(clippedBox(origin, clips), origin),
    selection: shiftedBox(selection, origin),
    anchorLeft: selection.left - origin.left,
    releaseX: releaseX === null ? null : releaseX - origin.left,
    touchClearance,
  }
}
