import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

const foldedLines = 4

const ThoughtMessage = UiSchema.TaggedEnum({
  MeasuredLines: { lines: Schema.Number },
  ClickedFold: {},
})

const renderedLines = (node: HTMLElement) => {
  const leading = Number.parseFloat(getComputedStyle(node).lineHeight)

  return leading > 0 ? Math.round(node.scrollHeight / leading) : undefined
}

export const canFoldThought = (node: HTMLElement) => (renderedLines(node) ?? 0) > foldedLines

export const MeasureLines = Mount.makeStream(
  'MeasureLines',
  { args: { text: Schema.String } },
  (node: HTMLElement, _initial, changes) =>
    Stream.callback<number>((queue) =>
      Effect.gen(function* () {
        const report = () => {
          const lines = renderedLines(node)

          if (lines !== undefined) {
            Queue.offerUnsafe(queue, lines)
          }
        }

        const resizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(report)

        resizes?.observe(node)

        yield* Effect.addFinalizer(() => Effect.sync(() => resizes?.disconnect()))

        yield* Stream.runForEach(changes, () => Effect.sync(report)).pipe(Effect.forkScoped)
      }),
    ).pipe(Stream.changes),
)

export const Thought = Html.component({
  name: 'Thought',
  props: Schema.Struct({ text: Schema.String }),
  model: Schema.Struct({ lines: Schema.NullOr(Schema.Number), open: Schema.Boolean }),
  message: ThoughtMessage,
}).make({
  init: () => ({ lines: null, open: false }),
  update: {
    MeasuredLines: ($, { lines }) => $.evolve({ lines }),
    ClickedFold: ($) => $.evolve({ open: !$.model.open }),
  },
  view: (h, model) => {
    const folds = model.lines !== null && model.lines > foldedLines

    return h.li.class('step-thought').children(
      h.p
        .class('thought-text')
        .attr('data-folded', folds && !model.open ? '' : undefined)
        .onMount(
          MeasureLines({ text: h.props.text }).pipe(
            Mount.map((lines) => ThoughtMessage.MeasuredLines({ lines })),
          ),
        )
        .children(h.props.text),
      folds &&
        h.button
          .class('thought-fold')
          .attrs({ type: 'button', 'aria-expanded': model.open ? 'true' : 'false' })
          .on('click', ThoughtMessage.ClickedFold())
          .children(model.open ? 'Show less' : `Show all ${model.lines} lines`),
    )
  },
})
