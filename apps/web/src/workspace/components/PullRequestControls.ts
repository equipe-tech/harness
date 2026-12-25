import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { mergeable } from '../pull-request-action.ts'
import { mergesNow, stepTarget } from '../pull-request-page-view.ts'
import type { PageActions, PageView } from '../pull-request-page-view.ts'
import { actionSlot } from '../pull-request-page.ts'
import type { PagePopover } from '../pull-request-page.ts'
import { methodFor } from '../pull-request-state.ts'
import type { VerdictStep } from '../pull-request-verdict.ts'
import { choiceMenu } from './ChoiceMenu.ts'
import type { Choice } from './ChoiceMenu.ts'
import { outbound } from './ExternalLink.ts'

const methodLabels = {
  Squash: 'Squash and merge',
  Merge: 'Create a merge commit',
  Rebase: 'Rebase and merge',
}

type ControlSize = 'xs' | 'sm'

const reviewerChoices = <M>(
  { detail, target, key }: PageView,
  actions: PageActions<M>,
): ReadonlyArray<Choice<M>> =>
  (detail?.suggested ?? []).map((login) => ({
    value: login,
    label: login,
    message: actions.changed(target, actionSlot(key), { _tag: 'RequestReview', login }),
    disabled: false,
  }))

export const requestReview = <M>(
  h: Html.H<M>,
  view: PageView,
  popover: PagePopover,
  { label, look }: { readonly label: string; readonly look: string },
  actions: PageActions<M>,
) => {
  const choices = view.live ? reviewerChoices(view, actions) : []

  return choices.length === 0
    ? h.a
        .key(popover)
        .class(look)
        .attrs({ ...outbound, href: view.linked.pullRequest.url })
        .children(label)
    : choiceMenu(h, {
        key: `request-review-${popover}`,
        open: view.page.popover === popover,
        label: 'Request review',
        look,
        side: popover === 'ReviewStep' && !view.wide ? 'top' : 'bottom',
        content: label,
        choices,
        changed: (open) => actions.popover(open ? popover : null),
      })
}

export const stepControl = <M>(
  h: Html.H<M>,
  view: PageView,
  { label, step, look }: VerdictStep,
  size: ControlSize,
  actions: PageActions<M>,
) => {
  const className = buttonClass({ variant: look, size })

  if (step._tag === 'RequestReview') {
    return requestReview(h, view, 'ReviewStep', { label, look: className }, actions)
  }

  const target = stepTarget(view, step, actions)

  if ('href' in target) {
    return h.a
      .key(label)
      .class(className)
      .attrs({ ...outbound, href: target.href })
      .children(label)
  }

  const { message, pending } = target

  const button = h.button
    .key(label)
    .class(className)
    .attrs({ type: 'button', 'aria-busy': `${pending}` })
    .disabled(pending || message === undefined)

  return (message === undefined ? button : button.on('click', message)).children(label)
}

const mergeChoices = <M>(
  { linked, key }: PageView,
  actions: PageActions<M>,
): ReadonlyArray<Choice<M>> => {
  const { pullRequest } = linked
  const methods = mergeable(linked) && !pullRequest.usesQueue ? pullRequest.methods : []

  return methods.map((method) => ({
    value: method,
    label: methodLabels[method],
    icon: 'pullRequestMerged',
    message: actions.mergedWith(key, method),
    disabled: false,
  }))
}

const mergeMenu = <M>(h: Html.H<M>, view: PageView, actions: PageActions<M>) => {
  const choices = mergesNow(view) && view.live ? mergeChoices(view, actions) : []

  return (
    choices.length > 1 &&
    choiceMenu(h, {
      key: 'merge-options',
      open: view.page.popover === 'Merge',
      label: 'Merge options',
      wrapperClass: 'pull-request-menu merge-menu',
      look: buttonClass({ size: 'sm', iconOnly: true }),
      side: view.wide ? 'bottom' : 'top',
      content: icon(h, 'chevronDown'),
      choices,
      changed: (open) => actions.popover(open ? 'Merge' : null),
    })
  )
}

const mergeLabels = { ...methodLabels, Merge: 'Merge' }

const namedStep = ({ linked, method }: PageView, step: VerdictStep): VerdictStep => {
  const picked = methodFor(linked.pullRequest, method)

  return step.step._tag === 'Merge' && picked !== null
    ? { ...step, label: mergeLabels[picked] }
    : step
}

export const verdictControls = <M>(h: Html.H<M>, view: PageView, actions: PageActions<M>) =>
  h.div.class('page-controls').children(
    view.verdict.steps.map((step) => stepControl(h, view, namedStep(view, step), 'sm', actions)),
    mergeMenu(h, view, actions),
  )
