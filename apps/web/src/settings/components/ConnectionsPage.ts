import { GitHubSignIn } from '@harness/contracts/github-connection'
import type { GitHubStatus } from '@harness/contracts/github-connection'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'

import { GetGitHubStatus } from '../../queries/GetGitHubStatus.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { ConnectGitHub } from '../github-connection.ts'
import { SignInPrompt, signInDialog } from './SignInDialog.ts'

const ConnectionsPageMessage = UiSchema.TaggedEnum({
  ClickedConnect: {},
  SignInProgressed: { event: GitHubSignIn },
  FailedSignIn: {},
  ClosedSignIn: {},
})

const ConnectionsPageModel = Schema.Struct({ signIn: Schema.NullOr(SignInPrompt) })

type Message = typeof ConnectionsPageMessage.Type

const opened: SignInPrompt = { url: null, code: null, failed: false }

const startSignIn = ConnectGitHub.make().pipe(
  Command.match({
    onSuccess: (event) => ConnectionsPageMessage.SignInProgressed({ event }),
    onFailure: () => ConnectionsPageMessage.FailedSignIn(),
  }),
)

const connectButton = (h: Html.H<Message>, label: string) =>
  h.button
    .class(buttonClass({ variant: 'secondary', size: 'xs' }))
    .attrs({ type: 'button', 'aria-label': `${label} GitHub` })
    .on('click', ConnectionsPageMessage.ClickedConnect())
    .children(label)

const gitHubDetail = (h: Html.H<Message>, status: GitHubStatus) => {
  switch (status._tag) {
    case 'Missing':
      return h.span.class('settings-row-detail').children('Install the GitHub CLI to connect')
    case 'SignedOut':
      return undefined
    case 'SignedIn':
      return status.ready
        ? h.span.class('settings-row-detail truncate').children(status.login)
        : h.span
            .class('settings-row-error truncate')
            .children(`${status.login} needs a new sign-in`)
  }
}

const gitHubAction = (h: Html.H<Message>, status: GitHubStatus) => {
  switch (status._tag) {
    case 'Missing':
      return undefined
    case 'SignedOut':
      return connectButton(h, 'Connect')
    case 'SignedIn':
      return status.ready ? undefined : connectButton(h, 'Reconnect')
  }
}

const gitHubRow = (
  h: Html.H<Message>,
  status: AsyncResult.AsyncResult<GitHubStatus, unknown>,
  live: boolean,
) => {
  const checking = status.waiting || h.isRunning(ConnectGitHub)

  return h.li
    .class('settings-row')
    .children(
      h.div
        .class('settings-row-text')
        .children(
          h.span.class('settings-row-title').children('GitHub'),
          checking || AsyncResult.isInitial(status)
            ? h.span
                .class('settings-row-detail')
                .attr('role', 'status')
                .children('Checking sign-in…')
            : AsyncResult.isSuccess(status)
              ? gitHubDetail(h, status.value)
              : h.span
                  .class('settings-row-error')
                  .attr('role', 'alert')
                  .children('Could not read the GitHub sign-in'),
        ),
      live && !checking && AsyncResult.isSuccess(status) && gitHubAction(h, status.value),
    )
}

const queries = { github: { query: GetGitHubStatus, args: () => ({}) } }

export const ConnectionsPageNoDeps = Html.component({
  name: 'ConnectionsPage',
  props: Schema.Struct({ live: Schema.Boolean }),
  model: ConnectionsPageModel,
  message: ConnectionsPageMessage,
  queries,
}).make({
  init: () => ({ signIn: null }),
  update: {
    ClickedConnect: ($) =>
      !$.props.live || ($.queries.github.waiting && $.model.signIn === null)
        ? $.model
        : $.evolve({ signIn: opened }).run(startSignIn),
    SignInProgressed: ($, { event }) =>
      event._tag === 'SignedIn'
        ? $.evolve({ signIn: null })
        : $.evolve({
            signIn: (prompt) =>
              prompt === null ? prompt : { ...prompt, url: event.url, code: event.code },
          }),
    FailedSignIn: ($) =>
      $.evolve({ signIn: (prompt) => (prompt === null ? prompt : { ...prompt, failed: true }) }),
    ClosedSignIn: ($) => $.evolve({ signIn: null }).run(Command.interrupt(ConnectGitHub)),
  },
  view: (h, model) =>
    h.div.class('settings-page').children(
      h.h1.class('settings-title').children('Connections'),
      h.ul.class('settings-rows').children(gitHubRow(h, h.queries.github, h.props.live)),
      signInDialog(h, {
        prompt: model.signIn,
        title: 'Connect GitHub',
        note: 'Open the sign-in page and enter the code to connect GitHub.',
        closed: ConnectionsPageMessage.ClosedSignIn(),
        retried: ConnectionsPageMessage.ClickedConnect(),
      }),
    ),
})

export const ConnectionsPage = ConnectionsPageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetGitHubStatus.layer, ConnectGitHub.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
