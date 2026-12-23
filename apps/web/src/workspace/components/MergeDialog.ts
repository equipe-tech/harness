import type { MergeMethod } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'
import { AlertDialog, RadioGroup } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'

import type { MergePrompt } from '../pull-request-state.ts'

type MergeDialog = {
  readonly prompt: MergePrompt | null
  readonly methods: ReadonlyArray<MergeMethod>
  readonly allowed: boolean
  readonly current: boolean
  readonly leftBehind: boolean
  readonly offline: boolean
}

type MergeDialogActions<M> = {
  readonly closed: M
  readonly confirmed: M
  readonly reviewed: M
  readonly picked: (method: MergeMethod) => M
}

const methodNames: Record<MergeMethod, string> = {
  Merge: 'Merge commit',
  Squash: 'Squash',
  Rebase: 'Rebase',
}

const asked = ({ queued }: MergePrompt) =>
  queued ? 'Add to the merge queue?' : 'Merge pull request?'

const described = ({ queued, base, target }: MergePrompt) =>
  queued ? `#${target.number} joins the queue of ${base}.` : `#${target.number} lands in ${base}.`

const confirmLabel = ({ queued, sending }: MergePrompt) => {
  if (sending) {
    return 'Merging…'
  }

  return queued ? 'Add to queue' : 'Merge'
}

const methodChoice = <M>(
  h: Html.H<M>,
  { prompt, methods }: MergeDialog & { readonly prompt: MergePrompt },
  actions: MergeDialogActions<M>,
) =>
  !prompt.queued &&
  prompt.method !== null &&
  methods.length > 1 &&
  RadioGroup(h, {
    key: 'merge-method',
    props: { value: prompt.method, items: methods.map((value) => ({ value })) },
    onEmit: {
      Picked: ({ value }) => {
        const picked = methods.find((method) => method === value)

        return picked === undefined ? undefined : actions.picked(picked)
      },
    },
    view: (radios) =>
      radios
        .root(h.div.class('segmented merge-method').attr('aria-label', 'Merge method'))
        .children(
          methods.map((value) =>
            radios
              .radio({
                element: h.button.key(value).attr('type', 'button').class('segmented-item'),
                value,
              })
              .children(methodNames[value]),
          ),
        ),
  })

const warnings = <M>(
  h: Html.H<M>,
  { prompt, allowed, leftBehind }: MergeDialog & { readonly prompt: MergePrompt },
) => [
  leftBehind &&
    h.p
      .key('left-behind')
      .class('dialog-note dialog-warning')
      .children('This checkout has work that is not in the pull request.'),
  prompt.changed &&
    h.p
      .key('changed')
      .class('dialog-note dialog-warning')
      .attr('role', 'alert')
      .children('The pull request changed. Review it and confirm again.'),
  !prompt.changed &&
    !allowed &&
    !prompt.sending &&
    h.p
      .key('refused')
      .class('dialog-note dialog-warning')
      .attr('role', 'alert')
      .children('This pull request cannot be merged right now.'),
]

type Dialog = Parameters<NonNullable<Parameters<typeof AlertDialog>[1]['view']>>[0]

const content = <M>(
  h: Html.H<M>,
  dialog: Dialog,
  view: MergeDialog & { readonly prompt: MergePrompt },
  actions: MergeDialogActions<M>,
) => {
  const { prompt, allowed, current, offline } = view
  const { sending, changed, target, title, error } = prompt

  return [
    h.div
      .class('dialog-header')
      .children(
        dialog.title(h.h2.class('dialog-title')).children(asked(prompt)),
        dialog.description(h.p.class('dialog-description')).children(described(prompt)),
      ),
    h.div
      .class('dialog-body')
      .children(
        h.div
          .class('dialog-facts merge-subject')
          .children(
            h.div
              .class('dialog-fact')
              .children(
                h.span.class('pull-request-number').children(`#${target.number}`),
                h.span.class('truncate').attr('title', title).children(title),
              ),
          ),
        methodChoice(h, view, actions),
        warnings(h, view),
      ),
    h.div.class('dialog-footer').children(
      h.div
        .class('dialog-status')
        .children(error !== null && h.p.attr('role', 'alert').children(error)),
      h.div.class('dialog-actions').children(
        dialog
          .initialFocus(dialog.close(h.button.class(buttonClass({ variant: 'ghost' }))))
          .disabled(sending && !offline)
          .children('Cancel'),
        changed
          ? h.button
              .key('review')
              .class(buttonClass({ variant: 'secondary' }))
              .attr('type', 'button')
              .on('click', actions.reviewed)
              .children('Review changes')
          : h.button
              .key('confirm')
              .class(buttonClass({}))
              .attrs({ type: 'button', 'aria-busy': `${sending}` })
              .disabled(sending || !allowed || !current)
              .on('click', actions.confirmed)
              .children(confirmLabel(prompt)),
      ),
    ),
  ]
}

export const mergeDialog = <M>(h: Html.H<M>, view: MergeDialog, actions: MergeDialogActions<M>) => {
  const { prompt } = view

  return AlertDialog(h, {
    key: 'pull-request-merge',
    props: { open: prompt !== null },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => (prompt?.sending === true ? undefined : actions.closed),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div
        .class('dialog-host')
        .children(
          dialog
            .portal(h.div)
            ?.children(
              dialog.backdrop(h.div.class('dialog-backdrop')),
              dialog
                .viewport(h.div.class('dialog-viewport deletion-viewport'))
                .children(
                  dialog
                    .popup(h.div.class('dialog'))
                    .children(prompt !== null && content(h, dialog, { ...view, prompt }, actions)),
                ),
            ),
        ),
  })
}
