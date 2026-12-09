import { ProjectChoice } from '@harness/contracts/workspace-rpc'
import { UiSchema } from 'effect/ui'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { Dialog } from 'effect/ui/kit'

export const ProjectDialogEvents = UiSchema.TaggedEnum({
  Added: { project: ProjectChoice },
  Closed: {},
})

type ProjectDialog<M, R> = {
  readonly key: string
  readonly title: string
  readonly description?: string
  readonly closed: M | undefined
  readonly body: View.Children<M, R>
  readonly status?: { readonly text: string; readonly alert: boolean } | undefined
  readonly actions: View.Children<M, R>
}

export const projectDialog = <M, R = never>(h: Html.H<M>, frame: ProjectDialog<M, R>) =>
  Dialog(h, {
    key: frame.key,
    props: { open: true, disablePointerDismissal: frame.closed === undefined },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => frame.closed,
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class('dialog-host').children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('dialog-backdrop')),
          dialog.viewport(h.div.class('dialog-viewport')).children(
            dialog.popup(h.div.class('dialog project-dialog')).children(
              h.div
                .class('dialog-header')
                .children(
                  dialog.title(h.h2.class('dialog-title')).children(frame.title),
                  frame.description !== undefined &&
                    dialog.description(h.p.class('dialog-description')).children(frame.description),
                ),
              h.div.class('dialog-body').children(...frame.body),
              h.div.class('dialog-footer').children(
                h.p
                  .class(frame.status?.alert === true ? 'dialog-status' : 'dialog-note')
                  .attr('role', frame.status?.alert === true ? 'alert' : undefined)
                  .children(frame.status?.text ?? ''),
                h.div.class('dialog-actions').children(...frame.actions),
              ),
            ),
          ),
        ),
      ),
  })
