import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema, Virtualizer } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { isAtTimelineEnd } from '../timeline-scroll.ts'
import { canFoldThought } from './Thought.ts'

const Indices = Schema.Array(Schema.Natural)

const HistoryWindowProps = Schema.Struct({
  kind: Schema.Literals(['History', 'Latest', 'Steps']),
  count: Schema.Natural,
  keys: Schema.optionalKey(Schema.Array(Schema.String)),
  entries: Schema.optionalKey(Schema.Array(Indices)),
  candidates: Schema.optionalKey(Indices),
  firstStep: Schema.optionalKey(Schema.Natural),
})

type Props = typeof HistoryWindowProps.Type

const HistoryWindowMessage = UiSchema.TaggedEnum({
  ChangedWindow: { indices: Indices },
})

const estimate = { History: 200, Latest: 200, Steps: 28 }
const overscan = 4

const layout = ({ count, keys, kind }: Props): Virtualizer.Props => ({
  itemSize: estimate[kind],
  sizes: Array.from({ length: count }, () => estimate[kind]),
  overscan,
  count,
  keys,
})

const withEdges = (indices: ReadonlyArray<number>, { count }: Props) =>
  [...new Set([0, ...indices.filter((index) => index < count), count - 1])].sort((a, b) => a - b)

const initialWindow = ({ count, kind, candidates = [] }: Props) => {
  const size = Math.min(count, 12)
  const start = kind === 'History' ? count - size : 0

  return [
    ...Array.from({ length: size }, (_, i) => start + i),
    ...candidates.slice(0, overscan),
    ...candidates.slice(-overscan),
  ]
}

export const revealTurnEvent = 'harness:reveal-turn'
export const renderedTurnsEvent = 'harness:rendered-turns'

const rowsOf = (list: HTMLElement, indices: ReadonlyArray<number>) =>
  [...list.querySelectorAll<HTMLElement>(':scope > :not([hidden])')].flatMap((node, slot) => {
    const index = indices[slot]

    return index === undefined ? [] : [{ node, index }]
  })

type Row = ReturnType<typeof rowsOf>[number]

const hasControl = (node: HTMLElement) => {
  const thought = node.querySelector<HTMLElement>(':scope > .thought-text')

  return thought === null
    ? node.querySelector('button:enabled, a[href], [tabindex="0"]') !== null
    : canFoldThought(thought)
}

const tabOrder = () => {
  const skipped = new Set<number>()
  const offscreenStops = new Set<number>()
  let width = 0
  let order: Props['candidates']

  const inspect = ({ node, index }: Row, plan: Virtualizer.Plan) => {
    if (!hasControl(node)) {
      skipped.add(index)

      return
    }

    skipped.delete(index)

    if (!plan.items.includes(index)) {
      offscreenStops.add(index)
    }
  }

  const neighbors = (stops: ReadonlyArray<number>, from: number, direction: number) => {
    const indices: Array<number> = []

    for (let i = from; i >= 0 && i < stops.length && indices.length < overscan; i += direction) {
      const index = stops[i]

      if (index !== undefined && !skipped.has(index)) {
        indices.push(index)

        if (offscreenStops.has(index)) {
          break
        }
      }
    }

    return indices
  }

  return (
    rows: ReadonlyArray<Row>,
    candidates: Props['candidates'],
    model: Virtualizer.Model,
    plan: Virtualizer.Plan,
  ) => {
    if (!candidates?.length) {
      return []
    }

    if (order !== candidates || width !== model.width) {
      skipped.clear()

      order = candidates

      width = model.width
    }

    const retained: Array<number> = []

    offscreenStops.clear()

    for (const row of rows) {
      if (
        row.node.querySelector(
          ':is(.work-summary, .thought-fold, .prompt-fold)[aria-expanded="true"]',
        )
      ) {
        retained.push(row.index)
      }

      inspect(row, plan)
    }

    const at = model.focused === null ? -1 : candidates.indexOf(model.focused.index)

    if (at !== -1) {
      retained.push(...neighbors(candidates, at - 1, -1), ...neighbors(candidates, at + 1, 1))
    }

    retained.push(
      ...neighbors(candidates, 0, 1),
      ...neighbors(candidates, candidates.length - 1, -1),
    )

    return retained
  }
}

const measure = (rows: ReadonlyArray<Row>, props: Virtualizer.Props) =>
  rows.map(({ node, index }) => {
    const { top, height } = node.getBoundingClientRect()

    return { index, key: Virtualizer.keyOf(props, index), top, size: height, left: 0 }
  })

const spaceRows = (rows: ReadonlyArray<Row>, plan: Virtualizer.Plan) => {
  let next = 0

  for (const { node, index } of rows) {
    const omitted = index > next ? plan.offsetOf(index) - plan.offsetOf(next) : 0

    node.style.marginBlockStart = omitted > 0 ? `${omitted}px` : ''

    next = index + 1
  }
}

const anchorAt = (rows: ReadonlyArray<Row>, viewport: HTMLElement) => {
  const line = viewport.getBoundingClientRect().top
  const row = rows.find(({ node }) => node.getBoundingClientRect().bottom > line) ?? rows.at(-1)

  if (row === undefined || row.node.getBoundingClientRect().top > line + viewport.clientHeight) {
    return undefined
  }

  const { node } = row

  return { node, top: node.getBoundingClientRect().top - line, scroll: viewport.scrollTop }
}

const restoreAnchor = (anchor: ReturnType<typeof anchorAt>, viewport: HTMLElement) => {
  if (anchor?.node.isConnected) {
    const scrolled = viewport.scrollTop - anchor.scroll
    const top = anchor.node.getBoundingClientRect().top - viewport.getBoundingClientRect().top
    const delta = top + scrolled - anchor.top

    const readerScrolled = Math.abs(scrolled) < viewport.clientHeight && !isAtTimelineEnd(viewport)

    if (Math.abs(delta) >= 1 && (Math.abs(scrolled) < 1 || readerScrolled)) {
      viewport.scrollTop += delta
    }
  }
}

const TrackHistory = Mount.makeStream(
  'TrackHistory',
  { args: { ...HistoryWindowProps.fields, indices: Indices }, beforeCommit: true },
  (container: HTMLElement, initial, changes) =>
    Stream.callback<ReadonlyArray<number>>((queue) =>
      Effect.gen(function* () {
        if (!('closest' in container)) {
          return
        }

        const { kind } = initial
        const list = kind === 'Steps' ? container.querySelector('ol') : container

        if (list === null) {
          return
        }

        const external = kind === 'History' || kind === 'Latest'
        const viewport = external ? list.closest<HTMLElement>('.timeline') : list

        if (viewport === null) {
          return
        }

        const overflowAnchor = list.style.overflowAnchor

        list.style.overflowAnchor = 'none'

        let props = layout(initial)
        let model = Virtualizer.init(props)
        let plan = Virtualizer.plan(model, props)
        let rows: ReadonlyArray<Row> = []
        let current = initial
        let anchor: ReturnType<typeof anchorAt>
        let pinned: number | undefined
        const retain = tabOrder()

        const update = (message: Virtualizer.Message) => {
          model = Virtualizer.update(model, props, message).model

          plan = Virtualizer.plan(model, props)
        }

        const render = () => {
          const retained = retain(rows, current.candidates, model, plan)

          const indices = withEdges([...plan.items, ...retained, pinned ?? 0], current)

          if (
            indices.length === current.indices.length &&
            indices.every((i, n) => i === current.indices[n])
          ) {
            return
          }

          Queue.offerUnsafe(queue, indices)
        }

        const refreshWindow = (committed: boolean) => {
          anchor = anchorAt(rows, viewport)

          const start = external
            ? viewport.getBoundingClientRect().top - list.getBoundingClientRect().top
            : viewport.scrollTop

          const height = viewport.clientHeight

          if (height === 0) {
            return
          }

          if (
            height === model.height &&
            Virtualizer.within(plan.first, start) &&
            Virtualizer.within(plan.last, start + height - 1)
          ) {
            if (committed && current.candidates?.length) {
              render()
            }

            return
          }

          update(
            Virtualizer.Message.MovedViewport({
              start,
              height,
              anchor: null,
              atStart: start <= 0,
              atEnd: isAtTimelineEnd(viewport),
              overflowing: viewport.scrollHeight > height,
              length: viewport.scrollHeight,
              scrolled: null,
            }),
          )

          render()
        }

        const measured = (committed: boolean) => {
          if (list.clientWidth === 0) {
            return
          }

          update(
            Virtualizer.Message.MeasuredItems({
              epoch: plan.epoch,
              width: list.clientWidth,
              items: measure(rows, props),
            }),
          )

          spaceRows(rows, plan)

          restoreAnchor(anchor, viewport)

          refreshWindow(committed)
        }

        const focused = () => {
          const row = rows.find(({ node }) => node.contains(list.ownerDocument.activeElement))

          if (signal.aborted || model.focused?.index === row?.index) {
            return
          }

          update(
            row === undefined
              ? Virtualizer.Message.BlurredItems()
              : Virtualizer.Message.FocusedItem({
                  index: row.index,
                  key: Virtualizer.keyOf(props, row.index),
                }),
          )

          if (model.height > 0) {
            render()
          }
        }

        const reveal = (event: Event) => {
          if (!('detail' in event)) {
            return
          }

          const { detail } = event

          const index =
            typeof detail === 'number' && current.entries
              ? current.entries.findIndex((entries) => entries.includes(detail))
              : current.keys?.indexOf(String(detail))

          if (index === undefined || index < 0) {
            return
          }

          event.preventDefault()

          pinned = index

          render()
        }

        const controller = new AbortController()
        const { signal } = controller

        const resizes =
          typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => measured(false))

        const scrolled = () => {
          if (viewport.scrollTop !== anchor?.scroll) {
            refreshWindow(false)
          }
        }

        viewport.addEventListener('scroll', scrolled, { passive: true, signal })

        list.addEventListener('focusin', focused, { signal })

        list.addEventListener('focusout', () => queueMicrotask(focused), { signal })

        if (external) {
          viewport.addEventListener(revealTurnEvent, reveal, { signal })
        }

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            controller.abort()

            resizes?.disconnect()

            list.style.overflowAnchor = overflowAnchor

            for (const { node } of rows) {
              node.style.marginBlockStart = ''

              if (kind === 'Steps') {
                node.removeAttribute('aria-posinset')

                node.removeAttribute('aria-setsize')
              }
            }
          }),
        )

        yield* Stream.runForEach(changes, (args) =>
          Effect.sync(() => {
            if (args.count !== current.count || args.keys !== current.keys) {
              props = layout(args)

              plan = Virtualizer.plan(model, props)
            }

            current = args

            rows = rowsOf(list, args.indices)

            if (model.height === 0) {
              focused()
            }

            spaceRows(rows, plan)

            resizes?.disconnect()

            resizes?.observe(viewport)

            for (const { node, index } of rows) {
              resizes?.observe(node)

              if (kind === 'Steps') {
                node.setAttribute('aria-posinset', String(index + 1))

                node.setAttribute('aria-setsize', String(args.count))
              }
            }

            measured(true)

            if (external) {
              viewport.dispatchEvent(new Event(renderedTurnsEvent))
            }
          }),
        ).pipe(Effect.forkScoped({ startImmediately: true }))
      }),
    ),
)

const RememberSteps = Mount.makeStream(
  'RememberSteps',
  { args: { indices: Indices }, beforeCommit: true },
  (_node, _initial, changes) => Stream.map(changes, ({ indices }) => indices),
)

export const HistoryWindow = Html.component({
  name: 'HistoryWindow',
  props: HistoryWindowProps,
  model: Schema.Struct({ indices: Indices }),
  message: HistoryWindowMessage,
}).make({
  init: ($) => ({ indices: initialWindow($.props) }),
  update: {
    ChangedWindow: ($, { indices }) => $.evolve({ indices }),
  },
  parts: (p, model) => {
    const first = p.props.firstStep ?? 0
    const length = p.props.count - first
    const small = p.props.kind === 'Steps' && length <= 48

    const indices = small
      ? Array.from({ length }, (_, index) => first + index)
      : withEdges(model.indices, p.props)

    return {
      indices,
      list: p.part(['div', 'nav'], (element) => {
        if (small && !p.props.candidates?.length) {
          return element
        }

        const track = small ? RememberSteps({ indices }) : TrackHistory({ ...p.props, indices })

        return element.onMount(
          track.pipe(
            Mount.map((visible) => HistoryWindowMessage.ChangedWindow({ indices: visible })),
          ),
        )
      }),
    }
  },
})
