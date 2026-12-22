import type { ThreadId } from '@harness/contracts/ids'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { AppDef } from './app-definition.ts'
import { selectedId } from './app-queries.ts'
import { AppMessage } from './app-state.ts'
import { LinkThreadPullRequest } from './workspace/pull-request-commands.ts'
import { requestFailure } from './workspace/pull-request-failure.ts'
import { LinkField } from './workspace/pull-request-link-field.ts'
import { pullRequestReference } from './workspace/pull-request-reference.ts'
import { environmentOf } from './workspace/pull-request-state.ts'
import type { LinkForm } from './workspace/pull-request-state.ts'

const cancelledLink = AppDef.update('CancelledPullRequestLink', ($, { id }) => {
  const { [id]: _, ...links } = $.model.pullRequests.links

  return $.evolve({ pullRequests: () => ({ ...$.model.pullRequests, links }) })
})

type Update = Parameters<typeof cancelledLink>[0]

export const writable = ({ queries, model, props }: Update, id: ThreadId) =>
  AsyncResult.isSuccess(queries.workspace) &&
  !queries.workspace.value.preview &&
  !queries.workspace.value.reconnecting &&
  selectedId(queries.workspace, model, props.selected) === id

const stored = ($: Update, id: ThreadId, link: LinkForm | null) => {
  const { [id]: _, ...others } = $.model.pullRequests.links

  return $.evolve({
    pullRequests: () => ({
      ...$.model.pullRequests,
      links: link === null ? others : { ...others, [id]: link },
    }),
  })
}

const submittedLink = AppDef.update('SubmittedPullRequestLink', ($, { id }) => {
  const link = $.model.pullRequests.links[id]

  if (link === undefined || link.sending || !writable($, id)) {
    return $.model
  }

  const repository = environmentOf($.model.pullRequests, id)?.value?.repository ?? null
  const reference = pullRequestReference(link.text, repository)

  if ('error' in reference) {
    return stored($, id, { ...link, error: reference.error })
  }

  return stored($, id, { ...link, error: null, sending: true }).run(
    LinkThreadPullRequest.make({ id, target: reference.target }).pipe(
      Command.match({
        onSuccess: () => AppMessage.SettledPullRequestLink({ id, error: null }),
        onFailure: (error) =>
          AppMessage.SettledPullRequestLink({ id, error: requestFailure(error) }),
      }),
    ),
  )
})

export const pullRequestLinkUpdates = {
  OpenedLinkForm: AppDef.update('OpenedLinkForm', ($, { id }) => {
    const link = $.model.pullRequests.links[id]

    if (link !== undefined) {
      return link.sending ? $.model : stored($, id, null)
    }

    return stored($, id, { text: '', error: null, sending: false }).run(
      HtmlCommand.focus(LinkField, () => Component.noop),
    )
  }),
  EditedPullRequestLink: AppDef.update('EditedPullRequestLink', ($, { id, text }) => {
    const link = $.model.pullRequests.links[id]

    return link === undefined || link.sending
      ? $.model
      : stored($, id, { ...link, text, error: null })
  }),
  SubmittedPullRequestLink: submittedLink,
  CancelledPullRequestLink: cancelledLink,
  SettledPullRequestLink: AppDef.update('SettledPullRequestLink', ($, { id, error }) => {
    const link = $.model.pullRequests.links[id]

    if (link?.sending !== true) {
      return $.model
    }

    return error === null
      ? stored($, id, null).evolve({
          pullRequests: (panel) => ({ ...panel, notice: { id, text: 'Pull request linked.' } }),
        })
      : stored($, id, { ...link, sending: false, error })
  }),
}
