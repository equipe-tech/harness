import { Schema } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { ColoredSources, HighlightCode } from '../code-highlight.ts'
import { finishedSources } from '../colored-code.ts'

const HighlightedDiffMessage = UiSchema.TaggedEnum({
  HighlightedHunks: { colored: ColoredSources },
})

export const HighlightedDiff = Html.component({
  name: 'HighlightedDiff',
  props: Schema.Struct({
    language: Schema.NullOr(Schema.String),
    sources: Schema.Array(Schema.String),
  }),
  model: Schema.Struct({ colored: ColoredSources }),
  message: HighlightedDiffMessage,
}).make({
  init: ({ props: { language, sources } }) => ({
    colored: (language === null ? undefined : finishedSources({ language, sources })) ?? [],
  }),
  update: {
    HighlightedHunks: ($, { colored }) =>
      colored.length === $.model.colored.length &&
      colored.every((code, index) => code === $.model.colored[index])
        ? $.model
        : $.evolve({ colored }),
  },
  parts: (p, { colored }) => ({
    table: p.part('table', (element) =>
      element.onMount(
        HighlightCode(p.props).pipe(
          Mount.map((result) => HighlightedDiffMessage.HighlightedHunks({ colored: result })),
        ),
      ),
    ),
    colored,
  }),
})
