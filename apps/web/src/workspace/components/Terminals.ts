import type { ThreadId } from '@harness/contracts/ids'
import type { TerminalId, UserTerminal } from '@harness/contracts/user-terminal'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { dialogFrame } from '#components/DialogFrame'
import { icon } from '#components/Icon'

import type { TerminalPreferences } from '../../settings/terminal-preferences.ts'
import { closingTerminal, shownTerminal, terminalName } from '../terminal-panel.ts'
import type { TerminalPanel } from '../terminal-panel.ts'
import { panelTab } from './PullRequestTabs.ts'
import { TerminalView } from './TerminalView.ts'

export type TerminalActions<M> = {
  readonly opened: M
  readonly created: M
  readonly retried: M
  readonly picked: (terminal: TerminalId) => M
  readonly closed: (terminal: TerminalId) => M
  readonly restarted: (terminal: TerminalId) => M
  readonly dismissed: M
  readonly confirmed: M
}

export type TerminalTab<M, R = never> = {
  readonly opened: M
  readonly body: () => View.Input<M, R>
}

const errorText = (reason: WorkspaceError['reason']) => {
  switch (reason) {
    case 'Busy':
      return 'This thread already has 8 terminals. Close one to open another.'
    case 'WorkingDirectoryMissing':
      return 'The working directory of this thread no longer exists.'
    case 'Archived':
      return 'This thread is archived.'
    default:
      return 'The terminal did not respond. Try again.'
  }
}

const compactIcon = buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })

const terminalItem = <M>(
  h: Html.H<M>,
  terminal: UserTerminal,
  shown: boolean,
  actions: TerminalActions<M>,
) => {
  const name = terminalName(terminal)

  return h.div
    .key(terminal.id)
    .class('worker-tab')
    .children(
      panelTab(h, shown, actions.picked(terminal.id)).children(name),
      h.button
        .class(compactIcon)
        .attrs({ type: 'button', 'aria-label': `Close ${name}`, title: `Close ${name}` })
        .on('click', actions.closed(terminal.id))
        .children(icon(h, 'close')),
    )
}

const exitNotice = <M>(h: Html.H<M>, terminal: UserTerminal, actions: TerminalActions<M>) =>
  terminal.status === 'Exited' &&
  h.div
    .class('background-alert')
    .attr('role', 'status')
    .children(
      terminal.exitCode === undefined
        ? 'The shell could not start.'
        : `The shell exited with code ${terminal.exitCode}.`,
      h.button
        .class(buttonClass({ variant: 'secondary', size: 'xs' }))
        .attr('type', 'button')
        .on('click', actions.restarted(terminal.id))
        .children('Restart'),
    )

const panelAlert = <M>(
  h: Html.H<M>,
  { failed, error }: TerminalPanel,
  actions: TerminalActions<M>,
) => {
  if (failed) {
    return h.div
      .class('background-alert')
      .attr('role', 'alert')
      .children(
        'Could not load the terminals.',
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attr('type', 'button')
          .on('click', actions.retried)
          .children('Retry'),
      )
  }

  return (
    error !== null && h.p.class('background-alert').attr('role', 'alert').children(errorText(error))
  )
}

export const terminalsView = <M>(
  h: Html.H<M>,
  id: ThreadId,
  panel: TerminalPanel,
  look: TerminalPreferences,
  actions: TerminalActions<M>,
) => {
  const terminals = panel.terminals ?? []
  const shown = shownTerminal(panel)

  return h.section
    .class('terminals')
    .attr('aria-label', 'Terminals')
    .children(
      h.div
        .class('terminal-tabs')
        .attrs({ role: 'group', 'aria-label': 'Open terminals' })
        .children(
          terminals.map((terminal) => terminalItem(h, terminal, terminal === shown, actions)),
          h.button
            .key('new')
            .class(compactIcon)
            .attrs({ type: 'button', 'aria-label': 'New terminal', title: 'New terminal' })
            .disabled(panel.opening !== null || panel.terminals === null)
            .on('click', actions.created)
            .children(icon(h, 'plus')),
        ),
      panelAlert(h, panel, actions),
      shown && exitNotice(h, shown, actions),
      shown &&
        TerminalView(h, { key: shown.id, props: { target: { id, terminal: shown.id }, look } }),
    )
}

export const terminalCloseDialog = <M>(
  h: Html.H<M>,
  panel: TerminalPanel,
  actions: TerminalActions<M>,
) => {
  const terminal = closingTerminal(panel)

  return dialogFrame(h, {
    key: 'terminal-close',
    role: 'alertdialog',
    open: terminal !== undefined,
    closed: actions.dismissed,
    popup: (dialog) =>
      dialog.popup(h.div.class('dialog')).children(
        h.div
          .class('dialog-header')
          .children(
            dialog
              .title(h.h2.class('dialog-title'))
              .children(`Close ${terminal ? terminalName(terminal) : 'terminal'}?`),
            dialog
              .description(h.p.class('dialog-description'))
              .children('This ends the shell and everything that runs in it.'),
          ),
        h.div.class('dialog-footer').children(
          h.div.class('dialog-status'),
          h.div.class('dialog-actions').children(
            dialog
              .initialFocus(dialog.close(h.button.class(buttonClass({ variant: 'ghost' }))))
              .children('Cancel'),
            h.button
              .class(buttonClass({ variant: 'destructive' }))
              .attr('type', 'button')
              .on('click', actions.confirmed)
              .children('Close terminal'),
          ),
        ),
      ),
  })
}
