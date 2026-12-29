import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { SideChatChange } from '@harness/contracts/side-chat'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { badgeClass } from '#components/Badge'
import { buttonClass } from '#components/Button'
import { namedHint } from '#components/ControlHint'
import { dialogFrame } from '#components/DialogFrame'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import type { SideChatDeletion, SideChatEntry, SideChatState } from '../side-chats.ts'
import { finishedToggle } from './ActivityRow.ts'
import { panelTab } from './PullRequestTabs.ts'
import { inheritorOpenRunText } from './ThreadArchive.ts'

export type SideChatActions<M> = {
  readonly opened: (id: ThreadId) => M
  readonly requested: (parent: ThreadId) => M
  readonly changed: (id: ThreadId, change: SideChatChange) => M
  readonly added: (id: ThreadId) => M
  readonly discarded: (id: ThreadId) => M
  readonly removed: (id: ThreadId) => M
  readonly toggledFinished: M
  readonly stopped: (id: ThreadId, runId: RunId) => M
  readonly picked: (id: ThreadId) => M
  readonly closedDeletion: M
  readonly confirmedDeletion: M
}

type Nav = {
  readonly entries: ReadonlyArray<SideChatEntry>
  readonly shown: ThreadId | undefined
  readonly parent: ThreadId
  readonly live: boolean
  readonly expanded: boolean
}

const chatTab = <M>(
  h: Html.H<M>,
  { id, title, status, finished }: SideChatEntry,
  shown: ThreadId | undefined,
  actions: SideChatActions<M>,
) =>
  h.li
    .key(id)
    .class('worker-tab')
    .children(
      panelTab(h, id === shown, actions.opened(id))
        .attrs({
          title,
          'aria-label': `${title}, ${finished ? 'Finished' : threadStatusLabel[status]}`,
        })
        .children(
          finished
            ? h.span.class('side-chat-finished').children(icon(h, 'check'))
            : threadStatus(h, status),
          h.span.class('truncate').children(title),
        ),
    )

export const sideChatNav = <M>(
  h: Html.H<M>,
  { entries, shown, parent, live, expanded }: Nav,
  actions: SideChatActions<M>,
) => {
  const finished = entries.filter((entry) => entry.finished)

  const listed = [
    ...entries.filter((entry) => !entry.finished),
    ...finished.filter(({ id }) => expanded || id === shown),
  ]

  return h.nav
    .class('side-chat-nav')
    .attr('aria-label', 'Open side chats')
    .children(
      listed.some(({ id }) => id !== shown) &&
        h.ul
          .class('side-chat-list')
          .children(listed.map((entry) => chatTab(h, entry, shown, actions))),
      finishedToggle(h, finished.length, expanded, actions.toggledFinished),
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs' }), 'side-chat-new')
        .attrs({ type: 'button', ...namedHint('New side chat') })
        .disabled(!live)
        .on('click', actions.requested(parent))
        .children(icon(h, 'plus'), 'New'),
    )
}

export const sideChatEmpty = <M>(h: Html.H<M>, count: number) =>
  h.p
    .class('workspace-notice')
    .children(count > 0 ? 'Choose a side chat.' : 'Ask about this thread while it keeps working.')

export const sideChatNotice = <M>(
  h: Html.H<M>,
  thread: ThreadId | undefined,
  actions: SideChatActions<M>,
) =>
  h.div.class('side-chat-missing').children(
    h.p
      .class('workspace-notice')
      .attr('role', 'status')
      .children(
        thread === undefined
          ? 'This side chat was deleted.'
          : 'This side chat is now a thread of its own.',
      ),
    thread !== undefined &&
      h.button
        .class(buttonClass({ variant: 'secondary', size: 'xs' }))
        .attr('type', 'button')
        .on('click', actions.picked(thread))
        .children('Open thread'),
  )

type Header = {
  readonly entry: SideChatEntry
  readonly archived: boolean
  readonly added: boolean
  readonly runId: RunId | undefined
  readonly busy: boolean
  readonly change: SideChatState['changes'][string] | undefined
  readonly live: boolean
}

const action = <M>(h: Html.H<M>, name: IconName, label: string, clicked: M, disabled: boolean) =>
  h.button
    .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
    .attrs({ type: 'button', 'aria-label': label })
    .disabled(disabled)
    .on('click', clicked)
    .children(icon(h, name))

const failures: Record<SideChatChange['_tag'], string> = {
  Finish: 'Could not finish this side chat. Try again.',
  Reopen: 'Could not reopen this side chat. Try again.',
  SetAccess: 'Could not change the access. Try again.',
  OpenAsThread: 'Could not open this side chat as a thread. Try again.',
}

const refusals: Partial<Record<WorkspaceError['reason'], string>> = {
  Busy: 'This side chat is busy. Try again in a moment.',
  OpenRun: 'The run was still open. Try again.',
  InheritorOpenRun: inheritorOpenRunText,
  ServerOutdated: 'The Harness server is older than this page. Update it, then try again.',
}

const openRunText: Partial<Record<SideChatChange['_tag'], string>> = {
  SetAccess: 'Stop the run to change access.',
  OpenAsThread: 'Stop the run to open this side chat as a thread.',
}

const failureText = ({ change, busy }: Header) => {
  if (!change?.error) {
    return undefined
  }

  const { _tag } = change.change
  const blocked = change.error === 'OpenRun' && busy ? openRunText[_tag] : undefined

  return blocked ?? refusals[change.error] ?? failures[_tag]
}

const accessReason = 'side-chat-access-reason'

const accessButton = <M>(
  h: Html.H<M>,
  { entry: { id, access }, busy }: Header,
  disabled: boolean,
  actions: SideChatActions<M>,
) => {
  const readOnly = access === 'ReadOnly'

  const held = busy && {
    'data-hint': openRunText.SetAccess,
    'aria-disabled': 'true' as const,
    'aria-describedby': accessReason,
  }

  return [
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs' }))
      .attrs({ type: 'button', ...held })
      .disabled(disabled)
      .on(
        'click',
        actions.changed(id, { _tag: 'SetAccess', access: readOnly ? 'Edits' : 'ReadOnly' }),
      )
      .children(readOnly ? 'Allow changes' : 'Make read-only'),
    busy &&
      h.span.class('visually-hidden').attr('id', accessReason).children(openRunText.SetAccess),
  ]
}

const accessControl = <M>(
  h: Html.H<M>,
  header: Header,
  disabled: boolean,
  actions: SideChatActions<M>,
) => {
  const { entry, archived } = header
  const readOnly = entry.access === 'ReadOnly'

  return h.div
    .class('side-chat-access')
    .children(
      h.span
        .class(badgeClass({ size: 'sm' }))
        .children(readOnly && icon(h, 'lock'), readOnly ? 'Read-only' : 'Can change files'),
      !archived && !entry.gone && accessButton(h, header, disabled, actions),
    )
}

const lifecycleActions = <M>(
  h: Html.H<M>,
  { entry: { id, finished }, added, busy }: Header,
  disabled: boolean,
  actions: SideChatActions<M>,
) => [
  action(
    h,
    'incoming',
    added ? 'Added to chat' : 'Add to chat',
    actions.added(id),
    disabled || added,
  ),
  finished
    ? action(h, 'retry', 'Reopen side chat', actions.changed(id, { _tag: 'Reopen' }), disabled)
    : action(h, 'check', 'Finish side chat', actions.changed(id, { _tag: 'Finish' }), disabled),
  action(
    h,
    'outgoing',
    'Open as thread',
    actions.changed(id, { _tag: 'OpenAsThread' }),
    disabled || busy,
  ),
]

const removal = <M>(
  h: Html.H<M>,
  { id, unsent, gone, status, summary }: SideChatEntry,
  disabled: boolean,
  actions: SideChatActions<M>,
) => {
  if (summary !== undefined) {
    return action(h, 'trash', 'Delete side chat', actions.removed(id), disabled)
  }

  return (
    (unsent || gone) &&
    action(h, 'trash', 'Discard side chat', actions.discarded(id), status === 'Running')
  )
}

const starting = ({ summary, unsent, status }: SideChatEntry) =>
  status === 'Running' && (summary === undefined || unsent)

const headerActions = <M>(h: Html.H<M>, header: Header, actions: SideChatActions<M>) => {
  const { entry, archived, runId, change, live } = header
  const { id, summary, unsent } = entry
  const disabled = !live || change?.error === null

  return h.div
    .class('side-chat-actions')
    .children(
      runId !== undefined && action(h, 'stop', 'Stop side chat', actions.stopped(id, runId), !live),
      summary !== undefined &&
        !archived &&
        lifecycleActions(h, header, disabled || unsent, actions),
      removal(h, entry, disabled || starting(entry), actions),
    )
}

const headerState = ({ entry: { unsent, gone, finished, status }, archived }: Header) => {
  if (archived) {
    return 'Archived'
  }

  if (gone) {
    return 'Deleted'
  }

  if (unsent) {
    return undefined
  }

  return finished ? 'Finished' : threadStatusLabel[status]
}

export const sideChatHeader = <M>(h: Html.H<M>, header: Header, actions: SideChatActions<M>) => {
  const { entry, change, live } = header
  const failure = failureText(header)
  const state = headerState(header)
  const unanswered = entry.summary === undefined ? starting(entry) : entry.unsent

  return h.header
    .class('side-chat-header')
    .children(
      h.div
        .class('side-chat-title')
        .children(
          threadStatus(h, entry.status),
          h.h2.class('truncate').attr('title', entry.title).children(entry.title),
          state !== undefined && h.span.class('worker-age').children(state),
        ),
      accessControl(h, header, !live || unanswered || change?.error === null, actions),
      headerActions(h, header, actions),
      failure && h.p.class('side-chat-failure').attr('role', 'alert').children(failure),
    )
}

export const sideChatDeletion = <M>(
  h: Html.H<M>,
  deletion: SideChatDeletion | null,
  entries: ReadonlyArray<SideChatEntry>,
  actions: SideChatActions<M>,
) => {
  const title = entries.find(({ id }) => id === deletion?.id)?.title ?? 'This side chat'
  const sending = deletion?.sending === true

  return dialogFrame(h, {
    key: 'delete-side-chat',
    open: deletion !== null,
    closed: actions.closedDeletion,
    role: 'alertdialog',
    popup: (dialog) =>
      dialog.popup(h.div.class('dialog')).children(
        h.div
          .class('dialog-header')
          .children(dialog.title(h.h2.class('dialog-title')).children('Delete this side chat?')),
        h.div
          .class('dialog-body')
          .children(
            dialog
              .description(h.p.class('dialog-description'))
              .children(`"${title}" and its messages go away. This can't be undone.`),
          ),
        h.div.class('dialog-footer').children(
          h.div
            .class('dialog-status')
            .children(
              deletion?.error &&
                h.p
                  .attr('role', 'alert')
                  .children(
                    refusals[deletion.error] ?? 'Could not delete this side chat. Try again.',
                  ),
            ),
          h.div.class('dialog-actions').children(
            dialog
              .initialFocus(dialog.close(h.button.class(buttonClass({ variant: 'ghost' }))))
              .disabled(sending)
              .children('Cancel'),
            h.button
              .class(buttonClass({ variant: 'destructive' }))
              .attrs({ type: 'button', 'aria-busy': `${sending}` })
              .disabled(sending)
              .on('click', actions.confirmedDeletion)
              .children('Delete side chat'),
          ),
        ),
      ),
  })
}
