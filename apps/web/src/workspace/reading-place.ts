import { Effect, Stream } from 'effect'

import { anchorFollow } from './timeline-follow.ts'
import { isTimelineNavigating, timelineGlide } from './timeline-glide.ts'
import { isNearTimelineEnd } from './timeline-scroll.ts'

type Fold = {
  readonly sequence: number
  readonly through: number
  readonly expanded: boolean
}

type Seen = { readonly entry: number; readonly top: number }

type Focus = {
  readonly node: HTMLElement
  readonly fold: number | undefined
  readonly entry: number | undefined
  readonly control: number
}

type Wanted = {
  readonly selector: string
  readonly reveal: string | number
  readonly top: number | undefined
}

const focusable = 'button, a[href], [tabindex]'

const controls = (entry: HTMLElement) => [entry, ...entry.querySelectorAll<HTMLElement>(focusable)]

const foldPlace = (fold: number, top?: number): Wanted => ({
  selector: `[data-fold="${fold}"]`,
  reveal: `fold-${fold}`,
  top,
})

const entryPlace = (entry: number, top?: number): Wanted => ({
  selector: `[data-entry="${entry}"]`,
  reveal: entry,
  top,
})

const holding = (folds: ReadonlyArray<Fold>, entry: number | undefined) =>
  entry === undefined
    ? undefined
    : folds.find(({ sequence, through }) => sequence <= entry && entry <= through)

const keepReadingPlace = (
  timeline: HTMLElement,
  signal: AbortSignal,
  events: { readonly reveal: string; readonly rendered: string },
) => {
  let seen: ReadonlyArray<Seen> = []
  let focus: Focus | undefined
  let wanted: Wanted | undefined
  let pendingFocus: { place: Wanted; control: number } | undefined
  let latestTop: number | undefined

  const find = (selector: string) => timeline.querySelector<HTMLElement>(selector)
  const latestNode = () => find(':scope > .timeline-content > .turn-latest')
  const entryNode = (entry: number) => find(`[data-entry="${entry}"]`)

  const offsetOf = (node: HTMLElement) =>
    node.getBoundingClientRect().top - timeline.getBoundingClientRect().top

  const look = () => {
    const content = find(':scope > .timeline-content')

    const covered =
      content === null ? 0 : Number.parseFloat(getComputedStyle(content).paddingBottom)

    const height = timeline.clientHeight - covered
    const next: Array<Seen> = []

    for (const node of timeline.querySelectorAll<HTMLElement>('[data-entry]')) {
      const top = offsetOf(node)

      if (top >= height) {
        break
      }

      if (top + node.offsetHeight > 0) {
        next.push({ entry: Number(node.dataset['entry']), top })
      }
    }

    seen = next

    const latest = latestNode()

    latestTop = latest === null ? undefined : offsetOf(latest)
  }

  const showWanted = () => {
    if (wanted === undefined) {
      return
    }

    const node = find(wanted.selector)

    if (node === null) {
      timeline.dispatchEvent(new CustomEvent(events.reveal, { detail: wanted.reveal }))

      return
    }

    const top = wanted.top ?? Number.parseFloat(getComputedStyle(node).scrollMarginBlockStart)
    const from = timeline.scrollTop

    timeline.scrollTop += offsetOf(node) - top

    if (wanted.top !== undefined && !isNearTimelineEnd(timeline)) {
      anchorFollow(timeline)
    }

    const measuring = node.closest('[data-history-window]') !== null

    if (!measuring || Math.abs(timeline.scrollTop - from) < 1) {
      wanted = undefined
    }
  }

  const keepEntry = (folds: ReadonlyArray<Fold>) => {
    for (const { entry, top } of seen) {
      const node = entryNode(entry)

      if (node !== null && top + node.offsetHeight > 0) {
        timeline.scrollTop += offsetOf(node) - top

        return
      }
    }

    const [first] = seen

    if (first === undefined) {
      return
    }

    const fold = holding(folds, first.entry)

    wanted =
      fold?.expanded === false ? foldPlace(fold.sequence) : entryPlace(first.entry, first.top)
  }

  const keepLatestTurn = () => {
    const latest = latestNode()

    if (latest === null || latestTop === undefined) {
      return
    }

    if (latestTop < 0) {
      timeline.scrollTop = timeline.scrollHeight
    } else {
      timeline.scrollTop += offsetOf(latest) - latestTop
    }
  }

  const keepView = (folds: ReadonlyArray<Fold>) => {
    if (timeline.hasAttribute('data-following')) {
      keepLatestTurn()
    } else {
      keepEntry(folds)
    }
  }

  const restoreFocus = () => {
    const { activeElement, body } = timeline.ownerDocument

    if (pendingFocus === undefined || activeElement !== body) {
      return
    }

    const { place, control } = pendingFocus
    const row = find(place.selector)

    if (row !== null) {
      pendingFocus = undefined

      const target = controls(row)[control] ?? row

      target.focus({ preventScroll: true })
    }
  }

  const refocus = (folds: ReadonlyArray<Fold>) => {
    if (focus === undefined || focus.node.isConnected) {
      return
    }

    const { fold, entry, control } = focus
    const group = holding(folds, entry)
    const button = fold ?? (group?.expanded === false ? group.sequence : undefined)

    if (button !== undefined) {
      pendingFocus = { place: foldPlace(button), control: 0 }
    } else if (entry !== undefined) {
      pendingFocus = { place: entryPlace(entry), control }
    }

    restoreFocus()

    if (pendingFocus !== undefined) {
      timeline.dispatchEvent(new CustomEvent(events.reveal, { detail: pendingFocus.place.reveal }))
    }
  }

  timelineGlide(timeline, signal, () => {
    wanted = undefined
  })

  const within = (selector: string, event: Event) => {
    const path = new Set(event.composedPath())

    return [...timeline.querySelectorAll<HTMLElement>(selector)].findLast((node) => path.has(node))
  }

  timeline.ownerDocument.addEventListener(
    'click',
    (event) => {
      const row = within('[data-fold]', event)

      if (row !== undefined) {
        wanted = foldPlace(Number(row.dataset['fold']), offsetOf(row))
      }
    },
    { capture: true, signal },
  )

  timeline.ownerDocument.addEventListener(
    'focusin',
    (event) => {
      pendingFocus = undefined

      focus = undefined

      if (!event.composedPath().includes(timeline)) {
        return
      }

      const node = within(focusable, event)

      if (node === undefined) {
        return
      }

      const fold = within('[data-fold]', event)?.dataset['fold']
      const entry = within('[data-entry]', event)

      focus = {
        node,
        fold: fold === undefined ? undefined : Number(fold),
        entry: entry === undefined ? undefined : Number(entry.dataset['entry']),
        control: entry === undefined ? 0 : controls(entry).indexOf(node),
      }
    },
    { signal },
  )

  timeline.addEventListener(
    'focusout',
    () =>
      queueMicrotask(() => {
        if (focus?.node.isConnected && focus.node.ownerDocument.activeElement !== focus.node) {
          focus = undefined
        }
      }),
    { signal },
  )

  timeline.addEventListener('scroll', look, { passive: true, signal })

  timeline.addEventListener(events.rendered, showWanted, { signal })

  timeline.addEventListener(events.rendered, restoreFocus, { signal })

  const resizes = new ResizeObserver(() => {
    showWanted()

    look()
  })

  const content = find(':scope > .timeline-content')

  resizes.observe(timeline)

  if (content !== null) {
    resizes.observe(content)
  }

  signal.addEventListener('abort', () => resizes.disconnect())

  return (folds: ReadonlyArray<Fold>, sameTurn: boolean) => {
    if (wanted === undefined && sameTurn && !isTimelineNavigating(timeline)) {
      keepView(folds)
    }

    showWanted()

    refocus(folds)

    look()
  }
}

type Shown = { readonly turn: number; readonly folds?: ReadonlyArray<Fold> }

export const followReadingPlace = (
  timeline: HTMLElement,
  changes: Stream.Stream<Shown>,
  events: { readonly reveal: string; readonly rendered: string },
  showTurn: (turn: number) => void,
) =>
  Effect.gen(function* () {
    const listening = new AbortController()

    const restore =
      'querySelector' in timeline && typeof ResizeObserver !== 'undefined'
        ? keepReadingPlace(timeline, listening.signal, events)
        : undefined

    yield* Effect.addFinalizer(() => Effect.sync(() => listening.abort()))

    let turn: number | undefined

    yield* Stream.runForEach(changes, (next) =>
      Effect.sync(() => {
        const turned = next.turn !== turn

        turn = next.turn

        if (turned) {
          showTurn(turn)
        }

        restore?.(next.folds ?? [], !turned)
      }),
    )
  })
