import { reducedMotion } from '../settings/window-appearance.ts'
import { renderedTurnsEvent, revealTurnEvent } from '../workspace/components/HistoryWindow.ts'
import { releaseFollow } from '../workspace/timeline-follow.ts'
import { contentPadding } from '../workspace/turns-in-view.ts'
import type { ReplySpeech } from './reply-speech.ts'
import { isText, shownReply, spokenPlace } from './shown-reply.ts'
import type { TextRange } from './speech-words.ts'
import { spokenWordAt } from './speech-words.ts'

type Away = 'Above' | 'Below'

type Reports = {
  readonly moved: (away: Away | null) => void
  readonly picked: (source: number) => void
}

const followPause = 3000

const hoverHold = 1500

const followBand = { top: 0.2, bottom: 0.8, target: 0.4 }

const scrollKeys = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])

const ownClicks =
  'a, button, input, textarea, select, summary, label, pre, [role="button"], [role="link"], [contenteditable="true"], .math-formula'

const highlightNames = ['read-aloud-block', 'read-aloud-word', 'read-aloud-hover'] as const

const paintedHighlights = () => {
  if (typeof Highlight !== 'function' || !('highlights' in CSS)) {
    return undefined
  }

  const [block, word, hover] = [new Highlight(), new Highlight(), new Highlight()]

  word.priority = 1

  hover.priority = 2

  return { block, word, hover }
}

const firstRect = (range: Range) => {
  const rect = range.getClientRects()[0] ?? range.getBoundingClientRect()

  return rect.width === 0 && rect.height === 0 ? undefined : rect
}

const readableArea = (timeline: HTMLElement) => {
  const { top, bottom } = timeline.getBoundingClientRect()
  const { start, end } = contentPadding(timeline)

  return { top: top + start, bottom: bottom - end, height: bottom - end - top - start }
}

type Area = ReturnType<typeof readableArea>

const centered = (rect: DOMRect, view: Area) =>
  rect.top >= view.top + view.height * followBand.top &&
  rect.bottom <= view.top + view.height * followBand.bottom

const plainClick = (event: MouseEvent) =>
  !event.defaultPrevented &&
  event.button === 0 &&
  event.detail < 2 &&
  !(event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) &&
  getSelection()?.isCollapsed !== false

const textUnder = ({ clientX, clientY }: MouseEvent) => {
  const caret = document.caretPositionFromPoint?.(clientX, clientY)

  return caret && isText(caret.offsetNode) && !caret.offsetNode.parentElement?.closest(ownClicks)
    ? { node: caret.offsetNode, offset: caret.offset }
    : undefined
}

const inside = ({ left, right, top, bottom }: DOMRect, { clientX, clientY }: MouseEvent) =>
  clientX >= left && clientX <= right && clientY >= top && clientY <= bottom

export const readingHighlight = (
  timeline: HTMLElement,
  entry: number,
  speech: ReplySpeech,
  reports: Reports,
  signal: AbortSignal,
) => {
  const highlights = paintedHighlights()
  let word: TextRange | null = null
  let current: Range | undefined
  let tinted: HTMLElement | undefined
  let scrolledAt = -Infinity
  let strayed = false
  let hoveredAt = -Infinity
  let returning = false
  let away: Away | null = null

  if (highlights !== undefined) {
    CSS.highlights.set('read-aloud-block', highlights.block)

    CSS.highlights.set('read-aloud-word', highlights.word)

    CSS.highlights.set('read-aloud-hover', highlights.hover)
  }

  const reply = () =>
    timeline.querySelector<HTMLElement>(`.message-assistant[data-entry="${entry}"] > .markdown`)

  const measure = () => {
    const next = direction()

    if (next !== away) {
      away = next

      reports.moved(away)
    }
  }

  const direction = (): Away | null => {
    if (word === null) {
      return null
    }

    if (!current?.startContainer.isConnected) {
      return away ?? 'Below'
    }

    const view = readableArea(timeline)
    const { top, bottom } = current.getBoundingClientRect()

    if (bottom < view.top) {
      return 'Above'
    }

    return top > view.bottom ? 'Below' : null
  }

  const held = (rect: DOMRect, view: Area) => {
    const now = performance.now()

    if (now - hoveredAt < hoverHold || now - scrolledAt < followPause) {
      return true
    }

    if (strayed && (rect.bottom < view.top || rect.top > view.bottom)) {
      return true
    }

    strayed = false

    return false
  }

  const follow = (forced: boolean) => {
    const rect = current && firstRect(current)

    if (rect === undefined) {
      return
    }

    const view = readableArea(timeline)

    if (centered(rect, view) || (!forced && held(rect, view))) {
      return
    }

    releaseFollow(timeline)

    timeline.scrollBy({
      top: rect.top - (view.top + view.height * followBand.target),
      behavior: reducedMotion(timeline.ownerDocument.documentElement) ? 'instant' : 'smooth',
    })
  }

  const clear = () => {
    highlights?.block.clear()

    highlights?.word.clear()

    tinted?.removeAttribute('data-read-aloud')

    tinted = undefined

    current = undefined
  }

  const tint = (formula: HTMLElement) => {
    tinted = formula

    formula.setAttribute('data-read-aloud', 'word')

    const range = timeline.ownerDocument.createRange()

    range.selectNode(formula)

    return range
  }

  const mark = (shown: HTMLElement, spokenWord: TextRange) => {
    const placed = shownReply(shown, speech)
    const place = spokenPlace(speech, spokenWord)
    const block = place.block && placed.rangeOf(place.block)
    const spoken = place.word && placed.rangeOf(place.word)
    const formula = place.formula === undefined ? undefined : placed.formula(place.formula)

    if (block !== undefined) {
      highlights?.block.add(block)
    }

    if (formula !== undefined) {
      return tint(formula)
    }

    if (spoken !== undefined) {
      highlights?.word.add(spoken)
    }

    return spoken ?? block
  }

  const paint = () => {
    clear()

    const shown = word === null ? null : reply()

    if (word !== null && shown !== null) {
      current = mark(shown, word)

      follow(returning)

      returning = false
    }

    measure()
  }

  const wordUnder = (event: MouseEvent) => {
    const shown = reply()
    const text = textUnder(event)

    if (text === undefined || !shown?.contains(text.node)) {
      return undefined
    }

    const { node, offset } = text
    const { start, end } = spokenWordAt(node.data, offset)
    const range = document.createRange()

    range.setStart(node, start)

    range.setEnd(node, end)

    return inside(range.getBoundingClientRect(), event) ? { range, node, start, shown } : undefined
  }

  const hover = (event: MouseEvent) => {
    const under = wordUnder(event)

    highlights?.hover.clear()

    hoveredAt = under === undefined ? -Infinity : performance.now()

    if (under !== undefined) {
      highlights?.hover.add(under.range)
    }
  }

  const pick = (event: MouseEvent) => {
    const under = plainClick(event) ? wordUnder(event) : undefined
    const source = under && shownReply(under.shown, speech).sourceAt(under.node, under.start)

    if (source !== undefined) {
      reports.picked(source)
    }
  }

  const scrolled = () => {
    scrolledAt = performance.now()

    strayed = true
  }

  const passive = { passive: true, signal }

  timeline.addEventListener('wheel', scrolled, passive)

  timeline.addEventListener('touchmove', scrolled, passive)

  timeline.addEventListener(
    'keydown',
    ({ key }) => {
      if (scrollKeys.has(key)) {
        scrolled()
      }
    },
    { signal },
  )

  timeline.addEventListener(
    'pointerdown',
    ({ target }) => {
      if (target === timeline) {
        scrolled()
      }
    },
    { signal },
  )

  timeline.addEventListener(
    'scroll',
    () => {
      highlights?.hover.clear()

      measure()
    },
    passive,
  )

  timeline.addEventListener('mousemove', hover, passive)

  timeline.addEventListener('click', pick, { signal })

  timeline.addEventListener(renderedTurnsEvent, paint, { signal })

  signal.addEventListener('abort', () => {
    clear()

    for (const name of highlightNames) {
      CSS.highlights?.delete(name)
    }
  })

  return {
    spoke: (spoken: TextRange | null) => {
      word = spoken

      paint()
    },
    comeBack: () => {
      scrolledAt = -Infinity

      strayed = false

      if (current?.startContainer.isConnected) {
        follow(true)

        return
      }

      returning = true

      timeline.dispatchEvent(new CustomEvent(revealTurnEvent, { detail: entry }))
    },
  }
}
