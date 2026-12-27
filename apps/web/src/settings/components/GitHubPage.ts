import { GitHubSignIn } from '@harness/contracts/github-connection'
import { Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { GetGitHubCli } from '../../queries/GetGitHubCli.ts'
import { GetGitHubStatus } from '../../queries/GetGitHubStatus.ts'
import { GetGitHubUsage } from '../../queries/GetGitHubUsage.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { ConnectGitHub, GrantGitHubAccess, UpdateGitHubCli } from '../github-connection.ts'
import { gitHubAccountRows } from './GitHubAccountRow.ts'
import { gitHubCliRows } from './GitHubCliRow.ts'
import { gitHubUsageSection } from './GitHubUsageSection.ts'
import { SignInPrompt, signInDialog, signInPrompt } from './SignInDialog.ts'

const Grantee = Schema.NullOr(Schema.String)

const GitHubPageMessage = UiSchema.TaggedEnum({
  RequestedAccess: { grantee: Grantee },
  SignInProgressed: { event: GitHubSignIn },
  FailedSignIn: {},
  ClosedSignIn: {},
  RequestedUpdate: {},
  FinishedUpdate: {},
  FailedUpdate: {},
  ClickedCheck: {},
})

const GitHubPageModel = Schema.Struct({
  signIn: Schema.NullOr(Schema.Struct({ grantee: Grantee, ...SignInPrompt.fields })),
  update: Schema.Literals(['Idle', 'Running', 'Failed']),
})

const CheckGitHub = Command.make('settings/CheckGitHub', { args: {} }, () =>
  Effect.all([
    GetGitHubCli.invalidate(),
    GetGitHubStatus.invalidate(),
    GetGitHubUsage.invalidate(),
  ]).pipe(Effect.as(Component.noop)),
)

const signInResult = Command.match({
  onSuccess: (event: GitHubSignIn) => GitHubPageMessage.SignInProgressed({ event }),
  onFailure: () => GitHubPageMessage.FailedSignIn(),
})

const startSignIn = (grantee: typeof Grantee.Type) =>
  grantee === null
    ? ConnectGitHub.make().pipe(signInResult)
    : GrantGitHubAccess.make({ login: grantee }).pipe(signInResult)

const startUpdate = UpdateGitHubCli.make().pipe(
  Command.match({
    onSuccess: () => GitHubPageMessage.FinishedUpdate(),
    onFailure: () => GitHubPageMessage.FailedUpdate(),
  }),
)

const prompts = {
  Connect: signInPrompt.gitHub,
  Grant: {
    title: 'Grant GitHub access',
    note: 'Open the sign-in page and enter the code to add the missing permissions.',
  },
}

const signedIn = (status: AsyncResult.AsyncResult<{ readonly _tag: string }, unknown>) =>
  AsyncResult.isSuccess(status) && status.value._tag === 'SignedIn'

export const GitHubPageNoDeps = Html.component({
  name: 'GitHubPage',
  props: Schema.Struct({ live: Schema.Boolean }),
  model: GitHubPageModel,
  message: GitHubPageMessage,
  queries: {
    github: { query: GetGitHubStatus, args: () => ({}) },
    cli: { query: GetGitHubCli, args: () => ({}) },
    usage: { query: GetGitHubUsage, args: () => ({}) },
  },
}).make({
  init: () => ({ signIn: null, update: 'Idle' }),
  update: {
    RequestedAccess: ($, { grantee }) =>
      !$.props.live ||
      $.model.update === 'Running' ||
      ($.queries.github.waiting && $.model.signIn === null)
        ? $.model
        : $.evolve({ signIn: { grantee, ...signInPrompt.opened } }).run(startSignIn(grantee)),
    SignInProgressed: ($, { event }) =>
      event._tag === 'SignedIn'
        ? $.evolve({ signIn: null })
        : $.evolve({
            signIn: (prompt) =>
              prompt === null ? prompt : { ...prompt, url: event.url, code: event.code },
          }),
    FailedSignIn: ($) => $.evolve({ signIn: signInPrompt.failed }),
    ClosedSignIn: ($) =>
      $.evolve({ signIn: null }).run(
        Command.interrupt(ConnectGitHub),
        Command.interrupt(GrantGitHubAccess),
      ),
    RequestedUpdate: ($) =>
      !$.props.live || $.model.update === 'Running'
        ? $.model
        : $.evolve({ update: 'Running' }).run(startUpdate),
    FinishedUpdate: ($) => $.evolve({ update: 'Idle' }),
    FailedUpdate: ($) => $.evolve({ update: 'Failed' }),
    ClickedCheck: ($) =>
      $.model.update === 'Running'
        ? $.model
        : $.evolve({ update: 'Idle' }).run(CheckGitHub.make({})),
  },
  view: (h, { signIn, update }) => {
    const { github, cli, usage } = h.queries
    const { live } = h.props
    const authorizing = h.isRunning(ConnectGitHub) || h.isRunning(GrantGitHubAccess)
    const updating = update === 'Running'
    const busy = github.waiting || cli.waiting || updating
    const grantee = signIn?.grantee ?? null

    return h.div.class('settings-page').children(
      h.div.class('settings-section-header').children(
        h.h1.class('settings-title').children('Git & GitHub'),
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attrs({ type: 'button', 'aria-busy': `${busy}` })
          .disabled(busy)
          .on('click', GitHubPageMessage.ClickedCheck())
          .children(icon(h, 'retry'), 'Check again'),
      ),
      h.section
        .class('settings-rows')
        .attr('aria-label', 'GitHub')
        .children(
          gitHubCliRows(h, cli, {
            live,
            updating,
            failed: update === 'Failed',
            requested: GitHubPageMessage.RequestedUpdate(),
          }),
          gitHubAccountRows(h, github, {
            live: live && !updating,
            checking: github.waiting || authorizing,
            connected: GitHubPageMessage.RequestedAccess({ grantee: null }),
            granted: (login) => GitHubPageMessage.RequestedAccess({ grantee: login }),
          }),
        ),
      signedIn(github) && gitHubUsageSection(h, usage),
      signInDialog(h, {
        prompt: signIn,
        ...prompts[grantee === null ? 'Connect' : 'Grant'],
        closed: GitHubPageMessage.ClosedSignIn(),
        retried: GitHubPageMessage.RequestedAccess({ grantee }),
      }),
    )
  },
})

export const GitHubPage = GitHubPageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GetGitHubStatus.layer,
      GetGitHubCli.layer,
      GetGitHubUsage.layer,
      ConnectGitHub.layer,
      GrantGitHubAccess.layer,
      UpdateGitHubCli.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)
