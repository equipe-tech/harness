import { ThreadGroupIcon } from '@harness/contracts/coordination'
import { threadTitleLimit } from '@harness/contracts/workspace-rpc'
import type { Workspace } from '@harness/contracts/workspace-rpc'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { inputClass } from '#components/Input'

import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import { bulkTargets } from '../bulk-threads.ts'
import { showsLifecycleLine, visibleLifecycleBatch } from '../lifecycle-actions.ts'
import { validGroupName } from '../sidebar-groups.ts'
import type { GroupEditor } from '../sidebar-groups.ts'
import { selectableThread } from '../sidebar-selection.ts'
import { bulkThreadReport } from './BulkThreads.ts'
import { lifecyclePanel } from './LifecyclePanel.ts'
import { selectionBar, selectionMenuOpen } from './SelectionBar.ts'
import { panelButton } from './SidebarPanel.ts'

const confirmActions = (h: H, label: string, disabled: boolean, cancelDisabled: boolean) =>
  h.div
    .class('panel-actions')
    .children(
      panelButton(h, 'Cancel', AppMessage.ClosedGroupEditor(), { disabled: cancelDisabled }),
      panelButton(h, label, AppMessage.SubmittedGroup(), { variant: 'primary', disabled }),
    )

const editName = (
  h: H,
  editor: Extract<GroupEditor, { mode: 'Create' | 'Edit' }>,
  disabled: boolean,
) => {
  const submit = AppMessage.SubmittedGroup()

  return h.div.class('group-name-editor').children(
    h.input
      .class(inputClass({ size: 'sm' }))
      .attrs({
        'aria-label': 'Group name',
        placeholder: 'Group name',
        maxlength: String(threadTitleLimit),
        autocomplete: 'off',
        autofocus: '',
      })
      .value(editor.name)
      .disabled(disabled)
      .on('input', ({ value }) => AppMessage.EditedGroupTitle({ name: value }))
      .on('keydown', ({ key, composing }) => (key === 'Enter' && !composing ? submit : undefined), {
        preventDefault: true,
      }),
    h.div
      .class('group-icon-choices')
      .attrs({ role: 'group', 'aria-label': 'Group icon' })
      .children(
        ThreadGroupIcon.literals.map((glyph) =>
          h.button
            .key(glyph)
            .class(
              buttonClass({
                variant: glyph === editor.icon ? 'secondary' : 'ghost',
                size: 'xs',
                iconOnly: true,
              }),
            )
            .attrs({
              type: 'button',
              'aria-label': 'Group icon: ' + glyph,
              'aria-pressed': editor.icon === glyph ? 'true' : 'false',
              title: editor.icon === glyph ? 'Remove icon' : glyph,
            })
            .disabled(disabled)
            .on('click', AppMessage.PickedGroupIcon({ icon: editor.icon === glyph ? null : glyph }))
            .children(icon(h, glyph)),
        ),
      ),
    confirmActions(
      h,
      editor.mode === 'Create' ? 'Create group' : 'Save group',
      disabled || !validGroupName(editor.name.trim()),
      disabled,
    ),
  )
}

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
        .children(icon(h, group.icon ?? 'folder'), h.span.class('truncate').children(group.name)),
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
            .attrs({ type: 'button', 'aria-label': 'Cancel', title: 'Cancel' })
            .disabled(disabled)
            .on('click', AppMessage.ClosedGroupEditor())
            .children(icon(h, 'close')),
        ),
        destinations(h, workspace, editor.selection, disabled),
      ]
    case 'Ungroup':
      return h.div
        .class('group-name-editor')
        .children(
          h.p.children(
            'Ungroup ',
            h.strong(editor.original.name),
            '? All ',
            String(editor.threads.length),
            ' members, including archived threads, will keep their conversations.',
          ),
          confirmActions(h, 'Confirm ungroup', disabled, disabled),
        )
    default:
      return editName(h, editor, disabled)
  }
}

const errorText = (error: AppModel['groupError']) =>
  error === 'InvalidSettings'
    ? 'Group membership or name changed. Review the threads and try again.'
    : 'Could not update this group. Try again.'

const panelContent = (h: H, model: AppModel, workspace: Workspace, unavailable: boolean) => {
  const { bulkThreads, groupEditor: editor, groupPending, groupError } = model

  if (editor) {
    return groupEditor(h, workspace, editor, groupPending)
  }

  return [
    !groupPending && bulkThreads && bulkThreadReport(h, bulkThreads, model, workspace),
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
  const { bulkThreads, groupEditor: editor, groupError, groupPending } = model

  if (!unavailable && !bulkThreads && !editor && !groupError && !groupPending) {
    return undefined
  }

  return h.div
    .class('sidebar-groups')
    .children(
      groupError && h.p.attr('role', 'alert').children(errorText(groupError)),
      groupPending && h.p.attr('role', 'status').children('Saving group…'),
      panelContent(h, model, workspace, unavailable),
    )
}

const shownLifecycle = (model: AppModel) => {
  const batch = visibleLifecycleBatch(model)

  return batch !== null && !showsLifecycleLine(batch)
}

const changing = ({ bulkThreads, groupEditor: editor, groupPending }: AppModel) =>
  bulkThreads !== null || editor !== null || groupPending

export const sidebarGroups = (h: H, model: AppModel, workspace: Workspace) => {
  if (workspace.preview) {
    return {}
  }

  const { selection, groupMenu } = model
  const lifecycle = shownLifecycle(model)
  const busy = lifecycle || changing(model)
  const plans = selection && !busy ? bulkTargets(workspace, model, selection) : null
  const unavailable = selection !== null && !busy && plans === null

  return {
    selection:
      selection === null
        ? undefined
        : selectionBar(h, workspace, {
            selection,
            plans,
            menuOpen: selectionMenuOpen(groupMenu),
            busy,
          }),
    panel: lifecycle
      ? lifecyclePanel(h, model, workspace)
      : groupPanel(h, model, workspace, unavailable),
  }
}
