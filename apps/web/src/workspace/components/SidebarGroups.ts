import { groupLook } from '@harness/contracts/coordination'
import type { Workspace } from '@harness/contracts/workspace-rpc'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import type { bulkFailurePage } from '../bulk-threads.ts'
import { showsRoomLoss } from '../ended-rooms.ts'
import { showsGroupSaving } from '../group-moves.ts'
import { selectionBusy, selectionMenuKey, selectionPlans } from '../selection-actions.ts'
import { describedGroup, groupErrorText } from '../sidebar-groups.ts'
import type { GroupEditor } from '../sidebar-groups.ts'
import { sidebarPanel } from '../sidebar-panel.ts'
import { selectableThread } from '../sidebar-selection.ts'
import { bulkRunFailures } from './BulkThreads.ts'
import { groupMark } from './GroupMark.ts'
import { lifecyclePanel } from './LifecyclePanel.ts'
import { selectionBar } from './SelectionBar.ts'
import { panelButton } from './SidebarPanel.ts'

const destinations = (
  h: H,
  workspace: Workspace,
  { project, expectedMemberships }: Extract<GroupEditor, { mode: 'Move' }>['selection'],
  disabled: boolean,
) => {
  const targets = new Map(
    workspace.threads.flatMap((row) =>
      row.project === project && row.group && selectableThread(row)
        ? [[row.group.id, row.group] as const]
        : [],
    ),
  )

  return h.div.class('group-destinations').children(
    Array.from(targets.values(), (group) =>
      h.button
        .key(group.id)
        .class('menu-item')
        .attrs({ type: 'button', title: group.name })
        .disabled(disabled || expectedMemberships.every((row) => row.group === group.id))
        .on('click', AppMessage.ChoseDestination({ group: group.id }))
        .children(groupMark(h, groupLook(group)), h.span.class('truncate').children(group.name)),
    ),
    h.button
      .key('new-group')
      .class('menu-item')
      .attr('type', 'button')
      .disabled(disabled)
      .on('click', AppMessage.RequestedSelectionGroup({ action: 'Create' }))
      .children(icon(h, 'plus'), h.span.class('truncate').children('New group…')),
  )
}

const ungroup = (h: H, name: string, members: number, disabled: boolean, sequence?: number) => {
  const empty = sequence !== undefined
  const cancel = empty ? AppMessage.ClosedRoomLoss({ sequence }) : AppMessage.ClosedGroupEditor()
  const confirm = empty ? AppMessage.ConfirmedRoomLoss({ sequence }) : AppMessage.SubmittedGroup()

  return h.div
    .class('group-ungroup')
    .children(
      h.p.children(
        'Ungroup ',
        h.strong(name),
        '? All ',
        String(members),
        ' members, including archived threads, will keep their conversations.',
        empty && ' Its empty room is deleted too.',
      ),
      h.div
        .class('panel-actions')
        .children(
          panelButton(h, 'Cancel', cancel, { disabled }),
          panelButton(h, 'Confirm ungroup', confirm, { variant: 'primary', disabled }),
        ),
    )
}

const groupEditor = (h: H, workspace: Workspace, editor: GroupEditor, disabled: boolean) => {
  switch (editor.mode) {
    case 'Move':
      return [
        h.div.class('panel-heading').children(
          h.strong('Move to group'),
          h.button
            .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
            .attrs({ type: 'button', 'aria-label': 'Cancel' })
            .disabled(disabled)
            .on('click', AppMessage.ClosedGroupEditor())
            .children(icon(h, 'close')),
        ),
        destinations(h, workspace, editor.selection, disabled),
      ]
    case 'Ungroup':
      return ungroup(h, editor.original.name, editor.threads.length, disabled)
    default:
      return undefined
  }
}

type FailurePage = ReturnType<typeof bulkFailurePage>

const panelContent = (
  h: H,
  model: AppModel,
  workspace: Workspace,
  unavailable: boolean,
  failures: FailurePage,
) => {
  const { groupEditor: editor, groupPending, groupError } = model

  if (editor) {
    return groupEditor(h, workspace, editor, groupPending)
  }

  return [
    ...(failures ? bulkRunFailures(h, failures) : []),
    unavailable &&
      h.p
        .attr('role', 'alert')
        .children('Selection unavailable. Check the connection and select the threads again.'),
    groupError &&
      !groupPending &&
      h.div
        .class('panel-actions')
        .children(panelButton(h, 'Dismiss', AppMessage.ClosedGroupEditor())),
  ]
}

const checkingRoom = (h: H, { rooms: { loss }, groupSequence: sequence }: AppModel) => {
  if (!loss || loss.sending || showsRoomLoss(loss)) {
    return undefined
  }

  const { edit } = loss
  const [room] = loss.rooms

  if (room?.posts === 0 && edit._tag === 'Group' && edit.request.action === 'ungroup') {
    return ungroup(h, room.name, edit.request.threads?.length ?? 0, false, sequence)
  }

  return h.div
    .class('panel-heading')
    .children(
      h.p.attr('role', 'status').children('Checking the room…'),
      panelButton(h, 'Cancel', AppMessage.ClosedRoomLoss({ sequence })),
    )
}

const groupPanel = (
  h: H,
  model: AppModel,
  workspace: Workspace,
  unavailable: boolean,
  failures: FailurePage,
) => {
  const { groupEditor: editor, groupError } = model

  const checking = checkingRoom(h, model)

  if (checking) {
    return h.div.class('sidebar-groups').children(checking)
  }

  if (describedGroup(editor)) {
    return undefined
  }

  const saving = showsGroupSaving(model, workspace.threads)

  if (![unavailable, failures, editor, groupError, saving].some(Boolean)) {
    return undefined
  }

  return h.div
    .class('sidebar-groups')
    .children(
      groupError && h.p.attr('role', 'alert').children(groupErrorText(groupError)),
      saving && h.p.attr('role', 'status').children('Saving group…'),
      panelContent(h, model, workspace, unavailable, failures),
    )
}

export const sidebarGroups = (h: H, model: AppModel, workspace: Workspace) => {
  if (workspace.preview) {
    return {}
  }

  const { selection, groupMenu } = model
  const panel = sidebarPanel(model)
  const busy = selectionBusy(model) || model.rooms.loss !== null || model.rooms.team !== null
  const plans = busy ? null : selectionPlans(workspace, model)
  const unavailable = selection !== null && !busy && plans === null

  return {
    selection:
      selection === null
        ? undefined
        : selectionBar(h, workspace, {
            selection,
            plans,
            menuOpen: groupMenu?.key === selectionMenuKey,
            busy,
          }),
    panel:
      panel.kind === 'Lifecycle'
        ? lifecyclePanel(h, model, workspace, panel.batch)
        : groupPanel(h, model, workspace, unavailable, panel.failures),
  }
}
