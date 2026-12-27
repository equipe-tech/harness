import { Function, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { WorkDisplay } from '../../settings/preferences.ts'
import type { conversationPages } from '../conversation-pages.ts'
import { RunFoldChoice, RunFoldChoices } from '../run-folds.ts'
import type { RunFold } from '../run-folds.ts'

const RunFoldsMessage = UiSchema.TaggedEnum({
  ToggledRunFold: { sequence: Schema.Natural, choice: RunFoldChoice },
})

export const RunFolds = Html.component({
  name: 'RunFolds',
  model: Schema.Struct({ choices: RunFoldChoices }),
  message: RunFoldsMessage,
  shares: {
    schema: RunFoldChoices,
    value: ({ model }) => model.choices,
    receives: ['ToggledRunFold'],
  },
}).make({
  init: () => ({ choices: {} }),
  update: {
    ToggledRunFold: ($, { sequence, choice }) =>
      $.evolve({ choices: (choices) => ({ ...choices, [sequence]: choice }) }),
  },
  parts: (_parts, model) => ({ folds: { choices: model.choices } }),
})

const RunFoldRowProps = Schema.Struct({
  sequence: Schema.Natural,
  expanded: Schema.Boolean,
  title: Schema.String,
  detail: Schema.UndefinedOr(Schema.String),
  display: WorkDisplay,
})

const RunFoldRowMessage = UiSchema.TaggedEnum({ ClickedRunFold: {} })

const RunFoldRow = Html.component({
  name: 'RunFoldRow',
  props: RunFoldRowProps,
  model: Schema.Struct({}),
  reads: { choices: { owner: RunFolds } },
  message: RunFoldRowMessage,
}).make({
  init: () => ({}),
  update: {
    ClickedRunFold: ($) => {
      const { sequence, display, expanded } = $.props

      return $.send(
        RunFolds,
        RunFoldsMessage.ToggledRunFold({ sequence, choice: { display, expanded: !expanded } }),
      )
    },
  },
  view: (h) => {
    const { sequence, expanded, title, detail } = h.props

    return h.button
      .key(`fold-${sequence}`)
      .class('run-fold')
      .attrs({ type: 'button', 'aria-expanded': `${expanded}`, 'data-fold': String(sequence) })
      .on('click', RunFoldRowMessage.ClickedRunFold())
      .children(
        h.span
          .class('work-disclosure')
          .children(icon(h, expanded ? 'chevronDown' : 'chevronRight')),
        h.span
          .class('run-fold-label')
          .children(
            h.span.children(title),
            detail !== undefined && h.span.class('run-fold-detail').children(`· ${detail}`),
          ),
      )
  },
})

export const runFoldRow = <M>(
  h: Html.H<M>,
  { sequence, expanded, title, detail }: RunFold,
  display: WorkDisplay,
) =>
  RunFoldRow(h, {
    key: `fold-${sequence}`,
    props: { sequence, expanded, title, detail, display },
  })

export const RunFoldStates = Schema.Array(
  Schema.Struct({
    sequence: Schema.Natural,
    through: Schema.Natural,
    expanded: Schema.Boolean,
    live: Schema.optionalKey(Schema.Literal(true)),
  }),
)

type Pages = ReturnType<typeof conversationPages>

const foldsOf = Function.memoize(({ items }: Pages['history']) =>
  items.flatMap(({ rows }) =>
    rows.flatMap((row) =>
      row._tag === 'RunFold'
        ? [
            {
              sequence: row.sequence,
              through: row.through,
              expanded: row.expanded,
              ...(row.live && { live: row.live }),
            },
          ]
        : [],
    ),
  ),
)

export const shownFolds = ({ history, latest }: Pages) => {
  const folds = [...foldsOf(history), ...foldsOf(latest)]

  return folds.length > 0 ? { folds } : {}
}
