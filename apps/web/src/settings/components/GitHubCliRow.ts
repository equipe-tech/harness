import type { GitHubCli } from '@harness/contracts/github-connection'
import { AsyncResult } from 'effect/reactivity'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'

import { CopyButton } from '../../workspace/components/CopyButton.ts'
import {
  gitHubCliCommand,
  gitHubCliDetail,
  gitHubCliInstallGuide,
  gitHubCliNeedsAction,
} from '../github-cli-update.ts'

type CliResult = AsyncResult.AsyncResult<GitHubCli, unknown>

type CliRow<M> = {
  readonly live: boolean
  readonly updating: boolean
  readonly failed: boolean
  readonly requested: M
}

const cliDetail = <M>(h: Html.H<M>, cli: CliResult, { updating, failed }: CliRow<M>) => {
  if (updating) {
    return h.span
      .class('settings-row-detail')
      .attr('role', 'status')
      .children('Updating with Homebrew…')
  }

  if (failed) {
    return h.span
      .class('settings-row-error')
      .attr('role', 'alert')
      .children('Homebrew could not finish. Run the command in a terminal.')
  }

  if (!AsyncResult.isSuccess(cli)) {
    return AsyncResult.isFailure(cli)
      ? h.span
          .class('settings-row-error')
          .attr('role', 'alert')
          .children('Could not check the GitHub CLI')
      : h.span.class('settings-row-detail').attr('role', 'status').children('Checking version…')
  }

  return h.span
    .class(gitHubCliNeedsAction(cli.value) ? 'settings-row-error' : 'settings-row-detail')
    .children(gitHubCliDetail(cli.value))
}

const cliAction = <M>(h: Html.H<M>, cli: GitHubCli, row: CliRow<M>) => {
  if (!cli.homebrew) {
    return h.a
      .class(buttonClass({ variant: 'secondary', size: 'xs' }))
      .attrs({ href: gitHubCliInstallGuide, target: '_blank', rel: 'noopener noreferrer' })
      .children(cli.state === 'Missing' ? 'Install guide' : 'Update guide')
  }

  return (
    row.live &&
    h.button
      .class(buttonClass({ variant: 'secondary', size: 'xs' }))
      .attrs({ type: 'button', 'aria-busy': row.updating ? 'true' : undefined })
      .disabled(row.updating)
      .on('click', row.requested)
      .children(cli.state === 'Missing' ? 'Install' : 'Update')
  )
}

const terminalCommand = <M>(h: Html.H<M>, cli: GitHubCli) => {
  const text = gitHubCliCommand(cli)

  return h.div
    .class('settings-row')
    .children(
      h.div
        .class('server-commands')
        .children(
          h.div
            .class('server-command')
            .children(
              h.span.attr('aria-hidden', 'true').children('$'),
              h.code.class('settings-mono').children(text),
              CopyButton(h, { key: text, props: { text, label: 'Copy command' } }),
            ),
        ),
    )
}

export const gitHubCliRows = <M>(h: Html.H<M>, cli: CliResult, row: CliRow<M>) => {
  const offered = AsyncResult.isSuccess(cli) && cli.value.state !== 'Current' ? cli.value : null

  return [
    h.div
      .class('settings-row')
      .children(
        h.div
          .class('settings-row-text')
          .children(
            h.span.class('settings-row-title').children('GitHub CLI'),
            cliDetail(h, cli, row),
          ),
        offered !== null && cliAction(h, offered, row),
      ),
    offered?.homebrew === true && terminalCommand(h, offered),
  ]
}
