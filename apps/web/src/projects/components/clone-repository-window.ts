import { Effect, Schema, Stream } from 'effect'
import { Mount, UiSchema, Virtualizer } from 'effect/ui'
import { Html } from 'effect/ui/html'

const layout = (count: number) => ({
  count,
  itemSize: 40,
  measure: false,
  initialCount: 12,
  overscan: 6,
})

const TrackRepositories = Mount.makeStream(
  'TrackRepositories',
  { args: { active: Schema.Int } },
  (list: HTMLElement, initial, changes) => {
    const reveal = changes.pipe(
      Stream.drop(initial.active > 0 ? 0 : 1),
      Stream.tap(({ active }) =>
        Effect.sync(() => {
          if (active <= 0) {
            list.scrollTop = 0
          } else {
            list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
          }
        }),
      ),
    )

    return Stream.fromEventListener(list, 'scroll', { passive: true }).pipe(
      Stream.merge(reveal),
      Stream.map(() => {
        const { scrollTop: start, clientHeight: height, scrollHeight: length } = list

        return Virtualizer.Message.MovedViewport({
          start,
          height,
          length,
          anchor: null,
          atStart: start <= 0,
          atEnd: start + height >= length,
          overflowing: length > height,
          scrolled: null,
        })
      }),
      Stream.changesWith(
        (a, b) => a.start === b.start && a.height === b.height && a.length === b.length,
      ),
    )
  },
)

const WindowEvents = UiSchema.TaggedEnum({ NearEnd: {} })

export const CloneRepositoryWindow = Html.component({
  name: 'CloneRepositoryWindow',
  props: Schema.Struct({ count: Schema.Natural, active: Schema.Int }),
  events: WindowEvents,
  model: Virtualizer.Model,
  message: Virtualizer.Message,
}).make({
  init: ($) => Virtualizer.init(layout($.props.count)),
  update: ($, message) => {
    const next = $.set(Virtualizer.update($.model, layout($.props.count), message).model)

    return message._tag === 'MovedViewport' &&
      message.start + message.height >= message.length - 120
      ? next.emit(WindowEvents.NearEnd())
      : next
  },
  parts: (p, model) => {
    const { count, active } = p.props
    const focused = active < 0 ? null : { index: active, key: null }
    const plan = Virtualizer.plan({ ...model, focused }, layout(count))

    return {
      list: p.part('div', (element) => element.onMount(TrackRepositories({ active }))),
      plan,
    }
  },
})
