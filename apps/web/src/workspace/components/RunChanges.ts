import type { RunId } from '@harness/contracts/ids'
import { ThreadId } from '@harness/contracts/ids'
import type { RunChange } from '@harness/contracts/run-changes'
import { Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { GetRunChanges } from '../../queries/GetRunChanges.ts'
import { counted } from '../count-label.ts'

export const SavedRunChanges = Html.component({
  name: 'SavedRunChanges',
  props: Schema.Struct({ id: ThreadId, revision: Schema.UndefinedOr(Schema.Natural) }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: {
    changes: {
      query: GetRunChanges,
      args: ({ props: { id, revision } }) =>
        revision === undefined ? undefined : { id, revision },
    },
  },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  parts: ({ queries }) => ({ changes: Option.getOrUndefined(AsyncResult.value(queries.changes)) }),
})

export const runChangesRow = <M>(
  h: Html.H<M>,
  { runId, files, additions, deletions, tooLarge }: RunChange,
  opened: ((runId: RunId) => M) | undefined,
) => {
  if (tooLarge) {
    return h.p
      .key(`changes-${runId}`)
      .class('run-changes-skipped')
      .children(
        'Changes not saved: over 256 MB of new data in the project folder. Add large build or cache folders to .gitignore.',
      )
  }

  const content = [
    icon(h, 'pen'),
    h.span.children(`${counted(files, 'file')} changed`),
    additions > 0 && h.span.class('diff-added').children(`+${additions}`),
    deletions > 0 && h.span.class('diff-removed').children(`−${deletions}`),
  ]

  return opened === undefined
    ? h.p.key(`changes-${runId}`).class('run-changes').children(content)
    : h.button
        .key(`changes-${runId}`)
        .class('run-changes', buttonClass({ variant: 'ghost', size: 'xs' }))
        .attrs({ type: 'button' })
        .on('click', opened(runId))
        .children(content)
}
