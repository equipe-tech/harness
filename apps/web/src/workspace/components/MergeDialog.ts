import type { MergeMethod } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'
import { RadioGroup } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { confirmButton, confirmDialog } from '#components/ConfirmDialog'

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

const asked = ({ queued, target }: MergePrompt) =>
  queued ? `Add #${target.number} to the merge queue?` : `Merge #${target.number}?`

const described = ({ queued, base, title }: MergePrompt) =>
  queued ? `“${title}” joins the queue of ${base}.` : `“${title}” lands in ${base}.`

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

const mergeAction = <M>(
  h: Html.H<M>,
  prompt: MergePrompt,
  { allowed, current }: MergeDialog,
  actions: MergeDialogActions<M>,
) =>
  prompt.changed
    ? h.button
        .key('review')
        .class(buttonClass({ variant: 'secondary' }))
        .attr('type', 'button')
        .on('click', actions.reviewed)
        .children('Review changes')
    : confirmButton(h, {
        label: confirmLabel(prompt),
        confirmed: actions.confirmed,
        disabled: !allowed || !current,
        busy: prompt.sending,
      })

const mergeDetails = <M>(
  h: Html.H<M>,
  view: MergeDialog & { readonly prompt: MergePrompt },
  actions: MergeDialogActions<M>,
) => {
  const details = [methodChoice(h, view, actions), ...warnings(h, view)].filter(
    (detail) => detail !== false,
  )

  return details.length === 0 ? undefined : details
}

export const mergeDialog = <M>(h: Html.H<M>, view: MergeDialog, actions: MergeDialogActions<M>) => {
  const { prompt } = view

  return confirmDialog(h, {
    key: 'pull-request-merge',
    open: prompt !== null,
    closed: actions.closed,
    title: prompt ? asked(prompt) : '',
    description: prompt ? described(prompt) : '',
    details: prompt ? mergeDetails(h, { ...view, prompt }, actions) : undefined,
    error: prompt?.error,
    cancel: { disabled: prompt?.sending === true && !view.offline },
    action: prompt && mergeAction(h, prompt, view, actions),
  })
}
