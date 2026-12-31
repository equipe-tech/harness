import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, Virtualizer } from 'effect/ui'

import { isAtTimelineEnd } from '../timeline-scroll.ts'
import { anchorAt } from './history-anchor.ts'
import { roomRowOffsets } from './room-row-offsets.ts'

const Keys = Schema.Array(Schema.String)

const Props = Schema.Struct({
  keys: Schema.declare(Schema.is(Keys), { toEquivalence: () => Object.is }),
  prefix: Schema.Natural,
  indices: Schema.Array(Schema.Natural),
  jump: Schema.Natural,
  hasOlder: Schema.Boolean,
  total: Schema.Natural,
})

type Plan = ReturnType<ReturnType<typeof roomRowOffsets>['measure']>

type Viewport = { readonly height: number; readonly length: number; readonly atEnd: boolean }

type Row = { readonly index: number; readonly node: HTMLElement }

type Reading = ReturnType<typeof anchorAt>

type MeasureCause = 'Resize' | 'Jump' | 'History' | 'Start'

const threshold = 24

const pastStart = (top: number, inset: number) => top > 0 || inset < 0

const nearOriginalEnd = (top: number, end: number | undefined) =>
  end !== undefined && top > 0 && Math.abs(end - top) < threshold

const reachedBeforeShrink = (viewport: HTMLElement, previous: number, model: Viewport) =>
  viewport.scrollTop > previous &&
  viewport.clientHeight < model.height &&
  Virtualizer.same(viewport.scrollTop, model.length - model.height)

const acceptsEdgeKey = (event: KeyboardEvent) =>
  !event.defaultPrevented &&
  !event.isComposing &&
  !event.shiftKey &&
  !event.altKey &&
  !event.ctrlKey

const textTop = (node: HTMLElement) =>
  (node.querySelector('.room-text') ?? node).getBoundingClientRect().top

const anchoredInset = (reading: Reading, rows: ReadonlyArray<Row>, plan: Plan) => {
  const row = rows.find(({ node }) => node === reading?.node)

  if (!reading || !row) {
    return undefined
  }

  const text = textTop(row.node) - row.node.getBoundingClientRect().top

  return reading.scroll + reading.top - text - plan.offsetOf(row.index)
}

const placedRows = (list: HTMLElement, indices: ReadonlyArray<number>): Array<Row> =>
  [...list.querySelectorAll<HTMLElement>(':scope > li')].flatMap((node, slot) => {
    const index = indices[slot]

    return index === undefined ? [] : [{ node, index }]
  })

const sameRange = (indices: ReadonlyArray<number>, next: ReadonlyArray<number>) =>
  indices.length === next.length && indices.every((index, i) => index === next[i])

export const RoomLogWindow = Mount.makeStream(
  'RoomLogWindow',
  { args: Props.fields, beforeCommit: true },
  (list: HTMLElement, initial, changes) =>
    Stream.callback<{
      readonly visible: ReadonlyArray<string>
      readonly atEnd: boolean
      readonly first: number
    }>((queue) =>
      Effect.gen(function* () {
        const viewport = list.parentElement

        if (!viewport || typeof ResizeObserver === 'undefined') {
          return
        }

        let current = initial
        const offsets = roomRowOffsets()
        let model: Viewport = { height: 0, length: 0, atEnd: false }
        let position: { index: number; key: string; offset: number } | undefined
        let focus = -1
        let rows: ReadonlyArray<Row> = []
        let anchor: Reading
        let top = 0
        let inset = 0
        let seen = initial.total
        let nearStart = false
        let scrolling: { readonly end: number | undefined; measured: boolean } | undefined

        const trackScroll = () => {
          const { scrollTop } = viewport

          if (scrollTop === top) {
            return model.atEnd
          }

          if ('onscrollend' in viewport) {
            scrolling ??= {
              end: model.atEnd ? model.length - model.height : undefined,
              measured: false,
            }
          }

          if (scrollTop <= 0) {
            return isAtTimelineEnd(viewport)
          }

          return (
            isAtTimelineEnd(viewport, threshold) ||
            nearOriginalEnd(scrollTop, scrolling?.end) ||
            reachedBeforeShrink(viewport, top, model)
          )
        }

        const publish = (atEnd: boolean) => {
          const { clientHeight: height, scrollHeight: length, scrollTop } = viewport
          const edgeChanged = model.atEnd !== atEnd || (atEnd && seen !== current.total)

          top = scrollTop

          anchor = anchorAt(rows, viewport, textTop)

          model = { height, length, atEnd }

          const { first, items, offset } = offsets.range(top - inset, height, focus)
          const key = current.keys[first]

          position = key ? { index: first, key, offset } : undefined

          const near = current.hasOlder && first < 10
          const requested = near && !nearStart

          nearStart = near

          seen = current.total

          if (requested || edgeChanged || !sameRange(items, current.indices)) {
            const visible = items.flatMap((index) => current.keys[index] ?? [])

            Queue.offerUnsafe(queue, { visible, atEnd, first })
          }
        }

        const readingAt = (scrollTop: number, cause: MeasureCause) => {
          if (cause === 'History') {
            return anchor
          }

          if (!pastStart(scrollTop, inset)) {
            return undefined
          }

          if (scrollTop === top) {
            return anchor
          }

          const placed = rows.filter(({ node }) => node.style.transform !== '')

          return anchorAt(placed, viewport, textTop)
        }

        const scrollIntent = (scrollTop: number, cause: MeasureCause) => {
          if (cause === 'Jump' || cause === 'Start') {
            scrolling = undefined

            return { follow: cause === 'Jump', reading: undefined }
          }

          const follow = model.height === 0 || trackScroll()

          return { follow, reading: readingAt(scrollTop, cause) }
        }

        const positionInset = (cause: MeasureCause, plan: Plan) => {
          if (!position) {
            return undefined
          }

          if (cause !== 'History') {
            return cause === 'Resize' &&
              pastStart(top, inset) &&
              current.keys[position.index] === position.key
              ? top - plan.offsetOf(position.index) - position.offset
              : undefined
          }

          const index = current.keys.indexOf(position.key)

          return index < 0 ? top : top - plan.offsetOf(index) - position.offset
        }

        const place = (height: number, width: number, reading: Reading, cause: MeasureCause) => {
          const plan = offsets.measure(current, width, rows)
          const natural = Math.max(current.hasOlder ? 48 : 0, height - plan.total)

          const offset = anchoredInset(reading, rows, plan) ?? positionInset(cause, plan)

          if (scrolling) {
            scrolling.measured = true

            const limit = Math.max(natural, reading?.scroll ?? top)

            inset = Math.max(height - plan.total, Math.min(offset ?? inset, limit))
          } else {
            inset = natural
          }

          const scrollRange = Math.round(inset + plan.total) - height

          list.style.height = `calc(100% + ${scrollRange}px)`

          for (const { node, index } of rows) {
            node.style.transform = `translateY(${inset + plan.offsetOf(index)}px)`
          }

          return offset === undefined ? 0 : inset - offset
        }

        const measure = (cause: MeasureCause) => {
          const { clientHeight: height, scrollTop } = viewport
          const width = list.clientWidth

          if (!height || !width) {
            return
          }

          const { follow, reading } = scrollIntent(scrollTop, cause)

          const correction = place(height, width, reading, cause)

          if (!scrolling) {
            if (follow) {
              viewport.scrollTop = viewport.scrollHeight
            } else if (Math.abs(correction) >= 1) {
              viewport.scrollTop = scrollTop + correction
            }
          }

          publish(follow || isAtTimelineEnd(viewport))
        }

        const controller = new AbortController()
        const { signal } = controller
        const observer = new ResizeObserver(() => measure('Resize'))

        const focused = () => {
          const row = rows.find(({ node }) => node.contains(list.ownerDocument.activeElement))

          if (signal.aborted || focus === (row?.index ?? -1)) {
            return
          }

          focus = row?.index ?? -1

          publish(trackScroll())
        }

        const scroll = () => {
          if (top !== viewport.scrollTop) {
            publish(trackScroll())
          }
        }

        const settled = () => {
          scroll()

          const needsPlacement = scrolling?.measured

          scrolling = undefined

          if (needsPlacement) {
            measure('Resize')
          }
        }

        const toEdge = (event: KeyboardEvent) => {
          if (!acceptsEdgeKey(event)) {
            return
          }

          if (event.key === 'Home' || (event.metaKey && event.key === 'ArrowUp')) {
            event.preventDefault()

            viewport.scrollTop = 0

            measure('Start')
          } else if (event.key === 'End' || (event.metaKey && event.key === 'ArrowDown')) {
            event.preventDefault()

            measure('Jump')
          }
        }

        viewport.addEventListener('keydown', toEdge, { signal })

        viewport.addEventListener('scroll', scroll, { signal, passive: true })

        viewport.addEventListener('scrollend', settled, { signal })

        list.addEventListener('focusin', focused, { signal })

        list.addEventListener('focusout', () => queueMicrotask(focused), { signal })

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            controller.abort()

            observer.disconnect()
          }),
        )

        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            const jump = next.jump !== current.jump
            const historyChanged = next.keys[0] !== current.keys[0]

            const focusedKey = current.keys[focus]

            if (focusedKey && next.keys[focus] !== focusedKey) {
              focus = next.keys.indexOf(focusedKey)
            }

            current = next

            rows = placedRows(list, next.indices)

            observer.disconnect()

            observer.observe(viewport)

            for (const { node } of rows) {
              observer.observe(node)
            }

            measure(jump ? 'Jump' : historyChanged ? 'History' : 'Resize')
          }),
        ).pipe(Effect.forkScoped({ startImmediately: true }))
      }),
    ),
)
