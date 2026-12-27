import type { CommandSummary } from '@harness/contracts/background-command'
import type { ThreadId } from '@harness/contracts/ids'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { ReturnFocus } from '#components/ReturnFocus'

import {
  activeCommand,
  commandGlyph,
  commandStatus,
  commandTime,
  removalState,
  sameCommand,
  targetOf,
} from '../background-commands.ts'
import type { CommandList } from '../background-commands.ts'
import { foldFinished } from '../finished-fold.ts'
import type { WorkerPanel } from '../worker-panel.ts'
import { activityRow, finishedToggle, overviewHeading, trayHeading } from './ActivityRow.ts'
import { BackgroundLogView } from './BackgroundLogView.ts'
import { gitHubLink } from './GitHubLink.ts'
import type { WorkerActions } from './Workers.ts'

type ListView = {
  readonly list: CommandList
  readonly now: number | null
  readonly panel: WorkerPanel
  readonly live: boolean
}

const rowKey = ({ id, startedAt }: CommandSummary) => `${id}-${startedAt}`

const compactIcon = buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })

const deleteVerb = (command: CommandSummary) => {
  if (command.watch) {
    return 'Cancel watch'
  }

  return activeCommand(command) ? 'Stop and delete' : 'Delete'
}

const deleteButton = <M>(
  h: Html.H<M>,
  { list, live }: ListView,
  command: CommandSummary,
  actions: WorkerActions<M>,
) => {
  const pending = removalState(list, command) === 'Pending'

  const label = `${deleteVerb(command)} ${command.name} (#${command.id})`

  return h.button
    .class(compactIcon)
    .attrs({ type: 'button', 'aria-label': label, title: label, 'aria-busy': `${pending}` })
    .disabled(!live || pending)
    .onMount(ReturnFocus({ container: '.command-list', target: '.worker-row' }))
    .on('click', actions.deletedCommand(list.id, targetOf(command)))
    .children(icon(h, 'trash'))
}

const watchedPullRequest = <M>(
  h: Html.H<M>,
  place: 'tray' | 'overview' | 'detail',
  thread: ThreadId,
  { id, pullRequest }: CommandSummary,
) => {
  if (pullRequest === undefined) {
    return undefined
  }

  const { owner, name, number } = pullRequest
  const url = `https://github.com/${owner}/${name}/pull/${number}`

  return gitHubLink(h, `${place}-pull-request-${id}`, {
    thread,
    text: `${owner}/${name}#${number}`,
    source: { _tag: 'Url', url },
  })
}

type RowsView = ListView & { readonly place: 'tray' | 'overview' }

const commandRow = <M>(
  h: Html.H<M>,
  view: RowsView,
  command: CommandSummary,
  actions: WorkerActions<M>,
) => {
  const { name, id } = command
  const { panel, list } = view

  return h.li.key(rowKey(command)).children(
    h.div.class('command-row').children(
      activityRow(h, {
        title: name,
        status: commandGlyph(command),
        label: `View log for ${name} (#${id})`,
        description: commandStatus(command),
        current: panel.view === 'Command' && sameCommand(command, panel.command),
        time: commandTime(command, view.now),
        open: actions.openedCommand(targetOf(command)),
      }),
      watchedPullRequest(h, view.place, list.id, command),
      deleteButton(h, view, command, actions),
    ),
    removalState(list, command) === 'Failed' &&
      h.p
        .class('background-alert')
        .attr('role', 'alert')
        .children('Could not delete command. Try again.'),
  )
}

const commandRows = <M>(
  h: Html.H<M>,
  view: RowsView,
  rows: ReadonlyArray<CommandSummary>,
  actions: WorkerActions<M>,
) =>
  h.ul
    .class('command-list')
    .children(
      rows.map((command) =>
        commandRow(h, view, command, actions).on('focusin', actions.focusedRow(rowKey(command))),
      ),
    )

export const commandTray = <M>(
  h: Html.H<M>,
  view: ListView,
  commands: ReadonlyArray<CommandSummary>,
  actions: WorkerActions<M>,
) =>
  h.section
    .class('worker-tray')
    .attr('aria-label', 'Background commands')
    .children(
      trayHeading(h, 'Commands', {
        label: 'Hide background commands',
        action: actions.toggledCommands,
      }),
      commandRows(h, { ...view, place: 'tray' }, commands, actions),
    )

export const commandOverview = <M>(h: Html.H<M>, view: ListView, actions: WorkerActions<M>) => {
  const { list, panel } = view

  if (list.failed) {
    return h.div
      .class('background-alert')
      .attr('role', 'alert')
      .children(
        'Could not load background commands.',
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attr('type', 'button')
          .on('click', actions.retriedCommands)
          .children('Retry'),
      )
  }

  const rows = list.commands.toSorted(
    (a, b) => (b.finishedAt ?? Number.MAX_SAFE_INTEGER) - (a.finishedAt ?? Number.MAX_SAFE_INTEGER),
  )

  const expanded = panel.unfolded.includes('Commands')

  const { shown, folded } = foldFinished(
    rows,
    ({ finishedAt }) => finishedAt ?? undefined,
    expanded,
    (command) => rowKey(command) === panel.focusedRow,
  )

  return (
    rows.length > 0 &&
    h.section
      .attr('aria-label', 'Background commands')
      .children(
        overviewHeading(h, 'Commands', rows.length),
        commandRows(h, { ...view, place: 'overview' }, shown, actions),
        finishedToggle(h, folded, expanded, actions.toggledFinished('Commands')),
      )
  )
}

const completionLabels = {
  resume: 'Resumes the thread on exit',
  notify: 'Notifies on exit',
  silent: 'Silent on exit',
}

export const commandDetail = <M>(
  h: Html.H<M>,
  id: ThreadId,
  command: CommandSummary,
  now: number | null,
) =>
  h.section
    .class('background-detail')
    .attr('aria-label', 'Command details')
    .children(
      h.div
        .class('background-description background-meta')
        .attr('title', `#${command.id}`)
        .children(
          [
            commandStatus(command),
            commandTime(command, now),
            command.watch
              ? 'Resumes the thread when it ends'
              : completionLabels[command.completion],
          ]
            .filter(Boolean)
            .join(' · '),
          ' ',
          watchedPullRequest(h, 'detail', id, command),
        ),
      BackgroundLogView(h, {
        key: `log-${id}-${command.id}-${command.startedAt}`,
        props: { id, commandId: command.id, active: activeCommand(command), now },
      }),
    )
