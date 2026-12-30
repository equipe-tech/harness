import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, Virtualizer } from 'effect/ui'

import { isAtTimelineEnd } from '../timeline-scroll.ts'
import { anchorAt, restoreAnchor } from './history-anchor.ts'

const Keys = Schema.Array(Schema.String)

const Props = Schema.Struct({
  keys: Schema.declare(Schema.is(Keys), { toEquivalence: () => Object.is }),
  indices: Schema.Array(Schema.Natural),
  jump: Schema.Natural,
  hasOlder: Schema.Boolean,
  total: Schema.Natural,
})

type WindowProps = typeof Props.Type

type Row = { readonly index: number; readonly node: HTMLElement }

const threshold = 24

const layout = ({ keys }: WindowProps): Virtualizer.Props => ({
  keys,
  layout: 'absolute',
  itemSize: 72,
  sizes: keys.map(() => 72),
  overscan: 6,
  followEnd: { threshold },
})

const placedRows = (list: HTMLElement, indices: ReadonlyArray<number>): Array<Row> =>
  [...list.querySelectorAll<HTMLElement>(':scope > li')].flatMap((node, slot) => {
    const index = indices[slot]

    return index === undefined ? [] : [{ node, index }]
  })

const measured = (rows: ReadonlyArray<Row>, props: Virtualizer.Props) =>
  rows.map(({ node, index }) => ({
    index,
    key: Virtualizer.keyOf(props, index),
    size: node.getBoundingClientRect().height,
    top: 0,
    left: 0,
  }))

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
        let props = layout(initial)
        let model = Virtualizer.init(props)
        let rows: ReadonlyArray<Row> = []
        let anchor: ReturnType<typeof anchorAt>
        let top = 0
        let inset = 0
        let seen = initial.total
        let nearStart = false

        const update = (message: Virtualizer.Message) => {
          model = Virtualizer.update(model, props, message).model
        }

        const following = () => {
          const { scrollTop } = viewport

          if (scrollTop === top) {
            return model.atEnd
          }

          const returned =
            scrollTop > top && Virtualizer.same(scrollTop, model.length - model.height)

          return returned || isAtTimelineEnd(viewport, threshold)
        }

        const publish = (atEnd: boolean) => {
          const { clientHeight: height, scrollHeight: length, scrollTop } = viewport
          const edgeChanged = model.atEnd !== atEnd || (atEnd && seen !== current.total)

          top = scrollTop

          anchor = anchorAt(rows, viewport)

          update(
            Virtualizer.Message.MovedViewport({
              height,
              length,
              start: top - inset,
              anchor: null,
              atStart: top <= inset,
              atEnd,
              overflowing: length > height,
              scrolled: null,
            }),
          )

          const first = model.announced?.first ?? 0
          const near = current.hasOlder && first < 10
          const requested = near && !nearStart
          const { items } = Virtualizer.plan({ ...model, lead: 0 }, props)

          nearStart = near

          seen = current.total

          if (requested || edgeChanged || !sameRange(items, current.indices)) {
            const visible = items.flatMap((index) => current.keys[index] ?? [])

            Queue.offerUnsafe(queue, { visible, atEnd, first })
          }
        }

        const measure = (jump: boolean) => {
          const { clientHeight: height, scrollTop } = viewport
          const width = list.clientWidth

          if (!height || !width) {
            return
          }

          const follow = jump || model.height === 0 || following()
          const reading = scrollTop === top ? anchor : anchorAt(rows, viewport)

          update(
            Virtualizer.Message.MeasuredItems({
              width,
              epoch: model.epoch,
              items: measured(rows, props),
            }),
          )

          const plan = Virtualizer.plan(model, props)

          inset = Math.max(current.hasOlder ? 48 : 0, height - plan.total)

          const scrollRange = Math.round(inset + plan.total) - height

          list.style.height = `calc(100% + ${scrollRange}px)`

          for (const { node, index } of rows) {
            node.style.transform = `translateY(${inset + plan.offsetOf(index)}px)`
          }

          if (follow) {
            viewport.scrollTop = viewport.scrollHeight
          } else {
            restoreAnchor(reading, viewport)
          }

          publish(follow || isAtTimelineEnd(viewport))
        }

        const controller = new AbortController()
        const { signal } = controller
        const observer = new ResizeObserver(() => measure(false))

        const focused = () => {
          const row = rows.find(({ node }) => node.contains(list.ownerDocument.activeElement))

          if (signal.aborted || model.focused?.index === row?.index) {
            return
          }

          update(
            row
              ? Virtualizer.Message.FocusedItem({
                  index: row.index,
                  key: Virtualizer.keyOf(props, row.index),
                })
              : Virtualizer.Message.BlurredItems(),
          )

          publish(following())
        }

        const scroll = () => {
          if (top !== viewport.scrollTop) {
            publish(following())
          }
        }

        viewport.addEventListener('scroll', scroll, { signal, passive: true })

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

            if (next.keys !== current.keys) {
              props = layout(next)
            }

            current = next

            rows = placedRows(list, next.indices)

            observer.disconnect()

            observer.observe(viewport)

            for (const { node } of rows) {
              observer.observe(node)
            }

            measure(jump)
          }),
        ).pipe(Effect.forkScoped({ startImmediately: true }))
      }),
    ),
)
