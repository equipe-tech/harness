import { Effect } from 'effect'
import { Mount } from 'effect/ui'

import { reducedMotion } from '../settings/window-appearance.ts'

const gapMargin = 1.2
const shortestWrite = 300
const longestWrite = 1600
const slowestPace = 120
const openedLength = 400
const band = 8

const highlights = ['reply-hidden', 'reply-faint', 'reply-soft', 'reply-clear'] as const

export const writingPace = (remaining: number, gap: number) => {
  const duration = Math.min(longestWrite, Math.max(shortestWrite, gap * gapMargin))

  return Math.max(slowestPace, (remaining / duration) * 1000)
}

const fadeLength = band * (highlights.length - 1)

export const fadeBands = (written: number, total: number) =>
  highlights.map((name, index) => ({
    name,
    from: Math.max(0, Math.floor(written) - band * index),
    to: index === 0 ? total : Math.min(total, Math.floor(written) - band * (index - 1)),
  }))

type TextRun = { readonly node: Node; readonly from: number; readonly to: number }

const textRuns = (reply: HTMLElement) => {
  const walker = reply.ownerDocument.createTreeWalker(reply, NodeFilter.SHOW_TEXT)
  const runs: Array<TextRun> = []
  let total = 0

  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const { length } = node.nodeValue ?? ''

    runs.push({ node, from: total, to: total + length })

    total += length
  }

  return { runs, total }
}

const rangesOf = (runs: ReadonlyArray<TextRun>, from: number, to: number) =>
  runs.flatMap((run) => {
    const start = Math.max(from, run.from)
    const end = Math.min(to, run.to)

    if (start >= end) {
      return []
    }

    return [
      new StaticRange({
        startContainer: run.node,
        startOffset: start - run.from,
        endContainer: run.node,
        endOffset: end - run.from,
      }),
    ]
  })

const sharedHighlight = (name: string) => {
  const highlight = CSS.highlights.get(name) ?? new Highlight()

  CSS.highlights.set(name, highlight)

  return highlight
}

const revealReply = (reply: HTMLElement) => {
  let { runs, total } = textRuns(reply)
  let written = total > openedLength ? total + fadeLength : 0
  let received = performance.now()
  let pace = writingPace(total, 0)
  let last = received
  let frame = 0
  let painted: ReadonlyArray<{ readonly highlight: Highlight; readonly range: StaticRange }> = []

  const clear = () => {
    for (const { highlight, range } of painted) {
      highlight.delete(range)
    }

    painted = []
  }

  const paint = () => {
    clear()

    painted = fadeBands(written, total).flatMap(({ name, from, to }) => {
      const highlight = sharedHighlight(name)

      return rangesOf(runs, from, to).map((range) => {
        highlight.add(range)

        return { highlight, range }
      })
    })
  }

  const advance = (now: number) => {
    written += (pace * Math.max(0, now - last)) / 1000

    last = now

    paint()

    frame = written < total + fadeLength ? requestAnimationFrame(advance) : 0
  }

  const resume = () => {
    paint()

    if (frame === 0 && written < total + fadeLength) {
      last = performance.now()

      frame = requestAnimationFrame(advance)
    }
  }

  const changed = new MutationObserver(() => {
    const now = performance.now()
    const before = total
    const current = textRuns(reply)

    runs = current.runs

    total = current.total

    written = Math.min(written, total > before ? before : total + fadeLength)

    if (total > before) {
      pace = writingPace(total - written, now - received)

      received = now
    }

    resume()
  })

  changed.observe(reply, { childList: true, characterData: true, subtree: true })

  resume()

  return () => {
    changed.disconnect()

    cancelAnimationFrame(frame)

    clear()
  }
}

export const RevealReply = Mount.make('RevealReply', {}, (reply: HTMLElement) =>
  Effect.callback<never>(() => {
    const supported = typeof Highlight === 'function' && 'highlights' in CSS

    if (!supported || reducedMotion(reply.ownerDocument.documentElement)) {
      return
    }

    return Effect.sync(revealReply(reply))
  }),
)
