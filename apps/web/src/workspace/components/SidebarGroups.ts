import { groupLook } from '@harness/contracts/coordination'
import type { Workspace } from '@harness/contracts/workspace-rpc'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import { failedItems } from '../bulk-threads.ts'
import { showsGroupSaving } from '../group-moves.ts'
import { lifecyclePanelBatch } from '../lifecycle-outcome.ts'
import { selectionBusy, selectionMenuKey, selectionPlans } from '../selection-actions.ts'
import { describedGroup, groupErrorText } from '../sidebar-groups.ts'
import type { GroupEditor } from '../sidebar-groups.ts'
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
      return h.div.class('group-ungroup').children(
        h.p.children(
          'Ungroup ',
          h.strong(editor.original.name),
          '? All ',
          String(editor.threads.length),
          ' members, including archived threads, will keep their conversations.',
        ),
        h.div.class('panel-actions').children(
          panelButton(h, 'Cancel', AppMessage.ClosedGroupEditor(), { disabled }),
          panelButton(h, 'Confirm ungroup', AppMessage.SubmittedGroup(), {
            variant: 'primary',
            disabled,
          }),
        ),
      )
    default:
      return undefined
  }
}

const panelContent = (h: H, model: AppModel, workspace: Workspace, unavailable: boolean) => {
  const { groupEditor: editor, groupPending, groupError } = model

  if (editor) {
    return groupEditor(h, workspace, editor, groupPending)
  }

  return [
    ...bulkRunFailures(h, model.bulkRuns),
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

const groupPanel = (h: H, model: AppModel, workspace: Workspace, unavailable: boolean) => {
  const { bulkRuns, groupEditor: editor, groupError } = model

  if (describedGroup(editor)) {
    return undefined
  }

  const saving = showsGroupSaving(model, workspace.threads)

  const failed = bulkRuns.some((run) => failedItems(run).length > 0)

  if (![unavailable, failed, editor, groupError, saving].some(Boolean)) {
    return undefined
  }

  return h.div
    .class('sidebar-groups')
    .children(
      groupError && h.p.attr('role', 'alert').children(groupErrorText(groupError)),
      saving && h.p.attr('role', 'status').children('Saving group…'),
      panelContent(h, model, workspace, unavailable),
    )
}

export const sidebarGroups = (h: H, model: AppModel, workspace: Workspace) => {
  if (workspace.preview) {
    return {}
  }

  const { selection, groupMenu } = model
  const lifecycle = lifecyclePanelBatch(model)
  const busy = selectionBusy(model)
  const plans = selectionPlans(workspace, model)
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
    panel: lifecycle
      ? lifecyclePanel(h, model, workspace, lifecycle)
      : groupPanel(h, model, workspace, unavailable),
  }
}
