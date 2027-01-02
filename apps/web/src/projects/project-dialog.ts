import { ThreadId } from '@harness/contracts/ids'
import { ProjectChoice } from '@harness/contracts/workspace-rpc'
import { UiSchema } from 'effect/ui'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { dialogFrame } from '#components/DialogFrame'

export const ProjectDialogEvents = UiSchema.TaggedEnum({
  Added: { project: ProjectChoice },
  Imported: { id: ThreadId },
  Closed: {},
})

type ProjectDialog<M, R> = {
  readonly key: string
  readonly viewportClass?: string
  readonly title: string
  readonly closed: M | undefined
  readonly body: View.Children<M, R>
  readonly status?: { readonly text: string; readonly alert: boolean } | undefined
  readonly actions: View.Children<M, R>
  readonly footer?: boolean
}

export const dialogButton = <M>(
  h: Html.H<M>,
  variant: 'primary' | 'ghost' | 'secondary',
  label: string,
  message: M,
  disabled = false,
) =>
  h.button
    .class(buttonClass({ variant }))
    .attr('type', 'button')
    .disabled(disabled)
    .on('click', message)
    .children(label)

export const inlineButton = <M>(
  h: Html.H<M>,
  variant: 'ghost' | 'secondary',
  label: string,
  message: M,
) =>
  h.button
    .class(buttonClass({ variant, size: 'xs' }))
    .attr('type', 'button')
    .on('click', message)
    .children(label)

export const projectDialog = <M, R = never>(h: Html.H<M>, frame: ProjectDialog<M, R>) =>
  dialogFrame(h, {
    key: frame.key,
    open: true,
    closed: frame.closed,
    pinned: frame.closed === undefined,
    viewportClass: frame.viewportClass,
    popup: (dialog) =>
      dialog.popup(h.div.class('dialog project-dialog')).children(
        h.div
          .class('dialog-header')
          .children(dialog.title(h.h2.class('dialog-title')).children(frame.title)),
        h.div.class('dialog-body').children(...frame.body),
        frame.footer !== false &&
          h.div.class('dialog-footer').children(
            h.p
              .class(frame.status?.alert === true ? 'dialog-status' : 'dialog-note')
              .attr('role', frame.status?.alert === true ? 'alert' : undefined)
              .children(frame.status?.text ?? ''),
            h.div.class('dialog-actions').children(...frame.actions),
          ),
      ),
  })
