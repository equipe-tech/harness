import { Effect, Function, Schema, Stream } from 'effect'
import { Mount, UiSchema, Virtualizer } from 'effect/ui'
import { Html } from 'effect/ui/html'

const OptionWindowProps = Schema.Struct({
  count: Schema.Natural,
  active: Schema.Int,
  reveal: Schema.Int,
  optionSize: Schema.Natural,
  headings: Schema.optionalKey(Schema.Array(Schema.Natural)),
  headingSize: Schema.optionalKey(Schema.Natural),
})

const layout = Function.memoize(
  ({ count, optionSize, headings, headingSize }: typeof OptionWindowProps.Type) => {
    const props = { count, itemSize: optionSize, measure: false, initialCount: 20, overscan: 6 }

    if (headings === undefined || headingSize === undefined) {
      return props
    }

    const sizes = Array<number>(count).fill(optionSize)

    for (const heading of headings) {
      sizes[heading] = headingSize
    }

    return { ...props, sizes }
  },
)

const TrackOptions = Mount.makeStream(
  'TrackOptions',
  { args: { active: Schema.Int, first: Schema.Int, reveal: Schema.Int } },
  (list: HTMLElement, initial, changes) => {
    const reveal = changes.pipe(
      Stream.changesWith((previous, next) => previous.reveal === next.reveal),
      Stream.drop(initial.active > initial.first ? 0 : 1),
      Stream.tap(({ active, first }) =>
        Effect.sync(() => {
          if (active <= first) {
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

export const OptionWindow = Html.component({
  name: 'OptionWindow',
  props: OptionWindowProps,
  events: WindowEvents,
  model: Virtualizer.Model,
  message: Virtualizer.Message,
}).make({
  init: ($) => Virtualizer.init(layout($.props)),
  update: ($, message) => {
    const next = $.set(Virtualizer.update($.model, layout($.props), message).model)

    return message._tag === 'MovedViewport' &&
      message.start + message.height >= message.length - 120
      ? next.emit(WindowEvents.NearEnd())
      : next
  },
  parts: (p, model) => {
    const { active, headings, reveal } = p.props
    const first = headings?.[0] === 0 ? 1 : 0
    const focused = active < 0 ? null : { index: active, key: null }
    const plan = Virtualizer.plan({ ...model, focused }, layout(p.props))

    return {
      list: p.part('div', (element) => element.onMount(TrackOptions({ active, first, reveal }))),
      plan,
    }
  },
})
