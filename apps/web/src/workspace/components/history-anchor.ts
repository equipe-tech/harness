import { isAtTimelineEnd } from '../timeline-scroll.ts'

const corrections = new WeakMap<HTMLElement, number>()

const correctionsOf = (viewport: HTMLElement) => corrections.get(viewport) ?? 0

const rowTop = (node: HTMLElement) => node.getBoundingClientRect().top

export const anchorAt = (
  rows: ReadonlyArray<{ readonly node: HTMLElement }>,
  viewport: HTMLElement,
  measureTop = rowTop,
) => {
  const line = viewport.getBoundingClientRect().top
  const row = rows.find(({ node }) => node.getBoundingClientRect().bottom > line) ?? rows.at(-1)

  if (row === undefined || row.node.getBoundingClientRect().top > line + viewport.clientHeight) {
    return undefined
  }

  const { node } = row

  return {
    node,
    measureTop,
    top: measureTop(node) - line,
    scroll: viewport.scrollTop,
    corrections: correctionsOf(viewport),
  }
}

export const restoreAnchor = (anchor: ReturnType<typeof anchorAt>, viewport: HTMLElement) => {
  if (anchor?.node.isConnected && anchor.corrections === correctionsOf(viewport)) {
    const scrolled = viewport.scrollTop - anchor.scroll
    const top = anchor.measureTop(anchor.node) - viewport.getBoundingClientRect().top
    const delta = top + scrolled - anchor.top

    const readerScrolled =
      Math.abs(top - anchor.top) >= 1 &&
      Math.abs(scrolled) < viewport.clientHeight &&
      !isAtTimelineEnd(viewport)

    if (Math.abs(delta) >= 1 && (Math.abs(scrolled) < 1 || readerScrolled)) {
      viewport.scrollTop += delta

      corrections.set(viewport, anchor.corrections + 1)
    }
  }
}
