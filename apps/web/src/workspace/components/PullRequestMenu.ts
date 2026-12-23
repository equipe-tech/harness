import type { LinkedPullRequest, PullRequest } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'
import { Menu } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { actionLabel } from '../pull-request-action.ts'
import type { AgentAction, PullRequestAction } from '../pull-request-action.ts'
import { pullRequestKey } from '../pull-request-state.ts'
import { actionMessage, isBusy, requestFor } from '../pull-request-view.ts'
import type { PullRequestActions, PullRequestView } from '../pull-request-view.ts'

const actionIcons: Partial<Record<AgentAction | PullRequestAction['_tag'], IconName>> = {
  Restack: 'branch',
  Conflicts: 'alert',
  Checks: 'retry',
  Review: 'thought',
  Ready: 'circleCheck',
  Merge: 'pullRequestMerged',
  Update: 'branch',
  Elsewhere: 'newChat',
}

type Choice<M> = {
  readonly value: string
  readonly label: string
  readonly icon: IconName
  readonly message: M | undefined
  readonly disabled: boolean
}

export const menuChoices = <M>(
  view: PullRequestView,
  linked: LinkedPullRequest,
  extra: ReadonlyArray<PullRequestAction>,
  actions: PullRequestActions<M>,
): ReadonlyArray<Choice<M>> => {
  const { pullRequest } = linked
  const { url } = pullRequest
  const key = pullRequestKey(pullRequest)
  const writable = view.live && !view.archived

  return [
    ...(writable ? extra : []).map((action) => {
      const message = actionMessage(view, action, key, actions)

      return {
        value: actionLabel(action),
        label: actionLabel(action),
        icon: actionIcons[action._tag === 'Agent' ? action.action : action._tag] ?? 'pullRequest',
        message,
        disabled:
          message === undefined || (action._tag === 'Agent' && view.asking(action.action, linked)),
      }
    }),
    {
      value: 'copy',
      label: 'Copy link',
      icon: 'copy',
      message: actions.copiedLink(url),
      disabled: false,
    },
    {
      value: 'refresh',
      label: 'Refresh',
      icon: 'retry',
      message: actions.refreshed(key),
      disabled: !view.live || requestFor(view, key, 'Refresh')?.status === 'Pending',
    },
    {
      value: 'unlink',
      label: 'Unlink',
      icon: 'remove',
      message: actions.unlinked(key),
      disabled: !writable || isBusy(requestFor(view, key, 'Unlink')?.status),
    },
  ]
}

export const pullRequestMenu = <M>(
  h: Html.H<M>,
  view: PullRequestView,
  pullRequest: PullRequest,
  choices: ReadonlyArray<Choice<M>>,
  actions: PullRequestActions<M>,
) => {
  const { number } = pullRequest
  const key = pullRequestKey(pullRequest)
  const byValue = new Map(choices.map((choice) => [choice.value, choice.message]))

  return Menu(h, {
    key: `pull-request-menu-${key}`,
    props: {
      open: view.menu === key,
      items: choices.map(({ value, label, disabled }) => ({ value, label, disabled })),
      side: 'bottom',
      align: 'end',
      sideOffset: 4,
    },
    onEmit: {
      RequestedOpen: () => actions.changedMenu(key, true),
      RequestedClose: () => actions.changedMenu(key, false),
      Picked: ({ value }) => byValue.get(value),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: (menu) =>
      h.span.class('pull-request-menu').children(
        menu
          .trigger({
            element: h.button
              .class(
                `pull-request-menu-trigger ${buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })}`,
              )
              .attrs({
                'aria-label': `Pull request #${number} options`,
                title: 'Pull request options',
              }),
          })
          .children(icon(h, 'more')),
        menu.mounted &&
          menu.positioner(h.div.class('menu-positioner')).children(
            menu.popup(h.div.class('menu thread-row-menu')).children(
              choices.map((choice) =>
                menu
                  .item({
                    element: h.div.key(choice.value).class('menu-item'),
                    value: choice.value,
                  })
                  .children(icon(h, choice.icon), h.span.class('truncate').children(choice.label)),
              ),
            ),
          ),
      ),
  })
}
