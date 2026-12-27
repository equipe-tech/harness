import type { Html } from 'effect/ui/html'
import { Switch } from 'effect/ui/kit'

import { icon } from '#components/Icon'

import {
  actionFailure,
  autoMergeChange,
  mergesNow,
  sendingAction,
} from '../pull-request-page-view.ts'
import type { PageActions, PageView } from '../pull-request-page-view.ts'
import { actionSlot } from '../pull-request-page.ts'
import { verdictControls } from './PullRequestControls.ts'

const verdictText = <M>(h: Html.H<M>, { verdict }: PageView) => {
  const { icon: name, tone, title, note } = verdict

  return h.div
    .class('page-verdict')
    .children(
      h.span.class('page-tone').attr('data-tone', tone).children(icon(h, name)),
      h.div
        .class('page-verdict-text')
        .children(
          h.strong.children(title ?? 'Ready to merge'),
          note !== '' && h.span.class('page-verdict-note').children(note),
        ),
    )
}

const messages = <M>(h: Html.H<M>, view: PageView) => {
  const failed = actionFailure(view)

  return [
    failed !== undefined &&
      h.p.key('failed').class('environment-alert').attr('role', 'alert').children(failed),
    h.p
      .key('notice')
      .class('environment-note')
      .attr('role', 'status')
      .children(view.notice ?? ''),
  ]
}

export const autoMergeSwitch = <M>(h: Html.H<M>, view: PageView, actions: PageActions<M>) => {
  const { detail, linked, owned, live, key, target } = view

  if (!owned || detail === null || linked.pullRequest.state !== 'Open') {
    return undefined
  }

  if (detail.autoMerge === null && !detail.canAutoMerge) {
    return undefined
  }

  const id = `auto-merge-${key}`
  const sending = sendingAction(view)

  return h.div
    .key('auto-merge')
    .class('page-switch')
    .children(
      h.span.attr('id', id).children('Auto-merge'),
      Switch(h, {
        props: { checked: detail.autoMerge !== null, disabled: sending || !live },
        onToggle: ({ checked }) =>
          actions.changed(target, actionSlot(key), autoMergeChange(view, checked)),
        view: (parts) =>
          parts
            .root(
              h.button
                .class('switch')
                .attrs({ type: 'button', 'aria-labelledby': id, 'aria-busy': `${sending}` }),
            )
            .children(parts.thumb(h.span.class('switch-thumb'))),
      }),
    )
}

export const mergePanel = <M>(h: Html.H<M>, view: PageView, actions: PageActions<M>) => {
  const autoMerge = autoMergeSwitch(h, view, actions)
  const stepped = view.verdict.steps.length > 0

  return h.section
    .key('merge')
    .class('page-merge')
    .attrs({ 'aria-label': 'Merge', 'data-ready': mergesNow(view) ? '' : undefined })
    .children(
      messages(h, view),
      verdictText(h, view),
      (stepped || autoMerge !== undefined) &&
        h.div
          .class('page-merge-row')
          .children(stepped && verdictControls(h, view, actions), autoMerge),
    )
}
