import { Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { GetGitHubCli } from '../../queries/GetGitHubCli.ts'

const GitHubCliAlertMessage = UiSchema.TaggedEnum({ ClickedAlert: {} })

const GitHubCliAlertEvents = UiSchema.TaggedEnum({ RequestedSettings: {} })

const label = 'Update the GitHub CLI'

export const GitHubCliAlert = Html.component({
  name: 'GitHubCliAlert',
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: GitHubCliAlertMessage,
  events: GitHubCliAlertEvents,
  queries: { cli: { query: GetGitHubCli, args: () => ({}) } },
}).make({
  init: () => ({}),
  update: { ClickedAlert: ($) => $.emit(GitHubCliAlertEvents.RequestedSettings()) },
  view: (h) => {
    const { cli } = h.queries

    return h.div.class('sidebar-update').children(
      AsyncResult.isSuccess(cli) &&
        cli.value.state === 'Outdated' &&
        h.button
          .class(
            buttonClass({ variant: 'ghost', size: 'sm', iconOnly: true }),
            'sidebar-update-trigger',
          )
          .attrs({ type: 'button', 'aria-label': label, title: label, 'data-alert': '' })
          .on('click', GitHubCliAlertMessage.ClickedAlert())
          .children(icon(h, 'alert')),
    )
  },
})
