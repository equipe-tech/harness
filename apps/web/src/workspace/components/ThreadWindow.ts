import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema, Virtualizer } from 'effect/ui'
import { Html } from 'effect/ui/html'

const initialCount = 32
const initialRow = 32
const initialDetail = 16

const sidebarControls = '.thread-row, .project-row, .inline-rename-row, .activity-heading'

const surfaces = {
  Sidebar: { scroller: '.sidebar', row: sidebarControls, heading: sidebarControls },
  Inbox: { scroller: '.inbox-overview', row: '.inbox-row', heading: 'h2' },
}

const Surface = Schema.Literals(['Sidebar', 'Inbox'])

const ThreadWindowProps = Schema.Struct({
  surface: Surface,
  keys: Schema.Array(Schema.String),
  headings: Schema.Array(Schema.Number),
  detailed: Schema.Array(Schema.Number),
})

const ThreadWindowModel = Schema.Struct({
  row: Schema.Number,
  heading: Schema.Number,
  gap: Schema.Number,
  detail: Schema.Number,
  viewport: Virtualizer.Model,
})

const ThreadWindowMessage = UiSchema.TaggedEnum({
  MeasuredWindow: {
    row: Schema.Number,
    heading: Schema.Number,
    gap: Schema.Number,
    detail: Schema.Number,
    start: Schema.Number,
    height: Schema.Number,
    length: Schema.Number,
  },
  FocusedEntry: { key: Schema.NullOr(Schema.String) },
})

const layout = (
  { keys, headings, detailed }: typeof ThreadWindowProps.Type,
  {
    row,
    heading,
    gap,
    detail,
  }: Pick<typeof ThreadWindowModel.Type, 'row' | 'heading' | 'gap' | 'detail'>,
): Virtualizer.Props => {
  const props = { keys, itemSize: row, measure: false, overscan: 8, initialCount }

  if (headings.length < 2 && heading === row && detailed.length === 0) {
    return props
  }

  const sizes = Array<number>(keys.length).fill(row)

  for (const [section, index] of headings.entries()) {
    sizes[index] = section === 0 ? heading : heading + gap
  }

  for (const index of detailed) {
    sizes[index] = row + detail
  }

  return { ...props, sizes }
}

const heightOf = (list: HTMLElement, selector: string) =>
  list.querySelector(selector)?.getBoundingClientRect().height

const alertsHeight = (list: HTMLElement, row: number, detail: number) => {
  let extra = 0

  for (const alert of list.querySelectorAll('[role=alert]')) {
    const item = alert.parentElement
    const height = item?.getBoundingClientRect().height ?? row
    const detailed = item?.closest('.tree-row') ?? item?.querySelector('[data-detail]')
    const expected = detailed ? row + detail : row

    extra += Math.max(0, height - expected)
  }

  return extra
}

const windowSizes = (list: HTMLElement, surface: typeof Surface.Type) => {
  const selectors = surfaces[surface]
  const row = heightOf(list, selectors.row) || initialRow
  const heading = heightOf(list, selectors.heading) || row
  const style = getComputedStyle(list)
  const gap = Number.parseFloat(style.rowGap) || 0
  const detail = Number.parseFloat(style.getPropertyValue('--type-mini-leading')) || initialDetail

  return { row, heading, gap, detail, extra: alertsHeight(list, row, detail) }
}

const TrackThreadWindow = Mount.makeStream(
  'TrackThreadWindow',
  { args: { surface: Surface } },
  (list: HTMLElement, { surface }) =>
    Stream.callback<typeof ThreadWindowMessage.Type>((queue) =>
      Effect.gen(function* () {
        const scroller = list.closest<HTMLElement>(surfaces[surface].scroller)

        if (scroller === null) {
          return
        }

        let dimensions = windowSizes(list, surface)

        const report = () => {
          const height = scroller.clientHeight

          if (height === 0) {
            return
          }

          const { row, heading, gap, detail, extra } = dimensions
          const box = list.getBoundingClientRect()
          const start = scroller.getBoundingClientRect().top - box.top - extra

          Queue.offerUnsafe(
            queue,
            ThreadWindowMessage.MeasuredWindow({
              row,
              heading,
              gap,
              detail,
              start: Math.floor(start / row) * row,
              height: height + extra + row,
              length: box.height,
            }),
          )
        }

        const focus = () => {
          const entry = list.querySelector(':focus')?.closest('[data-window-key]')
          const key = entry?.getAttribute('data-window-key') ?? null

          Queue.offerUnsafe(queue, ThreadWindowMessage.FocusedEntry({ key }))
        }

        const listening = new AbortController()
        const { signal } = listening

        const resized = () => {
          dimensions = windowSizes(list, surface)

          report()
        }

        const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resized)

        scroller.addEventListener('scroll', report, { passive: true, signal })

        list.ownerDocument.addEventListener('focusin', focus, { signal })

        sizes?.observe(scroller)

        sizes?.observe(list)

        if (list.contains(list.ownerDocument.activeElement)) {
          focus()
        }

        report()

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            listening.abort()

            sizes?.disconnect()
          }),
        )
      }),
    ).pipe(Stream.changesWith(Schema.toEquivalence(ThreadWindowMessage))),
)

export const ThreadWindow = Html.component({
  name: 'ThreadWindow',
  props: ThreadWindowProps,
  model: ThreadWindowModel,
  message: ThreadWindowMessage,
}).make({
  init: ($) => ({
    row: initialRow,
    heading: initialRow,
    gap: 8,
    detail: initialDetail,
    viewport: Virtualizer.init({ itemSize: initialRow, keys: $.props.keys }),
  }),
  update: {
    MeasuredWindow: ($, dimensions) => {
      const { row, heading, gap, detail, start, height, length } = dimensions

      const moved = Virtualizer.Message.MovedViewport({
        start,
        height,
        length,
        anchor: { index: 0, key: null, offset: start },
        atStart: start <= 0,
        atEnd: start + height >= length,
        overflowing: length > height,
        scrolled: null,
      })

      return {
        row,
        heading,
        gap,
        detail,
        viewport: Virtualizer.update($.model.viewport, layout($.props, dimensions), moved).model,
      }
    },
    FocusedEntry: ($, { key }) => {
      const index = key === null ? -1 : $.props.keys.indexOf(key)

      const focus =
        index < 0
          ? Virtualizer.Message.BlurredItems()
          : Virtualizer.Message.FocusedItem({ key, index })

      return $.evolve({
        viewport: Virtualizer.update($.model.viewport, layout($.props, $.model), focus).model,
      })
    },
  },
  parts: (p, model) => {
    const { keys } = p.props
    const count = keys.length
    const small = count <= initialCount

    return {
      list: p.part(['div', 'ul'], (element) =>
        small ? element : element.onMount(TrackThreadWindow({ surface: p.props.surface })),
      ),
      items: small
        ? keys.map((_, index) => index)
        : Virtualizer.plan(model.viewport, layout(p.props, model)).items,
      row: model.row,
      heading: model.heading,
      gap: model.gap,
      detail: model.detail,
    }
  },
})
