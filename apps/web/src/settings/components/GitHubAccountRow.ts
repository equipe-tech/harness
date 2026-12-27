import type { GitHubStatus } from '@harness/contracts/github-connection'
import { AsyncResult } from 'effect/reactivity'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'

type AccountRow<M> = {
  readonly live: boolean
  readonly checking: boolean
  readonly connected: M
  readonly granted: (login: string) => M
}

type SignedIn = Extract<GitHubStatus, { readonly _tag: 'SignedIn' }>

const rowButton = <M>(h: Html.H<M>, label: string, name: string, clicked: M) =>
  h.button
    .class(buttonClass({ variant: 'secondary', size: 'xs' }))
    .attrs({ type: 'button', 'aria-label': name })
    .on('click', clicked)
    .children(label)

const accountDetail = <M>(h: Html.H<M>, status: GitHubStatus) => {
  switch (status._tag) {
    case 'Missing':
      return h.span.class('settings-row-detail').children('Install the GitHub CLI to connect')
    case 'Outdated':
      return h.span.class('settings-row-detail').children('Update the GitHub CLI to connect')
    case 'SignedOut':
      return h.span.class('settings-row-detail').children('Not connected')
    case 'SignedIn':
      return status.ready
        ? h.span
            .class('settings-row-detail truncate')
            .children(
              status.tokenVariable === undefined
                ? status.login
                : `${status.login}, from ${status.tokenVariable}`,
            )
        : h.span
            .class('settings-row-error truncate')
            .children(`${status.login} needs a new sign-in`)
  }
}

const accountAction = <M>(h: Html.H<M>, status: GitHubStatus, { connected }: AccountRow<M>) => {
  switch (status._tag) {
    case 'SignedOut':
      return rowButton(h, 'Connect', 'Connect GitHub', connected)
    case 'SignedIn':
      return (
        !status.ready &&
        status.tokenVariable === undefined &&
        rowButton(h, 'Reconnect', 'Reconnect GitHub', connected)
      )
    default:
      return false
  }
}

const permissionsRow = <M>(
  h: Html.H<M>,
  { login, missingScopes, tokenVariable }: SignedIn,
  { live, granted }: AccountRow<M>,
) =>
  missingScopes !== undefined &&
  h.div
    .class('settings-row')
    .children(
      h.div
        .class('settings-row-text')
        .children(
          h.span.class('settings-row-title').children('Permissions'),
          h.span
            .class('settings-row-detail')
            .children(
              missingScopes.includes('workflow')
                ? `Missing ${missingScopes.join(', ')}. GitHub can reject pushes that change workflow files.`
                : `Missing ${missingScopes.join(', ')}. Some repositories may not load.`,
              tokenVariable !== undefined && ` Add it to the token in ${tokenVariable}.`,
            ),
        ),
      live &&
        tokenVariable === undefined &&
        rowButton(h, 'Grant access', 'Grant GitHub access', granted(login)),
    )

const accountState = <M>(
  h: Html.H<M>,
  status: AsyncResult.AsyncResult<GitHubStatus, unknown>,
  checking: boolean,
) => {
  if (checking || AsyncResult.isInitial(status)) {
    return h.span.class('settings-row-detail').attr('role', 'status').children('Checking sign-in…')
  }

  return AsyncResult.isSuccess(status)
    ? accountDetail(h, status.value)
    : h.span
        .class('settings-row-error')
        .attr('role', 'alert')
        .children('Could not read the GitHub sign-in')
}

export const gitHubAccountRows = <M>(
  h: Html.H<M>,
  status: AsyncResult.AsyncResult<GitHubStatus, unknown>,
  row: AccountRow<M>,
) => {
  const known = !row.checking && AsyncResult.isSuccess(status) ? status.value : null

  return [
    h.div
      .class('settings-row')
      .children(
        h.div
          .class('settings-row-text')
          .children(
            h.span.class('settings-row-title').children('Account'),
            accountState(h, status, row.checking),
          ),
        row.live && known !== null && accountAction(h, known, row),
      ),
    known?._tag === 'SignedIn' && known.ready && permissionsRow(h, known, row),
  ]
}
