import type { ThreadId } from '@harness/contracts/ids'
import type { Html } from 'effect/ui/html'

import type { DockedPreview, dockedPreview } from '../worker-panel.ts'
import { visualPreview } from './VisualPreview.ts'

export type ShownPreview = NonNullable<ReturnType<typeof dockedPreview>>

export const previewPanel = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  { preview, question, option }: ShownPreview,
  picked: (preview: DockedPreview) => M,
) =>
  h.div.class('preview-panel').children(
    h.div
      .class('question-tab-list preview-options')
      .attrs({ role: 'group', 'aria-label': question.question })
      .children(
        question.options.map(({ label }) =>
          h.button
            .key(label)
            .class('question-tab')
            .attrs({ type: 'button', 'aria-pressed': `${label === option.label}` })
            .on('click', picked({ ...preview, option: label }))
            .children(label),
        ),
      ),
    option.preview === undefined
      ? h.p.class('option-preview option-preview-none').children('No preview')
      : visualPreview(h, thread, `docked-${option.label}`, option.preview),
  )
