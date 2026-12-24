import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema, Virtualizer } from 'effect/ui'
import { Html } from 'effect/ui/html'

const initialCount = 32
const initialRow = 32
const initialDetail = 16

const SidebarWindowProps = Schema.Struct({
  keys: Schema.Array(Schema.String),
  headings: Schema.Array(Schema.Number),
  detailed: Schema.Array(Schema.Number),
})

const SidebarWindowModel = Schema.Struct({
  row: Schema.Number,
  gap: Schema.Number,
  detail: Schema.Number,
  viewport: Virtualizer.Model,
})

const SidebarWindowMessage = UiSchema.TaggedEnum({
  MeasuredSidebar: {
    row: Schema.Number,
    gap: Schema.Number,
    detail: Schema.Number,
    start: Schema.Number,
    height: Schema.Number,
    length: Schema.Number,
  },
  FocusedEntry: { key: Schema.NullOr(Schema.String) },
})

const layout = (
  { keys, headings, detailed }: typeof SidebarWindowProps.Type,
  { row, gap, detail }: Pick<typeof SidebarWindowModel.Type, 'row' | 'gap' | 'detail'>,
): Virtualizer.Props => {
  const props = { keys, itemSize: row, measure: false, overscan: 8, initialCount }

  if (headings.length < 2 && detailed.length === 0) {
    return props
  }

  const sizes = Array<number>(keys.length).fill(row)

  for (const heading of headings.slice(1)) {
    sizes[heading] = row + gap
  }

  for (const index of detailed) {
    sizes[index] = row + detail
  }

  return { ...props, sizes }
}

const sidebarSizes = (list: HTMLElement) => {
  const control = list.querySelector(
    '.thread-row, .project-row, .inline-rename-row, .activity-heading',
  )

  const row = control?.getBoundingClientRect().height || initialRow
  const style = getComputedStyle(list)
  const gap = Number.parseFloat(style.rowGap) || 0
  const detail = Number.parseFloat(style.getPropertyValue('--type-mini-leading')) || initialDetail
  let extra = 0

  for (const alert of list.querySelectorAll('[role=alert]')) {
    const item = alert.parentElement
    const height = item?.getBoundingClientRect().height ?? row
    const expected = item?.querySelector('[data-detail]') ? row + detail : row

    extra += Math.max(0, height - expected)
  }

  return { row, gap, detail, extra }
}

const TrackSidebar = Mount.makeStream('TrackSidebar', {}, (list: HTMLElement) =>
  Stream.callback<typeof SidebarWindowMessage.Type>((queue) =>
    Effect.gen(function* () {
      const sidebar = list.closest<HTMLElement>('.sidebar')

      if (sidebar === null) {
        return
      }

      let dimensions = sidebarSizes(list)

      const report = () => {
        const height = sidebar.clientHeight

        if (height === 0) {
          return
        }

        const { row, gap, detail, extra } = dimensions
        const box = list.getBoundingClientRect()
        const start = sidebar.getBoundingClientRect().top - box.top - extra

        Queue.offerUnsafe(
          queue,
          SidebarWindowMessage.MeasuredSidebar({
            row,
            gap,
            detail,
            start: Math.floor(start / row) * row,
            height: height + extra + row,
            length: box.height,
          }),
        )
      }

      const focus = () => {
        const entry = list.querySelector(':focus')?.closest('[data-sidebar-key]')
        const key = entry?.getAttribute('data-sidebar-key') ?? null

        Queue.offerUnsafe(queue, SidebarWindowMessage.FocusedEntry({ key }))
      }

      const listening = new AbortController()
      const { signal } = listening

      const resized = () => {
        dimensions = sidebarSizes(list)

        report()
      }

      const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resized)

      sidebar.addEventListener('scroll', report, { passive: true, signal })

      list.ownerDocument.addEventListener('focusin', focus, { signal })

      sizes?.observe(sidebar)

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
  ).pipe(Stream.changesWith(Schema.toEquivalence(SidebarWindowMessage))),
)

export const SidebarWindow = Html.component({
  name: 'SidebarWindow',
  props: SidebarWindowProps,
  model: SidebarWindowModel,
  message: SidebarWindowMessage,
}).make({
  init: ($) => ({
    row: initialRow,
    gap: 8,
    detail: initialDetail,
    viewport: Virtualizer.init({ itemSize: initialRow, keys: $.props.keys }),
  }),
  update: {
    MeasuredSidebar: ($, dimensions) => {
      const { row, gap, detail, start, height, length } = dimensions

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
      list: p.part(['div', 'ul'], (element) => (small ? element : element.onMount(TrackSidebar()))),
      items: small
        ? keys.map((_, index) => index)
        : Virtualizer.plan(model.viewport, layout(p.props, model)).items,
      row: model.row,
      gap: model.gap,
      detail: model.detail,
    }
  },
})
