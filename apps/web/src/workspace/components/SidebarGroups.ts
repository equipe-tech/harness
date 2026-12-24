import { ThreadGroupIcon } from '@harness/contracts/coordination'
import { threadTitleLimit } from '@harness/contracts/workspace-rpc'
import type { Workspace } from '@harness/contracts/workspace-rpc'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { inputClass } from '#components/Input'

import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import { inboxReadPlan } from '../bulk-threads.ts'
import { visibleLifecycleBatch } from '../lifecycle-actions.ts'
import { validGroupName } from '../sidebar-groups.ts'
import type { GroupEditor } from '../sidebar-groups.ts'
import { selectableThread } from '../sidebar-selection.ts'
import { bulkButton as button, bulkThreadActions } from './BulkThreads.ts'
import { lifecyclePanel } from './LifecyclePanel.ts'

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
    button(
      h,
      editor.mode === 'Create' ? 'Create group' : 'Save group',
      submit,
      disabled || !validGroupName(editor.name.trim()),
    ),
  )
}

const groupEditor = (h: H, workspace: Workspace, editor: GroupEditor, disabled: boolean) => {
  switch (editor.mode) {
    case 'Move': {
      const { project, expectedMemberships } = editor.selection

      const targets = new Map(
        workspace.threads.flatMap((row) =>
          row.project === project && row.group && selectableThread(row)
            ? [[row.group.id, row.group] as const]
            : [],
        ),
      )

      return h.div.class('group-destinations').children(
        h.strong('Move to group'),
        Array.from(targets.values(), (group) =>
          h.button
            .key(group.id)
            .class('menu-item')
            .attrs({ type: 'button', title: group.name })
            .disabled(disabled || expectedMemberships.every((row) => row.group === group.id))
            .on('click', AppMessage.ChoseDestination({ group: group.id }))
            .children(
              icon(h, group.icon ?? 'folder'),
              h.span.class('truncate').children(group.name),
            ),
        ),
        button(h, 'New group…', AppMessage.RequestedSelectionGroup({ action: 'Create' }), disabled),
      )
    }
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
          button(h, 'Confirm ungroup', AppMessage.SubmittedGroup(), disabled),
        )
    default:
      return editName(h, editor, disabled)
  }
}

const selectionBar = (h: H, model: AppModel, workspace: Workspace) => {
  const { selection, bulkThreads } = model
  const ready = selection && !bulkThreads

  return h.div
    .class('group-name-editor')
    .children(
      selection &&
        h.div
          .class('bulk-thread-buttons')
          .children(
            h.strong(String(selection.expectedMemberships.length) + ' selected'),
            !bulkThreads && button(h, 'Clear selection', AppMessage.ClearedSelection()),
          ),
      ready &&
        h.div
          .class('bulk-thread-buttons')
          .children(
            button(h, 'Move…', AppMessage.RequestedSelectionGroup({ action: 'Move' })),
            button(h, 'New group…', AppMessage.RequestedSelectionGroup({ action: 'Create' })),
            selection.expectedMemberships.some((row) => row.group !== null) &&
              button(
                h,
                'Remove from group',
                AppMessage.RequestedSelectionGroup({ action: 'Remove' }),
              ),
          ),
      bulkThreadActions(h, model, workspace),
    )
}

const showGroups = (model: AppModel) =>
  model.selection ||
  model.bulkThreads ||
  model.groupEditor ||
  model.groupError ||
  model.groupPending

const errorText = (error: AppModel['groupError']) =>
  error === 'InvalidSettings'
    ? 'Group membership or name changed. Review the threads and try again.'
    : 'Could not update this group. Try again.'

const closeEditor = (h: H, { groupEditor: editor, groupError, groupPending }: AppModel) =>
  (editor || groupError) &&
  !groupPending &&
  button(h, editor ? 'Cancel' : 'Dismiss', AppMessage.ClosedGroupEditor())

export const sidebarGroups = (h: H, model: AppModel, workspace: Workspace) => {
  const { groupEditor: editor, groupPending, groupError } = model

  if (visibleLifecycleBatch(model)) {
    return lifecyclePanel(h, model, workspace)
  }

  if (!showGroups(model)) {
    const plan = inboxReadPlan(workspace, model)

    return (
      plan &&
      button(
        h,
        'Mark all shown results as seen (' + String(plan.items.length) + ')',
        AppMessage.RequestedBulkThreads({ plan }),
      )
    )
  }

  if (workspace.preview) {
    return undefined
  }

  return h.div
    .class('sidebar-groups')
    .children(
      groupError && h.p.attr('role', 'alert').children(errorText(groupError)),
      groupPending && h.p.attr('role', 'status').children('Saving group…'),
      editor
        ? groupEditor(h, workspace, editor, groupPending)
        : !groupPending && selectionBar(h, model, workspace),
      closeEditor(h, model),
    )
}
