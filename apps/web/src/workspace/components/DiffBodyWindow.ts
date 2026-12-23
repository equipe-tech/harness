import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

const DiffBodyWindowModel = Schema.Struct({ resting: Schema.Boolean })

const DiffBodyWindowMessage = UiSchema.TaggedEnum({ ApproachedBody: {}, LeftBody: {} })

const TrackDiffBody = Mount.makeStream(
  'TrackDiffBody',
  {
    args: {
      resting: Schema.Boolean,
      retained: Schema.Boolean,
      size: Schema.Number,
    },
  },
  (body: HTMLElement, initial, changes) =>
    Stream.callback<typeof DiffBodyWindowMessage.Type>((queue) =>
      Effect.gen(function* () {
        let current = initial

        if (initial.resting) {
          body.style.blockSize = `${initial.size}px`
        }

        const keeps = () =>
          current.resting || current.retained || body.contains(body.ownerDocument.activeElement)

        const observed = (entries: ReadonlyArray<IntersectionObserverEntry>) => {
          if (entries.at(-1)?.isIntersecting === true) {
            Queue.offerUnsafe(queue, DiffBodyWindowMessage.ApproachedBody())

            return
          }

          const { height } = body.getBoundingClientRect()

          if (height > 0 && !keeps()) {
            body.style.blockSize = `${height}px`

            Queue.offerUnsafe(queue, DiffBodyWindowMessage.LeftBody())
          }
        }

        const observer = new IntersectionObserver(observed, {
          root: body.closest('.diff-scroll'),
          rootMargin: '100% 0px',
        })

        observer.observe(body)

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            observer.disconnect()
          }),
        )

        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            current = next

            if (!next.resting) {
              body.style.blockSize = ''
            }
          }),
        )
      }),
    ),
)

export const DiffBodyWindow = Html.component({
  name: 'DiffBodyWindow',
  props: Schema.Struct({
    size: Schema.Number,
    eager: Schema.Boolean,
    retained: Schema.Boolean,
  }),
  model: DiffBodyWindowModel,
  message: DiffBodyWindowMessage,
}).make({
  init: ($) => ({ resting: !$.props.eager }),
  update: {
    ApproachedBody: () => ({ resting: false }),
    LeftBody: () => ({ resting: true }),
  },
  parts: (p, model) => {
    const { size, retained } = p.props
    const resting = model.resting && !retained

    return {
      body: p.part('div', (element) => element.onMount(TrackDiffBody({ resting, retained, size }))),
      resting,
    }
  },
})
