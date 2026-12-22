import type { MergeMethod } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'
import { AlertDialog, RadioGroup } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'

import type { MergePrompt } from '../pull-request-state.ts'

type MergeDialog = {
  readonly prompt: MergePrompt | null
  readonly methods: ReadonlyArray<MergeMethod>
  readonly allowed: boolean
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

const counted = ({ queued, layers }: MergePrompt) => {
  const count = layers.length

  if (queued) {
    return count > 1 ? `Add ${count} pull requests to the queue?` : 'Add to the merge queue?'
  }

  return count > 1 ? `Merge ${count} pull requests?` : 'Merge pull request?'
}

const described = ({ queued, layers, base, target }: MergePrompt) => {
  if (layers.length > 1) {
    return queued
      ? `They join the queue of ${base} together, bottom to top.`
      : `They land in ${base} together, bottom to top.`
  }

  return queued
    ? `#${target.number} joins the queue of ${base}.`
    : `#${target.number} lands in ${base}.`
}

const confirmLabel = ({ queued, sending, layers }: MergePrompt) => {
  if (sending) {
    return 'Merging…'
  }

  if (queued) {
    return layers.length > 1 ? `Add ${layers.length} to queue` : 'Add to queue'
  }

  return layers.length > 1 ? `Merge ${layers.length} pull requests` : 'Merge'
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

type Dialog = Parameters<NonNullable<Parameters<typeof AlertDialog>[1]['view']>>[0]

const content = <M>(
  h: Html.H<M>,
  dialog: Dialog,
  view: MergeDialog & { readonly prompt: MergePrompt },
  actions: MergeDialogActions<M>,
) => {
  const { prompt, allowed, leftBehind, offline } = view
  const { sending, changed, layers, error } = prompt

  return [
    h.div
      .class('dialog-header')
      .children(
        dialog.title(h.h2.class('dialog-title')).children(counted(prompt)),
        dialog.description(h.p.class('dialog-description')).children(described(prompt)),
      ),
    h.div.class('dialog-body').children(
      h.ol.class('dialog-facts merge-layers').children(
        layers.map(({ number, head, title }) =>
          h.li
            .key(`${number}-${head}`)
            .class('dialog-fact')
            .children(
              h.span.class('pull-request-number').children(`#${number}`),
              h.span.class('truncate').attr('title', title).children(title),
            ),
        ),
      ),
      methodChoice(h, view, actions),
      leftBehind &&
        h.p
          .class('dialog-note dialog-warning')
          .children('This checkout has work that is not in the pull request.'),
      changed &&
        h.p
          .class('dialog-note dialog-warning')
          .attr('role', 'alert')
          .children('The pull requests changed. Review them and confirm again.'),
      !changed &&
        !allowed &&
        !sending &&
        h.p
          .class('dialog-note dialog-warning')
          .attr('role', 'alert')
          .children('This pull request cannot be merged right now.'),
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
              .disabled(sending || !allowed)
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
