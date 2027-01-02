import type { TeamAudience } from '@harness/contracts/board-view'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { dialogFrame } from '#components/DialogFrame'
import type { DialogParts } from '#components/DialogFrame'

import type { RoomPart } from '../../app-room-view.ts'
import type { H, WorkspaceResult } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import { counted, listed } from '../count-label.ts'
import { deletesTeam, newcomers, teamThreads } from '../team-prompt.ts'
import type { TeamPrompt } from '../team-prompt.ts'
import { namedTeam, teamWorks } from '../team-stop.ts'
import { isReconnecting } from '../workspace-connection.ts'

type Threads = Workspace['threads']

const labels = {
  Delete: { action: 'Delete group', busy: 'Deleting…' },
  Restore: { action: 'Bring back', busy: 'Bringing back…' },
  Add: { action: 'Add to group', busy: 'Adding…' },
}

const kindOf = ({ edit }: TeamPrompt): keyof typeof labels => {
  if (deletesTeam(edit)) {
    return 'Delete'
  }

  return edit._tag === 'Restore' ? 'Restore' : 'Add'
}

const titleOf = (prompt: TeamPrompt, threads: Threads) => {
  const kind = kindOf(prompt)
  const group = `"${prompt.name}"`

  if (kind === 'Delete') {
    return `Delete the group ${group}?`
  }

  const ids = newcomers(prompt.edit)
  const only = ids.length === 1 && threads.find(({ id }) => id === ids[0])?.title
  const joining = only ? `"${only}"` : counted(ids.length, 'thread')

  return kind === 'Restore' ? `Bring ${joining} back to ${group}?` : `Add ${joining} to ${group}?`
}

const lostRooms = ({ lost }: TeamPrompt) =>
  lost.map(
    ({ name, posts }) =>
      `No thread stays in "${name}", so its room and ${counted(posts ?? 0, 'post')} are deleted.`,
  )

const joiningTexts = (prompt: TeamPrompt) => {
  const many = newcomers(prompt.edit).length > 1
  const [they, them, their] = many ? ['They', 'them', 'Their'] : ['It', 'it', 'Its']
  const have = many ? 'they have' : 'it has'

  return [
    `${they} can read the whole board and room, including everything already written. You cannot take back what ${have} read.`,
    `${their} own ${many ? 'conversations stay' : 'conversation stays'} private. This does not wake ${them} or give ${them} a task.`,
    ...(prompt.edit._tag === 'Restore'
      ? [`${they} ${many ? 'do' : 'does'} not get back a task, a wait or the reviewer role.`]
      : lostRooms(prompt)),
  ]
}

const deletionTexts = (
  { target }: TeamPrompt,
  { posts, openTasks, reports }: TeamAudience,
  threads: Threads,
) => {
  const members = teamThreads(threads, target)
  const archived = members.filter(({ archivedAt }) => archivedAt !== undefined).length
  const room = posts === 0 ? 'room' : `room with ${counted(posts, 'post')}`

  return [
    `The board and the ${room} are deleted. ${openTasks === 0 ? 'No task is open.' : `${counted(openTasks, 'task is', 'tasks are')} still open.`} You cannot undo this.`,
    `${counted(members.length, 'thread keeps its conversation and stays', 'threads keep their conversations and stay')} without a group${archived > 0 ? `, including ${archived} archived` : ''}.`,
    ...(teamWorks(members)
      ? ['Members that work or wait are stopped first. Agents that did not start yet never start.']
      : []),
    ...(reports > 0
      ? [
          `${counted(reports, 'finished report was', 'finished reports were')} not delivered yet. If the reviewer cannot receive it before the deletion, it is lost.`,
        ]
      : []),
  ]
}

const errorText = ({ error, working, audience, ...prompt }: TeamPrompt, threads: Threads) => {
  const deletes = deletesTeam(prompt.edit)

  switch (error) {
    case null:
      return undefined
    case 'Changed':
      return 'The group changed. Check it, then confirm again.'
    case 'Working': {
      const titles = threads.filter(({ id }) => working.includes(id)).map(({ title }) => title)

      return `Could not confirm that ${namedTeam(titles) || 'every member'} stopped, so nothing was deleted. Try again.`
    }
    case 'InvalidSettings':
      return 'A thread or the group changed, so nothing was saved. Close this and choose again.'
    case 'Off':
      return 'This group has no board anymore. Close this and try again.'
    case 'ServerOutdated':
      return 'The Harness server is older than this page. Update it, then try again.'
    default:
      return audience === null
        ? 'Could not read the group, so nothing changed. Try again.'
        : `Could not confirm that the ${deletes ? 'group was deleted' : 'group changed'}. Try again.`
  }
}

const body = (h: H, prompt: TeamPrompt, threads: Threads) => {
  const { audience, error } = prompt

  if (!audience) {
    return [
      error === null || error === 'Changed' ? h.span.children('Checking the group…') : undefined,
    ]
  }

  const joining = new Set(newcomers(prompt.edit))

  const readers = audience.readers.flatMap(({ thread, title }) =>
    joining.has(thread) ? [] : [title ?? 'Untitled thread'],
  )

  const texts = deletesTeam(prompt.edit)
    ? deletionTexts(prompt, audience, threads)
    : [...joiningTexts(prompt), readers.length > 0 && `In the group now: ${listed(readers)}.`]

  return texts.map((text) => text && h.span.key(text).children(text))
}

const confirmButton = (h: H, prompt: TeamPrompt, sequence: number, offline: boolean) => {
  const { audience, error, sending } = prompt
  const retries = audience === null && error !== null && error !== 'Changed'
  const disabled = sending || offline || (audience === null && !retries)
  const { action, busy } = labels[kindOf(prompt)]
  const label = retries ? 'Try again' : action

  return h.button
    .class(
      buttonClass({ variant: deletesTeam(prompt.edit) ? 'destructive' : 'primary' }),
      'room-action',
    )
    .attrs({
      type: 'button',
      'aria-busy': `${sending}`,
      'aria-disabled': `${disabled}`,
      ...describedHint(offline ? 'Waiting for the connection' : undefined),
    })
    .on('click', () => (disabled ? undefined : AppMessage.ConfirmedTeamPrompt({ sequence })))
    .children(sending ? busy : label)
}

const content = (
  h: H,
  dialog: DialogParts,
  prompt: TeamPrompt,
  sequence: number,
  workspace: WorkspaceResult,
) => {
  const threads = AsyncResult.isSuccess(workspace) ? workspace.value.threads : []

  return [
    h.div
      .class('dialog-header')
      .children(dialog.title(h.h2.class('dialog-title')).children(titleOf(prompt, threads))),
    h.div.class('dialog-body').children(
      dialog
        .description(h.p.class('dialog-description', 'team-description'))
        .attr('aria-live', 'polite')
        .children(body(h, prompt, threads)),
      h.p.class('dialog-status').attr('role', 'alert').children(errorText(prompt, threads)),
    ),
    h.div.class('dialog-footer').children(
      h.div.class('dialog-actions').children(
        dialog
          .initialFocus(dialog.close(h.button.class(buttonClass({ variant: 'ghost' }))))
          .disabled(prompt.sending)
          .children('Cancel'),
        confirmButton(h, prompt, sequence, isReconnecting(workspace)),
      ),
    ),
  ]
}

export const teamDialog = (
  h: H,
  { rooms: { team }, groupSequence: sequence }: AppModel,
  workspace: WorkspaceResult,
): RoomPart =>
  dialogFrame(h, {
    key: 'team-prompt',
    role: 'alertdialog',
    open: team !== null,
    closed: team?.sending ? undefined : AppMessage.ClosedTeamPrompt({ sequence }),
    viewportClass: 'confirm-viewport',
    popup: (dialog) =>
      dialog
        .popup(h.div.class('dialog'))
        .children(team && content(h, dialog, team, sequence, workspace)),
  })
